import { describe, expect, it } from "vitest";
import { runShell, stopShells } from "./shell.js";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** Prints the pid of a child of the shell, which must die with it. */
const SLEEP = "sleep 30 & echo $!; wait";
const gone = async (output: string) => {
  const pid = Number(/^\d+/.exec(output)?.[0]);
  expect(pid).toBeGreaterThan(0);
  for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 25));
  return !alive(pid);
};

describe("runShell", () => {
  it("passes extra environment", async () => {
    expect(await runShell('echo "$EVIDENCE_DIR:$HOME"', "/", 5_000, { env: { EVIDENCE_DIR: "/tmp/x" } })).toEqual({ ok: true, output: `/tmp/x:${process.env.HOME ?? ""}` });
  });

  it("kills the command and its children when the caller goes away", async () => {
    const caller = new AbortController();
    setTimeout(() => caller.abort(), 200);
    const result = await runShell(SLEEP, "/", 20_000, { signal: caller.signal, graceMs: 200 });
    expect(result.ok).toBe(false);
    expect(result.output).toContain("[interrupted]");
    expect(await gone(result.output)).toBe(true);
    expect(await runShell("echo ran", "/", 5_000, { signal: caller.signal })).toEqual({ ok: false, output: "[interrupted]" });
  });

  it("lets the command close what it started in another process group, as Playwright does with the app's server", async () => {
    const script = `const server = require("node:child_process").spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
      console.log(server.pid);
      process.on("SIGINT", () => { process.kill(-server.pid, "SIGKILL"); process.exit(0); });
      setInterval(() => {}, 1000);`;
    const result = await runShell(`node -e '${script}'`, "/", 1_000);
    // It stopped cleanly, but it did not finish its work.
    expect(result.ok).toBe(false);
    expect(result.output).toContain("[timed out after 1s]");
    expect(await gone(result.output)).toBe(true);
  });

  it("does not wait for a process that keeps the output open after the command is stopped", async () => {
    const script = `const left = require("node:child_process").spawn("sleep", ["4"], { detached: true, stdio: "inherit" });
      left.unref();
      console.log("left", left.pid);`;
    const started = Date.now();
    const result = await runShell(`node -e '${script}'`, "/", 500, { graceMs: 200 });
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(result.ok).toBe(false);
    expect(result.output).toMatch(/^left \d+\n\[timed out after 1s\]$/);
  });

  it("kills every running command when the backend stops", async () => {
    const running = runShell(SLEEP, "/", 20_000, { graceMs: 200 });
    await new Promise((r) => setTimeout(r, 200));
    stopShells();
    const result = await running;
    expect(result.ok).toBe(false);
    expect(await gone(result.output)).toBe(true);
  });
});
