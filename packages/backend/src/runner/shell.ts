import { spawn } from "node:child_process";

export interface ShellResult {
  ok: boolean;
  /** Tail of combined stdout and stderr. */
  output: string;
}

export interface ShellOptions {
  /** Added to the backend's environment. */
  env?: Record<string, string>;
  /** Kills the command when it aborts: nobody is waiting for the result any more. */
  signal?: AbortSignal | undefined;
  /** How long a stopped command gets to close what it started before it is killed. */
  graceMs?: number;
  maxChars?: number;
}

const INTERRUPTED = "[interrupted]";
/** Stops each command that is running now. */
const running = new Set<() => void>();

/** Stops every running command, so none outlives the backend. */
export function stopShells(): void {
  for (const stop of [...running]) stop();
}

/**
 * Runs a shell command in `cwd`; never throws. Output is trimmed to the last `maxChars`.
 *
 * A command that times out or that nobody waits for gets SIGINT, as with Ctrl+C, and SIGKILL after `graceMs`. Playwright
 * runs the app's server in another process group: killed outright, it would leave that server holding its port.
 */
export function runShell(command: string, cwd: string, timeoutMs: number, { env, signal, graceMs = 5_000, maxChars = 4000 }: ShellOptions = {}): Promise<ShellResult> {
  if (signal?.aborted) return Promise.resolve({ ok: false, output: INTERRUPTED });
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", command], { cwd, stdio: ["ignore", "pipe", "pipe"], detached: true, env: { ...process.env, ...env } });
    let output = "";
    const append = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-maxChars * 2);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    /** Signals the whole group: make spawns children. */
    const send = (name: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, name);
      } catch {
        // It ended meanwhile.
      }
    };
    let stopped: string | undefined;
    let grace: NodeJS.Timeout | undefined;
    const stop = (why: string) => {
      if (stopped) return;
      stopped = why;
      send("SIGINT");
      grace = setTimeout(() => {
        send("SIGKILL");
        // A process it left in another group may hold the output open, and "close" would never come.
        child.stdout.destroy();
        child.stderr.destroy();
      }, graceMs);
    };
    const interrupt = () => stop(INTERRUPTED);
    const timer = setTimeout(() => stop(`[timed out after ${Math.round(timeoutMs / 1000)}s]`), timeoutMs);
    const end = (result: ShellResult) => {
      clearTimeout(timer);
      clearTimeout(grace);
      // Whatever of the group outlived the command it belonged to.
      if (stopped) send("SIGKILL");
      running.delete(interrupt);
      signal?.removeEventListener("abort", interrupt);
      resolve(result);
    };
    running.add(interrupt);
    signal?.addEventListener("abort", interrupt, { once: true });
    child.on("error", (error) => end({ ok: false, output: error.message }));
    // A stopped command may still exit 0, and says nothing about the work.
    child.on("close", (code) => end({ ok: code === 0 && !stopped, output: [output.slice(-maxChars).trim(), stopped].filter(Boolean).join("\n") || `(exit code ${String(code)})` }));
  });
}
