import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { currentStage, missingScreens, PROTOTYPE, stageStatusText, type FlowStage } from "../definition.js";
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

/** A tab of the documents panel: files under `.factory/` (shown one after the other), the prototype, or a view of the page. */
export type DocumentTab = { id: string; label: string } & ({ kind: "files"; files: string[] } | { kind: "prototype" } | { kind: "view"; content: ReactNode });

const tabName = (path: string) => path.split("/").at(-1) ?? path;

/** One tab per markdown document, named after its file. */
export const documentTabs = (paths: string[]): DocumentTab[] => paths.map((path) => ({ id: path, label: tabName(path), kind: "files", files: [path] }));

export const prototypeTab = (screens: string[]): DocumentTab[] => (screens.length ? [{ id: PROTOTYPE, label: PROTOTYPE, kind: "prototype" }] : []);

export interface DocumentsState {
  active: DocumentTab | null;
  openTab: (id: string) => void;
  /** The prototype screen shown. */
  screen: string | null;
  /** Shows a screen; null goes back to the first one that is not approved. */
  showScreen: (screen: string | null) => void;
}

/**
 * Which tab and screen the documents panel shows. Each stage opens on the first of `produced` that exists (what the
 * stage wrote), and the tab the person chooses stays until the stage changes or its session starts or finishes: a
 * finished session always opens on what there is to review.
 */
export function useDocuments({ stage, tabs, produced, screens, approvedScreens }: { stage: FlowStage; tabs: DocumentTab[]; produced: string[]; screens: string[]; approvedScreens: string[] }): DocumentsState {
  const [chosen, setChosen] = useState<{ during: string; id: string } | null>(null);
  const [screen, showScreen] = useState<string | null>(null);
  const during = `${stage.stage}:${stage.stepId ?? ""}:${stage.status === "running" ? "running" : "stopped"}`;
  const find = (id: string | undefined) => tabs.find((t) => t.id === id);
  const active = (chosen?.during === during ? find(chosen.id) : undefined) ?? find(produced.find((id) => find(id))) ?? tabs.at(-1) ?? null;
  return {
    active,
    openTab: (id) => setChosen({ during, id }),
    screen: screen && screens.includes(screen) ? screen : (missingScreens(screens, approvedScreens)[0] ?? screens[0] ?? null),
    showScreen,
  };
}

/** Markdown files under `.factory/`, one after the other. A file reloads when its version (modification time) changes. */
export function FilesDocument({ files, fileUrl, fileVersions }: { files: string[]; fileUrl: (path: string) => string; fileVersions: Record<string, number> }) {
  const [text, setText] = useState("");
  const key = files.join(",");
  const versions = files.map((f) => fileVersions[`.factory/${f}`] ?? 0).join(",");
  useEffect(() => {
    let current = true;
    void Promise.all(key.split(",").map((p) => fetch(fileUrl(p)).then(async (r) => (p.endsWith(".json") ? `\`\`\`json\n${await r.text()}\n\`\`\`` : r.text())))).then((parts) => {
      if (current) setText(parts.join("\n\n---\n\n"));
    });
    return () => {
      current = false;
    };
    // fileUrl is rebuilt on every render; the files it names are in key.
  }, [key, versions]);
  return <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>;
}

interface PrototypeProps {
  screens: string[];
  approvedScreens: string[];
  /** Screens can be approved one by one (the design stage is in review). */
  canApproveScreens: boolean;
  onApproveScreen: (screen: string) => Promise<void>;
}

/** The prototype: a chip per screen, the approval of the one shown, and the screen itself. */
function Prototype({ screens, approvedScreens, canApproveScreens, onApproveScreen, state, screenUrl }: PrototypeProps & { state: DocumentsState; screenUrl: (screen: string) => string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bar = useRef<HTMLDivElement>(null);
  const shown = state.screen;
  if (!shown) return null;
  const missing = missingScreens(screens, approvedScreens);
  /** The next screen to approve after the one shown, going around. */
  const next = [...screens.slice(screens.indexOf(shown) + 1), ...screens].find((s) => s !== shown && missing.includes(s));
  const approve = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    // Hold the screen while the approval is on its way, so it only moves to the next one once approved.
    state.showScreen(shown);
    try {
      await onApproveScreen(shown);
      state.showScreen(next ?? shown);
      // The button goes away with the last approval: keep the keyboard here, above the gate.
      if (!next) bar.current?.focus();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="panel prototype">
      <div className="screens">
        <div className="screen-chips" role="group" aria-label="Screens">
          {screens.map((s) => (
            <button key={s} type="button" className="screen-chip" aria-pressed={s === shown} onClick={() => state.showScreen(s)}>
              <span className="mono small">{s}</span>
              {approvedScreens.includes(s) ? <span className="badge done">Approved</span> : canApproveScreens ? <span className="badge awaiting_review">To approve</span> : null}
            </button>
          ))}
        </div>
        {/* The served file keeps its sandbox CSP in a tab of its own too. */}
        <a className="small" href={screenUrl(shown)} target="_blank" rel="noopener noreferrer">Open full size</a>
      </div>
      {canApproveScreens ? (
        <div className={`screen-approval${missing.length ? "" : " complete"}`} ref={bar} tabIndex={-1}>
          <div>
            <strong role="status">{screens.length - missing.length} of {screens.length} {screens.length === 1 ? "screen" : "screens"} approved</strong>
            <div className="small muted">{missing.length ? (missing.includes(shown) ? <>Is <span className="mono">{shown}</span> what you want?</> : <><span className="mono">{shown}</span> is approved.</>) : "You can approve the stage below."}</div>
            {error ? <div role="alert" className="small" style={{ color: "var(--st-failed-fg)" }}>{error}</div> : null}
          </div>
          {missing.includes(shown) ? (
            <button type="button" className="btn primary" aria-disabled={busy} aria-label={`Approve screen ${shown}`} onClick={() => void approve()}>Approve screen</button>
          ) : next ? (
            <button type="button" className="btn primary" onClick={() => state.showScreen(next)}>Show the next screen</button>
          ) : null}
        </div>
      ) : null}
      {/* Generated HTML: sandboxed without allow-same-origin, and its CSP blocks the network. The version reloads it when rewritten. */}
      <iframe key={screenUrl(shown)} title={`Prototype ${shown}`} sandbox="allow-scripts" src={screenUrl(shown)} className="prototype-frame" />
    </div>
  );
}

export interface DocumentsProps extends PrototypeProps {
  tabs: DocumentTab[];
  state: DocumentsState;
  /** URL of a file relative to `.factory/`. */
  fileUrl: (path: string) => string;
  /** Modification time of each file (paths with `.factory/`), so a rewritten file reloads. */
  fileVersions: Record<string, number>;
  testId: string;
}

export function Documents({ tabs, state, fileUrl, fileVersions, testId, ...prototype }: DocumentsProps) {
  const { active } = state;
  if (!active) return <p className="muted panel">The stage's files show here once it writes them.</p>;
  return (
    <>
      <div className="tabs" role="tablist" style={{ padding: "0 18px" }}>
        {tabs.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={t.id === active.id} className={t.id === active.id ? "active" : ""} onClick={() => state.openTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      {active.kind === "prototype" ? (
        <Prototype {...prototype} state={state} screenUrl={(name) => `${fileUrl(`prototype/${name}`)}?v=${fileVersions[`.factory/prototype/${name}`] ?? 0}`} />
      ) : active.kind === "view" ? (
        active.content
      ) : (
        <div key={active.id} className="panel doc markdown" data-testid={testId}>
          <FilesDocument files={active.files} fileUrl={fileUrl} fileVersions={fileVersions} />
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

/** Why the stage cannot be approved yet, and where the person goes to fix it (null when they are already there). */
export interface GateBlock {
  reason: string;
  fix: { label: string; run: () => void } | null;
}

/** The design stage waits for every screen; `documents` says whether the person is already looking at one to approve. */
export function screensBlock(stage: FlowStage | null, screens: string[], documents: DocumentsState): GateBlock | null {
  if (stage?.stage !== "design" || stage.status !== "in_review") return null;
  const missing = missingScreens(screens, stage.approvedScreens);
  if (!missing.length) return null;
  return {
    reason: `Approve every screen first: ${screens.length - missing.length} of ${screens.length} approved.`,
    fix:
      documents.active?.kind === "prototype"
        ? null
        : {
            label: "Review the screens",
            run: () => {
              documents.showScreen(null);
              documents.openTab(PROTOTYPE);
            },
          },
  };
}

/** Approve, request changes or retry the stage the person is on; `next` says what approving does. */
export function Gate<S extends FlowStage, V>({ stage, label, next, blocked = null, actions, onChanged }: { stage: S | null; label: string; next: string; blocked?: GateBlock | null; actions: GateActions<V>; onChanged: (v: V) => void }) {
  const hint = useId();
  const [approving, setApproving] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!stage) return null;
  const run = (call: Promise<V>) =>
    call.then(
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
        <button type="button" className="btn primary" onClick={() => void run(actions.retry())}>Retry</button>
      </div>
    );
  }
  if (stage.status !== "in_review") return null;
  return (
    <div className="gate" role="region" aria-label="Gate">
      <div>
        <strong>Gate · {label}</strong>
        <div id={hint} className={blocked ? "small gate-blocked" : "small muted"}>{blocked ? blocked.reason : next}</div>
        {error ? <div role="alert" className="small" style={{ color: "var(--st-failed-fg)" }}>{error}</div> : null}
      </div>
      {asking ? (
        <form className="changes" onSubmit={(e) => { e.preventDefault(); void run(actions.requestChanges(feedback.trim())); }}>
          <label className="sr-only" htmlFor="changes">What should change</label>
          <textarea id="changes" className="field" rows={3} value={feedback} onChange={(e) => setFeedback(e.target.value)} placeholder="What should change" />
          <div className="actions">
            <button type="button" className="btn" onClick={() => setAsking(false)}>Back</button>
            <button type="submit" className="btn primary" disabled={feedback.trim().length < 3}>Send the changes</button>
          </div>
        </form>
      ) : (
        <div className="actions">
          {blocked?.fix ? <button type="button" className="btn" onClick={blocked.fix.run}>{blocked.fix.label}</button> : null}
          <button type="button" className="btn" onClick={() => setAsking(true)}>Request changes</button>
          <button
            type="button"
            className="btn primary"
            disabled={approving || !!blocked}
            aria-describedby={hint}
            onClick={() => {
              setApproving(true);
              void run(actions.approve()).finally(() => setApproving(false));
            }}
          >
            Approve and continue
          </button>
        </div>
      )}
    </div>
  );
}
