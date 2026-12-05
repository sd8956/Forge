import { type ReactNode, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { api, definitionFileUrl, type DefinitionMode, type DefinitionModeSuggestion, type DefinitionView, type FolderStatus, type GitHubVisibility, type Project, type ProjectSetupReport } from "../api.js";
import { FolderBrowser } from "../components/FolderBrowser.js";
import { useTmuxTerminal } from "../components/Terminal.js";
import { currentStage, STAGE_LABELS, stageStatusText } from "../definition.js";

const MODE_LABELS: Record<DefinitionMode, string> = { new: "New project", existing: "Existing project" };

const GITHUB_LABELS: Record<GitHubVisibility, string> = { none: "None", private: "Private", public: "Public" };
const lastSegment = (path: string) => path.replace(/\/+$/, "").split("/").at(-1) ?? path;
const parentOf = (path: string) => path.replace(/\/+$/, "").split("/").slice(0, -1).join("/") || "/";

/** What Forge will do when the definition starts, in order, from what is at the path now. */
function setupPlan(path: string, folder: FolderStatus | undefined, mode: DefinitionMode, github: GitHubVisibility, trust: boolean): string[] {
  const steps: string[] = [];
  if (folder && !folder.exists && mode === "new") steps.push(`Create the folder ${lastSegment(path)} in ${parentOf(path)}`);
  if (folder && !folder.git && mode === "new") steps.push("Run git init (branch main), add a README.md and make the first commit");
  // Same order as begin: the folder is trusted before the GitHub repository is created.
  if (trust) steps.push("Trust the folder in Claude Code");
  if (github !== "none") steps.push(`Create the ${github} GitHub repository ${lastSegment(path)} with gh and push to it`);
  steps.push("Add Forge's conventions on the forge/definition branch and start the intake session");
  return steps;
}

/**
 * Starts a definition. The folder can be typed or picked with the folder browser; for a new project it may not exist
 * yet or not be a repository (Forge sets it up), Forge can create its GitHub repository, and it offers to trust a
 * folder it creates. Forge suggests the mode from the repository's tracked files; once the person picks one, the
 * suggestion no longer changes it (until they pick another folder in the browser).
 */
export function StartDefinition({ onStarted }: { onStarted: (view: DefinitionView) => void }) {
  const [path, setPath] = useState("");
  const [idea, setIdea] = useState("");
  const [mode, setMode] = useState<DefinitionMode>("new");
  const [github, setGithub] = useState<GitHubVisibility>("none");
  const [trust, setTrust] = useState(true);
  const [browsing, setBrowsing] = useState(false);
  const picked = useRef(false);
  const [suggestion, setSuggestion] = useState<DefinitionModeSuggestion | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const target = path.trim();
    setSuggestion(null);
    if (!target) return;
    let current = true;
    const timer = window.setTimeout(() => {
      void api.definitionMode(target).then(
        (s) => {
          if (!current) return;
          setSuggestion(s);
          if (!picked.current) setMode(s.mode);
          // Forge never replaces an origin the repository has.
          if (s.folder?.origin) setGithub("none");
        },
        () => undefined,
      );
    }, 300);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [path]);
  const pick = (value: DefinitionMode) => {
    picked.current = true;
    setMode(value);
  };
  const folder = suggestion?.folder;
  // Only a folder Forge creates now (or an empty one) can be trusted from here.
  const offerTrust = mode === "new" && !!folder && !folder.trusted && (!folder.exists || folder.empty);
  const target = path.trim();
  return (
    <form
      className="card panel start-definition"
      onSubmit={(e) => {
        e.preventDefault();
        setError(null);
        setBusy(true);
        void api
          .beginDefinition(target, idea.trim(), mode, { github, trust: offerTrust && trust })
          .then(onStarted, (err: unknown) => setError(err instanceof Error ? err.message : String(err)))
          .finally(() => setBusy(false));
      }}
    >
      <h2>Define a new project</h2>
      <p className="muted small">Six stages, each a Claude Code session you can talk to. Nothing moves on until you approve it.</p>
      <label htmlFor="definition-path" className="small">Repository path</label>
      <div className="path-row">
        <input id="definition-path" className="mono field" value={path} onChange={(e) => setPath(e.target.value)} placeholder="/home/me/code/new-app" />
        <button type="button" className="btn" aria-expanded={browsing} onClick={() => setBrowsing(!browsing)}>Browse</button>
      </div>
      {browsing ? (
        <FolderBrowser
          start={target.startsWith("/") ? target : null}
          onSelect={(selected) => {
            picked.current = false;
            setPath(selected);
            setBrowsing(false);
          }}
          onClose={() => setBrowsing(false)}
        />
      ) : null}
      <fieldset className="definition-mode">
        <legend className="small">What is in the repository</legend>
        <div className="segmented">
        <label>
          <input type="radio" name="definition-mode" value="new" checked={mode === "new"} onChange={() => pick("new")} /> New project
        </label>
        <label>
          <input type="radio" name="definition-mode" value="existing" checked={mode === "existing"} onChange={() => pick("existing")} /> Existing project (it already has code)
        </label>
        </div>
        {suggestion ? (
          <p className="muted small">
            {suggestion.mode === "existing"
              ? `The repository tracks ${suggestion.codeFiles} ${suggestion.codeFiles === 1 ? "file" : "files"} besides README, LICENSE, .gitignore and .github/, so Forge suggests an existing project: the stages read its code and define only what you build next.`
              : "The repository has no code yet, so Forge suggests a new project: the stages design it from your idea."}
          </p>
        ) : null}
      </fieldset>
      <fieldset className="definition-mode">
        <legend className="small">GitHub repository</legend>
        <div className="segmented">
        {(["none", "private", "public"] as const).map((value) => (
          <label key={value}>
            <input type="radio" name="definition-github" value={value} checked={github === value} disabled={value !== "none" && !!folder?.origin} onChange={() => setGithub(value)} /> {GITHUB_LABELS[value]}
          </label>
        ))}
        </div>
        {folder?.origin ? <p className="muted small">This repository already has an origin remote; Forge does not replace it.</p> : null}
      </fieldset>
      {offerTrust ? (
        <div className="definition-mode">
          <label>
            <input type="checkbox" checked={trust} onChange={(e) => setTrust(e.target.checked)} /> Trust this folder in Claude Code
          </label>
          <p className="muted small">{folder.exists ? "The folder is empty" : "Forge creates this folder"}, so it can mark it trusted in Claude Code; otherwise run `claude` there once and accept the trust dialog.</p>
        </div>
      ) : null}
      {target ? (
        <div className="setup-plan">
          <span className="small" id="setup-plan-title">What Forge will do</span>
          <ol aria-labelledby="setup-plan-title" className="small">
            {setupPlan(target, folder, mode, github, offerTrust && trust).map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        </div>
      ) : null}
      <label htmlFor="definition-idea" className="small">The idea, in your words</label>
      <textarea id="definition-idea" className="field" rows={5} value={idea} onChange={(e) => setIdea(e.target.value)} placeholder={mode === "existing" ? "What you want to build next, who uses it, limits…" : "What it does, who uses it, platforms, stack, limits…"} />
      {error ? <p role="alert" className="small" style={{ color: "var(--st-failed-fg)" }}>{error}</p> : null}
      <button type="submit" className="btn primary" disabled={busy || !target || idea.trim().length < 10}>Start the definition</button>
    </form>
  );
}

/** What Forge set up when the definition started, shown until the person dismisses it. */
function SetupNote({ setup, onDismiss }: { setup: ProjectSetupReport; onDismiss: () => void }) {
  const items: ReactNode[] = [];
  if (setup.createdFolder) items.push("Created the folder");
  if (setup.initializedGit) items.push("Ran git init with a README.md and the first commit");
  if (setup.github) {
    items.push(
      <>
        Created the {setup.github.visibility} GitHub repository{" "}
        <a href={setup.github.url} target="_blank" rel="noreferrer">{setup.github.url}</a>
      </>,
    );
  }
  if (setup.trusted) items.push("Trusted the folder in Claude Code");
  if (!items.length) return null;
  return (
    <div className="card panel setup-note" role="status" aria-label="Project setup">
      <strong className="small">Forge set up the project</strong>
      <ul className="small">
        {items.map((item, i) => (
          <li key={i}>{item}</li>
        ))}
      </ul>
      <button type="button" className="btn" onClick={onDismiss}>Dismiss</button>
    </div>
  );
}

function StageProgress({ view }: { view: DefinitionView }) {
  const current = currentStage(view)?.stage;
  return (
    <ol className="stages" aria-label="Definition stages">
      {view.stages.map((s, i) => (
        <li key={s.stage} className={`stage ${s.status === "approved" ? "approved" : s.stage === current ? "current" : ""}`} data-testid={`stage-${s.stage}`}>
          <div className="stage-bar" />
          <div className="small muted">{i + 1} · {STAGE_LABELS[s.stage]}</div>
          <div className="stage-status">{stageStatusText(s)}</div>
        </li>
      ))}
    </ol>
  );
}

function Session({ stepId, label, live }: { stepId: string; label: string; live: boolean }) {
  // The person talks to the stage here, so the terminal attaches in control mode.
  const { container, state, send } = useTmuxTerminal(`/ws/terminal/${stepId}`, true);
  const [message, setMessage] = useState("");
  return (
    <section className="card session" aria-label="Session">
      <div className="orchestrator-head">
        <strong>Session · {label}</strong>
        <span className="muted small" style={{ marginLeft: "auto" }}>Claude Code · Opus{live ? "" : " · finished"}</span>
      </div>
      <div className="terminal orchestrator-terminal">
        <div className="terminal-screen" ref={container} data-testid="definition-terminal" />
      </div>
      <form
        className="orchestrator-input"
        onSubmit={(e) => {
          e.preventDefault();
          const text = message.trim();
          if (text && send(text)) {
            send("\r");
            setMessage("");
          }
        }}
      >
        <label className="sr-only" htmlFor="stage-message">Ask for a change</label>
        <input id="stage-message" value={message} onChange={(e) => setMessage(e.target.value)} placeholder="Ask for a change…" />
        <button type="submit" className="btn primary" disabled={!message.trim() || state !== "open"}>Send</button>
      </form>
    </section>
  );
}

const DOCS = ["intake.md", "requirements.md", "architecture.md", "threat-model.md", "test-strategy.md", "design/components.md"];

function Documents({ view, onChanged }: { view: DefinitionView; onChanged: (v: DefinitionView) => void }) {
  const docs = DOCS.filter((d) => view.files.includes(`.factory/${d}`));
  const backlog = view.files.filter((f) => /^\.factory\/backlog\/TASK-\d+\.md$/.test(f)).map((f) => f.replace(".factory/", ""));
  // In the order the stages write them: the prototype (UI design) comes before the backlog.
  const tabs = [...docs, ...(view.prototypeScreens.length ? ["Prototype"] : []), ...(backlog.length ? ["backlog"] : [])];
  const [tab, setTab] = useState<string | null>(null);
  const active = tab && tabs.includes(tab) ? tab : (tabs.at(-1) ?? null);
  const [text, setText] = useState("");
  const [screen, setScreen] = useState<string | null>(null);
  const design = view.stages.find((s) => s.stage === "design");

  // Refetch when a shown file changes: its version is its modification time, so edits by a live session show up too.
  const version = (path: string) => view.fileVersions[`.factory/${path}`] ?? 0;
  const filesKey = (active === "backlog" ? backlog : active ? [active] : []).map((p) => `${p}@${version(p)}`).join(",");
  const backlogKey = backlog.join(",");
  useEffect(() => {
    if (!active || active === "Prototype") return;
    const paths = active === "backlog" ? backlogKey.split(",") : [active];
    void Promise.all(paths.map((p) => fetch(definitionFileUrl(view.projectId, p)).then((r) => r.text()))).then((parts) => setText(parts.join("\n\n---\n\n")));
  }, [active, view.projectId, filesKey, backlogKey]);

  if (!active) return <p className="muted panel">The stage's files show here once it writes them.</p>;
  const shownScreen = screen && view.prototypeScreens.includes(screen) ? screen : view.prototypeScreens[0];
  const screenUrl = (name: string) => `${definitionFileUrl(view.projectId, `prototype/${name}`)}?v=${version(`prototype/${name}`)}`;
  return (
    <>
      <div className="tabs" role="tablist" style={{ padding: "0 18px" }}>
        {tabs.map((t) => (
          <button key={t} type="button" role="tab" aria-selected={t === active} className={t === active ? "active" : ""} onClick={() => setTab(t)}>
            {t.replace("design/", "")}
          </button>
        ))}
      </div>
      {active === "Prototype" && shownScreen ? (
        <div className="panel prototype">
          <div className="screens" aria-label="Screens">
            {view.prototypeScreens.map((s) => {
              const approved = design?.approvedScreens.includes(s) ?? false;
              return (
                <div key={s} className={`screen-row${s === shownScreen ? " active" : ""}`}>
                  <button type="button" className="link mono small" onClick={() => setScreen(s)}>{s}</button>
                  {approved ? (
                    <span className="badge done">Approved</span>
                  ) : design?.status === "in_review" ? (
                    <button type="button" className="btn" onClick={() => void api.approveScreen(view.projectId, s).then(onChanged)} aria-label={`Approve screen ${s}`}>Approve screen</button>
                  ) : null}
                </div>
              );
            })}
            {/* The served file keeps its sandbox CSP in a tab of its own too. */}
            <a className="small" href={screenUrl(shownScreen)} target="_blank" rel="noopener noreferrer" style={{ marginLeft: "auto" }}>Open full size</a>
          </div>
          {/* Generated HTML: sandboxed without allow-same-origin, and its CSP blocks the network. The version reloads it when rewritten. */}
          <iframe key={screenUrl(shownScreen)} title={`Prototype ${shownScreen}`} sandbox="allow-scripts" src={screenUrl(shownScreen)} className="prototype-frame" />
        </div>
      ) : (
        <div className="panel doc markdown" data-testid="definition-document">
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
        </div>
      )}
    </>
  );
}

function Gate({ view, onChanged }: { view: DefinitionView; onChanged: (v: DefinitionView) => void }) {
  const stage = currentStage(view);
  const [feedback, setFeedback] = useState("");
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!stage) return null;
  const run = (call: Promise<DefinitionView>) =>
    void call.then(
      (v) => {
        setError(null);
        setAsking(false);
        setFeedback("");
        onChanged(v);
      },
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    );
  const label = STAGE_LABELS[stage.stage];
  const next = view.stages[view.stages.indexOf(stage) + 1];
  if (stage.status === "pending" && stage.lastError) {
    return (
      <div className="gate" role="region" aria-label="Gate">
        <div><strong>{label} stopped</strong><div className="small muted">{stage.lastError}</div></div>
        <button type="button" className="btn primary" onClick={() => run(api.retryStage(view.projectId, stage.stage))}>Retry</button>
      </div>
    );
  }
  if (stage.status !== "in_review") return null;
  return (
    <div className="gate" role="region" aria-label="Gate">
      <div>
        <strong>Gate · {label}</strong>
        <div className="small muted">{next ? `Approving starts the ${STAGE_LABELS[next.stage].toLowerCase()}` : "Approving opens the definition pull request"}</div>
        {error ? <div role="alert" className="small" style={{ color: "var(--st-failed-fg)" }}>{error}</div> : null}
      </div>
      {asking ? (
        <form className="changes" onSubmit={(e) => { e.preventDefault(); run(api.requestChanges(view.projectId, stage.stage, feedback.trim())); }}>
          <label className="sr-only" htmlFor="changes">What should change</label>
          <textarea id="changes" className="field" rows={3} value={feedback} onChange={(e) => setFeedback(e.target.value)} placeholder="What should change" />
          <div className="actions">
            <button type="button" className="btn" onClick={() => setAsking(false)}>Back</button>
            <button type="submit" className="btn primary" disabled={feedback.trim().length < 3}>Send the changes</button>
          </div>
        </form>
      ) : (
        <div className="actions">
          <button type="button" className="btn" onClick={() => setAsking(true)}>Request changes</button>
          <button type="button" className="btn primary" onClick={() => run(api.approveStage(view.projectId, stage.stage))}>Approve and continue</button>
        </div>
      )}
    </div>
  );
}

export function DefinitionPage({ project, view, onChanged }: { project: Project; view: DefinitionView; onChanged: (v: DefinitionView) => void }) {
  const stage = currentStage(view);
  const shownStage = stage ?? view.stages.at(-1)!;
  // Only the response that started the definition carries the setup; keep it until the person dismisses it.
  const [setup, setSetup] = useState(view.setup);
  return (
    <>
      {setup ? <SetupNote setup={setup} onDismiss={() => setSetup(undefined)} /> : null}
      <div className="page-header">
        <div>
          <h1>Definition</h1>
          <div className="muted">{project.name} · {view.idea.split("\n")[0]?.slice(0, 120)}</div>
          <div className="small muted" data-testid="definition-mode" title={view.mode === "existing" ? "The stages document the code and define only what comes next" : undefined}>{MODE_LABELS[view.mode]}</div>
        </div>
        {view.prUrl ? <a className="btn primary" href={view.prUrl} target="_blank" rel="noreferrer">Definition PR</a> : null}
      </div>
      <StageProgress view={view} />
      {/* With no live session, the documents and the prototype take most of the width. */}
      <div className={`definition${shownStage.status === "running" ? "" : " idle"}`}>
        {shownStage.stepId && shownStage.status === "running" ? (
          <Session key={shownStage.stepId} stepId={shownStage.stepId} label={STAGE_LABELS[shownStage.stage]} live />
        ) : (
          <div className="card panel muted session-idle">
            {shownStage.status === "in_review" ? `The ${STAGE_LABELS[shownStage.stage]} session finished. Review its files, then approve or ask for changes.` : stage ? "Waiting for the next session." : "Every stage is approved."}
          </div>
        )}
        <section className="card documents" aria-label="Documents">
          <Documents view={view} onChanged={onChanged} />
          <Gate view={view} onChanged={onChanged} />
          {!stage ? (
            <div className="gate">
              <strong>{view.mergedAt ? "Definition merged." : "Definition approved."}</strong>
              {view.mergedAt ? (
                <a className="btn primary" href="#/">Plan the backlog in Execution</a>
              ) : (
                <span className="small muted">{view.prUrl ? "Merge the definition PR; Forge notices and updates your clone." : "Opening the definition PR…"}</span>
              )}
            </div>
          ) : null}
        </section>
      </div>
    </>
  );
}
