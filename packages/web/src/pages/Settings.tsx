import { useEffect, useState } from "react";
import { api, type ForgeSettings, type ForgeUpdateOutcome, type ForgeUpdateStatus, type Project, type ProjectSettings } from "../api.js";

function useMessage() {
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const run = <T,>(call: Promise<T>, done: (value: T) => void, ok: string) =>
    void call.then(
      (value) => {
        done(value);
        setMessage({ text: ok, error: false });
      },
      (e: unknown) => setMessage({ text: e instanceof Error ? e.message : String(e), error: true }),
    );
  const fail = (text: string) => setMessage({ text, error: true });
  return { message, run, fail };
}

function Message({ message }: { message: { text: string; error: boolean } | null }) {
  if (!message) return null;
  return (
    <p role={message.error ? "alert" : "status"} className="small" style={message.error ? { color: "var(--st-failed-fg)" } : undefined}>
      {message.text}
    </p>
  );
}

function Limits({ settings, onSaved }: { settings: ForgeSettings; onSaved: (s: ForgeSettings) => void }) {
  const [max, setMax] = useState(String(settings.maxConcurrency));
  const [usage, setUsage] = useState(String(settings.usagePausePercent));
  const { message, run } = useMessage();
  return (
    <section className="card panel settings-section" aria-label="Sessions and usage">
      <h2>Sessions and usage</h2>
      <p className="muted small">How many Claude Code sessions run at once across projects, and the 5-hour usage at which new tasks stop starting.</p>
      <form
        className="settings-grid"
        onSubmit={(e) => {
          e.preventDefault();
          run(api.updateSettings({ maxConcurrency: Number(max), usagePausePercent: Number(usage) }), onSaved, "Saved.");
        }}
      >
        <label htmlFor="max-sessions">Max sessions</label>
        <input id="max-sessions" className="field" type="number" min={1} max={10} value={max} onChange={(e) => setMax(e.target.value)} />
        <label htmlFor="usage-pause">Pause new tasks at (%)</label>
        <input id="usage-pause" className="field" type="number" min={1} max={100} value={usage} onChange={(e) => setUsage(e.target.value)} />
        <span />
        <button type="submit" className="btn primary">Save</button>
      </form>
      <Message message={message} />
    </section>
  );
}

function Authentication({ settings, onSaved }: { settings: ForgeSettings; onSaved: (s: ForgeSettings) => void }) {
  const [key, setKey] = useState("");
  const { message, run } = useMessage();
  return (
    <section className="card panel settings-section" aria-label="Claude authentication">
      <h2>Claude authentication</h2>
      <p className="muted small">
        Sessions use your Claude subscription login by default. An Anthropic API key is the fallback if automation outside normal subscription use is not
        allowed. The key is stored only in a private file in Forge's home; sessions read it through Claude Code's apiKeyHelper, never from their environment.
      </p>
      <fieldset className="auth-choice">
        <legend className="sr-only">Authentication</legend>
        <label>
          <input type="radio" name="auth" checked={settings.auth === "subscription"} onChange={() => run(api.updateSettings({ auth: "subscription" }), onSaved, "Sessions use your subscription.")} />
          Subscription
        </label>
        <label>
          <input type="radio" name="auth" checked={settings.auth === "api_key"} onChange={() => run(api.updateSettings({ auth: "api_key" }), onSaved, "Sessions use the API key.")} />
          API key
        </label>
      </fieldset>
      <p className="small" data-testid="api-key-status">{settings.apiKey.configured ? `Key ending in ${settings.apiKey.last4 ?? ""}` : "No API key saved."}</p>
      <form
        className="settings-grid"
        onSubmit={(e) => {
          e.preventDefault();
          run(api.saveApiKey(key.trim()), (s) => { setKey(""); onSaved(s); }, "API key saved.");
        }}
      >
        <label htmlFor="api-key">Anthropic API key</label>
        <input id="api-key" className="field mono" type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder="sk-ant-…" />
        <span />
        <div className="actions">
          <button type="submit" className="btn primary" disabled={!key.trim()}>Save key</button>
          {settings.apiKey.configured ? <button type="button" className="btn" onClick={() => run(api.removeApiKey(), onSaved, "API key removed.")}>Remove key</button> : null}
        </div>
      </form>
      <Message message={message} />
    </section>
  );
}


function Apps({ settings, onSaved }: { settings: ForgeSettings; onSaved: (s: ForgeSettings) => void }) {
  const [editor, setEditor] = useState(settings.editorCommand);
  const [files, setFiles] = useState(settings.fileManagerCommand);
  const { message, run } = useMessage();
  return (
    <section className="card panel settings-section" aria-label="Apps">
      <h2>Apps</h2>
      <p className="muted small">The programs "Open in editor" and "Open folder" start with the project's folder: a program name or a path, such as code, codium or thunar.</p>
      <form
        className="settings-grid"
        onSubmit={(e) => {
          e.preventDefault();
          run(api.updateSettings({ editorCommand: editor.trim(), fileManagerCommand: files.trim() }), onSaved, "Saved.");
        }}
      >
        <label htmlFor="editor-command">Editor command</label>
        <input id="editor-command" className="field mono" value={editor} onChange={(e) => setEditor(e.target.value)} />
        <label htmlFor="files-command">File manager command</label>
        <input id="files-command" className="field mono" value={files} onChange={(e) => setFiles(e.target.value)} />
        <span />
        <button type="submit" className="btn primary">Save</button>
      </form>
      <Message message={message} />
    </section>
  );
}

/** One line per outcome; the check's own detail says the rest. */
const OUTCOME_TEXT: Record<ForgeUpdateOutcome, string> = {
  not_on_main: "Not on main: Forge does not update itself on another branch.",
  local_changes: "Local changes: commit or discard them so Forge can update.",
  fetch_failed: "Could not fetch origin/main.",
  diverged: "main has commits that origin/main does not: not updated.",
  up_to_date: "Up to date.",
  updated: "Updated; Forge is restarting.",
  restart_needed: "Updated; restart Forge to run the new version.",
  update_failed: "The update failed and was rolled back.",
  waiting_for_fix: "The last update failed: waiting for a new commit on origin/main. \"Check now\" retries it.",
  check_failed: "The check failed.",
};

function intervalText(ms: number): string {
  if (ms === 0) return "automatic checks are off";
  return ms % 60_000 === 0 ? `Forge checks every ${ms / 60_000} min` : `Forge checks every ${Math.round(ms / 1000)} s`;
}

function Updates({ settings, onSaved }: { settings: ForgeSettings; onSaved: (s: ForgeSettings) => void }) {
  const [status, setStatus] = useState<ForgeUpdateStatus | null>(null);
  const [minutes, setMinutes] = useState(String(settings.selfUpdateMinutes));
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { message, run, fail } = useMessage();
  useEffect(() => {
    void api.forgeUpdate().then(setStatus, (e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);
  const checkNow = () => {
    setChecking(true);
    setError(null);
    void api
      .checkForgeUpdate()
      .then(setStatus, (e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setChecking(false));
  };
  const last = status?.lastCheck ?? null;
  const overridden = status !== null && status.intervalMs !== settings.selfUpdateMinutes * 60_000;
  return (
    <section className="card panel settings-section" aria-label="Forge updates">
      <h2>Forge updates</h2>
      <p className="muted small">
        Forge updates itself from its repository: when its clone is on main with no local changes and origin/main has new commits, it fast-forwards,
        installs, rebuilds the panel and restarts. Running steps keep going in tmux. On another branch it does not update.
      </p>
      {error ? <p role="alert" className="small" style={{ color: "var(--st-failed-fg)" }}>{error}</p> : null}
      {status ? (
        <dl className="settings-list">
          <dt>Running version</dt>
          <dd>
            {status.version ? (
              <>
                <span className="mono">{status.version.commit.slice(0, 7)}</span> {status.version.subject}{" "}
                <span className="muted">· {new Date(status.version.date).toLocaleString()}</span>
              </>
            ) : (
              <span className="muted">Unknown: not a git clone</span>
            )}
          </dd>
          {status.restartNeeded && status.head ? (
            <>
              <dt>Restart needed</dt>
              <dd data-testid="restart-needed">
                The code on disk is not the running version. Restart Forge to run <span className="mono">{status.head.slice(0, 7)}</span>.
              </dd>
            </>
          ) : null}
          <dt>Last check</dt>
          <dd>
            {last ? (
              <>
                <div data-testid="update-outcome" className={`update-outcome update-${last.outcome}`}>
                  {OUTCOME_TEXT[last.outcome]} <span className="muted">· {new Date(last.at).toLocaleString()}</span>
                </div>
                <pre className="update-detail mono small">{last.detail}</pre>
              </>
            ) : (
              <span className="muted">Not checked yet.</span>
            )}
          </dd>
        </dl>
      ) : null}
      <form
        className="settings-grid"
        onSubmit={(e) => {
          e.preventDefault();
          if (!/^\d+$/.test(minutes.trim())) {
            fail("Enter a whole number of minutes (0 turns automatic checks off).");
            return;
          }
          const value = Number(minutes.trim());
          // The status is fetched again with the save, so the override note compares the new interval with the new setting.
          const saved = api.updateSettings({ selfUpdateMinutes: value }).then(async (next) => ({ next, fresh: await api.forgeUpdate().catch(() => null) }));
          run(
            saved,
            ({ next, fresh }) => {
              setStatus(fresh);
              if (!fresh) setError("Could not reload the update status.");
              onSaved(next);
            },
            value === 0 ? "Saved. Automatic checks are off." : `Saved. Forge checks every ${value} min.`,
          );
        }}
      >
        <label htmlFor="self-update-minutes">Check every (minutes)</label>
        <input id="self-update-minutes" className="field" type="number" min={0} max={1440} value={minutes} onChange={(e) => setMinutes(e.target.value)} />
        <span />
        <div className="actions">
          <button type="submit" className="btn primary">Save</button>
          <button type="button" className="btn" disabled={checking} onClick={checkNow}>
            Check now
          </button>
        </div>
      </form>
      {overridden ? <p className="muted small">FORGE_SELF_UPDATE_MS overrides this setting: {intervalText(status.intervalMs)}.</p> : null}
      <p className="muted small">0 turns automatic checks off; "Check now" still works.</p>
      <Message message={message} />
    </section>
  );
}

function ProjectSection({ project }: { project: Project }) {
  const [settings, setSettings] = useState<ProjectSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void api.projectSettings(project.id).then(setSettings, (e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [project.id]);
  return (
    <section className="card panel settings-section" aria-label="Project settings">
      <h2>Project · {project.name}</h2>
      {error ? <p role="alert">{error}</p> : null}
      {settings ? (
        <>
          <p className="muted small">These come from <span className="mono path">{settings.file}</span>, the project's source of truth. Edit them there and commit.</p>
          {/* Literal values in mono; defaults that come from Forge in plain muted text. */}
          <dl className="settings-list">
            <dt>Permission mode</dt>
            <dd className="mono">{settings.permissionMode}</dd>
            <dt>Max sessions for this project</dt>
            <dd>{settings.maxConcurrency !== null ? <span className="mono">{settings.maxConcurrency}</span> : <span className="muted">Forge's limit</span>}</dd>
            <dt>Extra review authors</dt>
            <dd>{settings.allowedAuthors.length ? <span className="mono">{settings.allowedAuthors.join(", ")}</span> : <span className="muted">None: write collaborators only</span>}</dd>
            <dt>PR poll interval</dt>
            <dd>{settings.pollIntervalSeconds ? <span className="mono">{settings.pollIntervalSeconds} s</span> : <span className="muted">Forge's default</span>}</dd>
            <dt>Commands</dt>
            <dd>
              <table className="commands" aria-label="Commands">
                <tbody>
                  {Object.entries(settings.commands).map(([name, command]) => (
                    <tr key={name}>
                      <td className="muted">{name}</td>
                      <td className="mono">{command}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </dd>
          </dl>
        </>
      ) : null}
    </section>
  );
}

export function SettingsPage({ project }: { project: Project | null }) {
  const [settings, setSettings] = useState<ForgeSettings | null>(null);
  useEffect(() => {
    void api.settings().then(setSettings);
  }, []);
  return (
    <>
      <div className="page-header">
        <div>
          <h1>Settings</h1>
          <div className="muted">Forge-wide settings, and the selected project's</div>
        </div>
      </div>
      {settings ? (
        <>
          <Limits settings={settings} onSaved={setSettings} />
          <Authentication settings={settings} onSaved={setSettings} />
          <Apps settings={settings} onSaved={setSettings} />
          <Updates settings={settings} onSaved={setSettings} />
        </>
      ) : (
        <p className="muted">Loading…</p>
      )}
      {project ? <ProjectSection project={project} /> : null}
    </>
  );
}
