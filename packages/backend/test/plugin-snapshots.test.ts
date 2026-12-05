import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startBackend } from "../src/app.js";
import { forgeFile } from "../src/plugin/forge-plugin.js";
import { currentPluginSnapshot, pluginSnapshotsRoot, SNAPSHOT_KEEP } from "../src/plugin/plugin-snapshots.js";
import { Tmux } from "../src/runner/tmux.js";
import { Api, disposeTmux, fakeEnv, makeProject, PLAN_ONLY_PIPELINE, PLUGIN, removeScratch, scratch, StubMemory, testConfig, waitFor } from "./helpers.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A scratch Forge home and a tiny plugin source with one skill. */
function setup(): { root: string; home: string; source: string } {
  const root = scratch("forge-snapshots-");
  cleanups.push(() => removeScratch(root));
  const source = join(root, "plugin");
  mkdirSync(join(source, "skills", "demo"), { recursive: true });
  writeFileSync(join(source, "skills", "demo", "SKILL.md"), "v1\n");
  return { root, home: join(root, "home"), source };
}

const snapshotIds = (home: string) => readdirSync(pluginSnapshotsRoot(home)).filter((name) => !name.startsWith(".")).sort();

describe("plugin snapshots", () => {
  it("reuses one snapshot for identical content", async () => {
    const { home, source } = setup();
    const first = await currentPluginSnapshot(source, home);
    const second = await currentPluginSnapshot(source, home);
    expect(second.id).toBe(first.id);
    expect(second.dir).toBe(first.dir);
    expect(first.dir).toBe(join(pluginSnapshotsRoot(home), first.id));
    expect(readFileSync(join(first.dir, "skills", "demo", "SKILL.md"), "utf8")).toBe("v1\n");
    expect(snapshotIds(home)).toEqual([first.id]);
  });

  it("takes a new snapshot when the source changes and leaves the old one untouched", async () => {
    const { home, source } = setup();
    const before = await currentPluginSnapshot(source, home);
    writeFileSync(join(source, "skills", "demo", "SKILL.md"), "v2\n");
    const after = await currentPluginSnapshot(source, home);
    expect(after.id).not.toBe(before.id);
    expect(readFileSync(join(after.dir, "skills", "demo", "SKILL.md"), "utf8")).toBe("v2\n");
    expect(readFileSync(join(before.dir, "skills", "demo", "SKILL.md"), "utf8")).toBe("v1\n");
    expect(snapshotIds(home)).toEqual([before.id, after.id].sort());
  });

  it("counts a new file and an executable bit as a change", async () => {
    const { home, source } = setup();
    const base = await currentPluginSnapshot(source, home);
    writeFileSync(join(source, "hook.sh"), "#!/bin/sh\n");
    const added = await currentPluginSnapshot(source, home);
    chmodSync(join(source, "hook.sh"), 0o755);
    const executable = await currentPluginSnapshot(source, home);
    expect(new Set([base.id, added.id, executable.id]).size).toBe(3);
  });

  it("records the Forge commit and whether the plugin had uncommitted changes", async () => {
    const { root, home, source } = setup();
    const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "plugin");
    const clean = await currentPluginSnapshot(source, home);
    expect(clean).toMatchObject({ commit: git("rev-parse", "HEAD"), dirty: false });
    const meta = JSON.parse(readFileSync(join(clean.dir, ".forge-snapshot.json"), "utf8")) as Record<string, unknown>;
    expect(meta).toMatchObject({ id: clean.id, commit: clean.commit, dirty: false, source });

    writeFileSync(join(source, "skills", "demo", "SKILL.md"), "local edit\n");
    const dirty = await currentPluginSnapshot(source, home);
    expect(dirty).toMatchObject({ commit: clean.commit, dirty: true });
    expect(dirty.id).not.toBe(clean.id);
  });

  it("has no commit outside a git repository", async () => {
    const { home, source } = setup();
    expect(await currentPluginSnapshot(source, home)).toMatchObject({ commit: null, dirty: false });
  });

  it("keeps the 20 most recent snapshots and never removes one in use or the current one", async () => {
    const { home, source } = setup();
    const ids: string[] = [];
    const base = Date.now() / 1000 - 10_000;
    for (let i = 0; i <= SNAPSHOT_KEEP + 2; i++) {
      writeFileSync(join(source, "skills", "demo", "SKILL.md"), `v${i}\n`);
      // The oldest snapshot stays in use by a live step the whole time.
      const snapshot = await currentPluginSnapshot(source, home, { inUse: () => [ids[0] ?? ""] });
      utimesSync(snapshot.dir, base + i, base + i);
      ids.push(snapshot.id);
    }
    const kept = snapshotIds(home);
    expect(kept).toHaveLength(SNAPSHOT_KEEP + 1);
    expect(kept).toContain(ids[0]);
    expect(kept).not.toContain(ids[1]);
    expect(kept).not.toContain(ids[2]);
    for (const id of ids.slice(3)) expect(kept).toContain(id);

    // Reusing an old snapshot makes it the most recent, so the next prune keeps it.
    writeFileSync(join(source, "skills", "demo", "SKILL.md"), "v3\n");
    const current = await currentPluginSnapshot(source, home, { inUse: () => [] });
    expect(current.id).toBe(ids[3]);
    writeFileSync(join(source, "skills", "demo", "SKILL.md"), "v-new\n");
    await currentPluginSnapshot(source, home, { inUse: () => [] });
    expect(snapshotIds(home)).toContain(ids[3]);
    expect(snapshotIds(home)).toHaveLength(SNAPSHOT_KEEP);
  });

  it("still ignores a project copy of a version Forge shipped when the file is read from a snapshot", async () => {
    const { root, home, source } = setup();
    const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { stdio: "ignore" });
    git("init", "-q");
    mkdirSync(join(source, "forge"), { recursive: true });
    writeFileSync(join(source, "forge", "pipeline.yaml"), "version: 1\n# v1\n");
    git("add", "-A");
    git("commit", "-q", "-m", "v1");
    writeFileSync(join(source, "forge", "pipeline.yaml"), "version: 1\n# v2\n");
    git("commit", "-q", "-am", "v2");
    const snapshot = await currentPluginSnapshot(source, home);
    const project = join(root, "project");
    mkdirSync(join(project, ".factory"), { recursive: true });
    const own = join(project, ".factory", "pipeline.yaml");

    // A snapshot is not a git repository: the history comes from the source.
    writeFileSync(own, "version: 1\n# v1\n");
    expect(forgeFile(project, snapshot.dir, "pipeline.yaml", source)).toBe(join(snapshot.dir, "forge", "pipeline.yaml"));
    writeFileSync(own, "version: 1\n# customized by the project\n");
    expect(forgeFile(project, snapshot.dir, "pipeline.yaml", source)).toBe(own);
  });

  it("starts the orchestrator from the current snapshot and records its version", async () => {
    const root = scratch();
    cleanups.push(() => removeScratch(root));
    const recorder = join(root, "claude-recorder.mjs");
    writeFileSync(recorder, `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(join(root, "argv.json"))}, JSON.stringify(process.argv.slice(2)));\nsetInterval(() => {}, 60000);\n`);
    chmodSync(recorder, 0o755);
    const project = makeProject(root, { pipeline: PLAN_ONLY_PIPELINE });
    const config = testConfig(root, { extraEnv: fakeEnv(root), claudeBin: recorder, pluginSnapshots: true });
    const tmux = new Tmux(config.tmuxSocket);
    const backend = await startBackend(config, { memory: new StubMemory() });
    cleanups.push(() => disposeTmux(tmux, config.tmuxSocket));
    cleanups.push(() => backend.close());
    const api = new Api(backend.url, backend.token);
    const projectId = ((await api.request("POST", "/projects", { path: project })).body as { id: string }).id;

    expect((await api.request("POST", `/projects/${projectId}/orchestrator`, {})).status).toBe(200);
    const argv = await waitFor(() => (existsSync(join(root, "argv.json")) ? (JSON.parse(readFileSync(join(root, "argv.json"), "utf8")) as string[]) : undefined), "the orchestrator to start");
    const pluginDir = argv[argv.indexOf("--plugin-dir") + 1] ?? "";
    const id = pluginDir.slice(pluginSnapshotsRoot(config.home).length + 1);
    expect(pluginDir).toBe(join(pluginSnapshotsRoot(config.home), id));
    expect(readFileSync(join(pluginDir, "agents", "forge-orchestrator.md"), "utf8")).toBe(readFileSync(join(PLUGIN, "agents", "forge-orchestrator.md"), "utf8"));
    // The step store reads events of any entity by id, the orchestrator's included.
    const started = backend.store.events(projectId).find((e) => e.type === "orchestrator_started");
    expect(started?.payload.plugin).toEqual({ id, commit: expect.any(String) as unknown, dirty: expect.any(Boolean) as unknown });
  });

  it("never prunes the snapshot a live orchestrator runs from, and prunes it once the orchestrator stops", async () => {
    const root = scratch();
    cleanups.push(() => removeScratch(root));
    const recorder = join(root, "claude-recorder.mjs");
    writeFileSync(recorder, `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(join(root, "argv.json"))}, JSON.stringify(process.argv.slice(2)));\nsetInterval(() => {}, 60000);\n`);
    chmodSync(recorder, 0o755);
    // A copy of Forge's plugin that the test edits, as a self-update would.
    const source = join(root, "forge-plugin");
    cpSync(PLUGIN, source, { recursive: true });
    const project = makeProject(root, { pipeline: PLAN_ONLY_PIPELINE });
    const config = testConfig(root, { extraEnv: fakeEnv(root), claudeBin: recorder, pluginSnapshots: true, pluginDir: source });
    const tmux = new Tmux(config.tmuxSocket);
    const backend = await startBackend(config, { memory: new StubMemory() });
    cleanups.push(() => disposeTmux(tmux, config.tmuxSocket));
    cleanups.push(() => backend.close());
    const api = new Api(backend.url, backend.token);
    const projectId = ((await api.request("POST", "/projects", { path: project })).body as { id: string }).id;

    expect((await api.request("POST", `/projects/${projectId}/orchestrator`, {})).status).toBe(200);
    const argv = await waitFor(() => (existsSync(join(root, "argv.json")) ? (JSON.parse(readFileSync(join(root, "argv.json"), "utf8")) as string[]) : undefined), "the orchestrator to start");
    const orchestratorDir = argv[argv.indexOf("--plugin-dir") + 1] ?? "";
    expect(existsSync(orchestratorDir)).toBe(true);
    // The oldest snapshot of all: only being in use can keep it.
    const past = Date.now() / 1000 - 10_000;
    utimesSync(orchestratorDir, past, past);

    const newSnapshots = async (count: number, tag: string) => {
      for (let i = 0; i < count; i++) {
        writeFileSync(join(source, "agents", "forge-orchestrator.md"), `${readFileSync(join(PLUGIN, "agents", "forge-orchestrator.md"), "utf8")}\n<!-- ${tag} ${i} -->\n`);
        await backend.service.sessionPlugin();
      }
    };
    await newSnapshots(SNAPSHOT_KEEP + 1, "while running");
    expect(existsSync(orchestratorDir)).toBe(true);

    expect((await api.request("DELETE", `/projects/${projectId}/orchestrator`)).body).toEqual({ stopped: true });
    await newSnapshots(1, "after stopping");
    expect(existsSync(orchestratorDir)).toBe(false);
    expect(snapshotIds(config.home)).toHaveLength(SNAPSHOT_KEEP);
  });
});
