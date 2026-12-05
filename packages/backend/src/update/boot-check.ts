import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOKEN_HEADER } from "../auth.js";

export interface BootCheckResult {
  ok: boolean;
  /** The backend's stdout and stderr (the last part), followed by one line saying how the check ended. */
  output: string;
}

/** Boots the backend of the clone at `repo` once and says whether it answered. */
export type BootCheck = (repo: string) => Promise<BootCheckResult>;

/** What the boot check started, so tests can prove it is all gone afterwards. */
export interface BootProcess {
  pid: number;
  home: string;
  port: number;
  socket: string;
}

export interface BootCheckOptions {
  /** How long /health has to answer. */
  timeoutMs?: number;
  /** How long the backend's process group has to exit after SIGTERM before what is left of it gets SIGKILL. */
  graceMs?: number;
  onStart?: (started: BootProcess) => void;
  /** Picks the port of each attempt; defaults to one the OS reports free. Tests hand out a taken one. */
  pickPort?: () => Promise<number>;
}

/** The entry point the systemd unit runs (`node --import tsx packages/backend/src/cli.ts serve`). */
const ENTRY = join("packages", "backend", "src", "cli.ts");
const OUTPUT_LIMIT = 64 * 1024;
const POLL_MS = 250;
/** Tries after the first when the port was taken between picking it and the backend binding it. */
const PORT_RETRIES = 1;

/** Variables systemd sets for a service: the smoke backend must not believe it runs as `forge.service`. */
const SYSTEMD_VARS = ["INVOCATION_ID", "JOURNAL_STREAM", "NOTIFY_SOCKET", "LISTEN_FDS", "LISTEN_PID", "LISTEN_FDNAMES", "WATCHDOG_USEC", "WATCHDOG_PID", "MANAGERPID", "SYSTEMD_EXEC_PID"];

/**
 * The smoke backend's environment: every `FORGE_*` setting of the running Forge is dropped (its home, socket, port,
 * clone override), so the new backend starts on an empty home with no projects, runs or queue and can launch nothing.
 * Engram, Claude Code and gh point nowhere, in case anything tried anyway.
 */
export function bootEnv(base: NodeJS.ProcessEnv, isolated: { home: string; port: number; socket: string }): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (key.startsWith("FORGE_") || SYSTEMD_VARS.includes(key) || key === "TMUX" || key === "TMUX_PANE") continue;
    env[key] = value;
  }
  return {
    ...env,
    FORGE_HOME: isolated.home,
    FORGE_PORT: String(isolated.port),
    FORGE_TMUX_SOCKET: isolated.socket,
    FORGE_SELF_UPDATE_MS: "0",
    // Port 9 (discard): nothing answers, so the user's memory is never read or written.
    FORGE_ENGRAM_URL: "http://127.0.0.1:9",
    FORGE_CLAUDE_BIN: "false",
    FORGE_GH_BIN: "false",
  };
}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port ? done(port) : fail(new Error("No free port"))));
    });
  });
}

/**
 * `/health` answers, and a route behind the token opens with the token only the smoke backend knows and refuses
 * without it: any other process that happens to listen on the port (the free port is released before the backend
 * binds it), even one that answers 200 to everything, cannot pass for it.
 */
async function answers(port: number, token: string): Promise<boolean> {
  const get = async (path: string, headers: Record<string, string> = {}) =>
    (await fetch(`http://127.0.0.1:${port}${path}`, { headers, signal: AbortSignal.timeout(2000) })).status;
  try {
    if ((await get("/health")) !== 200) return false;
    return (await get("/settings", { [TOKEN_HEADER]: token })) === 200 && (await get("/settings")) === 401;
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Kills a throwaway tmux server, if the backend started one, and removes the socket file tmux leaves behind. */
function disposeTmux(socket: string): void {
  spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore", timeout: 10_000 });
  const uid = process.getuid?.() ?? 0;
  rmSync(join(process.env.TMUX_TMPDIR ?? "/tmp", `tmux-${uid}`, socket), { force: true });
}

interface Attempt {
  home: string;
  port: number;
  socket: string;
  token: string;
  timeoutMs: number;
  graceMs: number;
  onStart: BootCheckOptions["onStart"];
  append: (text: string) => void;
}

/** One boot on one port. `portTaken` is set when the backend exited because something else held the port. */
async function bootOnce(repo: string, a: Attempt): Promise<{ ok: boolean; verdict: string; portTaken: boolean }> {
  let own = "";
  const collect = (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    own = (own + text).slice(-OUTPUT_LIMIT);
    a.append(text);
  };
  // Its own process group, so stopping it also stops anything it started.
  const child = spawn(process.execPath, ["--import", "tsx", ENTRY, "serve"], {
    cwd: repo,
    env: bootEnv(process.env, { home: a.home, port: a.port, socket: a.socket }),
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  // An object, not a `let`: it changes in the callbacks, which narrowing cannot see.
  const ended: { how: string | null } = { how: null };
  child.once("exit", (code, signal) => {
    ended.how = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
  });
  child.once("error", (error) => {
    ended.how = error.message;
  });
  const pgid = child.pid;
  if (pgid !== undefined) a.onStart?.({ pid: pgid, home: a.home, port: a.port, socket: a.socket });

  let verdict: string;
  let ok = false;
  const deadline = Date.now() + a.timeoutMs;
  for (;;) {
    if (ended.how !== null) {
      verdict = `boot check: exited with ${ended.how} before /health answered`;
      break;
    }
    if (await answers(a.port, a.token)) {
      ok = true;
      verdict = "boot check: /health answered";
      break;
    }
    if (Date.now() >= deadline) {
      verdict = `boot check: /health did not answer within ${Math.round(a.timeoutMs / 1000)} s`;
      break;
    }
    await sleep(POLL_MS);
  }

  // The whole process group, whatever the leader did: a child that ignores SIGTERM outlives a leader that exits on it
  // or crashed before /health answered.
  const groupAlive = () => {
    if (pgid === undefined) return false;
    try {
      process.kill(-pgid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  };
  const signalGroup = (signal: NodeJS.Signals) => {
    if (pgid === undefined) return;
    try {
      process.kill(-pgid, signal);
    } catch {
      // Already gone.
    }
  };
  const gone = async (ms: number) => {
    const until = Date.now() + ms;
    while (groupAlive() && Date.now() < until) await sleep(50);
  };
  if (groupAlive()) {
    signalGroup("SIGTERM");
    await gone(a.graceMs);
  }
  if (groupAlive()) {
    signalGroup("SIGKILL");
    await gone(a.graceMs);
  }
  return { ok, verdict, portTaken: !ok && ended.how !== null && own.includes("EADDRINUSE") };
}

/**
 * Boots the updated backend once, as the service would run it, on a fresh empty home, a free port and a throwaway
 * tmux socket, and waits until `/health` answers and the backend proves it is this one (a route behind the token the
 * check wrote into the home). A backend that exits because the port was taken in the meantime gets one more try on
 * another port. Then it stops the backend's whole process group (SIGTERM, then SIGKILL while any member lives), kills
 * the throwaway tmux server and removes the home. It proves that the code imports and the server starts; on an empty
 * database it says nothing about migrations on existing data.
 */
export async function bootCheck(repo: string, opts: BootCheckOptions = {}): Promise<BootCheckResult> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const graceMs = opts.graceMs ?? 5000;
  const home = mkdtempSync(join(tmpdir(), "forge-boot-check-"));
  const socket = `forge-boot-check-${randomBytes(4).toString("hex")}`;
  let output = "";
  const append = (text: string) => {
    output = (output + text).slice(-OUTPUT_LIMIT);
  };
  try {
    // The backend loads an existing token from its home: written here, it is a secret only the check and it share.
    const token = randomBytes(32).toString("hex");
    writeFileSync(join(home, "token"), `${token}\n`, { mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      const port = await (opts.pickPort ?? freePort)();
      const run = await bootOnce(repo, { home, port, socket, token, timeoutMs, graceMs, onStart: opts.onStart, append });
      if (run.portTaken && attempt < PORT_RETRIES) {
        append(`\nboot check: port ${port} was taken before the backend bound it (EADDRINUSE); retrying on another port\n`);
        continue;
      }
      return { ok: run.ok, output: `${output.trimEnd()}\n${run.verdict}`.trim() };
    }
  } catch (error) {
    return { ok: false, output: `${output.trimEnd()}\nboot check: ${error instanceof Error ? error.message : String(error)}`.trim() };
  } finally {
    disposeTmux(socket);
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
