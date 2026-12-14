import { useEffect, useRef, useState } from "react";
import { api, changeFileUrl, UnauthorizedError, type ChangePath, type ChangeRequestView, type Project } from "../api.js";
import { Badge } from "../components/Badge.js";
import { Documents, Gate, Session, StageProgress } from "../components/StageFlow.js";
import { CHANGE_PATH_LABELS, CHANGE_STAGE_LABELS, changeDocuments, changeStatus } from "../changes.js";
import { currentStage } from "../definition.js";
import { BOARD_LIST_KEY } from "./Board.js";

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const PATH_HINTS: Record<ChangePath, string> = {
  quick: "One session writes the new requirements and tasks; one approval.",
  staged: "Requirements, then UI design (skipped with no screen changes), then backlog; one approval each.",
};

/** The "+ Add tasks" form: the request in the person's words and the path, Quick or Staged. */
export function StartChangeRequest({ project, onStarted }: { project: Project; onStarted: (view: ChangeRequestView) => void }) {
  const [request, setRequest] = useState("");
  const [path, setPath] = useState<ChangePath>("quick");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => field.current?.focus(), []);
  return (
    <form
      className="card panel start-definition"
      onSubmit={(e) => {
        e.preventDefault();
        const text = request.trim();
        if (!text) {
          setError("Describe what you want to add.");
          return;
        }
        setError(null);
        setBusy(true);
        void api
          .beginChangeRequest(project.id, { request: text, path })
          .then(onStarted, (err: unknown) => setError(errorText(err)))
          .finally(() => setBusy(false));
      }}
    >
      <h2>Add tasks to {project.name}</h2>
      <p className="muted small">A change request: Claude Code sessions write the new requirements and tasks on their own branch, and nothing moves on until you approve it. Once its pull request merges, the tasks show up in the Backlog.</p>
      <label htmlFor="change-request" className="small">What do you want to add?</label>
      <textarea id="change-request" ref={field} className="field" rows={5} value={request} onChange={(e) => setRequest(e.target.value)} placeholder="The feature, who uses it, limits…" />
      <fieldset className="definition-mode">
        <legend className="small">Path</legend>
        <div className="segmented">
          {(["quick", "staged"] as const).map((value) => (
            <label key={value}>
              <input type="radio" name="change-path" value={value} checked={path === value} onChange={() => setPath(value)} /> {CHANGE_PATH_LABELS[value]}
            </label>
          ))}
        </div>
        <p className="muted small">{PATH_HINTS[path]}</p>
        <p className="small">One or two tasks without new screens → Quick. New screens or more tasks → Staged.</p>
      </fieldset>
      {error ? <p role="alert" className="small" style={{ color: "var(--st-failed-fg)" }}>{error}</p> : null}
      <div className="actions">
        <a className="btn" href="#/">Cancel</a>
        <button type="submit" className="btn primary" disabled={busy}>Start the change request</button>
      </div>
    </form>
  );
}

/** The Quick agent proposes Staged: the person switches or keeps Quick. */
function Escalation({ view, onChanged }: { view: ChangeRequestView; onChanged: (v: ChangeRequestView) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = (call: () => Promise<ChangeRequestView>) => {
    setError(null);
    setBusy(true);
    void call()
      .then(onChanged, (e: unknown) => setError(errorText(e)))
      .finally(() => setBusy(false));
  };
  return (
    <section className="card panel escalation" role="region" aria-label="The agent proposes Staged">
      <strong>The agent proposes switching to Staged</strong>
      <p className="escalation-reason">{view.escalation?.reason}</p>
      <p className="muted small">Staged goes through requirements, UI design and backlog, with an approval each. Keep Quick runs the session again and writes the tasks in one go.</p>
      {error ? <p role="alert" className="small" style={{ color: "var(--st-failed-fg)" }}>{error}</p> : null}
      <div className="actions">
        <button type="button" className="btn" disabled={busy} onClick={() => run(() => api.declineEscalation(view.projectId, view.number))}>Keep Quick</button>
        <button type="button" className="btn primary" disabled={busy} onClick={() => run(() => api.acceptEscalation(view.projectId, view.number))}>Switch to Staged</button>
      </div>
    </section>
  );
}

/** After the last approval: the pull request opening, failed (with a retry), open, or merged. */
function Outcome({ view, onChanged }: { view: ChangeRequestView; onChanged: (v: ChangeRequestView) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (view.mergedAt) {
    return (
      <div className="gate">
        <strong>Merged: its tasks are in the Backlog.</strong>
        <a
          className="btn primary"
          href="#/"
          onClick={() => {
            try {
              localStorage.setItem(BOARD_LIST_KEY, "backlog");
            } catch {
              // Storage blocked: the board opens on its last list.
            }
          }}
        >
          Open the Backlog
        </a>
      </div>
    );
  }
  if (view.prUrl) {
    return (
      <div className="gate">
        <strong>Change request approved.</strong>
        <span className="small muted">Merge the pull request; Forge notices and adds its tasks to the Backlog.</span>
      </div>
    );
  }
  if (view.lastError) {
    return (
      <div className="gate" role="region" aria-label="Pull request">
        <div>
          <strong>The pull request was not opened</strong>
          <div className="small muted">{view.lastError}</div>
          {error ? <div role="alert" className="small" style={{ color: "var(--st-failed-fg)" }}>{error}</div> : null}
        </div>
        <button
          type="button"
          className="btn primary"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void api
              .retryChangePullRequest(view.projectId, view.number)
              .then(onChanged, (e: unknown) => setError(errorText(e)))
              .finally(() => setBusy(false));
          }}
        >
          Retry the pull request
        </button>
      </div>
    );
  }
  return (
    <div className="gate">
      <strong>Change request approved.</strong>
      <span className="small muted">Opening the pull request…</span>
    </div>
  );
}

export interface ChangeRequestPageProps {
  project: Project;
  view: ChangeRequestView;
  /** Task ids on the project's base branch, so the documents show only the request's new tasks. */
  backlogIds: string[];
  onChanged: (v: ChangeRequestView) => void;
}

export function ChangeRequestPage({ project, view, backlogIds, onChanged }: ChangeRequestPageProps) {
  const stage = currentStage(view);
  const shownStage = stage ?? view.stages.at(-1)!;
  const proposing = view.status === "escalation_proposed";
  const design = view.stages.find((s) => s.stage === "design");
  const next = stage ? view.stages[view.stages.indexOf(stage) + 1] : undefined;
  const { docs, tasks } = changeDocuments(view, backlogIds);
  const status = changeStatus(view.status);
  const heading = useRef<HTMLHeadingElement>(null);
  const [screenError, setScreenError] = useState<string | null>(null);
  // Focus moves to the page's heading when the person opens it (or another request).
  useEffect(() => heading.current?.focus(), [view.id]);
  return (
    <>
      <div className="page-header">
        <div>
          <h1 ref={heading} tabIndex={-1}>{view.code} · {view.title}</h1>
          <div className="muted">{project.name} · {CHANGE_PATH_LABELS[view.path]} · <Badge tone={status.tone} label={status.label} /></div>
        </div>
        {view.prUrl ? <a className="btn primary" href={view.prUrl} target="_blank" rel="noreferrer">Change request PR</a> : null}
      </div>
      {proposing && view.escalation ? <Escalation view={view} onChanged={onChanged} /> : null}
      <StageProgress stages={view.stages} label={(s) => CHANGE_STAGE_LABELS[s.stage]} ariaLabel="Change request stages" />
      <div className={`definition${shownStage.status === "running" ? "" : " idle"}`}>
        {shownStage.stepId && shownStage.status === "running" ? (
          <Session key={shownStage.stepId} stepId={shownStage.stepId} label={CHANGE_STAGE_LABELS[shownStage.stage]} live terminalTestId="change-terminal" />
        ) : (
          <div className="card panel muted session-idle">
            {proposing
              ? "The session stopped to propose Staged. Choose above how to go on."
              : shownStage.status === "in_review"
                ? `The ${CHANGE_STAGE_LABELS[shownStage.stage]} session finished. Review its files, then approve or ask for changes.`
                : stage
                  ? "Waiting for the next session."
                  : "Every stage is approved."}
          </div>
        )}
        <section className="card documents" aria-label="Documents">
          {screenError ? <p role="alert" className="small" style={{ color: "var(--st-failed-fg)" }}>{screenError}</p> : null}
          <Documents
            key={view.id}
            docs={docs}
            tasks={tasks}
            tasksLabel="New tasks"
            screens={view.newScreens}
            approvedScreens={design?.approvedScreens ?? []}
            canApproveScreens={design?.status === "in_review"}
            onApproveScreen={(s) =>
              void api.approveChangeScreen(view.projectId, view.number, s).then(
                (v) => {
                  setScreenError(null);
                  onChanged(v);
                },
                (e: unknown) => setScreenError(errorText(e)),
              )
            }
            fileUrl={(path) => changeFileUrl(view.projectId, view.number, path)}
            fileVersions={view.fileVersions}
            testId="change-document"
          />
          {stage ? (
            proposing ? null : (
              <Gate
                stage={stage}
                label={CHANGE_STAGE_LABELS[stage.stage]}
                next={next ? `Approving starts the ${CHANGE_STAGE_LABELS[next.stage].toLowerCase()}` : "Approving opens the pull request"}
                actions={{
                  approve: () => api.approveChangeStage(view.projectId, view.number, stage.stage),
                  requestChanges: (feedback) => api.requestChangeStageChanges(view.projectId, view.number, stage.stage, feedback),
                  retry: () => api.retryChangeStage(view.projectId, view.number, stage.stage),
                }}
                onChanged={onChanged}
              />
            )
          ) : (
            <Outcome view={view} onChanged={onChanged} />
          )}
        </section>
      </div>
    </>
  );
}

/** Loads a change request and keeps it fresh: it refetches whenever `now` moves (backend events and the panel's tick). */
export function ChangeRequestRoute({ project, number, now, backlogIds, onChanged }: { project: Project; number: number; now: number; backlogIds: string[]; onChanged: () => void }) {
  const [view, setView] = useState<ChangeRequestView | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Bumped by every action: a poll that started before an action must not overwrite the view it returned.
  const generation = useRef(0);
  useEffect(() => {
    let current = true;
    const started = generation.current;
    void api.changeRequest(project.id, number).then(
      (v) => {
        if (!current || started !== generation.current) return;
        setView(v);
        setError(null);
      },
      (e: unknown) => {
        if (current && !(e instanceof UnauthorizedError)) setError(errorText(e));
      },
    );
    return () => {
      current = false;
    };
  }, [project.id, number, now]);
  if (view && view.projectId === project.id && view.number === number) {
    return (
      <ChangeRequestPage
        project={project}
        view={view}
        backlogIds={backlogIds}
        onChanged={(v) => {
          generation.current += 1;
          setView(v);
          onChanged();
        }}
      />
    );
  }
  return error ? <p role="alert">{error}</p> : <p className="muted">Loading…</p>;
}
