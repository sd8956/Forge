import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChangeRequestSummary, ChangeRequestView, DefinitionView } from "@forge/shared";
import { afterEach, describe, expect, it } from "vitest";
import { startBackend, type Backend } from "../src/app.js";
import { Tmux } from "../src/runner/tmux.js";
import { Api, disposeTmux, FAKE_GH, fakeEnv, makeProject, readTrace, removeScratch, scratch, StubMemory, testConfig, waitFor } from "./helpers.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const REQUEST = "Add a CSV export of the todos.\nThe file opens in a spreadsheet.";

/** The demo project, defined by hand (FR-001..FR-003, TASK-001..TASK-002), with main pushed to a local origin. */
async function setup(script: Record<string, string[]> = {}) {
  const root = scratch();
  const repo = makeProject(root);
  const origin = join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" });
  git("remote", "add", "origin", origin);
  git("push", "-q", "-u", "origin", "main");
  const ghState = join(root, "gh.json");
  writeFileSync(ghState, JSON.stringify({ login: "sd8956", prs: {}, logs: {} }));
  process.env.FAKE_GH_STATE = ghState;
  const config = testConfig(root, { extraEnv: { ...fakeEnv(root, script), FAKE_GH_STATE: ghState }, ghBin: FAKE_GH });
  const tmux = new Tmux(config.tmuxSocket);
  const backend: Backend = await startBackend(config, { memory: new StubMemory() });
  cleanups.push(() => removeScratch(root));
  cleanups.push(() => disposeTmux(tmux, config.tmuxSocket));
  cleanups.push(() => backend.close());
  const api = new Api(backend.url, backend.token);
  const registered = await api.request("POST", "/projects", { path: repo });
  if (registered.status !== 201) throw new Error(`register failed: ${JSON.stringify(registered.body)}`);
  const projectId = (registered.body as { id: string }).id;
  return { root, repo, origin, git, api, ghState, projectId };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

async function begin(ctx: Ctx, path: "quick" | "staged", request = REQUEST): Promise<ChangeRequestView> {
  const res = await ctx.api.request("POST", `/projects/${ctx.projectId}/changes`, { request, path });
  if (res.status !== 201) throw new Error(`begin failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as ChangeRequestView;
}

const view = async (ctx: Ctx, number: number) => (await ctx.api.request("GET", `/projects/${ctx.projectId}/changes/${number}`)).body as ChangeRequestView;
const stageOf = (v: ChangeRequestView, stage: string) => v.stages.find((s) => s.stage === stage)!;
const waitView = (ctx: Ctx, number: number, ok: (v: ChangeRequestView) => boolean, what: string) =>
  waitFor(async () => {
    const v = await view(ctx, number);
    return ok(v) ? v : undefined;
  }, what);
const waitStage = (ctx: Ctx, number: number, stage: string, status: string) => waitView(ctx, number, (v) => stageOf(v, stage)?.status === status, `${stage} of CR ${number} to be ${status}`);
const post = (ctx: Ctx, path: string, body?: unknown) => ctx.api.request("POST", `/projects/${ctx.projectId}/changes/${path}`, body);
const ghPrs = (ctx: Ctx) => Object.values((JSON.parse(readFileSync(ctx.ghState, "utf8")) as { prs: Record<string, { headRefName: string; title: string; body: string }> }).prs);

/** The person merges the PR on GitHub: origin's main moves to the branch and gh reports it merged. */
function merge(ctx: Ctx, prUrl: string, branch: string): void {
  execFileSync("git", ["-C", ctx.origin, "update-ref", "refs/heads/main", `refs/heads/${branch}`]);
  const state = JSON.parse(readFileSync(ctx.ghState, "utf8")) as { prs: Record<string, { state: string }> };
  state.prs[prUrl.split("/").at(-1)!]!.state = "MERGED";
  writeFileSync(ctx.ghState, JSON.stringify(state));
}

describe("change requests with fake claude", () => {
  it("adds a task in Quick: one session, one gate, a PR, and the task in the Backlog once merged", async () => {
    const ctx = await setup();
    const started = await begin(ctx, "quick");
    expect(started).toMatchObject({
      number: 1,
      code: "CR-001",
      title: "Add a CSV export of the todos",
      path: "quick",
      status: "in_progress",
      branch: "forge/change-001",
      worktreePath: join(ctx.repo, ".worktrees", "change-001"),
      baseBranch: "main",
      request: REQUEST,
      escalation: null,
    });
    expect(started.stages.map((s) => `${s.stage}:${s.status}`)).toEqual(["change:running"]);
    // The request is saved verbatim and committed on its own branch; the person's checkout stays clean.
    expect(readFileSync(join(started.worktreePath, ".factory", "changes", "CR-001.md"), "utf8")).toBe(`# CR-001 — Add a CSV export of the todos\n\n${REQUEST}\n`);
    expect(ctx.git("-C", started.worktreePath, "log", "--format=%s", "-2")).toBe("docs(CR-001): record the change request\ninit\n");
    expect(ctx.git("status", "--porcelain")).toBe("");

    const review = await waitStage(ctx, 1, "change", "in_review");
    expect(stageOf(review, "change").summary).toBe("1 new FR · 1 new task");
    const input = readFileSync(join(started.worktreePath, ".factory", "runs", "CR-001", "def_change", "1", "input.md"), "utf8");
    expect(input).toContain("- New FR ids start at: FR-004");
    expect(input).toContain("- Tasks: TASK-001, TASK-002");
    expect((await post(ctx, "1/stages/change/approve")).status).toBe(200);

    const opened = await waitView(ctx, 1, (v) => v.prUrl !== null, "the change request PR");
    expect(opened.status).toBe("pr_open");
    expect(opened.currentStage).toBeNull();
    const [pr] = ghPrs(ctx);
    expect(pr).toMatchObject({ headRefName: "forge/change-001", title: "docs: CR-001 Add a CSV export of the todos" });
    expect(pr?.body).toContain("- FR-004 Export the todos");
    expect(pr?.body).toContain("- TASK-003 — Export the todos as CSV");
    expect(ctx.git("-C", started.worktreePath, "log", "--format=%s", "-1")).toBe("docs(CR-001): approve the change\n");

    merge(ctx, opened.prUrl!, "forge/change-001");
    const merged = await waitView(ctx, 1, (v) => v.status === "merged", "the change request merge");
    expect(merged.mergedAt).not.toBeNull();
    expect(existsSync(started.worktreePath)).toBe(false);
    const backlog = (await ctx.api.request("GET", `/projects/${ctx.projectId}/backlog`)).body as { id: string; dependsOn: string[] }[];
    expect(backlog.map((t) => t.id)).toEqual(["TASK-001", "TASK-002", "TASK-003"]);
    expect(backlog.find((t) => t.id === "TASK-003")?.dependsOn).toEqual(["TASK-001"]);
    // Its files are now served from the clone.
    const served = await fetch(`${ctx.api.url}/projects/${ctx.projectId}/changes/1/files/changes/CR-001.md`, { headers: { "x-forge-token": ctx.api.token } });
    expect(await served.text()).toContain(REQUEST);
    // One session, the Quick agent, reporting with report_stage; the project has no definition record to touch.
    expect(readTrace(ctx.root).filter((t) => t.type === "started").map((t) => t.agent)).toEqual(["forge:forge-def-change"]);
    expect(readTrace(ctx.root).filter((t) => t.type === "report_step").map((t) => [t.kind, t.isError])).toEqual([["def_change", false]]);
    expect((await ctx.api.request("GET", `/projects/${ctx.projectId}/definition`)).status).toBe(404);
  }, 90_000);

  it("runs Staged as requirements, design and backlog, each behind the person's gate", async () => {
    const ctx = await setup();
    const started = await begin(ctx, "staged");
    expect(started.stages.map((s) => `${s.stage}:${s.status}`)).toEqual(["requirements:running", "design:pending", "backlog:pending"]);
    const summaries: Record<string, string> = { requirements: "1 new FR", design: "no screen changes", backlog: "1 new task" };
    for (const stage of ["requirements", "design", "backlog"]) {
      const inReview = await waitStage(ctx, 1, stage, "in_review");
      expect(stageOf(inReview, stage).summary).toBe(summaries[stage]);
      const next = inReview.stages[inReview.stages.findIndex((s) => s.stage === stage) + 1];
      if (next) expect(next.status).toBe("pending");
      expect((await post(ctx, `1/stages/${stage}/approve`)).status).toBe(200);
    }
    await waitView(ctx, 1, (v) => v.prUrl !== null, "the staged PR");
    expect(ctx.git("-C", started.worktreePath, "log", "--format=%s", "-4").trim().split("\n")).toEqual([
      "docs(CR-001): approve the backlog",
      "docs(CR-001): approve the design",
      "docs(CR-001): approve the requirements",
      "docs(CR-001): record the change request",
    ]);
    expect(readTrace(ctx.root).filter((t) => t.type === "started").map((t) => t.agent)).toEqual(["forge:forge-def-requirements", "forge:forge-def-design", "forge:forge-def-backlog"]);
    // Out of turn, or a stage the request does not have, is refused.
    expect((await post(ctx, "1/stages/change/approve")).status).toBe(409);
  }, 90_000);

  it("switches to Staged when the person accepts the Quick agent's escalation", async () => {
    const ctx = await setup({ "CR-001:def_change": ["escalate"] });
    await begin(ctx, "quick");
    const proposed = await waitView(ctx, 1, (v) => v.status === "escalation_proposed", "the escalation");
    expect(proposed.escalation).toEqual({ reason: "It needs an export screen and 4 tasks." });
    expect(stageOf(proposed, "change")).toMatchObject({ status: "pending", lastError: null });
    expect((await post(ctx, "1/stages/change/retry")).status).toBe(409);

    const accepted = await post(ctx, "1/escalation/accept");
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({ number: 1, path: "staged", status: "in_progress", escalation: null, branch: "forge/change-001" });
    expect((accepted.body as ChangeRequestView).stages.map((s) => `${s.stage}:${s.status}`)).toEqual(["requirements:running", "design:pending", "backlog:pending"]);
    const review = await waitStage(ctx, 1, "requirements", "in_review");
    expect(stageOf(review, "requirements").summary).toBe("1 new FR");
    expect((await post(ctx, "1/escalation/accept")).status).toBe(409);
  }, 90_000);

  it("refuses to switch to Staged when the Quick session's files cannot be discarded, and changes nothing", async () => {
    const ctx = await setup({ "CR-001:def_change": ["escalate"] });
    const started = await begin(ctx, "quick");
    await waitView(ctx, 1, (v) => v.status === "escalation_proposed", "the escalation");
    // Break git in the worktree: its .git link points nowhere.
    const link = join(started.worktreePath, ".git");
    renameSync(link, `${link}.off`);
    const refused = await post(ctx, "1/escalation/accept");
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain("could not discard");
    expect(await view(ctx, 1)).toMatchObject({ path: "quick", status: "escalation_proposed" });
    renameSync(`${link}.off`, link);
    expect((await post(ctx, "1/escalation/accept")).status).toBe(200);
  }, 90_000);

  it("runs the Quick stage again, told to continue in Quick, when the person declines", async () => {
    const ctx = await setup({ "CR-001:def_change": ["escalate", "done"] });
    const started = await begin(ctx, "quick");
    await waitView(ctx, 1, (v) => v.status === "escalation_proposed", "the escalation");
    const declined = await post(ctx, "1/escalation/decline");
    expect(declined.body).toMatchObject({ path: "quick", status: "in_progress", escalation: null });
    const review = await waitStage(ctx, 1, "change", "in_review");
    expect(stageOf(review, "change").summary).toBe("1 new FR · 1 new task");
    const input = readFileSync(join(started.worktreePath, ".factory", "runs", "CR-001", "def_change", "2", "input.md"), "utf8");
    expect(input).toContain("## Changes the person asked for");
    expect(input).toContain("> The person declined switching to Staged: continue in Quick");
    expect(input).toContain("It needs an export screen and 4 tasks.");
    expect(input).toContain("Your previous report: `.factory/runs/CR-001/def_change/1/output.md`");
  }, 90_000);

  it("gives a second request CR-002, its own branch and worktree, and lists both", async () => {
    const ctx = await setup();
    const first = await begin(ctx, "quick");
    const second = await begin(ctx, "staged", "Let people mark a todo as done.");
    expect([first.code, second.code]).toEqual(["CR-001", "CR-002"]);
    expect(second).toMatchObject({ branch: "forge/change-002", worktreePath: join(ctx.repo, ".worktrees", "change-002"), title: "Let people mark a todo as done" });
    expect(readFileSync(join(second.worktreePath, ".factory", "changes", "CR-002.md"), "utf8")).toContain("Let people mark a todo as done.");
    expect(existsSync(join(second.worktreePath, ".factory", "changes", "CR-001.md"))).toBe(false);
    await waitStage(ctx, 2, "requirements", "in_review");
    const list = (await ctx.api.request("GET", `/projects/${ctx.projectId}/changes`)).body as ChangeRequestSummary[];
    expect(list.map((c) => [c.code, c.path, c.branch])).toEqual([
      ["CR-001", "quick", "forge/change-001"],
      ["CR-002", "staged", "forge/change-002"],
    ]);
    expect(readTrace(ctx.root).filter((t) => t.type === "started").map((t) => t.prompt as string).some((p) => p.includes("change-002/.factory/runs/CR-002/def_requirements/1/input.md"))).toBe(true);
  }, 90_000);

  it("refuses a project still being defined, an empty request and unknown requests", async () => {
    const ctx = await setup();
    // A new project whose definition has not merged yet.
    const fresh = join(ctx.root, "fresh");
    mkdirSync(fresh);
    const defined = await ctx.api.request("POST", "/definitions", { path: fresh, idea: "A link shortener for a small team." });
    expect(defined.status).toBe(201);
    const freshId = (defined.body as DefinitionView).projectId;
    const refused = await ctx.api.request("POST", `/projects/${freshId}/changes`, { request: REQUEST, path: "quick" });
    expect(refused).toMatchObject({ status: 409, body: { error: "change_refused", message: expect.stringContaining("is still being defined") as string } });
    expect(existsSync(join(fresh, ".worktrees", "change-001"))).toBe(false);

    expect((await ctx.api.request("POST", `/projects/${ctx.projectId}/changes`, { request: "   ", path: "quick" })).status).toBe(400);
    expect((await ctx.api.request("POST", `/projects/${ctx.projectId}/changes`, { request: REQUEST, path: "sideways" })).status).toBe(400);
    expect((await ctx.api.request("POST", "/projects/00000000-0000-4000-8000-000000000000/changes", { request: REQUEST, path: "quick" })).status).toBe(404);
    expect((await ctx.api.request("GET", `/projects/${ctx.projectId}/changes/1`)).status).toBe(404);
    expect((await ctx.api.request("GET", `/projects/${ctx.projectId}/changes`)).body).toEqual([]);
    // Behind the token, as every route but /health.
    expect((await ctx.api.request("GET", `/projects/${ctx.projectId}/changes`, undefined, null)).status).toBe(401);
  }, 60_000);
});
