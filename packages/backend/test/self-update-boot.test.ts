import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bootCheck, bootEnv, type BootProcess } from "../src/update/boot-check.js";
import { REPO_ROOT, removeScratch, scratch } from "./helpers.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** A Forge clone whose backend entry point is `source`, with this repository's dependencies so `--import tsx` resolves. */
function brokenClone(source: string): string {
  const root = scratch("forge-boot-broken-");
  cleanups.push(() => removeScratch(root));
  mkdirSync(join(root, "packages", "backend", "src"), { recursive: true });
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  writeFileSync(join(root, "packages", "backend", "src", "cli.ts"), source);
  return root;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** Listens on a free port for the rest of the test, so the boot check can be handed a port that is already taken. */
async function occupied(server: Server): Promise<number> {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  cleanups.push(() => server.close());
  const address = server.address();
  return typeof address === "object" && address ? address.port : 0;
}

/** A port nothing listens on right now. */
async function freePortNow(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  await new Promise((done) => server.close(done));
  return typeof address === "object" && address ? address.port : 0;
}

/** A child in the backend's process group that ignores SIGTERM and prints its pid; `leader` is what the backend does next. */
const ignoringChild = (leader: string) =>
  [
    `import { spawn } from "node:child_process";`,
    `const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => undefined); setInterval(() => undefined, 1000);"], { stdio: "ignore" });`,
    `console.log("child pid " + child.pid);`,
    leader,
    ``,
  ].join("\n");
const childPid = (output: string) => Number(/child pid (\d+)/.exec(output)?.[1] ?? 0);

const tmuxServerUp = (socket: string) => spawnSync("tmux", ["-L", socket, "ls"], { stdio: "ignore" }).status === 0;

/** Nothing the boot check started survives it: the backend, its tmux server or its temporary home. */
function expectNothingLeft(started: BootProcess | undefined) {
  expect(started).toBeDefined();
  if (!started) return;
  expect(alive(started.pid)).toBe(false);
  expect(tmuxServerUp(started.socket)).toBe(false);
  expect(existsSync(started.home)).toBe(false);
}

describe("self-update boot check", () => {
  it("boots this repository's backend on an empty home and gets an answer from /health", async () => {
    let started: BootProcess | undefined;
    const result = await bootCheck(REPO_ROOT, { onStart: (p) => (started = p) });
    expect(result.output).toContain("Forge backend listening");
    expect(result.ok).toBe(true);
    // Isolated: a fresh home and a throwaway tmux socket, never the real `.forge` or the `forge` socket.
    expect(started?.home).not.toBe(join(REPO_ROOT, ".forge"));
    expect(started?.home.startsWith(REPO_ROOT)).toBe(false);
    expect(started?.socket).not.toBe("forge");
    expectNothingLeft(started);
  }, 90_000);

  it("fails on a runtime import error, with the error in its output", async () => {
    const repo = brokenClone(`import "./missing.js";\n`);
    let started: BootProcess | undefined;
    const startedAt = Date.now();
    const result = await bootCheck(repo, { timeoutMs: 20_000, onStart: (p) => (started = p) });
    expect(result.ok).toBe(false);
    expect(result.output).toMatch(/missing/);
    expect(result.output).toMatch(/exited with code \d+ before \/health answered/);
    expect(Date.now() - startedAt).toBeLessThan(20_000);
    expectNothingLeft(started);
  }, 60_000);

  it("fails within its timeout when the backend never answers, and kills it with its tmux server", async () => {
    // Starts a tmux server on the throwaway socket, ignores SIGTERM and never listens.
    const repo = brokenClone(
      [
        `import { execFileSync } from "node:child_process";`,
        `execFileSync("tmux", ["-L", process.env.FORGE_TMUX_SOCKET ?? "missing", "new-session", "-d", "-s", "hang", "sleep 600"]);`,
        `process.on("SIGTERM", () => console.log("ignoring SIGTERM"));`,
        `console.log("hanging without listening");`,
        `setInterval(() => undefined, 1000);`,
        ``,
      ].join("\n"),
    );
    let started: BootProcess | undefined;
    const startedAt = Date.now();
    const result = await bootCheck(repo, { timeoutMs: 4000, graceMs: 500, onStart: (p) => (started = p) });
    const elapsed = Date.now() - startedAt;
    expect(result.ok).toBe(false);
    expect(result.output).toContain("hanging without listening");
    expect(result.output).toContain("/health did not answer within 4 s");
    expect(elapsed).toBeGreaterThanOrEqual(4000);
    expect(elapsed).toBeLessThan(15_000);
    expectNothingLeft(started);
  }, 60_000);

  it("kills a child that ignores SIGTERM when the backend itself exits on SIGTERM", async () => {
    const repo = brokenClone(ignoringChild(`setInterval(() => undefined, 1000);`));
    let started: BootProcess | undefined;
    const result = await bootCheck(repo, { timeoutMs: 3000, graceMs: 500, onStart: (p) => (started = p) });
    expect(result.ok).toBe(false);
    const pid = childPid(result.output);
    expect(pid).toBeGreaterThan(0);
    expect(alive(pid)).toBe(false);
    expectNothingLeft(started);
  }, 60_000);

  it("kills a child that ignores SIGTERM when the backend crashes before /health answers", async () => {
    const repo = brokenClone(ignoringChild(`setTimeout(() => process.exit(3), 300);`));
    let started: BootProcess | undefined;
    const result = await bootCheck(repo, { timeoutMs: 20_000, graceMs: 500, onStart: (p) => (started = p) });
    expect(result.ok).toBe(false);
    expect(result.output).toMatch(/exited with code 3 before \/health answered/);
    const pid = childPid(result.output);
    expect(pid).toBeGreaterThan(0);
    expect(alive(pid)).toBe(false);
    expectNothingLeft(started);
  }, 60_000);

  it("does not trust a /health answer from a listener that is not the smoke backend", async () => {
    // Another server already answers /health on the port; the backend under test never listens.
    const impostor = await occupied(createHttpServer((_req, res) => res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}')));
    const repo = brokenClone(`console.log("hanging without listening");\nsetInterval(() => undefined, 1000);\n`);
    let started: BootProcess | undefined;
    const result = await bootCheck(repo, { timeoutMs: 3000, graceMs: 500, pickPort: () => Promise.resolve(impostor), onStart: (p) => (started = p) });
    expect(result.ok).toBe(false);
    expect(result.output).toContain("/health did not answer within 3 s");
    expectNothingLeft(started);
  }, 60_000);

  it("retries once on another port when the free port was taken before the backend bound it", async () => {
    const taken = await occupied(createServer());
    const ports = [taken];
    let started: BootProcess | undefined;
    const result = await bootCheck(REPO_ROOT, {
      pickPort: async () => ports.shift() ?? (await freePortNow()),
      onStart: (p) => (started = p),
    });
    expect(result.output).toContain("EADDRINUSE");
    expect(result.output).toContain(`port ${taken} was taken`);
    expect(result.ok).toBe(true);
    expect(started?.port).not.toBe(taken);
    expectNothingLeft(started);
  }, 120_000);

  it("gives the smoke backend its own home, port and socket, no automatic updates and nothing from systemd or the real Forge", () => {
    const env = bootEnv(
      {
        PATH: "/usr/bin",
        HOME: "/home/someone",
        INVOCATION_ID: "abc",
        JOURNAL_STREAM: "8:1",
        NOTIFY_SOCKET: "/run/notify",
        FORGE_HOME: "/home/someone/forge/.forge",
        FORGE_TMUX_SOCKET: "forge",
        FORGE_ENGRAM_URL: "http://127.0.0.1:7437",
        FORGE_SELF_UPDATE_REPO: "/home/someone/forge",
        FORGE_PLUGIN_DIR: "/somewhere",
      },
      { home: "/tmp/forge-boot-x", port: 41234, socket: "forge-boot-x" },
    );
    expect(env).toMatchObject({
      PATH: "/usr/bin",
      HOME: "/home/someone",
      FORGE_HOME: "/tmp/forge-boot-x",
      FORGE_PORT: "41234",
      FORGE_TMUX_SOCKET: "forge-boot-x",
      FORGE_SELF_UPDATE_MS: "0",
    });
    for (const key of ["INVOCATION_ID", "JOURNAL_STREAM", "NOTIFY_SOCKET", "FORGE_SELF_UPDATE_REPO", "FORGE_PLUGIN_DIR"]) expect(env).not.toHaveProperty(key);
    expect(env.FORGE_ENGRAM_URL).not.toBe("http://127.0.0.1:7437");
  });
});
