import { execFile, spawn } from "node:child_process";

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Every command the self-update runs goes through here, so tests can fake pnpm and systemctl. */
export interface CommandRunner {
  /** Runs a program directly (no shell). A non-zero exit, a timeout or a missing program is a result, not a throw. */
  run(cmd: string, args: string[], opts: { cwd: string; timeoutMs: number }): Promise<CommandResult>;
  /** Starts a program that must outlive this process (the service restart). */
  spawnDetached(cmd: string, args: string[]): void;
}

export const systemRunner: CommandRunner = {
  run(cmd, args, opts) {
    return new Promise((done) => {
      execFile(
        cmd,
        args,
        // Never wait on a credential prompt: a fetch that needs one fails instead.
        { cwd: opts.cwd, timeout: opts.timeoutMs, maxBuffer: 32 * 1024 * 1024, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
        (error, stdout, stderr) => {
          if (!error) return done({ code: 0, stdout, stderr });
          const code = typeof error.code === "number" ? error.code : 1;
          done({ code: code === 0 ? 1 : code, stdout, stderr: stderr || error.message });
        },
      );
    });
  },
  spawnDetached(cmd, args) {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.once("error", () => undefined);
    child.unref();
  },
};
