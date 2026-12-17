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
  maxChars?: number;
}

const INTERRUPTED = "[interrupted]";
/** Stops each command that is running now. */
const running = new Set<() => void>();

/** Kills every running command, so none outlives the backend. */
export function stopShells(): void {
  for (const stop of [...running]) stop();
}

/** Runs a shell command in `cwd`; never throws. Output is trimmed to the last `maxChars`. */
export function runShell(command: string, cwd: string, timeoutMs: number, { env, signal, maxChars = 4000 }: ShellOptions = {}): Promise<ShellResult> {
  if (signal?.aborted) return Promise.resolve({ ok: false, output: INTERRUPTED });
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", command], { cwd, stdio: ["ignore", "pipe", "pipe"], detached: true, env: { ...process.env, ...env } });
    let output = "";
    const append = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-maxChars * 2);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const kill = (why: string) => {
      output += `\n${why}`;
      if (!child.pid) return;
      try {
        // Kill the whole group: make spawns children.
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // It ended meanwhile.
      }
    };
    const interrupt = () => kill(INTERRUPTED);
    const timer = setTimeout(() => kill(`[timed out after ${Math.round(timeoutMs / 1000)}s]`), timeoutMs);
    const end = (result: ShellResult) => {
      clearTimeout(timer);
      running.delete(interrupt);
      signal?.removeEventListener("abort", interrupt);
      resolve(result);
    };
    running.add(interrupt);
    signal?.addEventListener("abort", interrupt, { once: true });
    child.on("error", (error) => end({ ok: false, output: error.message }));
    child.on("close", (code) => end({ ok: code === 0, output: output.slice(-maxChars).trim() || `(exit code ${String(code)})` }));
  });
}
