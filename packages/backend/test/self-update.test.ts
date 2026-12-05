import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { startBackend } from "../src/app.js";
import { registerUpdateRoutes } from "../src/http/update-routes.js";
import { Tmux } from "../src/runner/tmux.js";
import { systemRunner, type CommandRunner } from "../src/update/runner.js";
import { forgeRepoRoot, SelfUpdateService, selfUpdateIntervalMs, type UpdateStatus } from "../src/update/self-update-service.js";
import { Api, disposeTmux, REPO_ROOT, removeScratch, scratch, StubMemory, testConfig, waitFor } from "./helpers.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const ID = ["-c", "user.name=forge-test", "-c", "user.email=forge-test@example.invalid"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...ID, ...args], { encoding: "utf8", stdio: "pipe" }).trim();

/**
 * A Forge installation cloned from a local bare `origin`, plus a second clone that pushes new commits to it:
 * real git, no network.
 */
function makeRepos() {
  const root = scratch("forge-self-update-");
  cleanups.push(() => removeScratch(root));
  const origin = join(root, "origin.git");
  const upstream = join(root, "upstream");
  const forge = join(root, "forge");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, upstream], { stdio: "pipe" });
  git(upstream, "checkout", "-q", "-b", "main");
  writeFileSync(join(upstream, "README.md"), "Forge\n");
  git(upstream, "add", ".");
  git(upstream, "commit", "-qm", "init");
  git(upstream, "push", "-q", "origin", "main");
  execFileSync("git", ["clone", "-q", origin, forge], { stdio: "pipe" });
  const push = (n: number) => {
    for (let i = 1; i <= n; i++) {
      writeFileSync(join(upstream, `change-${Date.now()}-${i}.txt`), `${i}\n`);
      git(upstream, "add", ".");
      git(upstream, "commit", "-qm", `upstream change ${i}`);
    }
    git(upstream, "push", "-q", "origin", "main");
    return git(upstream, "rev-parse", "HEAD");
  };
  return { root, origin, upstream, forge, push, head: () => git(forge, "rev-parse", "HEAD") };
}

/** Real git; pnpm and systemctl are recorded and answer as told. */
function fakeRunner(opts: { fail?: Record<string, { code: number; output: string }> } = {}) {
  const commands: string[] = [];
  const detached: string[] = [];
  const runner: CommandRunner = {
    async run(cmd, args, options) {
      const line = [cmd, ...args].join(" ");
      commands.push(line);
      if (cmd === "git") return systemRunner.run(cmd, args, options);
      const failure = opts.fail?.[line];
      return failure ? { code: failure.code, stdout: failure.output, stderr: "" } : { code: 0, stdout: "ok", stderr: "" };
    },
    spawnDetached(cmd, args) {
      detached.push([cmd, ...args].join(" "));
    },
  };
  return { runner, commands, detached, gitCommands: () => commands.filter((c) => c.startsWith("git ")) };
}

/** Stands in for booting the updated backend; the real boot check has its own test (self-update-boot.test.ts). */
function fakeBoot(result: { ok: boolean; output: string } = { ok: true, output: "Forge backend listening" }, commands?: string[]) {
  const calls: string[] = [];
  const bootCheck = (repo: string) => {
    calls.push(repo);
    commands?.push("boot check");
    return Promise.resolve(result);
  };
  return { bootCheck, calls };
}

function service(repo: string, runner: CommandRunner, opts: Partial<ConstructorParameters<typeof SelfUpdateService>[0]> = {}) {
  const updates = new SelfUpdateService({ repo, runner, intervalMs: () => 0, systemd: false, restartDelayMs: 0, bootCheck: fakeBoot().bootCheck, ...opts });
  cleanups.push(() => updates.stop());
  return updates;
}

/** No pull with merges, rebase, hard reset, stash or force, ever. */
function expectSafeGit(commands: string[]) {
  for (const c of commands) expect(c).not.toMatch(/\bpull\b|\brebase\b|--hard|\bstash\b|--force|\s-f\b/);
}

describe("self-update", () => {
  it("fast-forwards main when it is behind origin/main, installs, builds the panel and restarts the systemd service", async () => {
    const repos = makeRepos();
    const before = repos.head();
    const after = repos.push(2);
    const fake = fakeRunner();
    const boot = fakeBoot(undefined, fake.commands);
    const updates = service(repos.forge, fake.runner, { systemd: true, bootCheck: boot.bootCheck });

    const result = await updates.check();

    expect(repos.head()).toBe(after);
    expect(result).toMatchObject({ outcome: "updated", from: before, to: after });
    expect(result.detail).toContain("2 commits");
    // The updated backend is booted once, from the clone, after the install and the build and before the restart.
    expect(fake.commands.filter((c) => !c.startsWith("git "))).toEqual(["pnpm install --frozen-lockfile", "pnpm build:web", "boot check"]);
    expect(boot.calls).toEqual([repos.forge]);
    expect(fake.gitCommands()).toContain("git merge --ff-only origin/main");
    expectSafeGit(fake.commands);
    await waitFor(() => (fake.detached.length ? true : undefined), "the restart");
    expect(fake.detached).toEqual(["systemctl --user --no-block restart forge.service"]);
    expect((await updates.status()).lastCheck).toMatchObject({ outcome: "updated", from: before, to: after });
  });

  it("records that a restart is needed when Forge does not run under systemd", async () => {
    const repos = makeRepos();
    const after = repos.push(1);
    const fake = fakeRunner();
    const result = await service(repos.forge, fake.runner, { systemd: false }).check();
    expect(result).toMatchObject({ outcome: "restart_needed", to: after });
    expect(result.detail).toContain("1 commit");
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.detached).toEqual([]);
  });

  it("rolls main back to the old commit when the install fails, and does not restart", async () => {
    const repos = makeRepos();
    const before = repos.head();
    repos.push(1);
    const fake = fakeRunner({ fail: { "pnpm install --frozen-lockfile": { code: 1, output: "line 1\nERR_PNPM_OUTDATED_LOCKFILE  Cannot install with frozen-lockfile" } } });
    const result = await service(repos.forge, fake.runner, { systemd: true }).check();

    expect(repos.head()).toBe(before);
    expect(git(repos.forge, "status", "--porcelain")).toBe("");
    expect(result).toMatchObject({ outcome: "update_failed", from: before });
    expect(result.detail).toContain("pnpm install --frozen-lockfile");
    expect(result.detail).toContain("ERR_PNPM_OUTDATED_LOCKFILE");
    expect(fake.gitCommands()).toContain(`git reset --keep ${before}`);
    // The panel build never ran against the new commit; restoring the old dependencies was tried after the rollback.
    expect(fake.commands).not.toContain("pnpm build:web");
    expect(fake.commands.lastIndexOf("pnpm install --frozen-lockfile")).toBeGreaterThan(fake.commands.indexOf(`git reset --keep ${before}`));
    expect(result.detail).toContain(`Rolled back to ${before.slice(0, 7)}`);
    expectSafeGit(fake.commands);
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.detached).toEqual([]);
  });

  it("rolls back when the panel build fails", async () => {
    const repos = makeRepos();
    const before = repos.head();
    repos.push(1);
    const fake = fakeRunner({ fail: { "pnpm build:web": { code: 2, output: "vite: error TS2345" } } });
    const result = await service(repos.forge, fake.runner, { systemd: true }).check();
    expect(repos.head()).toBe(before);
    expect(result).toMatchObject({ outcome: "update_failed" });
    expect(result.detail).toContain("pnpm build:web");
    expect(result.detail).toContain("vite: error TS2345");
    expect(fake.detached).toEqual([]);
  });

  it("rolls back when the updated backend does not start, does not restart, and waits for a new commit", async () => {
    const repos = makeRepos();
    const before = repos.head();
    const broken = repos.push(1);
    const fake = fakeRunner();
    const boot = fakeBoot(
      { ok: false, output: "node:internal/modules/esm/resolve\nError [ERR_MODULE_NOT_FOUND]: Cannot find module './missing.js'\nexited with code 1 before /health answered" },
      fake.commands,
    );
    const updates = service(repos.forge, fake.runner, { systemd: true, bootCheck: boot.bootCheck });

    const result = await updates.check("automatic");

    expect(repos.head()).toBe(before);
    expect(git(repos.forge, "status", "--porcelain")).toBe("");
    expect(result).toMatchObject({ outcome: "update_failed", from: before, to: broken });
    expect(result.detail).toContain("did not start");
    expect(result.detail).toContain("ERR_MODULE_NOT_FOUND");
    expect(result.detail).toContain(`Rolled back to ${before.slice(0, 7)}`);
    // Rolled back like a failed build: reset to the old commit, then the old dependencies and panel are restored.
    const reset = fake.commands.indexOf(`git reset --keep ${before}`);
    expect(reset).toBeGreaterThan(fake.commands.indexOf("boot check"));
    expect(fake.commands.slice(reset + 1).filter((c) => !c.startsWith("git "))).toEqual(["pnpm install --frozen-lockfile", "pnpm build:web"]);
    expectSafeGit(fake.commands);
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.detached).toEqual([]);

    // A failed boot is a failed update: automatic checks do not retry the same origin/main commit.
    const runs = fake.commands.length;
    expect(await updates.check("automatic")).toMatchObject({ outcome: "waiting_for_fix", to: broken });
    expect(fake.commands.slice(runs).some((c) => c.startsWith("git merge") || c.startsWith("pnpm") || c === "boot check")).toBe(false);
    expect(boot.calls).toHaveLength(1);
  });

  it("keeps the error headline of a long boot output in update_failed, even when it is not in the last lines", async () => {
    const repos = makeRepos();
    repos.push(1);
    const fake = fakeRunner();
    const stack = Array.from({ length: 30 }, (_, i) => `    at frame${i} (node:internal/modules/esm/resolve:${i})`);
    const output = ["node:internal/modules/esm/resolve:873", "Error [ERR_MODULE_NOT_FOUND]: Cannot find module './missing.js'", ...stack, "boot check: exited with code 1 before /health answered"].join("\n");
    const updates = service(repos.forge, fake.runner, { bootCheck: fakeBoot({ ok: false, output }).bootCheck });

    const result = await updates.check("automatic");

    expect(result).toMatchObject({ outcome: "update_failed" });
    expect(result.detail).toContain("Error [ERR_MODULE_NOT_FOUND]: Cannot find module './missing.js'");
    expect(result.detail).toContain("boot check: exited with code 1 before /health answered");
    expect(result.detail).toContain("frame29");
    expect(result.detail).not.toContain("frame0 ");
    // The headline comes once, before the tail.
    expect(result.detail.split("ERR_MODULE_NOT_FOUND")).toHaveLength(2);
    expect(result.detail.indexOf("ERR_MODULE_NOT_FOUND")).toBeLessThan(result.detail.indexOf("frame29"));
  });

  it("rolls back when the boot check itself throws, never leaving the clone on an unchecked commit", async () => {
    const repos = makeRepos();
    const before = repos.head();
    repos.push(1);
    const fake = fakeRunner();
    const throwing = () => Promise.reject(new Error("EACCES: permission denied, mkdtemp '/tmp/forge-boot-check-'"));
    const updates = service(repos.forge, fake.runner, { systemd: true, bootCheck: throwing });

    const result = await updates.check("automatic");

    expect(repos.head()).toBe(before);
    expect(result).toMatchObject({ outcome: "update_failed" });
    expect(result.detail).toContain("did not start");
    expect(result.detail).toContain("EACCES");
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.detached).toEqual([]);
  });

  it("does not retry a failed update on its own while origin/main still points at it; a manual check or a new commit does", async () => {
    const repos = makeRepos();
    const before = repos.head();
    const broken = repos.push(1);
    let saved: unknown;
    const state = { load: () => saved, save: (value: unknown) => (saved = value) };
    const fail: Record<string, { code: number; output: string }> = { "pnpm build:web": { code: 2, output: "vite: error TS2345" } };
    const fake = fakeRunner({ fail });
    const pnpmRuns = () => fake.commands.filter((c) => c.startsWith("pnpm ")).length;
    const merges = () => fake.commands.filter((c) => c.startsWith("git merge")).length;
    const updates = service(repos.forge, fake.runner, { state });

    expect(await updates.check("automatic")).toMatchObject({ outcome: "update_failed", to: broken });
    const afterFailure = { pnpm: pnpmRuns(), merges: merges() };

    const waiting = await updates.check("automatic");
    expect(waiting).toMatchObject({ outcome: "waiting_for_fix", to: broken });
    expect(waiting.detail).toContain(broken.slice(0, 7));
    expect(waiting.detail).toContain("new commit");
    expect({ pnpm: pnpmRuns(), merges: merges() }).toEqual(afterFailure);
    expect(repos.head()).toBe(before);
    // Still waiting after a restart: the failed commit is kept with the last check.
    const restarted = service(repos.forge, fake.runner, { state });
    expect(await restarted.check("automatic")).toMatchObject({ outcome: "waiting_for_fix" });
    expect({ pnpm: pnpmRuns(), merges: merges() }).toEqual(afterFailure);
    expect((await restarted.status()).lastCheck).toMatchObject({ outcome: "waiting_for_fix" });

    // "Check now" and `forge update check` retry it.
    expect(await restarted.check()).toMatchObject({ outcome: "update_failed", to: broken });
    expect(merges()).toBe(afterFailure.merges + 1);
    expect(pnpmRuns()).toBeGreaterThan(afterFailure.pnpm);

    // A new commit on origin/main is tried by the next automatic check.
    delete fail["pnpm build:web"];
    const fixed = repos.push(1);
    expect(await restarted.check("automatic")).toMatchObject({ outcome: "restart_needed", to: fixed });
    expect(repos.head()).toBe(fixed);
  });

  it("keeps saying a restart is needed after a later up-to-date check, until the process runs the code on disk", async () => {
    const repos = makeRepos();
    const before = repos.head();
    const after = repos.push(1);
    const fake = fakeRunner();
    const updates = service(repos.forge, fake.runner, { systemd: false });
    expect(await updates.check()).toMatchObject({ outcome: "restart_needed", to: after });
    expect(await updates.check("automatic")).toMatchObject({ outcome: "up_to_date" });
    expect(await updates.status()).toMatchObject({ version: { commit: before }, head: after, restartNeeded: true, lastCheck: { outcome: "up_to_date" } });
    // A process started from the new code runs what is on disk.
    expect(await service(repos.forge, fake.runner).status()).toMatchObject({ version: { commit: after }, head: after, restartNeeded: false });
  });

  it("does nothing on a feature branch", async () => {
    const repos = makeRepos();
    git(repos.forge, "checkout", "-q", "-b", "feat/x");
    const before = repos.head();
    const originMain = git(repos.forge, "rev-parse", "origin/main");
    repos.push(1);
    const fake = fakeRunner();
    const result = await service(repos.forge, fake.runner).check();
    expect(result).toMatchObject({ outcome: "not_on_main", detail: expect.stringContaining("feat/x") as string });
    expect(repos.head()).toBe(before);
    expect(git(repos.forge, "rev-parse", "origin/main")).toBe(originMain);
    expect(fake.commands.some((c) => c.startsWith("git fetch") || c.startsWith("pnpm"))).toBe(false);
  });

  it("does nothing with local changes", async () => {
    const repos = makeRepos();
    const before = repos.head();
    repos.push(1);
    writeFileSync(join(repos.forge, "README.md"), "Forge, edited\n");
    const fake = fakeRunner();
    const result = await service(repos.forge, fake.runner).check();
    expect(result).toMatchObject({ outcome: "local_changes", detail: expect.stringContaining("README.md") as string });
    expect(repos.head()).toBe(before);
    expect(readFileSync(join(repos.forge, "README.md"), "utf8")).toBe("Forge, edited\n");
    expect(fake.commands.some((c) => c.startsWith("git fetch") || c.startsWith("pnpm"))).toBe(false);
  });

  it("does nothing when main has its own commits", async () => {
    const repos = makeRepos();
    repos.push(1);
    writeFileSync(join(repos.forge, "local.txt"), "x\n");
    git(repos.forge, "add", ".");
    git(repos.forge, "commit", "-qm", "local");
    const before = repos.head();
    const fake = fakeRunner();
    expect(await service(repos.forge, fake.runner).check()).toMatchObject({ outcome: "diverged" });
    expect(repos.head()).toBe(before);
    expect(fake.commands.some((c) => c.startsWith("pnpm"))).toBe(false);
  });

  it("is up to date when origin/main has nothing new, and reports a fetch failure", async () => {
    const repos = makeRepos();
    const fake = fakeRunner();
    const updates = service(repos.forge, fake.runner);
    expect(await updates.check()).toMatchObject({ outcome: "up_to_date" });
    git(repos.forge, "remote", "set-url", "origin", join(repos.root, "missing.git"));
    const failed = await updates.check();
    expect(failed.outcome).toBe("fetch_failed");
    expect(failed.detail).toMatch(/missing\.git|not a git repository|does not appear/i);
  });

  it("runs concurrent checks once", async () => {
    const repos = makeRepos();
    repos.push(1);
    const fake = fakeRunner();
    const updates = service(repos.forge, fake.runner);
    const [a, b] = await Promise.all([updates.check(), updates.check()]);
    expect(a).toEqual(b);
    expect(fake.commands.filter((c) => c.startsWith("git fetch"))).toHaveLength(1);
    expect(fake.commands.filter((c) => c === "pnpm install --frozen-lockfile")).toHaveLength(1);
  });

  it("shows the running version and keeps the last check across restarts", async () => {
    const repos = makeRepos();
    let saved: unknown;
    const state = { load: () => saved, save: (value: unknown) => (saved = value) };
    const fake = fakeRunner();
    const first = service(repos.forge, fake.runner, { state });
    await first.check();
    const status: UpdateStatus = await service(repos.forge, fake.runner, { state }).status();
    expect(status.version).toMatchObject({ commit: repos.head(), subject: "init" });
    expect(status.version?.date).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(status.lastCheck).toMatchObject({ outcome: "up_to_date" });
    // A stored value that does not parse is ignored, not trusted.
    saved = { outcome: "rm -rf" };
    expect((await service(repos.forge, fake.runner, { state }).status()).lastCheck).toBeNull();
  });

  it("checks on its own every interval, and never when the interval is 0", async () => {
    const repos = makeRepos();
    const fake = fakeRunner();
    const off = service(repos.forge, fake.runner, { intervalMs: () => 0, tickMs: 10 });
    off.start();
    await new Promise((r) => setTimeout(r, 100));
    expect(fake.commands.filter((c) => !c.startsWith("git log"))).toEqual([]);
    expect((await off.status()).lastCheck).toBeNull();
    await off.stop();

    const on = service(repos.forge, fake.runner, { intervalMs: () => 30, tickMs: 10 });
    // Stop the poller before the scratch repository is removed: a check running then raced the removal.
    cleanups.push(() => on.stop());
    on.start();
    await waitFor(async () => (await on.status()).lastCheck ?? undefined, "an automatic check");
    expect((await on.status()).lastCheck).toMatchObject({ outcome: "up_to_date" });
    expect((await on.status()).intervalMs).toBe(30);
  });

  it("takes the interval from the settings, unless FORGE_SELF_UPDATE_MS overrides it", () => {
    expect(selfUpdateIntervalMs(10, {})).toBe(600_000);
    expect(selfUpdateIntervalMs(0, {})).toBe(0);
    expect(selfUpdateIntervalMs(10, { FORGE_SELF_UPDATE_MS: "0" })).toBe(0);
    expect(selfUpdateIntervalMs(10, { FORGE_SELF_UPDATE_MS: "250" })).toBe(250);
    expect(selfUpdateIntervalMs(10, { FORGE_SELF_UPDATE_MS: "" })).toBe(600_000);
    expect(() => selfUpdateIntervalMs(10, { FORGE_SELF_UPDATE_MS: "soon" })).toThrow("FORGE_SELF_UPDATE_MS");
  });

  it.each(["5m", "10abc", "1.5", "-1", " 10", "1e3", "0x10", "99999999999999999999"])("refuses FORGE_SELF_UPDATE_MS=%j instead of reading part of it, and the status shows checks off", async (value) => {
    expect(() => selfUpdateIntervalMs(10, { FORGE_SELF_UPDATE_MS: value })).toThrow(`Invalid FORGE_SELF_UPDATE_MS: ${value}`);
    const repos = makeRepos();
    const updates = service(repos.forge, fakeRunner().runner, { intervalMs: () => selfUpdateIntervalMs(10, { FORGE_SELF_UPDATE_MS: value }) });
    expect((await updates.status()).intervalMs).toBe(0);
  });

  it("checks the clone named by FORGE_SELF_UPDATE_REPO, else the repository Forge runs from", () => {
    expect(forgeRepoRoot({ FORGE_SELF_UPDATE_REPO: "/tmp/forge-clone" })).toBe("/tmp/forge-clone");
    expect(forgeRepoRoot({})).toBe(REPO_ROOT);
  });
});

describe("self-update routes", () => {
  it("shows the status and runs a check now", async () => {
    const repos = makeRepos();
    const fake = fakeRunner();
    const updates = service(repos.forge, fake.runner);
    const app = Fastify();
    registerUpdateRoutes(app, { updates });
    cleanups.push(() => app.close());

    const status = await app.inject({ method: "GET", url: "/forge/update" });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({ version: { commit: repos.head() }, lastCheck: null, checking: false });
    const checked = await app.inject({ method: "POST", url: "/forge/update/check", payload: {} });
    expect(checked.statusCode).toBe(200);
    expect(checked.json()).toMatchObject({ lastCheck: { outcome: "up_to_date" } });
    expect((await app.inject({ method: "POST", url: "/forge/update/check", payload: { force: true } })).statusCode).toBe(400);
  });

  it("need the local token like every route but /health", async () => {
    const root = scratch();
    cleanups.push(() => removeScratch(root));
    const config = testConfig(root);
    const tmux = new Tmux(config.tmuxSocket);
    const backend = await startBackend(config, { memory: new StubMemory() });
    cleanups.push(() => disposeTmux(tmux, config.tmuxSocket));
    cleanups.push(() => backend.close());
    expect((await fetch(`${backend.url}/forge/update`)).status).toBe(401);
    expect((await fetch(`${backend.url}/forge/update/check`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } })).status).toBe(401);
    const res = await new Api(backend.url, backend.token).request("GET", "/forge/update");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ version: { commit: expect.stringMatching(/^[0-9a-f]{40}$/) as string } });
  });
});
