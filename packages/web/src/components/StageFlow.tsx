import { useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { currentStage, stageStatusText, type FlowStage } from "../definition.js";
import { useTmuxTerminal } from "./Terminal.js";

/**
 * The building blocks of a staged flow (a project definition or a change request): the stage progress, the live
 * session, the documents with the prototype, and the gate. The pages pass their own labels and API calls.
 */

export function StageProgress<S extends FlowStage>({ stages, label, ariaLabel }: { stages: S[]; label: (stage: S) => string; ariaLabel: string }) {
  const current = currentStage({ stages })?.stage;
  return (
    <ol className="stages" aria-label={ariaLabel} style={stages.length === 6 ? undefined : { gridTemplateColumns: `repeat(${Math.max(stages.length, 3)}, minmax(0, 1fr))` }}>
      {stages.map((s, i) => (
        <li key={s.stage} className={`stage ${s.status === "approved" ? "approved" : s.stage === current ? "current" : ""}`} data-testid={`stage-${s.stage}`}>
          <div className="stage-bar" />
          <div className="small muted">{i + 1} · {label(s)}</div>
          <div className="stage-status">{stageStatusText(s)}</div>
        </li>
      ))}
    </ol>
  );
}

export function Session({ stepId, label, live, terminalTestId = "definition-terminal" }: { stepId: string; label: string; live: boolean; terminalTestId?: string }) {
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
        <div className="terminal-screen" ref={container} data-testid={terminalTestId} />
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

export interface DocumentsProps {
  /** Markdown documents, one tab each, as paths relative to `.factory/`. */
  docs: string[];
  /** TASK files shown together in one tab, relative to `.factory/`. */
  tasks: string[];
  tasksLabel: string;
  /** Prototype screens shown in the Prototype tab (file names under `prototype/`). */
  screens: string[];
  approvedScreens: string[];
  /** Screens can be approved one by one (the design stage is in review). */
  canApproveScreens: boolean;
  onApproveScreen: (screen: string) => void;
  /** URL of a file relative to `.factory/`. */
  fileUrl: (path: string) => string;
  /** Modification time of each file (paths with `.factory/`), so a rewritten file reloads. */
  fileVersions: Record<string, number>;
  testId: string;
}

const tabName = (path: string) => path.split("/").at(-1) ?? path;

export function Documents({ docs, tasks, tasksLabel, screens, approvedScreens, canApproveScreens, onApproveScreen, fileUrl, fileVersions, testId }: DocumentsProps) {
  // In the order the stages write them: the prototype (UI design) comes before the backlog.
  const tabs = [...docs, ...(screens.length ? ["Prototype"] : []), ...(tasks.length ? [tasksLabel] : [])];
  const [tab, setTab] = useState<string | null>(null);
  const active = tab && tabs.includes(tab) ? tab : (tabs.at(-1) ?? null);
  const [text, setText] = useState("");
  const [screen, setScreen] = useState<string | null>(null);

  // Refetch when a shown file changes: its version is its modification time, so edits by a live session show up too.
  const version = (path: string) => fileVersions[`.factory/${path}`] ?? 0;
  const showsTasks = active === tasksLabel && tasks.length > 0;
  const filesKey = (showsTasks ? tasks : active ? [active] : []).map((p) => `${p}@${version(p)}`).join(",");
  const tasksKey = tasks.join(",");
  useEffect(() => {
    if (!active || active === "Prototype") return;
    const paths = showsTasks ? tasksKey.split(",") : [active];
    void Promise.all(paths.map((p) => fetch(fileUrl(p)).then((r) => r.text()))).then((parts) => setText(parts.join("\n\n---\n\n")));
    // fileUrl is rebuilt on every render; the files it names are in filesKey.
  }, [active, filesKey, tasksKey, showsTasks]);

  if (!active) return <p className="muted panel">The stage's files show here once it writes them.</p>;
  const shownScreen = screen && screens.includes(screen) ? screen : screens[0];
  const screenUrl = (name: string) => `${fileUrl(`prototype/${name}`)}?v=${version(`prototype/${name}`)}`;
  return (
    <>
      <div className="tabs" role="tablist" style={{ padding: "0 18px" }}>
        {tabs.map((t) => (
          <button key={t} type="button" role="tab" aria-selected={t === active} className={t === active ? "active" : ""} onClick={() => setTab(t)}>
            {t === tasksLabel || t === "Prototype" ? t : tabName(t)}
          </button>
        ))}
      </div>
      {active === "Prototype" && shownScreen ? (
        <div className="panel prototype">
          <div className="screens" aria-label="Screens">
            {screens.map((s) => (
              <div key={s} className={`screen-row${s === shownScreen ? " active" : ""}`}>
                <button type="button" className="link mono small" onClick={() => setScreen(s)}>{s}</button>
                {approvedScreens.includes(s) ? (
                  <span className="badge done">Approved</span>
                ) : canApproveScreens ? (
                  <button type="button" className="btn" onClick={() => onApproveScreen(s)} aria-label={`Approve screen ${s}`}>Approve screen</button>
                ) : null}
              </div>
            ))}
            {/* The served file keeps its sandbox CSP in a tab of its own too. */}
            <a className="small" href={screenUrl(shownScreen)} target="_blank" rel="noopener noreferrer" style={{ marginLeft: "auto" }}>Open full size</a>
          </div>
          {/* Generated HTML: sandboxed without allow-same-origin, and its CSP blocks the network. The version reloads it when rewritten. */}
          <iframe key={screenUrl(shownScreen)} title={`Prototype ${shownScreen}`} sandbox="allow-scripts" src={screenUrl(shownScreen)} className="prototype-frame" />
        </div>
      ) : (
        <div className="panel doc markdown" data-testid={testId}>
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
        </div>
      )}
    </>
  );
}

export interface GateActions<V> {
  approve: () => Promise<V>;
  requestChanges: (feedback: string) => Promise<V>;
  retry: () => Promise<V>;
}

/** Approve, request changes or retry the stage the person is on; `next` says what approving does. */
export function Gate<S extends FlowStage, V>({ stage, label, next, actions, onChanged }: { stage: S | null; label: string; next: string; actions: GateActions<V>; onChanged: (v: V) => void }) {
  const [feedback, setFeedback] = useState("");
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!stage) return null;
  const run = (call: Promise<V>) =>
    void call.then(
      (v) => {
        setError(null);
        setAsking(false);
        setFeedback("");
        onChanged(v);
      },
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    );
  if (stage.status === "pending" && stage.lastError) {
    return (
      <div className="gate" role="region" aria-label="Gate">
        <div><strong>{label} stopped</strong><div className="small muted">{stage.lastError}</div></div>
        <button type="button" className="btn primary" onClick={() => run(actions.retry())}>Retry</button>
      </div>
    );
  }
  if (stage.status !== "in_review") return null;
  return (
    <div className="gate" role="region" aria-label="Gate">
      <div>
        <strong>Gate · {label}</strong>
        <div className="small muted">{next}</div>
        {error ? <div role="alert" className="small" style={{ color: "var(--st-failed-fg)" }}>{error}</div> : null}
      </div>
      {asking ? (
        <form className="changes" onSubmit={(e) => { e.preventDefault(); run(actions.requestChanges(feedback.trim())); }}>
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
          <button type="button" className="btn primary" onClick={() => run(actions.approve())}>Approve and continue</button>
        </div>
      )}
    </div>
  );
}
