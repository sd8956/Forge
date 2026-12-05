import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
  /** How long the backend has to exit after SIGTERM before it gets SIGKILL. */
  graceMs?: number;
  onStart?: (started: BootProcess) => void;
}

/** The entry point the systemd unit runs (`node --import tsx packages/backend/src/cli.ts serve`). */
const ENTRY = join("packages", "backend", "src", "cli.ts");
const OUTPUT_LIMIT = 64 * 1024;
const POLL_MS = 250;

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

async function healthy(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
    return response.status === 200;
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

/**
 * Boots the updated backend once, as the service would run it, on a fresh empty home, a free port and a throwaway
 * tmux socket, and waits for `/health`. Then it stops the backend (SIGTERM, then SIGKILL to its process group), kills
 * the throwaway tmux server and removes the home. It proves that the code imports and the server starts; on an empty
 * database it says nothing about migrations on existing data.
 */
export async function bootCheck(repo: string, opts: BootCheckOptions = {}): Promise<BootCheckResult> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const graceMs = opts.graceMs ?? 5000;
  const home = mkdtempSync(join(tmpdir(), "forge-boot-check-"));
  const socket = `forge-boot-check-${randomBytes(4).toString("hex")}`;
  let output = "";
  const append = (chunk: Buffer) => {
    output = (output + chunk.toString("utf8")).slice(-OUTPUT_LIMIT);
  };
  try {
    const port = await freePort();
    // Its own process group, so stopping it also stops anything it started.
    const child = spawn(process.execPath, ["--import", "tsx", ENTRY, "serve"], {
      cwd: repo,
      env: bootEnv(process.env, { home, port, socket }),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    // An object, not a `let`: it changes in the callbacks, which narrowing cannot see.
    const ended: { how: string | null } = { how: null };
    const exited = new Promise<void>((done) => {
      child.once("exit", (code, signal) => {
        ended.how = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
        done();
      });
      child.once("error", (error) => {
        ended.how = error.message;
        done();
      });
    });
    if (child.pid !== undefined) opts.onStart?.({ pid: child.pid, home, port, socket });

    let verdict: string;
    let ok = false;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (ended.how !== null) {
        verdict = `boot check: exited with ${ended.how} before /health answered`;
        break;
      }
      if (await healthy(port)) {
        ok = true;
        verdict = "boot check: /health answered";
        break;
      }
      if (Date.now() >= deadline) {
        verdict = `boot check: /health did not answer within ${Math.round(timeoutMs / 1000)} s`;
        break;
      }
      await sleep(POLL_MS);
    }

    const kill = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // Already gone.
      }
    };
    if (ended.how === null) {
      kill("SIGTERM");
      await Promise.race([exited, sleep(graceMs)]);
    }
    if (ended.how === null) {
      kill("SIGKILL");
      await Promise.race([exited, sleep(graceMs)]);
    }
    return { ok, output: `${output.trimEnd()}\n${verdict}`.trim() };
  } catch (error) {
    return { ok: false, output: `${output.trimEnd()}\nboot check: ${error instanceof Error ? error.message : String(error)}`.trim() };
  } finally {
    disposeTmux(socket);
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
