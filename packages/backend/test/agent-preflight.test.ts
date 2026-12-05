import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startBackend } from "../src/app.js";
import { Tmux } from "../src/runner/tmux.js";
import { Api, disposeTmux, fakeEnv, makeProject, PLUGIN, scratch, StubMemory, testConfig, removeScratch } from "./helpers.js";

const PLAN_AND_DESIGN = `version: 1
steps:
  - { id: plan, agent: forge-planner, model: opus, settings: steps/planner.settings.json, exit: { requires: [plan.md, test-plan.md], every_ac_has_tc: true } }
  - { id: design, agent: forge-designer, model: opus, settings: steps/designer.settings.json, exit: { requires: [design.md] } }
`;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("agent preflight", () => {
  it("hands the run to a person when Forge's plugin lacks the step's agent, and resumes once it is there", async () => {
    const root = scratch();
    const project = makeProject(root, { pipeline: PLAN_AND_DESIGN });
    // A Forge plugin without the designer agent.
    const plugin = join(root, "plugin");
    cpSync(PLUGIN, plugin, { recursive: true });
    unlinkSync(join(plugin, "agents", "forge-designer.md"));
    const config = testConfig(root, { extraEnv: fakeEnv(root), pluginDir: plugin });
    const tmux = new Tmux(config.tmuxSocket);
    const backend = await startBackend(config, { memory: new StubMemory() });
    cleanups.push(() => removeScratch(root));
    cleanups.push(() => disposeTmux(tmux, config.tmuxSocket));
    cleanups.push(() => backend.close());
    const api = new Api(backend.url, backend.token);

    const { id } = await api.startRun(project);
    const stuck = await api.waitForRun(id, "needs_human");
    expect(stuck).toMatchObject({ exitReason: "agent_missing:forge-designer", currentStep: "design" });
    expect(stuck.steps.map((s) => s.kind)).toEqual(["plan"]);
    const event = stuck.events.find((e) => e.type === "agent_missing");
    expect(event?.payload).toMatchObject({ agent: "forge-designer", file: join(plugin, "agents", "forge-designer.md") });
    expect(String(event?.payload.fix)).toContain(`Forge plugin (${plugin}) has no agents/forge-designer.md`);

    // Plain resume cannot fix it: still missing.
    await api.request("POST", `/runs/${id}/resume`, {});
    expect((await api.waitForRun(id, "needs_human")).exitReason).toBe("agent_missing:forge-designer");

    // The agent is back in Forge's plugin: a plain resume runs the step, the task branch needs nothing.
    copyFileSync(join(PLUGIN, "agents", "forge-designer.md"), join(plugin, "agents", "forge-designer.md"));
    const resumed = await api.request("POST", `/runs/${id}/resume`, {});
    expect(resumed.status).toBe(200);
    const done = await api.waitForRun(id, "waiting_review");
    expect(done.steps.map((s) => `${s.kind}:${s.status}`)).toEqual(["plan:done", "design:done"]);
  });

  it("merges the base branch into the task branch when a person resumes with mergeBase", async () => {
    const root = scratch();
    const project = makeProject(root, { pipeline: PLAN_AND_DESIGN });
    const config = testConfig(root, { extraEnv: fakeEnv(root, { design: ["blocked", "done"] }) });
    const tmux = new Tmux(config.tmuxSocket);
    const backend = await startBackend(config, { memory: new StubMemory() });
    cleanups.push(() => removeScratch(root));
    cleanups.push(() => disposeTmux(tmux, config.tmuxSocket));
    cleanups.push(() => backend.close());
    const api = new Api(backend.url, backend.token);

    const { id } = await api.startRun(project);
    const stuck = await api.waitForRun(id, "needs_human");
    writeFileSync(join(project, "NOTES.md"), "landed on main\n");
    execFileSync("git", ["-C", project, "add", "NOTES.md"]);
    execFileSync("git", ["-C", project, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "notes"]);
    expect((await api.request("POST", `/runs/${id}/resume`, { mergeBase: true })).status).toBe(200);
    const done = await api.waitForRun(id, "waiting_review");
    expect(done.events.some((e) => e.type === "base_merged")).toBe(true);
    expect(existsSync(join(stuck.steps[0]!.worktreePath, "NOTES.md"))).toBe(true);
  });
});
