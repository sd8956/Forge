import { useEffect, useRef, useState } from "react";
import { api, changeFileUrl, UnauthorizedError, type ChangePath, type ChangeRequestSummary, type ChangeRequestView, type Project } from "../api.js";
import { Badge } from "../components/Badge.js";
import { NewRequirements, NewTasks } from "../components/NewWork.js";
import { Documents, type DocumentTab, documentTabs, Gate, prototypeTab, screensBlock, Session, StageProgress, useDocuments } from "../components/StageFlow.js";
import { CHANGE_PATH_LABELS, CHANGE_STAGE_LABELS, changeDocuments, changeStatus, NEW_REQUIREMENTS, NEW_TASKS, producedTabs, isOpenChange } from "../changes.js";
import { currentStage } from "../definition.js";

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const PATH_HINTS: Record<ChangePath, string> = {
  quick: "One session writes the new requirements and tasks; one approval.",
  staged: "Requirements, then UI design (skipped with no screen changes), then backlog; one approval each.",
};

/** The "+ Add tasks" form: the request in the person's words and the path, Quick or Staged. */
export function StartChangeRequest({ project, changes = [], onStarted }: { project: Project; changes?: ChangeRequestSummary[]; onStarted: (view: ChangeRequestView) => void }) {
  const [request, setRequest] = useState("");
  const [path, setPath] = useState<ChangePath>("quick");
  const [error, setError] = useState<string | null>(null);
  // The backend refused: most likely another request is open, so the alert links it.
  const [refused, setRefused] = useState(false);
  const [busy, setBusy] = useState(false);
  const open = changes.filter((cr) => isOpenChange(cr.status));
  const blocking = refused ? (open.find((cr) => error?.includes(cr.code)) ?? open[0]) : undefined;
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => field.current?.focus(), []);
  return (
    <form
      className="card panel start-definition"
      onSubmit={(e) => {
        e.preventDefault();
        setRefused(false);
        const text = request.trim();
        if (!text) {
          setError("Describe what you want to add.");
          return;
        }
        setError(null);
        setBusy(true);
        void api
          .beginChangeRequest(project.id, { request: text, path })
          .then(onStarted, (err: unknown) => {
            setError(errorText(err));
            setRefused(true);
          })
          .finally(() => setBusy(false));
      }}
    >
      <h2>Add tasks to {project.name}</h2>
      <p className="muted small">A change request: Claude Code sessions write the new requirements and tasks on their own branch, and nothing moves on until you approve it. After your last approval, Forge opens its pull request, merges it and queues the tasks.</p>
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
      {error ? (
        <p role="alert" className="small" style={{ color: "var(--st-failed-fg)" }}>
          {error}
          {blocking ? <>{" "}<a href={`#/changes/${blocking.number}`}>Open {blocking.code}</a></> : null}
        </p>
      ) : null}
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

/** After the last approval: the pull request opening, failed, merging, blocked (both with a retry), or merged. */
function Outcome({ view, onChanged }: { view: ChangeRequestView; onChanged: (v: ChangeRequestView) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (view.status === "discarded") {
    return (
      <div className="gate">
        <strong>This request was discarded.</strong>
        <span className="small muted">Its branch {view.branch} stays in the project.</span>
      </div>
    );
  }
  if (view.mergedAt) {
    return (
      <div className="gate">
        <strong>Merged: its tasks are in Execution.</strong>
        <a className="btn primary" href="#/">Open Execution</a>
      </div>
    );
  }
  const problem = view.prUrl
    ? view.mergeBlocked && { title: "Forge could not merge the pull request", reason: view.mergeBlocked, retry: "Try the merge again", call: api.mergeChangeRequest }
    : view.lastError && { title: "The pull request was not opened", reason: view.lastError, retry: "Retry the pull request", call: api.retryChangePullRequest };
  if (!problem) {
    return (
      <div className="gate">
        <strong>Change request approved.</strong>
        <span className="small muted">{view.prUrl ? "Forge merges its pull request and queues the tasks. You don't need to do anything." : "Opening the pull request…"}</span>
      </div>
    );
  }
  return (
    <div className="gate" role="region" aria-label="Pull request">
      <div>
        <strong>{problem.title}</strong>
        <div className="small muted">{problem.reason}</div>
        {view.prUrl ? <div className="small muted">The tasks wait until it merges. Fix it on GitHub, then try again, or merge it there.</div> : null}
        {error ? <div role="alert" className="small" style={{ color: "var(--st-failed-fg)" }}>{error}</div> : null}
      </div>
      <div className="actions">
        {view.prUrl ? <a className="btn" href={view.prUrl} target="_blank" rel="noreferrer">Open the pull request</a> : null}
        <button
          type="button"
          className="btn primary"
          disabled={busy}
          onClick={() => {
            setError(null);
            setBusy(true);
            void problem
              .call(view.projectId, view.number)
              .then(onChanged, (e: unknown) => setError(errorText(e)))
              .finally(() => setBusy(false));
          }}
        >
          {problem.retry}
        </button>
      </div>
    </div>
  );
}

/** Drops the request: the project takes one open request at a time, so one the person does not want must not hold it. */
function Discard({ view, onChanged }: { view: ChangeRequestView; onChanged: (v: ChangeRequestView) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <button
        type="button"
        className="btn"
        disabled={busy}
        onClick={() => {
          if (!window.confirm(`Discard ${view.code}? Its session stops${view.prUrl ? " and its pull request closes" : ""}, and none of its tasks are added. Its branch stays in the project.`)) return;
          setError(null);
          setBusy(true);
          void api
            .discardChangeRequest(view.projectId, view.number)
            .then(onChanged, (e: unknown) => setError(errorText(e)))
            .finally(() => setBusy(false));
        }}
      >
        Discard request
      </button>
      {error ? <span role="alert" className="small" style={{ color: "var(--st-failed-fg)" }}>{error}</span> : null}
    </>
  );
}

export interface ChangeRequestPageProps {
  project: Project;
  view: ChangeRequestView;
  onChanged: (v: ChangeRequestView) => void;
}

export function ChangeRequestPage({ project, view, onChanged }: ChangeRequestPageProps) {
  // A discarded request has no stage to work on, even if it was dropped halfway.
  const stage = view.status === "discarded" ? undefined : currentStage(view);
  const shownStage = stage ?? view.stages.at(-1)!;
  const proposing = view.status === "escalation_proposed";
  const design = view.stages.find((s) => s.stage === "design");
  const next = stage ? view.stages[view.stages.indexOf(stage) + 1] : undefined;
  const status = changeStatus(view.status);
  const approvedScreens = design?.approvedScreens ?? [];
  const fileUrl = (path: string) => changeFileUrl(view.projectId, view.number, path);
  // What the request adds comes first; the whole documents follow.
  const tabs: DocumentTab[] = [
    ...(view.newRequirements.length ? [{ id: NEW_REQUIREMENTS, label: NEW_REQUIREMENTS, kind: "view" as const, content: <NewRequirements requirements={view.newRequirements} /> }] : []),
    ...prototypeTab(view.newScreens),
    ...(view.newTasks.length
      ? [
          {
            id: NEW_TASKS,
            label: NEW_TASKS,
            kind: "view" as const,
            content: (
              <NewTasks
                tasks={view.newTasks}
                assumptions={stage?.stage === "change" ? view.newRequirements.filter((r) => r.assumption !== null).length : 0}
                onShowRequirements={() => documents.openTab(NEW_REQUIREMENTS)}
                fileUrl={fileUrl}
                fileVersions={view.fileVersions}
              />
            ),
          },
        ]
      : []),
    ...documentTabs(changeDocuments(view)),
  ];
  const documents = useDocuments({ stage: shownStage.stage, tabs, produced: producedTabs(view, shownStage), screens: view.newScreens, approvedScreens });
  const heading = useRef<HTMLHeadingElement>(null);
  // Focus moves to the page's heading when the person opens it (or another request).
  useEffect(() => heading.current?.focus(), [view.id]);
  return (
    <>
      <div className="page-header">
        <div>
          <h1 ref={heading} tabIndex={-1}>{view.code} · {view.title}</h1>
          <div className="muted">{project.name} · {CHANGE_PATH_LABELS[view.path]} · <Badge tone={status.tone} label={status.label} /></div>
        </div>
        <div className="actions">
          {isOpenChange(view.status) ? <Discard view={view} onChanged={onChanged} /> : null}
          {view.prUrl ? <a className="btn primary" href={view.prUrl} target="_blank" rel="noreferrer">Change request PR</a> : null}
        </div>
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
                  : view.status === "discarded"
                    ? "Discarded: nothing runs for this request."
                    : "Every stage is approved."}
          </div>
        )}
        <section className="card documents" aria-label="Documents">
          <Documents
            tabs={tabs}
            state={documents}
            screens={view.newScreens}
            approvedScreens={approvedScreens}
            canApproveScreens={design?.status === "in_review"}
            onApproveScreen={(s) => api.approveChangeScreen(view.projectId, view.number, s).then(onChanged)}
            fileUrl={fileUrl}
            fileVersions={view.fileVersions}
            testId="change-document"
          />
          {stage ? (
            proposing ? null : (
              <Gate
                stage={stage}
                label={CHANGE_STAGE_LABELS[stage.stage]}
                next={next ? `Approving starts the ${CHANGE_STAGE_LABELS[next.stage].toLowerCase()}` : "Approving opens the pull request; Forge merges it and queues the tasks"}
                blocked={screensBlock(stage, view.newScreens, documents)}
                actions={{
                  approve: () => api.approveChangeStage(view.projectId, view.number, stage.stage),
                  requestChanges: (feedback) => api.requestChangeStageChanges(view.projectId, view.number, stage.stage, feedback),
                  retry: () => api.retryChangeStage(view.projectId, view.number, stage.stage),
                }}
                onChanged={(v) => {
                  onChanged(v);
                  // The last approval is done here: Execution shows the merge (or why it failed) and then the tasks.
                  // Opening the pull request takes a while: whoever left this page meanwhile stays where they went.
                  if (!currentStage(v) && location.hash === `#/changes/${view.number}`) location.hash = "#/";
                }}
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
export function ChangeRequestRoute({ project, number, now, onChanged }: { project: Project; number: number; now: number; onChanged: () => void }) {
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
        key={view.id}
        project={project}
        view={view}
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
