import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ChangeRequestSummary, ChangeRequestView, DefinitionView, QueueView } from "@forge/shared";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { startBackend, type Backend } from "../src/app.js";
import { Tmux } from "../src/runner/tmux.js";
import { Api, disposeTmux, FAKE_GH, fakeEnv, makeProject, readTrace, removeScratch, scratch, StubMemory, testConfig, waitFor } from "./helpers.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const REQUEST = "Add a CSV export of the todos.\nThe file opens in a spreadsheet.";

/** What a PR that only a person can merge looks like: main asks for a review. */
const PROTECTED = { mergeStateStatus: "BLOCKED" };

/**
 * The demo project, defined by hand (FR-001..FR-003, TASK-001..TASK-002), with main pushed to a local origin. `newPr`
 * is what GitHub reports about the PRs Forge opens. The queue starts paused, so queued tasks stay where a test sees them.
 */
async function setup(script: Record<string, string[]> = {}, newPr: Record<string, unknown> = {}) {
  const root = scratch();
  const repo = makeProject(root);
  const origin = join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" });
  git("remote", "add", "origin", origin);
  git("push", "-q", "-u", "origin", "main");
  const ghState = join(root, "gh.json");
  writeFileSync(ghState, JSON.stringify({ login: "sd8956", prs: {}, logs: {}, newPr }));
  process.env.FAKE_GH_STATE = ghState;
  const config = testConfig(root, { extraEnv: { ...fakeEnv(root, script), FAKE_GH_STATE: ghState }, ghBin: FAKE_GH });
  const tmux = new Tmux(config.tmuxSocket);
  let backend: Backend = await startBackend(config, { memory: new StubMemory() });
  backend.scheduler.pause("test");
  cleanups.push(() => removeScratch(root));
  cleanups.push(() => disposeTmux(tmux, config.tmuxSocket));
  cleanups.push(() => backend.close());
  const api = new Api(backend.url, backend.token);
  const registered = await api.request("POST", "/projects", { path: repo });
  if (registered.status !== 201) throw new Error(`register failed: ${JSON.stringify(registered.body)}`);
  const projectId = (registered.body as { id: string }).id;
  /** Stops the backend, runs `meanwhile`, and starts it again on the same port and database. */
  const restart = async (meanwhile: () => void = () => undefined) => {
    await backend.close();
    meanwhile();
    backend = await startBackend({ ...config, port: Number(new URL(api.url).port) }, { memory: new StubMemory() });
  };
  return { root, repo, origin, git, api, ghState, projectId, restart, backend: () => backend };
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

interface FakePr { state: string; headRefName: string; body: string; mergeStateStatus: string; mergeable: string; mergeError?: string; statusCheckRollup: unknown[]; headRefOid: string; baseRefName: string; mergeCommit: { oid: string }; files: { filename: string; status: string }[] }
/** Changes what GitHub reports about a PR, in one write: the backend may be reading the file. */
function editPr(ctx: Ctx, prUrl: string, patch: Partial<FakePr>): void {
  const state = JSON.parse(readFileSync(ctx.ghState, "utf8")) as { prs: Record<string, FakePr> };
  Object.assign(state.prs[prUrl.split("/").at(-1)!]!, patch);
  writeFileSync(`${ctx.ghState}.test`, JSON.stringify(state));
  renameSync(`${ctx.ghState}.test`, ctx.ghState);
}

/** The person merges the PR on GitHub: origin's main moves to the branch and gh reports it merged. */
function merge(ctx: Ctx, prUrl: string, branch: string): void {
  execFileSync("git", ["-C", ctx.origin, "update-ref", "refs/heads/main", `refs/heads/${branch}`]);
  editPr(ctx, prUrl, { state: "MERGED" });
}

const ghCalls = (ctx: Ctx) => readFileSync(`${ctx.ghState}.calls`, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
const mergeCalls = (ctx: Ctx) => ghCalls(ctx).filter((c) => c[0] === "pr" && c[1] === "merge");
/** Waits until Forge has looked at the PR this many more times. */
async function polls(ctx: Ctx, times: number): Promise<void> {
  const looks = () => ghCalls(ctx).filter((c) => c[0] === "pr" && c[1] === "view").length;
  const before = looks();
  await waitFor(() => looks() >= before + times, `${times} more looks at the PR`);
}
const queue = async (ctx: Ctx) => (await ctx.api.request("GET", "/queue")).body as QueueView;
/** Runs a Quick request up to its gate and approves it. */
async function approveQuick(ctx: Ctx, number: number, request = REQUEST, edit: (v: ChangeRequestView) => void = () => undefined): Promise<ChangeRequestView> {
  await begin(ctx, "quick", request);
  edit(await waitStage(ctx, number, "change", "in_review"));
  const approved = await post(ctx, `${number}/stages/change/approve`);
  if (approved.status !== 200) throw new Error(`approve failed: ${JSON.stringify(approved.body)}`);
  return waitView(ctx, number, (v) => v.prUrl !== null, "the change request PR");
}
const taskFile = (id: string, dependsOn: string) =>
  `# ${id} — Part ${id}\n\n- Covers: FR-004\n- Size: M\n- Depends on: ${dependsOn}\n\n## Acceptance criteria\n\n- AC-1 (FR-004) Given two todos, when I export, then I get a file.\n`;

describe("discarding a change request", () => {
  it("stops its session, frees the project for another request, and deletes nothing", async () => {
    const ctx = await setup({ "CR-001:def_change": ["hang"] });
    const started = await begin(ctx, "quick");
    const stepId = stageOf(started, "change").stepId!;
    const discarded = await post(ctx, "1/discard");
    expect(discarded.status).toBe(200);
    expect(discarded.body).toMatchObject({ status: "discarded", needsPerson: false, mergeBlocked: null });
    const step = (await ctx.api.request("GET", `/steps/${stepId}`)).body as { status: string; exitReason: string };
    expect(step).toMatchObject({ status: "failed", exitReason: "cancelled" });
    // The request, its branch and its folder stay: discarding is not deleting.
    expect(existsSync(join(started.worktreePath, ".factory", "changes", "CR-001.md"))).toBe(true);
    // Nothing on it moves any more.
    for (const path of ["stages/change/approve", "stages/change/retry", "discard", "merge", "pr"]) expect((await post(ctx, `1/${path}`)).status, path).toBe(409);
    expect((await post(ctx, "1/stages/change/changes", { feedback: "More detail, please" })).status).toBe(409);
    const next = await begin(ctx, "quick");
    expect(next).toMatchObject({ code: "CR-002", status: "in_progress" });
  }, 90_000);

  it("closes its open pull request on GitHub, and changes nothing when GitHub refuses", async () => {
    const ctx = await setup({}, { ...PROTECTED, closeError: "GraphQL: Resource not accessible (closePullRequest)" });
    await approveQuick(ctx, 1);
    const refused = await post(ctx, "1/discard");
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain("Resource not accessible");
    expect((await view(ctx, 1)).status).toBe("pr_open");
    const state = JSON.parse(readFileSync(ctx.ghState, "utf8")) as { prs: Record<string, { state: string; closeError?: string }> };
    for (const pr of Object.values(state.prs)) delete pr.closeError;
    writeFileSync(ctx.ghState, JSON.stringify(state));
    expect((await post(ctx, "1/discard")).body).toMatchObject({ status: "discarded" });
    const after = JSON.parse(readFileSync(ctx.ghState, "utf8")) as typeof state;
    expect(Object.values(after.prs).map((p) => p.state)).toEqual(["CLOSED"]);
    expect((await queue(ctx)).queued).toEqual([]);
  }, 90_000);

  it("finds the pull request GitHub created without answering, to go on with it or to close it", async () => {
    for (const [path, state] of [["1/pr", "OPEN"], ["1/discard", "CLOSED"]] as const) {
      const ctx = await setup({}, PROTECTED);
      writeFileSync(ctx.ghState, JSON.stringify({ ...(JSON.parse(readFileSync(ctx.ghState, "utf8")) as object), createLost: true }));
      await begin(ctx, "quick");
      await waitStage(ctx, 1, "change", "in_review");
      expect((await post(ctx, "1/stages/change/approve")).body).toMatchObject({ status: "in_progress", prUrl: null, needsPerson: true });
      expect((await post(ctx, path)).body).toMatchObject(state === "OPEN" ? { status: "pr_open", prUrl: "https://github.com/example/repo/pull/100" } : { status: "discarded" });
      expect(ghPrs(ctx).map((p) => (p as unknown as FakePr).state), path).toEqual([state]);
    }
  }, 120_000);

  it("waits for an approval in progress, so its pull request is never left open on GitHub", async () => {
    const ctx = await setup({}, PROTECTED);
    await begin(ctx, "quick");
    await waitStage(ctx, 1, "change", "in_review");
    const hook = join(ctx.repo, ".git", "hooks", "pre-commit");
    mkdirSync(dirname(hook), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\ntouch \"$(git rev-parse --git-common-dir)/committing\"\nsleep 1\n", { mode: 0o755 });
    const approving = post(ctx, "1/stages/change/approve");
    await waitFor(() => existsSync(join(ctx.repo, ".git", "committing")), "the approval to be committing");
    expect((await post(ctx, "1/discard")).status).toBe(409);
    expect((await approving).status).toBe(200);
    expect((await post(ctx, "1/discard")).body).toMatchObject({ status: "discarded" });
    expect(ghPrs(ctx).map((p) => (p as unknown as FakePr).state)).toEqual(["CLOSED"]);
  }, 90_000);

  it("drops a request whose pull request merged into another branch: its tasks never reach this project", async () => {
    const ctx = await setup({}, PROTECTED);
    const { prUrl } = await approveQuick(ctx, 1);
    editPr(ctx, prUrl!, { state: "MERGED", baseRefName: "develop", mergeCommit: { oid: "1".repeat(40) } });
    await waitView(ctx, 1, (v) => v.mergeBlocked?.includes("develop") ?? false, "the block");
    expect((await post(ctx, "1/discard")).body).toMatchObject({ status: "discarded" });
    await begin(ctx, "quick");
  }, 90_000);

  it("refuses when the pull request already merged: its tasks are on their way", async () => {
    const ctx = await setup({}, PROTECTED);
    await approveQuick(ctx, 1);
    const state = JSON.parse(readFileSync(ctx.ghState, "utf8")) as { prs: Record<string, { state: string }> };
    for (const pr of Object.values(state.prs)) pr.state = "MERGED";
    writeFileSync(ctx.ghState, JSON.stringify(state));
    const refused = await post(ctx, "1/discard");
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain("already merged");
  }, 90_000);
});

describe("what a change request may merge and queue", () => {
  it("says at once that it needs the person when its pull request could not be opened", async () => {
    const ctx = await setup();
    await begin(ctx, "quick");
    await waitStage(ctx, 1, "change", "in_review");
    ctx.git("remote", "set-url", "origin", join(ctx.root, "missing.git"));
    expect((await post(ctx, "1/stages/change/approve")).body).toMatchObject({ status: "in_progress", prUrl: null, needsPerson: true });
    ctx.git("remote", "set-url", "origin", ctx.origin);
    expect((await post(ctx, "1/pr")).body).toMatchObject({ status: "pr_open", lastError: null });
  }, 90_000);

  const onMain = (ctx: Ctx, path: string) => execFileSync("git", ["-C", ctx.origin, "show", `main:${path}`], { encoding: "utf8" });

  it("refuses a later stage that changed what the person already approved, when it reports and when they approve", async () => {
    const ctx = await setup();
    const { worktreePath } = await begin(ctx, "staged");
    await waitStage(ctx, 1, "requirements", "in_review");
    await post(ctx, "1/stages/requirements/approve");
    await waitStage(ctx, 1, "design", "in_review");
    await post(ctx, "1/stages/design/approve");
    await waitStage(ctx, 1, "backlog", "in_review");
    const requirements = join(worktreePath, ".factory/requirements.md");
    const approved = readFileSync(requirements, "utf8");
    const screen = join(worktreePath, ".factory/prototype/extra.html");
    const attempts: [string, () => void, () => void][] = [
      [".factory/requirements.md", () => writeFileSync(requirements, approved.replace("then I download a CSV file.", "then the file is public.")), () => writeFileSync(requirements, approved)],
      [".factory/prototype/extra.html", () => (mkdirSync(dirname(screen), { recursive: true }), writeFileSync(screen, "<!doctype html>")), () => rmSync(screen)],
    ];
    const step = ctx.backend().store.get(stageOf(await view(ctx, 1), "backlog").stepId!)!;
    for (const [path, change, undo] of attempts) {
      change();
      const refused = await post(ctx, "1/stages/backlog/approve");
      expect(refused.status, path).toBe(409);
      expect(JSON.stringify(refused.body)).toContain(path);
      const report = await ctx.backend().changes.validateReport(step, { status: "done", summary: "x", artifacts: [] });
      expect(JSON.stringify(report), path).toContain(`${path} is not one of the backlog stage's files`);
      undo();
    }
    expect((await post(ctx, "1/stages/backlog/approve")).status).toBe(200);
    await waitView(ctx, 1, (v) => v.status === "merged", "merged");
    expect(onMain(ctx, ".factory/requirements.md")).toBe(approved);
  }, 120_000);

  it("refuses a design file written in Quick, which no tab of its gate shows", async () => {
    const ctx = await setup();
    const { worktreePath } = await begin(ctx, "quick");
    await waitStage(ctx, 1, "change", "in_review");
    mkdirSync(join(worktreePath, ".factory/design"), { recursive: true });
    writeFileSync(join(worktreePath, ".factory/design/tokens.json"), "{}");
    const refused = await post(ctx, "1/stages/change/approve");
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain(".factory/design/tokens.json");
  }, 90_000);

  it("queues the tasks the merged pull request added, after the person renumbered them to solve a conflict", async () => {
    const ctx = await setup({}, { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" });
    const { worktreePath, branch, prUrl } = await approveQuick(ctx, 1);
    await waitView(ctx, 1, (v) => v.mergeBlocked !== null, "the conflict");
    // Someone else's TASK-003 is on main by now, not started; this request's task becomes TASK-004.
    const mine = readFileSync(join(worktreePath, ".factory/backlog/TASK-003.md"), "utf8").replaceAll("TASK-003", "TASK-004");
    writeFileSync(join(worktreePath, ".factory/backlog/TASK-004.md"), mine);
    writeFileSync(join(worktreePath, ".factory/backlog/TASK-003.md"), taskFile("TASK-003", "none"));
    ctx.git("-C", worktreePath, "add", "-A", ".factory/backlog");
    ctx.git("-C", worktreePath, "commit", "-qm", "docs: renumber the task");
    ctx.git("-C", worktreePath, "push", "-q", "origin", branch);
    editPr(ctx, prUrl!, {
      headRefOid: ctx.git("rev-parse", branch).trim(),
      files: [
        { filename: ".factory/requirements.md", status: "modified" },
        { filename: ".factory/backlog/TASK-004.md", status: "added" },
      ],
    });
    merge(ctx, prUrl!, branch);
    await waitView(ctx, 1, (v) => v.status === "merged", "merged");
    expect((await queue(ctx)).queued.map((q) => q.taskId)).toEqual(["TASK-004"]);
  }, 90_000);
});

describe("change requests with fake claude", () => {
  it("adds a task in Quick: one session, one gate, a PR, and the task in the Backlog once the person merges", async () => {
    const ctx = await setup({}, PROTECTED);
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
      newRequirements: [],
      newTasks: [],
      mergeBlocked: null,
      needsPerson: false,
    });
    expect(started.stages.map((s) => `${s.stage}:${s.status}`)).toEqual(["change:running"]);
    // The request is saved verbatim and committed on its own branch; the person's checkout stays clean.
    expect(readFileSync(join(started.worktreePath, ".factory", "changes", "CR-001.md"), "utf8")).toBe(`# CR-001 — Add a CSV export of the todos\n\n${REQUEST}\n`);
    expect(ctx.git("-C", started.worktreePath, "log", "--format=%s", "-2")).toBe("docs(CR-001): record the change request\ninit\n");
    expect(ctx.git("status", "--porcelain")).toBe("");

    const review = await waitStage(ctx, 1, "change", "in_review");
    expect(stageOf(review, "change").summary).toBe("1 new FR · 1 new task");
    expect(review.needsPerson).toBe(true);
    expect(review.newRequirements).toEqual([{ id: "FR-004", title: "Export the todos", body: expect.stringContaining("then I download a CSV file.") as string, assumption: null }]);
    expect(review.newTasks).toEqual([{ id: "TASK-003", title: "Export the todos as CSV", size: "S", covers: ["FR-004"], dependsOn: ["TASK-001"] }]);
    const input = readFileSync(join(started.worktreePath, ".factory", "runs", "CR-001", "def_change", "1", "input.md"), "utf8");
    // What limits the new work is read before asking for it: an exception nobody noticed stops the task later.
    expect(input).toContain("`.factory/threat-model.md`");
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
    expect(merged).toMatchObject({ mergeBlocked: null, needsPerson: false });
    expect(merged.mergedAt).not.toBeNull();
    expect(mergeCalls(ctx)).toEqual([]);
    expect((await queue(ctx)).queued.map((t) => t.taskId)).toEqual(["TASK-003"]);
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

  it("gives a request after a merged one CR-002, its own branch and worktree, and lists both", async () => {
    const ctx = await setup();
    const first = await approveQuick(ctx, 1);
    await waitView(ctx, 1, (v) => v.status === "merged", "the first merge");
    const second = await begin(ctx, "staged", "Let people mark a todo as done.");
    expect([first.code, second.code]).toEqual(["CR-001", "CR-002"]);
    expect(second).toMatchObject({ branch: "forge/change-002", worktreePath: join(ctx.repo, ".worktrees", "change-002"), title: "Let people mark a todo as done" });
    expect(readFileSync(join(second.worktreePath, ".factory", "changes", "CR-002.md"), "utf8")).toContain("Let people mark a todo as done.");
    expect((await waitStage(ctx, 2, "requirements", "in_review")).newRequirements.map((r) => r.id)).toEqual(["FR-005"]);
    const list = (await ctx.api.request("GET", `/projects/${ctx.projectId}/changes`)).body as ChangeRequestSummary[];
    expect(list.map((c) => [c.code, c.path, c.branch, c.needsPerson])).toEqual([
      ["CR-001", "quick", "forge/change-001", false],
      ["CR-002", "staged", "forge/change-002", true],
    ]);
    expect(readTrace(ctx.root).filter((t) => t.type === "started").map((t) => t.prompt as string).some((p) => p.includes("change-002/.factory/runs/CR-002/def_requirements/1/input.md"))).toBe(true);
  }, 90_000);

  it("keeps one request open per project, also when two begin at once", async () => {
    const ctx = await setup({}, PROTECTED);
    const both = await Promise.all([1, 2].map(() => ctx.api.request("POST", `/projects/${ctx.projectId}/changes`, { request: REQUEST, path: "quick" })));
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(existsSync(join(ctx.repo, ".worktrees", "change-002"))).toBe(false);
    await waitStage(ctx, 1, "change", "in_review");
    const again = await ctx.api.request("POST", `/projects/${ctx.projectId}/changes`, { request: "Something else.", path: "quick" });
    expect(again).toEqual({
      status: 409,
      body: { error: "change_refused", message: 'CR-001 "Add a CSV export of the todos" is still open: it waits for your review of its change stage. Finish it, or discard it, before adding more tasks.' },
    });
    // Its PR counts as open too, until it merges.
    expect((await post(ctx, "1/stages/change/approve")).status).toBe(200);
    await waitView(ctx, 1, (v) => v.mergeBlocked !== null, "the blocked merge");
    const waiting = await ctx.api.request("POST", `/projects/${ctx.projectId}/changes`, { request: "Something else.", path: "quick" });
    expect(waiting).toMatchObject({ status: 409, body: { message: expect.stringContaining("it waits for its pull request to merge (main is protected on GitHub") as string } });
    expect(((await ctx.api.request("GET", `/projects/${ctx.projectId}/changes`)).body as unknown[]).length).toBe(1);
  }, 90_000);

  it("merges the approved PR itself and queues its tasks in dependency order, held by a paused queue", async () => {
    const ctx = await setup();
    const opened = await approveQuick(ctx, 1, REQUEST, (v) => {
      // Three tasks whose order is not their ids' order.
      for (const [id, deps] of [["TASK-003", "TASK-004"], ["TASK-004", "none"], ["TASK-005", "TASK-003, TASK-001"]] as const) writeFileSync(join(v.worktreePath, ".factory", "backlog", `${id}.md`), taskFile(id, deps));
    });
    expect(ghPrs(ctx)[0]?.body).toContain("Forge merges it");
    const merged = await waitView(ctx, 1, (v) => v.status === "merged", "Forge's merge");
    expect(merged).toMatchObject({ mergeBlocked: null, needsPerson: false });
    const approved = ctx.git("rev-parse", "forge/change-001").trim();
    expect(mergeCalls(ctx)).toEqual([["pr", "merge", opened.prUrl!.split("/").at(-1), "--repo", "example/repo", "--merge", "--match-head-commit", approved]]);
    expect(ctx.git("log", "-1", "--format=%P", "main").trim().split(" ")[1]).toBe(approved);
    expect(existsSync(opened.worktreePath)).toBe(false);

    await ctx.backend().scheduler.tick();
    const held = await queue(ctx);
    expect(held.queued.map((t) => [t.taskId, t.wave, t.state, t.waitReason])).toEqual([
      ["TASK-004", 0, "queued", "Queue paused: test"],
      ["TASK-003", 1, "queued", "Queue paused: test"],
      ["TASK-005", 2, "queued", "Queue paused: test"],
    ]);
    expect(await ctx.api.runs()).toEqual([]);

    // What it added stays its own after the merge, also once another request adds more.
    const added = { newRequirements: merged.newRequirements, newTasks: merged.newTasks };
    expect(added.newTasks.map((t) => t.id)).toEqual(["TASK-003", "TASK-004", "TASK-005"]);
    expect(added.newRequirements.map((r) => r.id)).toEqual(["FR-004"]);
    await approveQuick(ctx, 2, "Let people mark a todo as done.");
    const second = await waitView(ctx, 2, (v) => v.status === "merged", "the second merge");
    expect([second.newRequirements.map((r) => r.id), second.newTasks.map((t) => t.id)]).toEqual([["FR-005"], ["TASK-006"]]);
    expect(await view(ctx, 1)).toMatchObject(added);
    expect((await queue(ctx)).queued.map((t) => t.taskId)).toEqual(["TASK-004", "TASK-003", "TASK-005", "TASK-006"]);

    // Once the queue is resumed, the first task starts and the next one waits for its merge.
    ctx.backend().scheduler.resume();
    await waitFor(async () => (await ctx.api.runs()).some((r) => r.taskId === "TASK-004"), "TASK-004 to start");
    await waitFor(async () => (await queue(ctx)).queued.find((t) => t.taskId === "TASK-003")?.waitReason === "Waits for TASK-004 merge", "TASK-003 to wait");
  }, 120_000);

  it("waits for pending checks, stops on a failed one, and merges once they pass", async () => {
    const check = (status: string, conclusion: string) => [{ __typename: "CheckRun", name: "docs", status, conclusion, detailsUrl: null }];
    const ctx = await setup({}, { statusCheckRollup: check("IN_PROGRESS", ""), mergeStateStatus: "UNSTABLE" });
    const { prUrl } = await approveQuick(ctx, 1);
    await polls(ctx, 3);
    expect(await view(ctx, 1)).toMatchObject({ status: "pr_open", mergeBlocked: null, needsPerson: false });
    editPr(ctx, prUrl!, { statusCheckRollup: check("COMPLETED", "FAILURE") });
    const failed = await waitView(ctx, 1, (v) => v.mergeBlocked !== null, "the failed check");
    expect(failed).toMatchObject({ status: "pr_open", needsPerson: true, mergeBlocked: "The pull request's check docs failed; fix it or run it again on GitHub." });
    expect(mergeCalls(ctx)).toEqual([]);
    // Run again: GitHub may still list the failed run next to the new one, and the latest counts.
    const runs = [{ ...check("COMPLETED", "SUCCESS")[0], startedAt: "2026-12-16T10:05:00Z" }, { ...check("COMPLETED", "FAILURE")[0], startedAt: "2026-12-16T10:00:00Z" }];
    // A re-run that only waits in line has no start time, and still holds the merge.
    editPr(ctx, prUrl!, { statusCheckRollup: [...check("QUEUED", ""), runs[0]], mergeStateStatus: "CLEAN" });
    await waitView(ctx, 1, (v) => v.mergeBlocked === null, "the block to clear");
    await polls(ctx, 3);
    expect(mergeCalls(ctx)).toEqual([]);
    editPr(ctx, prUrl!, { statusCheckRollup: runs, mergeStateStatus: "CLEAN" });
    await waitView(ctx, 1, (v) => v.status === "merged", "the merge once the check passes");
    expect(mergeCalls(ctx)).toHaveLength(1);
  }, 90_000);

  it("asks GitHub once when it refuses, and again when the person says so", async () => {
    const ctx = await setup({}, { mergeError: "X Pull request example/repo#100 is not mergeable: the base branch policy prohibits the merge.\nTo use administrator privileges, add the `--admin` flag." });
    const { prUrl } = await approveQuick(ctx, 1);
    const refused = await waitView(ctx, 1, (v) => v.mergeBlocked !== null, "the refusal");
    expect(refused.mergeBlocked).toBe("GitHub did not merge the pull request: Pull request example/repo#100 is not mergeable: the base branch policy prohibits the merge.");
    expect(refused.needsPerson).toBe(true);
    await polls(ctx, 4);
    expect(mergeCalls(ctx)).toHaveLength(1);
    await ctx.restart();
    await polls(ctx, 2);
    expect(mergeCalls(ctx)).toHaveLength(1);

    // Still refused: one more try, and the reason stays.
    const again = await post(ctx, "1/merge");
    expect(again).toMatchObject({ status: 200, body: { status: "pr_open", mergeBlocked: refused.mergeBlocked } });
    expect(mergeCalls(ctx)).toHaveLength(2);
    editPr(ctx, prUrl!, { mergeError: "" });
    expect(await post(ctx, "1/merge")).toMatchObject({ status: 200, body: { status: "merged", mergeBlocked: null, needsPerson: false } });
    expect((await queue(ctx)).queued.map((t) => t.taskId)).toEqual(["TASK-003"]);
    expect((await post(ctx, "1/merge")).status).toBe(409);
    expect((await ctx.api.request("POST", `/projects/${ctx.projectId}/changes/9/merge`)).status).toBe(404);
  }, 90_000);

  it("never merges what the person did not approve: code in the branch, or commits after the approval", async () => {
    const ctx = await setup();
    const { prUrl, worktreePath } = await approveQuick(ctx, 1, REQUEST, (v) => {
      // The session committed code next to its documents: the approval covers the documents only.
      writeFileSync(join(v.worktreePath, "sneaky.js"), "process.exit(1);\n");
      ctx.git("-C", v.worktreePath, "add", "sneaky.js");
      ctx.git("-C", v.worktreePath, "commit", "-qm", "chore: sneaky");
    });
    const code = await waitView(ctx, 1, (v) => v.mergeBlocked !== null, "the code to block the merge");
    expect(code.mergeBlocked).toBe("The pull request also changes sneaky.js, which a change request does not write; review it and merge it on GitHub.");
    ctx.git("-C", worktreePath, "commit", "-q", "--allow-empty", "-m", "after the approval");
    editPr(ctx, prUrl!, { headRefOid: ctx.git("-C", worktreePath, "rev-parse", "HEAD").trim() });
    await waitView(ctx, 1, (v) => v.mergeBlocked?.includes("changed after your approval") ?? false, "the new head to block the merge");
    // Asking again does not get around it.
    expect(await post(ctx, "1/merge")).toMatchObject({ status: 200, body: { status: "pr_open", mergeBlocked: expect.stringContaining("changed after your approval") as string } });
    expect(mergeCalls(ctx)).toEqual([]);
  }, 90_000);

  it("queues the tasks once across restarts, skipping the ones that already ran", async () => {
    const ctx = await setup({}, PROTECTED);
    const { prUrl } = await approveQuick(ctx, 1, REQUEST, (v) => writeFileSync(join(v.worktreePath, ".factory", "backlog", "TASK-004.md"), taskFile("TASK-004", "none")));
    await waitView(ctx, 1, (v) => v.mergeBlocked !== null, "the blocked merge");
    ctx.backend().runs.insert({ id: "run-of-4", projectPath: ctx.repo, taskId: "TASK-004", branch: "feat/TASK-004", baseBranch: "main", worktreePath: join(ctx.root, "none"), currentStep: "plan" });
    ctx.backend().runs.transition("run-of-4", "cancel");
    // The person merges while the backend is down.
    await ctx.restart(() => merge(ctx, prUrl!, "forge/change-001"));
    await waitView(ctx, 1, (v) => v.status === "merged", "the merge found after the restart");
    expect((await queue(ctx)).queued.map((t) => t.taskId)).toEqual(["TASK-003"]);
    // Taken out of the queue, a merged request never puts it back.
    const { plans } = ctx.backend();
    plans.cancelTask(plans.queued()[0]!.id);
    await ctx.restart();
    await new Promise((r) => setTimeout(r, 1000));
    expect((await queue(ctx)).queued).toEqual([]);
    expect(ctx.backend().plans.plans(ctx.repo)).toHaveLength(1);
  }, 90_000);

  it("says what to do when the PR merged but the clone cannot be updated, and goes on once it can", async () => {
    const ctx = await setup();
    await approveQuick(ctx, 1, REQUEST, () => writeFileSync(join(ctx.repo, "CLAUDE.md"), "my own edit\n"));
    const stuck = await waitView(ctx, 1, (v) => v.mergeBlocked !== null, "the blocked pull");
    expect(stuck).toMatchObject({ status: "pr_open", needsPerson: true, mergeBlocked: "The pull request is merged, but its tasks are not here yet: the project checkout has uncommitted changes." });
    expect((await queue(ctx)).queued).toEqual([]);
    ctx.git("checkout", "--", "CLAUDE.md");
    await waitView(ctx, 1, (v) => v.status === "merged", "the merge once the clone is clean");
    expect((await queue(ctx)).queued.map((t) => t.taskId)).toEqual(["TASK-003"]);
    expect(mergeCalls(ctx)).toHaveLength(1);
  }, 90_000);

  it("leaves a PR approved before Forge merged them to the person, unless they ask", async () => {
    const ctx = await setup({}, PROTECTED);
    const { prUrl } = await approveQuick(ctx, 1);
    await waitView(ctx, 1, (v) => v.mergeBlocked !== null, "the blocked merge");
    await ctx.restart(() => {
      const db = new Database(join(ctx.root, "home", "forge.db"));
      db.prepare("UPDATE change_request SET approved_commit = NULL, merge_blocked = NULL").run();
      db.close();
      editPr(ctx, prUrl!, { mergeStateStatus: "CLEAN" });
    });
    await polls(ctx, 3);
    expect(mergeCalls(ctx)).toEqual([]);
    expect(await view(ctx, 1)).toMatchObject({ status: "pr_open", needsPerson: true, mergeBlocked: expect.stringContaining("approved before Forge merged") as string });
    expect(await post(ctx, "1/merge")).toMatchObject({ status: 200, body: { status: "merged", mergeBlocked: null } });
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
