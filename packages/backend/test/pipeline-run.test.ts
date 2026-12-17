import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startBackend } from "../src/app.js";
import { parseFrontmatter } from "../src/handoff/frontmatter.js";
import { commonFrontmatter } from "../src/handoff/output-validator.js";
import { Tmux } from "../src/runner/tmux.js";
import { Api, disposeTmux, fakeEnv, makeProject, readTrace, scratch, StubMemory, testConfig, waitFor, type RunDetail, removeScratch } from "./helpers.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(script: Record<string, string[] | string> = {}, overrides: Parameters<typeof testConfig>[1] = {}) {
  const root = scratch();
  const project = makeProject(root);
  const config = testConfig(root, { extraEnv: fakeEnv(root, script), ...overrides });
  const tmux = new Tmux(config.tmuxSocket);
  const memory = new StubMemory([{ id: 1, title: "store seam", type: "decision", content: "Ref: TASK-001/plan", project: "demo-project", createdAt: "now", ref: "TASK-001/plan" }]);
  const backend = await startBackend(config, { memory });
  cleanups.push(() => removeScratch(root));
  cleanups.push(() => disposeTmux(tmux, config.tmuxSocket));
  let closed = false;
  const close = async () => {
    if (!closed) await backend.close();
    closed = true;
  };
  cleanups.push(close);
  return { root, project, config, memory, backend: { ...backend, close }, tmux, api: new Api(backend.url, backend.token) };
}

const sequence = (run: RunDetail) => run.steps.map((s) => `${s.kind}#${s.attempt}:${s.status}`);

function expectValidOutputs(run: RunDetail) {
  for (const step of run.steps) {
    const parsed = parseFrontmatter(readFileSync(step.outputPath, "utf8"));
    expect(parsed.ok, step.outputPath).toBe(true);
    if (parsed.ok) expect(commonFrontmatter.parse(parsed.data)).toMatchObject({ step: step.kind, attempt: step.attempt, status: step.status });
  }
}

describe("pipeline run with a fake claude", () => {
  it("runs plan → design → development → security → e2e → code_review → pr and stops in waiting_review", async () => {
    const ctx = await setup();
    const started = await ctx.api.startRun(ctx.project);
    expect(started).toMatchObject({ status: "running", currentStep: "plan", branch: "feat/TASK-001", baseBranch: "main" });

    const run = await ctx.api.waitForRun(started.id, "waiting_review");
    expect(sequence(run)).toEqual(["plan#1:done", "design#1:done", "development#1:done", "security#1:done", "e2e#1:done", "code_review#1:done", "pr#1:done"]);
    expect(run).toMatchObject({ prUrl: "https://github.com/example/demo-project/pull/7", prNumber: 7, attempts: {}, exitReason: "completed" });
    expectValidOutputs(run);

    // Handoff: each step's input names the earlier steps' outputs; models come from the pipeline.
    const input = (kind: string) => readFileSync(run.steps.find((s) => s.kind === kind)?.inputPath ?? "", "utf8");
    expect(input("design")).toContain(".factory/runs/TASK-001/plan/1/output.md");
    expect(input("pr")).toContain(".factory/runs/TASK-001/e2e/1/evidence/manifest.json");
    // The fake's commits are empty, so the backend assigns no lens.
    expect(input("code_review")).toContain("## Review depth");
    expect(input("code_review")).toContain("- Tier: `passive`");
    expect(input("pr")).toContain(".factory/runs/TASK-001/code_review/1/code-review.md");
    const models = readTrace(ctx.root).filter((t) => t.type === "started").map((t) => `${String(t.kind)}:${String(t.model)}`);
    expect(models).toEqual(["plan:opus", "design:opus", "development:sonnet", "security:opus", "e2e:sonnet", "code_review:opus", "pr:sonnet"]);
    expect(run.memories).toMatchObject({ available: true, items: [{ ref: "TASK-001/plan" }] });
    await waitFor(async () => (await ctx.tmux.listSessions()).length === 0, "all sessions to close");
  });

  it("sends a failed e2e back to development, which recovers", async () => {
    const ctx = await setup({ e2e: ["failed", "done"] });
    const run = await ctx.api.waitForRun((await ctx.api.startRun(ctx.project)).id, "waiting_review");
    expect(sequence(run)).toEqual([
      "plan#1:done",
      "design#1:done",
      "development#1:done",
      "security#1:done",
      "e2e#1:failed",
      "development#2:done",
      "security#2:done",
      "e2e#2:done",
      "code_review#1:done",
      "pr#1:done",
    ]);
    expect(run.attempts).toEqual({ e2e: 1 });
    const devRetry = readFileSync(run.steps[5]?.inputPath ?? "", "utf8");
    expect(devRetry).toContain("The `e2e` step failed (failure 1 of 3 allowed)");
    expect(devRetry).toContain("Fake e2e attempt 1: failed");
    expectValidOutputs(run);
  });

  it("sends a code_review with a standing blocker back to development, which fixes it", async () => {
    const ctx = await setup({ code_review: ["failed", "done"] });
    const run = await ctx.api.waitForRun((await ctx.api.startRun(ctx.project)).id, "waiting_review");
    expect(sequence(run).slice(3)).toEqual(["security#1:done", "e2e#1:done", "code_review#1:failed", "development#2:done", "security#2:done", "e2e#2:done", "code_review#2:done", "pr#1:done"]);
    expect(run.attempts).toEqual({ code_review: 1 });
    const devRetry = readFileSync(run.steps.find((s) => s.kind === "development" && s.attempt === 2)?.inputPath ?? "", "utf8");
    expect(devRetry).toContain("The `code_review` step failed (failure 1 of 3 allowed)");
    expect(devRetry).toContain(".factory/runs/TASK-001/code_review/1/code-review.md");
    expectValidOutputs(run);
  });

  it("hands the run to a person when security keeps failing, without manual intervention", async () => {
    const ctx = await setup({ security: ["failed", "failed", "failed"] });
    const run = await ctx.api.waitForRun((await ctx.api.startRun(ctx.project)).id, "needs_human");
    expect(sequence(run)).toEqual([
      "plan#1:done",
      "design#1:done",
      "development#1:done",
      "security#1:failed",
      "development#2:done",
      "security#2:failed",
      "development#3:done",
      "security#3:failed",
    ]);
    expect(run).toMatchObject({ attempts: { security: 3 }, exitReason: "attempts_exhausted:security", currentStep: "security", prUrl: null });
    await waitFor(async () => (await ctx.tmux.listSessions()).length === 0, "sessions to close");
  });

  it("resumes an exhausted run with a fresh budget for the stuck step", async () => {
    const ctx = await setup({ security: ["failed", "failed", "failed", "done"] });
    const { id } = await ctx.api.startRun(ctx.project);
    await ctx.api.waitForRun(id, "needs_human");
    const resumed = await ctx.api.request("POST", `/runs/${id}/resume`, {});
    expect(resumed.status).toBe(200);
    const run = await ctx.api.waitForRun(id, "waiting_review");
    expect(sequence(run).slice(-4)).toEqual(["security#4:done", "e2e#1:done", "code_review#1:done", "pr#1:done"]);
    expect(run.attempts).toEqual({ security: 0 });
  });

  it("rejects a report whose output.md is invalid and accepts the fixed one", async () => {
    const ctx = await setup({ plan: ["bad-output-then-fix"] });
    const run = await ctx.api.waitForRun((await ctx.api.startRun(ctx.project)).id, "waiting_review");
    expect(readTrace(ctx.root).find((t) => t.type === "first_report")).toMatchObject({ isError: true });
    const plan = await ctx.api.step(run.steps[0]?.id ?? "");
    expect(plan.events.find((e) => e.type === "report_rejected")?.payload.issues).toEqual(["output.md must start with a YAML frontmatter block between --- lines"]);
  });

  it("refuses a development done while make check is red", async () => {
    const ctx = await setup({ development: ["done", "done"] }, { maxStopBlocks: 0 });
    // Break the lint rule in the task branch before development reports.
    const { id } = await ctx.api.startRun(ctx.project);
    const worktree = join(ctx.project, ".worktrees", "TASK-001");
    writeFileSync(join(worktree, "src", "broken.js"), "debugger;\n");
    const run = await ctx.api.waitForRun(id, "needs_human");
    const dev = run.steps.find((s) => s.kind === "development");
    // The report was refused, and with no Stop reminders left the step waits for a person.
    expect(dev).toMatchObject({ status: "needs_human" });
    const events = (await ctx.api.step(dev?.id ?? "")).events;
    expect(String(events.find((e) => e.type === "report_rejected")?.payload.issues)).toContain("`make check` failed");
  }, 40_000);

  it("refuses an e2e done while the project's whole suite is red, also for a case that was there before", async () => {
    const ctx = await setup({}, { maxStopBlocks: 0 });
    const { id } = await ctx.api.startRun(ctx.project);
    writeFileSync(join(ctx.project, ".worktrees", "TASK-001", "e2e-red"), "");
    const run = await ctx.api.waitForRun(id, "needs_human");
    expect(sequence(run).at(-1)).toBe("e2e#1:needs_human");
    const e2e = run.steps.at(-1);
    const issues = String((await ctx.api.step(e2e?.id ?? "")).events.find((e) => e.type === "report_rejected")?.payload.issues);
    expect(issues).toContain("`make e2e` failed");
    expect(issues).toContain("TC-09 an older case");
    expect(issues).toContain("report `failed`");
    expect(readFileSync(e2e?.inputPath ?? "", "utf8")).toContain("`make e2e` exits 0 in the worktree");
  }, 40_000);

  it("checks one report of a step at a time, so two suites never share a worktree", async () => {
    const ctx = await setup({ e2e: ["hang"] });
    const { id } = await ctx.api.startRun(ctx.project);
    const step = await waitFor(async () => (await ctx.api.run(id)).steps.find((s) => s.kind === "e2e" && s.status === "running"), "e2e to run");
    const worktree = join(ctx.project, ".worktrees", "TASK-001");
    // Each run of the suite notes when it starts and ends.
    const makefile = join(worktree, "Makefile");
    writeFileSync(makefile, readFileSync(makefile, "utf8").replace(/^(e2e:.*\n)(?:\t.*\n?)+/m, "$1\t@echo start >> suite.log; sleep 0.3; echo end >> suite.log; exit 1\n"));
    const dir = join(worktree, ".factory", "runs", "TASK-001", "e2e", "1");
    const files = { "test-report.md": "r", "evidence/tc-01.png": "png" };
    mkdirSync(join(dir, "evidence"), { recursive: true });
    for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
    const artifacts = [".factory/runs/TASK-001/e2e/1/test-report.md"];
    const plan = readFileSync(join(worktree, ".factory", "runs", "TASK-001", "plan", "1", "test-plan.md"), "utf8");
    const spec = readFileSync(join(worktree, ".factory", "backlog", "TASK-001.md"), "utf8");
    const unique = (text: string, pattern: RegExp) => [...new Set(text.match(pattern) ?? [])];
    const cases = unique(plan, /\bTC-\d+\b/g).map((tc) => ({ id: tc, frs: ["FR-001"], result: "passed", proves: "the list shows the todo", files: ["tc-01.png"], worst_case: { not_applicable: "The case shows no list or text a user typed." } }));
    const met = (ids: string[]) => ids.map((x) => ({ id: x, verdict: "met", cases: [cases[0]?.id] }));
    const covers = /^\s*-\s*Covers:\s*(.+)$/im.exec(spec)?.[1] ?? "";
    writeFileSync(join(dir, "evidence", "manifest.json"), JSON.stringify({ task: "TASK-001", cases, criteria: met(unique(spec, /\bAC-\d+\b/g)), requirements: met(unique(covers, /\bN?FR-\d+\b/g)) }));
    writeFileSync(join(dir, "output.md"), `---\nstep: e2e\ntask: TASK-001\nattempt: 1\nstatus: done\nsummary: Done.\nartifacts: [${artifacts[0] ?? ""}]\ntests: { total: ${cases.length}, passed: ${cases.length}, failed: 0 }\n---\n`);
    const report = () => ctx.backend.service.report(step.id, { status: "done", summary: "Done.", artifacts });
    const answers = await Promise.all([report(), report()]);
    expect(answers.map((a) => a.message).join("\n")).toContain("`make e2e` failed");
    expect(readFileSync(join(worktree, "suite.log"), "utf8").trim().split("\n")).toEqual(["start", "end", "start", "end"]);
  }, 40_000);

  it("stops the suite with the backend, and does not count it as a refused report", async () => {
    const ctx = await setup({}, { maxStopBlocks: 0 });
    const { id } = await ctx.api.startRun(ctx.project);
    const worktree = join(ctx.project, ".worktrees", "TASK-001");
    writeFileSync(join(worktree, "e2e-slow"), "");
    await waitFor(() => existsSync(join(worktree, "e2e-started")), "the suite to start");
    const closing = Date.now();
    await ctx.backend.close();
    expect(Date.now() - closing).toBeLessThan(10_000);
    const again = await startBackend(ctx.config, { memory: ctx.memory });
    cleanups.push(() => again.close());
    const api = new Api(again.url, again.token);
    const step = (await api.run(id)).steps.at(-1);
    const types = (await api.step(step?.id ?? "")).events.map((e) => e.type);
    expect(step?.kind).toBe("e2e");
    expect(types).toContain("report_interrupted");
    expect(types).not.toContain("report_rejected");
  }, 40_000);

  it("blocks on a blocked step and records why", async () => {
    const ctx = await setup({ design: ["blocked"] });
    const run = await ctx.api.waitForRun((await ctx.api.startRun(ctx.project)).id, "needs_human");
    expect(run).toMatchObject({ exitReason: "blocked:design", currentStep: "design" });
  });

  it("takes the person's answer to a blocked step: the step runs again with it, and the later steps get it too", async () => {
    const ctx = await setup({ design: ["blocked", "done"] });
    const { id } = await ctx.api.startRun(ctx.project);
    const blocked = await ctx.api.waitForRun(id, "needs_human");
    const question = blocked.steps.at(-1)?.summary ?? "";
    expect(question).not.toBe("");

    // An empty answer is not an answer, and the run keeps waiting.
    expect((await ctx.api.request("POST", `/runs/${id}/resume`, { answer: "   " })).status).toBe(400);
    expect((await ctx.api.run(id)).status).toBe("needs_human");

    const answer = "Accept the exception: 256 KB on this route only.";
    expect((await ctx.api.request("POST", `/runs/${id}/resume`, { answer })).status).toBe(200);
    const run = await ctx.api.waitForRun(id, "waiting_review");
    expect(sequence(run).slice(0, 3)).toEqual(["plan#1:done", "design#1:blocked", "design#2:done"]);
    const input = (kind: string, attempt: number) => readFileSync(run.steps.find((s) => s.kind === kind && s.attempt === attempt)?.inputPath ?? "", "utf8");
    for (const text of [input("design", 2), input("development", 1), input("pr", 1)]) {
      expect(text).toContain("## Decisions by the person");
      expect(text).toContain(answer);
      expect(text).toContain(question.split("\n")[0]);
      expect(text).toContain(".factory/runs/TASK-001/design/1/output.md");
    }
    expect(input("design", 1)).not.toContain("Decisions by the person");
    expect(run.events.find((e) => e.payload.answer)?.payload).toMatchObject({ step: "design", answer, question });

    // Nothing waits for an answer any more: it is refused, not dropped in silence.
    const late = await ctx.api.request("POST", `/runs/${id}/resume`, { answer });
    expect(late.status).toBe(409);
  }, 40_000);

  it("refuses an answer while the step's session is live: that one is answered in its terminal", async () => {
    const ctx = await setup({ plan: ["hang"] });
    const { id } = await ctx.api.startRun(ctx.project);
    await waitFor(async () => (await ctx.tmux.listSessions()).length === 1, "plan session");
    const res = await ctx.api.request("POST", `/runs/${id}/resume`, { answer: "Go on" });
    expect(res.status).toBe(409);
    expect((res.body as { message: string }).message).toContain("terminal");
    expect((await ctx.api.run(id)).events.some((e) => e.payload.answer)).toBe(false);
    // Without an answer, resume still says there is nothing to relaunch.
    expect((await ctx.api.request("POST", `/runs/${id}/resume`, {})).status).toBe(200);
  }, 40_000);

  it("cancels a run and closes its live session", async () => {
    const ctx = await setup({ plan: ["hang"] });
    const { id } = await ctx.api.startRun(ctx.project);
    await waitFor(async () => (await ctx.tmux.listSessions()).length === 1, "plan session");
    expect((await ctx.api.request("POST", `/runs/${id}/cancel`, {})).status).toBe(200);
    const run = await ctx.api.waitForRun(id, "cancelled");
    expect(run.steps[0]).toMatchObject({ status: "failed", exitReason: "cancelled" });
    await waitFor(async () => (await ctx.tmux.listSessions()).length === 0, "session to close");
  });

  it("refuses a second open run for the same task", async () => {
    const ctx = await setup({ plan: ["hang"] });
    await ctx.api.startRun(ctx.project);
    expect((await ctx.api.request("POST", "/runs", { projectPath: ctx.project, taskId: "TASK-001" })).status).toBe(409);
    expect(await ctx.api.runs()).toHaveLength(1);
  });

  it("refuses a project Claude Code does not trust yet", async () => {
    const ctx = await setup({}, { checkTrust: true });
    const res = await ctx.api.request("POST", "/runs", { projectPath: ctx.project, taskId: "TASK-001" });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain("does not trust");
    writeFileSync(join(ctx.root, "claude.json"), JSON.stringify({ projects: { [ctx.root]: { hasTrustDialogAccepted: true } } }));
    expect((await ctx.api.request("POST", "/runs", { projectPath: ctx.project, taskId: "TASK-001" })).status).toBe(201);
  });

  it("refuses a task whose dependencies are not merged yet, and accepts it once they are", async () => {
    const ctx = await setup();
    const res = await ctx.api.request("POST", "/runs", { projectPath: ctx.project, taskId: "TASK-002" });
    expect(res.status).toBe(400);
    expect((res.body as { message: string }).message).toBe(
      "TASK-002 depends on TASK-001, which is not merged into main yet. Merge its pull request, update main in the project and run again.",
    );
    // A squash merge leaves a commit that names the task, like the PR titles the pr step writes.
    execFileSync("git", ["-C", ctx.project, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "feat: add and list todos (TASK-001) (#1)"]);
    expect((await ctx.api.request("POST", "/runs", { projectPath: ctx.project, taskId: "TASK-002" })).status).toBe(201);
  });

  it("refuses a task whose dependency has a run that has not finished, even before that run commits", async () => {
    const ctx = await setup({ plan: ["wait-release"] });
    const first = await ctx.api.startRun(ctx.project, "TASK-001");
    // feat/TASK-001 exists and has no commits yet, so git alone would call it merged.
    const res = await ctx.api.request("POST", "/runs", { projectPath: ctx.project, taskId: "TASK-002" });
    expect(res.status).toBe(400);
    expect((res.body as { message: string }).message).toContain("TASK-002 depends on TASK-001, which is not merged into main yet.");
    expect((await ctx.api.runs()).map((r) => r.id)).toEqual([first.id]);
  });

  it("starts a task from the latest origin/<base>, pulling what was merged on GitHub into a clean checkout", async () => {
    const ctx = await setup({ plan: ["done"] });
    const origin = join(ctx.root, "origin.git");
    const run = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" });
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    run(ctx.project, "remote", "add", "origin", origin);
    run(ctx.project, "push", "-q", "-u", "origin", "main");
    // Someone merges on GitHub: origin/main gets a commit the local checkout does not have.
    const other = join(ctx.root, "other-clone");
    execFileSync("git", ["clone", "-q", origin, other]);
    writeFileSync(join(other, "MERGED.md"), "merged on GitHub\n");
    run(other, "add", "MERGED.md");
    run(other, "commit", "-qm", "merged elsewhere");
    run(other, "push", "-q", "origin", "main");

    const started = await ctx.api.startRun(ctx.project);
    const detail = await ctx.api.run(started.id);
    expect(existsSync(join(ctx.project, ".worktrees", "TASK-001", "MERGED.md"))).toBe(true);
    expect(existsSync(join(ctx.project, "MERGED.md"))).toBe(true);
    expect(detail.events.some((e) => e.type === "base_updated")).toBe(true);
  });

  it("still starts a task when the checkout cannot be updated, and says why", async () => {
    const ctx = await setup({ plan: ["done"] });
    const origin = join(ctx.root, "origin.git");
    const run = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" });
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    run(ctx.project, "remote", "add", "origin", origin);
    run(ctx.project, "push", "-q", "-u", "origin", "main");
    const other = join(ctx.root, "other-clone");
    execFileSync("git", ["clone", "-q", origin, other]);
    writeFileSync(join(other, "MERGED.md"), "x\n");
    run(other, "add", "MERGED.md");
    run(other, "commit", "-qm", "merged elsewhere");
    run(other, "push", "-q", "origin", "main");
    // The person is editing a tracked file in the checkout.
    writeFileSync(join(ctx.project, "Makefile"), `${readFileSync(join(ctx.project, "Makefile"), "utf8")}\n# local edit\n`);

    const started = await ctx.api.startRun(ctx.project);
    const detail = await ctx.api.run(started.id);
    expect(detail.events.find((e) => e.type === "base_not_updated")?.payload).toMatchObject({ why: "the project checkout has uncommitted changes" });
    expect(existsSync(join(ctx.project, "MERGED.md"))).toBe(false);
  });

  it("accepts a dependency merged with a merge commit", async () => {
    const ctx = await setup();
    const git = (...args: string[]) => execFileSync("git", ["-C", ctx.project, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args]);
    git("switch", "-q", "-c", "feat/TASK-001");
    git("commit", "-q", "--allow-empty", "-m", "feat: work");
    git("switch", "-q", "main");
    expect((await ctx.api.request("POST", "/runs", { projectPath: ctx.project, taskId: "TASK-002" })).status).toBe(400);
    git("merge", "-q", "--no-ff", "-m", "Merge branch feat/TASK-001", "feat/TASK-001");
    expect((await ctx.api.request("POST", "/runs", { projectPath: ctx.project, taskId: "TASK-002" })).status).toBe(201);
  });

  it("rejects a project whose pipeline.yaml is invalid", async () => {
    const ctx = await setup();
    writeFileSync(join(ctx.project, ".factory", "pipeline.yaml"), "version: 1\nsteps: [{ id: deploy }]\n");
    const res = await ctx.api.request("POST", "/runs", { projectPath: ctx.project, taskId: "TASK-001" });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('unknown step \\"deploy\\"');
    expect(await ctx.tmux.listSessions()).toEqual([]);
  });
});
