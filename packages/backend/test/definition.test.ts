import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DefinitionModeSuggestion, DefinitionView } from "@forge/shared";
import { afterEach, describe, expect, it } from "vitest";
import { startBackend, type Backend } from "../src/app.js";
import { Tmux } from "../src/runner/tmux.js";
import type { ForgeConfig } from "../src/config.js";
import { Api, disposeTmux, FAKE_GH, fakeEnv, PLUGIN, readTrace, scratch, StubMemory, testConfig, waitFor, removeScratch } from "./helpers.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const IDEA = "A link shortener for a small team: paste a URL, get a short link, see how often it was opened.";

/** An empty clone of a new GitHub repo: no commits, an `origin` remote (a local bare repo here). */
async function setup(script: Record<string, string[]> = {}, overrides: Partial<ForgeConfig> = {}) {
  const root = scratch();
  const repo = join(root, "shortener");
  const origin = join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", origin);
  const ghState = join(root, "gh.json");
  writeFileSync(ghState, JSON.stringify({ login: "sd8956", prs: {}, logs: {} }));
  process.env.FAKE_GH_STATE = ghState;
  const config = testConfig(root, { extraEnv: { ...fakeEnv(root, script), FAKE_GH_STATE: ghState }, ghBin: FAKE_GH, ...overrides });
  const tmux = new Tmux(config.tmuxSocket);
  const memory = new StubMemory();
  let backend: Backend = await startBackend(config, { memory });
  cleanups.push(() => removeScratch(root));
  cleanups.push(() => disposeTmux(tmux, config.tmuxSocket));
  cleanups.push(() => backend.close());
  const api = () => new Api(backend.url, backend.token);
  const restart = async () => {
    await backend.close();
    backend = await startBackend({ ...config, port: Number(new URL(backend.url).port) }, { memory });
  };
  return { root, repo, origin, git, api, restart, ghState, release: () => writeFileSync(join(root, "release"), "") };
}

async function begin(ctx: Awaited<ReturnType<typeof setup>>): Promise<DefinitionView> {
  const res = await ctx.api().request("POST", "/definitions", { path: ctx.repo, idea: IDEA });
  if (res.status !== 201) throw new Error(`begin failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as DefinitionView;
}

/**
 * A `gh` that handles `gh repo create` (recording its arguments; with GH_CREATE_FAIL it adds origin, then fails like
 * gh does) and hands every other command to the fake gh. Origin is a local bare repository: nothing reaches GitHub.
 */
function repoCreatingGh(root: string): { bin: string; calls: () => string[][]; remote: string } {
  const bin = join(root, "gh-wrapper");
  const remote = join(root, "github-remote.git");
  const log = join(root, "gh-create.jsonl");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const { appendFileSync, existsSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] !== "repo") {
  try { process.stdout.write(execFileSync(${JSON.stringify(FAKE_GH)}, args, { encoding: "utf8" })); } catch (e) { process.stderr.write(String(e.stderr ?? e)); process.exit(1); }
  process.exit(0);
}
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const source = args[args.indexOf("--source") + 1];
execFileSync("git", ["-C", source, "remote", "add", "origin", ${JSON.stringify(remote)}]);
if (existsSync(${JSON.stringify(join(root, "gh-fail"))})) { process.stderr.write("HTTP 401: Bad credentials (https://api.github.com/user)\\n"); process.exit(1); }
execFileSync("git", ["-C", source, "push", "-q", "-u", "origin", "HEAD"]);
process.stdout.write("https://github.com/sd8956/" + args[2] + "\\n");
`,
  );
  chmodSync(bin, 0o755);
  return { bin, remote, calls: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) : []) };
}

const view = async (ctx: Awaited<ReturnType<typeof setup>>, projectId: string) => (await ctx.api().request("GET", `/projects/${projectId}/definition`)).body as DefinitionView;
const stageOf = (v: DefinitionView, stage: string) => v.stages.find((s) => s.stage === stage)!;
const waitStage = async (ctx: Awaited<ReturnType<typeof setup>>, projectId: string, stage: string, status: string) => {
  let last: DefinitionView | undefined;
  try {
    return await waitFor(async () => {
      last = await view(ctx, projectId);
      return stageOf(last, stage).status === status ? last : undefined;
    }, `${stage} to be ${status}`);
  } catch (error) {
    // Say where it stopped: the stage row and the last thing its session did.
    const trace = readTrace(ctx.root).slice(-4).map((t) => JSON.stringify({ type: t.type, kind: t.kind, text: t.text ?? t.message }).slice(0, 200));
    const stepId = last ? stageOf(last, stage).stepId : null;
    const launch = stepId ? (await ctx.api().step(stepId)).events.filter((e) => e.type === "transition" || e.type === "launch_error").map((e) => JSON.stringify(e.payload).slice(0, 300)) : [];
    throw new Error(`${String(error)}; stage ${JSON.stringify(last ? stageOf(last, stage) : null)}; launch ${JSON.stringify(launch)}; trace ${JSON.stringify(trace)}`, { cause: error });
  }
};

describe("project definition with fake claude", () => {
  it("runs the six stages from an empty repo, each behind the person's gate, and opens the definition PR", async () => {
    const ctx = await setup();
    const started = await begin(ctx);
    const id = started.projectId;
    // Without a mode, a definition is for a new project.
    expect(started.mode).toBe("new");
    expect(readFileSync(join(started.worktreePath, ".factory", "runs", `DEF-${id.slice(0, 8)}`, "def_intake", "1", "input.md"), "utf8")).not.toContain("existing project");
    expect(started.stages.map((s) => `${s.stage}:${s.status}`)).toEqual(["intake:running", "requirements:pending", "architecture:pending", "test_strategy:pending", "design:pending", "backlog:pending"]);

    // Forge's template is in the worktree; the person's checkout stays clean.
    expect(ctx.git("-C", started.worktreePath, "log", "--format=%s")).toBe("chore: add the project conventions\nchore: start the project\n");
    expect(ctx.git("status", "--porcelain")).toBe("");

    const summaries: Record<string, string> = { intake: "shortener · web", requirements: "2 FR · 1 NFR", architecture: "1 ADR · STRIDE", test_strategy: "Test strategy ready", design: "2 screens", backlog: "1 task" };
    for (const stage of ["intake", "requirements", "architecture", "test_strategy", "design", "backlog"]) {
      const inReview = await waitStage(ctx, id, stage, "in_review");
      expect(stageOf(inReview, stage).summary).toBe(summaries[stage]);
      // Every file carries a version, so the panel reloads a document or a screen when a session rewrites it.
      expect(Object.keys(inReview.fileVersions).sort()).toEqual([...inReview.files].sort());
      // Nothing moves on until the person decides.
      const next = inReview.stages[inReview.stages.findIndex((s) => s.stage === stage) + 1];
      if (next) expect(next.status).toBe("pending");
      if (stage === "design") {
        const early = await ctx.api().request("POST", `/projects/${id}/definition/design/approve`);
        expect(early).toMatchObject({ status: 409, body: { message: "Approve every screen first: index.html, stats.html" } });
        for (const screen of ["index.html", "stats.html"]) expect((await ctx.api().request("POST", `/projects/${id}/definition/screens/approve`, { screen })).status).toBe(200);
      }
      const approved = await ctx.api().request("POST", `/projects/${id}/definition/${stage}/approve`);
      expect(approved.status).toBe(200);
      expect(stageOf(approved.body as DefinitionView, stage)).toMatchObject({ status: "approved", commit: expect.stringMatching(/^[0-9a-f]{7,}$/) as string });
    }

    const done = await waitFor(async () => {
      const v = await view(ctx, id);
      return v.prUrl ? v : undefined;
    }, "the definition PR");
    expect(done.prUrl).toMatch(/^https:\/\/github\.com\/example\/repo\/pull\/\d+$/);
    const gh = JSON.parse(readFileSync(ctx.ghState, "utf8")) as { prs: Record<string, { headRefName: string; title: string }> };
    expect(Object.values(gh.prs)).toEqual([expect.objectContaining({ headRefName: "forge/definition", title: "docs: project definition" })]);
    // A new repository has no base branch on GitHub yet; Forge pushes it so the PR has a base.
    expect(execFileSync("git", ["-C", ctx.origin, "branch", "--list"], { encoding: "utf8" }).split("\n").map((b) => b.replace("*", "").trim()).filter(Boolean).sort()).toEqual(["forge/definition", "main"]);
    expect(ctx.git("-C", done.worktreePath, "log", "--format=%s", "-6").trim().split("\n")).toEqual([
      "docs(definition): approve the backlog",
      "docs(definition): approve the design",
      "docs(definition): approve the test strategy",
      "docs(definition): approve the architecture",
      "docs(definition): approve the requirements",
      "docs(definition): approve the intake",
    ]);
    // Forge merges only change requests: a definition PR that GitHub could merge waits for the person.
    const calls = () => readFileSync(`${ctx.ghState}.calls`, "utf8").trim().split("\n").map((line) => (JSON.parse(line) as string[]).slice(0, 2).join(" "));
    const looks = calls().filter((c) => c === "pr view").length;
    await waitFor(() => calls().filter((c) => c === "pr view").length >= looks + 3, "three more looks at the definition PR");
    expect(calls()).not.toContain("pr merge");
    // The person merges the PR on GitHub: the watcher pulls main into the clone and drops the worktree.
    execFileSync("git", ["-C", ctx.origin, "update-ref", "refs/heads/main", "refs/heads/forge/definition"]);
    const prNumber = done.prUrl!.split("/").at(-1)!;
    const state = JSON.parse(readFileSync(ctx.ghState, "utf8")) as { prs: Record<string, { state: string }> };
    state.prs[prNumber]!.state = "MERGED";
    writeFileSync(ctx.ghState, JSON.stringify(state));
    const merged = await waitFor(async () => {
      const v = await view(ctx, id);
      return v.mergedAt ? v : undefined;
    }, "the definition merge");
    expect(ctx.git("log", "-1", "--format=%s")).toBe("docs(definition): approve the backlog\n");
    expect(readFileSync(join(ctx.repo, ".factory", "backlog", "TASK-001.md"), "utf8")).toContain("# TASK-001");
    expect(existsSync(done.worktreePath)).toBe(false);
    expect(merged.files).toContain(".factory/requirements.md");
    expect(((await ctx.api().request("GET", "/projects")).body as { id: string; name: string }[]).find((p) => p.id === id)?.name).toBe("shortener");
    const served = await fetch(`${ctx.api().url}/projects/${id}/definition/files/requirements.md`, { headers: { "x-forge-token": ctx.api().token } });
    expect(served.status).toBe(200);

    // The project keeps only its own files: Forge's agents, skills, pipeline and settings stay in the plugin.
    expect(existsSync(join(ctx.repo, ".claude", "agents"))).toBe(false);
    expect(readdirSync(join(ctx.repo, ".claude", "skills"))).toEqual(["repo-conventions"]);
    for (const path of [".factory/pipeline.yaml", ".factory/steps", ".factory/orchestrator.settings.json"]) expect(existsSync(join(ctx.repo, path)), path).toBe(false);
    expect(existsSync(join(ctx.repo, ".semgrep", "forge.yml"))).toBe(true);
    // Every stage ran as its own agent, in the definition worktree, reporting with report_stage.
    const reports = readTrace(ctx.root).filter((t) => t.type === "report_step");
    expect(reports.map((r) => r.kind)).toEqual(["def_intake", "def_requirements", "def_architecture", "def_test_strategy", "def_design", "def_backlog"]);
    expect(reports.every((r) => r.isError === false)).toBe(true);
    expect(readTrace(ctx.root).filter((t) => t.type === "started").map((t) => t.agent)).toEqual([
      "forge:forge-def-intake",
      "forge:forge-def-requirements",
      "forge:forge-def-architecture",
      "forge:forge-def-test-strategy",
      "forge:forge-def-design",
      "forge:forge-def-backlog",
    ]);
    expect(readTrace(ctx.root).filter((t) => t.type === "started").every((t) => t.pluginDir === PLUGIN)).toBe(true);
  }, 120_000);

  it("serves the documents and an isolated prototype, never handoffs, settings or files outside .factory/", async () => {
    const ctx = await setup();
    const { projectId: id } = await begin(ctx);
    for (const stage of ["intake", "requirements", "architecture", "test_strategy"]) {
      await waitStage(ctx, id, stage, "in_review");
      await ctx.api().request("POST", `/projects/${id}/definition/${stage}/approve`);
    }
    await waitStage(ctx, id, "design", "in_review");
    const get = (path: string) => fetch(`${ctx.api().url}/projects/${id}/definition/files/${path}`, { headers: { "x-forge-token": ctx.api().token } });
    const requirements = await get("requirements.md");
    expect(requirements.status).toBe(200);
    expect(await requirements.text()).toContain("### FR-001 Shorten a link");
    const screen = await get("prototype/index.html");
    expect(screen.headers.get("content-security-policy")).toBe("default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; sandbox allow-scripts");
    expect(screen.headers.get("content-type")).toBe("text/html; charset=utf-8");
    for (const path of ["steps/definition.settings.json", "runs/x/output.md", "..%2Fpackage.json", "missing.md"]) expect((await get(path)).status).toBe(404);
  }, 90_000);

  it("relaunches a stage with the person's changes, keeping what was approved", async () => {
    const ctx = await setup();
    const { projectId: id } = await begin(ctx);
    await waitStage(ctx, id, "intake", "in_review");
    await ctx.api().request("POST", `/projects/${id}/definition/intake/approve`);
    const review = await waitStage(ctx, id, "requirements", "in_review");
    const firstStep = stageOf(review, "requirements").stepId;

    const changed = await ctx.api().request("POST", `/projects/${id}/definition/requirements/changes`, { feedback: "Add a requirement for expiring links" });
    expect(changed.status).toBe(200);
    const again = await waitStage(ctx, id, "requirements", "in_review");
    expect(stageOf(again, "requirements").stepId).not.toBe(firstStep);
    expect(stageOf(again, "intake")).toMatchObject({ status: "approved" });
    expect(readFileSync(join(again.worktreePath, ".factory", "requirements.md"), "utf8")).toContain("Changed after review: Add a requirement for expiring links");
    expect(again.fileVersions[".factory/requirements.md"]).toBeGreaterThan(review.fileVersions[".factory/requirements.md"]!);
    // The relaunched session saw the request and its earlier report.
    const input = readFileSync(join(again.worktreePath, ".factory", "runs", `DEF-${id.slice(0, 8)}`, "def_requirements", "2", "input.md"), "utf8");
    expect(input).toContain("## Changes the person asked for");
    expect(input).toContain("def_requirements/1/output.md");
    expect((await ctx.api().request("POST", `/projects/${id}/definition/intake/changes`, { feedback: "too late" })).status).toBe(409);
  }, 90_000);

  it("rejects a report whose files do not pass, and the session fixes them", async () => {
    const ctx = await setup({ def_intake: ["def-invalid-then-fix"] });
    const { projectId: id } = await begin(ctx);
    await waitStage(ctx, id, "intake", "in_review");
    const rejected = readTrace(ctx.root).find((t) => t.type === "def_rejected") as { isError: boolean; text: string };
    expect(rejected.isError).toBe(true);
    expect(rejected.text).toContain(".factory/project.yaml is missing");
  }, 60_000);

  it("never lets a stage write outside .factory/", async () => {
    const ctx = await setup({ def_intake: ["write-outside"] });
    const { projectId: id } = await begin(ctx);
    await waitStage(ctx, id, "intake", "in_review");
    const guard = readTrace(ctx.root).find((t) => t.type === "guard") as { outside: { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } }; inside: unknown };
    expect(guard.outside.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(guard.outside.hookSpecificOutput.permissionDecisionReason).toContain("writes only inside");
    expect(guard.inside).toBeNull();
  }, 60_000);

  it("survives a restart mid-stage, and a session that ends without a report can be retried", async () => {
    const ctx = await setup({ def_intake: ["wait-release"], def_requirements: ["exit-without-report", "done"] });
    const { projectId: id } = await begin(ctx);
    await ctx.restart();
    expect(stageOf(await view(ctx, id), "intake").status).toBe("running");
    ctx.release();
    await waitStage(ctx, id, "intake", "in_review");
    await ctx.api().request("POST", `/projects/${id}/definition/intake/approve`);

    const failed = await waitStage(ctx, id, "requirements", "pending");
    expect(stageOf(failed, "requirements").lastError).toContain("ended without a valid report");
    expect((await ctx.api().request("POST", `/projects/${id}/definition/architecture/retry`)).status).toBe(409);
    expect((await ctx.api().request("POST", `/projects/${id}/definition/requirements/retry`)).status).toBe(200);
    await waitStage(ctx, id, "requirements", "in_review");
  }, 90_000);

  it("suggests the existing mode for a repository with code, and the new mode for an empty one", async () => {
    const ctx = await setup();
    const suggest = async (path: string) => {
      const { mode, codeFiles } = (await ctx.api().request("GET", `/definitions/mode?path=${encodeURIComponent(path)}`)).body as DefinitionModeSuggestion;
      return { mode, codeFiles };
    };
    // It also says what is at the path, so the form can say what Forge will set up.
    expect((await ctx.api().request("GET", `/definitions/mode?path=${encodeURIComponent(ctx.repo)}`)).body).toEqual({
      mode: "new",
      codeFiles: 0,
      folder: { exists: true, git: true, empty: false, origin: true, trusted: false },
    });
    expect(await suggest(ctx.repo)).toEqual({ mode: "new", codeFiles: 0 });
    // README, LICENSE, .gitignore and .github/ are what a new GitHub repository starts with: still new.
    for (const [path, content] of [["README.md", "# Shortener\n"], ["LICENSE", "MIT\n"], [".gitignore", "dist/\n"], [".github/workflows/ci.yml", "on: push\n"]] as const) {
      mkdirSync(join(ctx.repo, path, ".."), { recursive: true });
      writeFileSync(join(ctx.repo, path), content);
    }
    ctx.git("add", ".");
    expect(await suggest(ctx.repo)).toEqual({ mode: "new", codeFiles: 0 });
    mkdirSync(join(ctx.repo, "src"));
    writeFileSync(join(ctx.repo, "src", "server.js"), "export {};\n");
    writeFileSync(join(ctx.repo, "package.json"), "{}\n");
    ctx.git("add", ".");
    expect(await suggest(ctx.repo)).toEqual({ mode: "existing", codeFiles: 2 });
    // Untracked code counts too (it is the project's code; starting asks to commit it first).
    writeFileSync(join(ctx.repo, "src", "extra.js"), "export {};\n");
    expect(await suggest(ctx.repo)).toEqual({ mode: "existing", codeFiles: 3 });
    // A folder that is not a repository is new (starting says why it cannot).
    expect(await suggest(join(ctx.root, "nope"))).toEqual({ mode: "new", codeFiles: 0 });
    expect((await ctx.api().request("GET", "/definitions/mode")).status).toBe(400);
  }, 60_000);

  it("defines an existing project: stages read its code, its own files stay, and the mode is stored", async () => {
    const ctx = await setup();
    // An existing project needs its code committed: the definition worktree branches from it.
    expect((await ctx.api().request("POST", "/definitions", { path: ctx.repo, idea: IDEA, mode: "existing" })).body).toMatchObject({ message: expect.stringContaining("has no commit yet") as string });
    const own = {
      "package.json": '{"name":"shortener","scripts":{"test":"node --test"}}\n',
      "src/server.js": "export {};\n",
      ".gitignore": "dist/\nnode_modules/\n",
      ".semgrep/forge.yml": "rules: [ours]\n",
      ".claude/skills/repo-conventions/SKILL.md": "---\nname: repo-conventions\n---\nOur conventions.\n",
    };
    for (const [path, content] of Object.entries(own)) {
      mkdirSync(join(ctx.repo, path, ".."), { recursive: true });
      writeFileSync(join(ctx.repo, path), content);
    }
    ctx.git("add", ".");
    ctx.git("commit", "-q", "-m", "feat: the shortener");
    expect((await ctx.api().request("POST", "/definitions", { path: ctx.repo, idea: IDEA, mode: "sideways" })).status).toBe(400);
    // Code that is not committed would be invisible to the stages: refuse it rather than define stale code.
    writeFileSync(join(ctx.repo, "untracked.js"), "export {};\n");
    expect((await ctx.api().request("POST", "/definitions", { path: ctx.repo, idea: IDEA, mode: "existing" })).body).toMatchObject({ message: expect.stringContaining("uncommitted") as string });
    rmSync(join(ctx.repo, "untracked.js"));
    // An unstaged change is named in full (its status starts with a space).
    writeFileSync(join(ctx.repo, "src/server.js"), "export const changed = true;\n");
    expect((await ctx.api().request("POST", "/definitions", { path: ctx.repo, idea: IDEA, mode: "existing" })).body).toMatchObject({ message: expect.stringContaining("(src/server.js)") as string });
    ctx.git("checkout", "--", "src/server.js");

    const res = await ctx.api().request("POST", "/definitions", { path: ctx.repo, idea: IDEA, mode: "existing" });
    expect(res.status).toBe(201);
    const started = res.body as DefinitionView;
    expect(started.mode).toBe("existing");
    expect((await view(ctx, started.projectId)).mode).toBe("existing");
    // Forge only appends the .gitignore lines it needs; the project's rules and conventions stay as they were.
    expect(ctx.git("-C", started.worktreePath, "log", "--format=%s")).toBe("chore: add the project conventions\nfeat: the shortener\n");
    const worktree = (path: string) => readFileSync(join(started.worktreePath, path), "utf8");
    expect(worktree(".gitignore")).toBe("dist/\nnode_modules/\n.worktrees/\n.factory/runs/\ntest-results/\nplaywright-report/\n");
    for (const path of [".semgrep/forge.yml", ".claude/skills/repo-conventions/SKILL.md", "package.json"] as const) expect(worktree(path)).toBe(own[path]);
    expect(ctx.git("status", "--porcelain")).toBe("");

    await waitStage(ctx, started.projectId, "intake", "in_review");
    const input = worktree(join(".factory", "runs", `DEF-${started.projectId.slice(0, 8)}`, "def_intake", "1", "input.md"));
    expect(input).toContain("## This is an existing project");
    expect(input).toContain("Read the code first (README, manifests, layout, scripts, tests, CI)");
  }, 60_000);

  it("refuses, for an existing project, a folder that is not a repo; and any folder already defined", async () => {
    const ctx = await setup();
    const post = (body: Record<string, unknown>) => ctx.api().request("POST", "/definitions", { idea: IDEA, ...body });
    expect((await post({ path: join(ctx.root, "nope"), mode: "existing" })).body).toMatchObject({ message: expect.stringContaining("Not a directory") as string });
    mkdirSync(join(ctx.root, "plain"));
    expect((await post({ path: join(ctx.root, "plain"), mode: "existing" })).body).toMatchObject({ message: expect.stringContaining("Not a git repository") as string });
    expect(existsSync(join(ctx.root, "nope"))).toBe(false);
    expect(existsSync(join(ctx.root, "plain", ".git"))).toBe(false);
    // A new project is set up, but only in an existing parent, and never over a file.
    writeFileSync(join(ctx.root, "a-file"), "");
    expect((await post({ path: join(ctx.root, "a-file") })).body).toMatchObject({ message: expect.stringContaining("Not a directory") as string });
    expect((await post({ path: join(ctx.root, "missing", "deeper") })).body).toMatchObject({ message: expect.stringContaining("Not a directory") as string });
    expect(existsSync(join(ctx.root, "missing"))).toBe(false);
    await begin(ctx);
    expect((await ctx.api().request("POST", "/definitions", { path: ctx.repo, idea: IDEA })).body).toMatchObject({ message: expect.stringContaining("already has a definition") as string });
  }, 60_000);

  it("sets up a new project in a folder that does not exist yet: the folder, git, a README and the first commit", async () => {
    const ctx = await setup();
    const path = join(ctx.root, "fresh-app");
    expect(((await ctx.api().request("GET", `/definitions/mode?path=${encodeURIComponent(path)}`)).body as DefinitionModeSuggestion).folder).toEqual({ exists: false, git: false, empty: false, origin: false, trusted: false });
    const res = await ctx.api().request("POST", "/definitions", { path, idea: IDEA });
    expect(res.status).toBe(201);
    const started = res.body as DefinitionView;
    expect(started.setup).toEqual({ createdFolder: true, initializedGit: true, initialCommit: true, github: null, trusted: false });
    expect(started.repoPath).toBe(path);
    const git = (...args: string[]) => execFileSync("git", ["-C", path, ...args], { encoding: "utf8" });
    expect(git("rev-parse", "--abbrev-ref", "HEAD")).toBe("main\n");
    expect(git("log", "--format=%s", "main")).toBe("chore: start the project\n");
    expect(git("-C", started.worktreePath, "log", "--format=%s")).toBe("chore: add the project conventions\nchore: start the project\n");
    expect(readFileSync(join(path, "README.md"), "utf8")).toBe(`# fresh-app\n\n${IDEA}\n`);
    expect(git("status", "--porcelain")).toBe("");
    // Nobody asked to trust it: Claude Code's config is untouched.
    expect(existsSync(join(ctx.root, "claude.json"))).toBe(false);
    // The response says what was set up; a later view does not repeat it.
    expect((await view(ctx, started.projectId)).setup).toBeUndefined();
    await waitStage(ctx, started.projectId, "intake", "in_review");
  }, 60_000);

  it("initialises an existing folder that is not a repository, for a new project", async () => {
    const ctx = await setup();
    const path = join(ctx.root, "plain");
    mkdirSync(path);
    writeFileSync(join(path, "notes.txt"), "kept, not committed\n");
    const res = await ctx.api().request("POST", "/definitions", { path, idea: IDEA });
    expect(res.status).toBe(201);
    expect((res.body as DefinitionView).setup).toEqual({ createdFolder: false, initializedGit: true, initialCommit: true, github: null, trusted: false });
    expect(execFileSync("git", ["-C", path, "ls-files"], { encoding: "utf8" })).toBe("README.md\n");
    expect(readFileSync(join(path, "notes.txt"), "utf8")).toBe("kept, not committed\n");
  }, 60_000);

  it("keeps an empty clone as it was: no README, an empty first commit, nothing set up", async () => {
    const ctx = await setup();
    const started = await begin(ctx);
    expect(started.setup).toEqual({ createdFolder: false, initializedGit: false, initialCommit: true, github: null, trusted: false });
    expect(existsSync(join(ctx.repo, "README.md"))).toBe(false);
  }, 60_000);

  it("trusts in Claude Code only a folder Forge creates (or an empty one), keeping every other key", async () => {
    const ctx = await setup({}, { checkTrust: true });
    const claude = join(ctx.root, "claude.json");
    const before = { theme: "dark", projects: { "/elsewhere": { hasTrustDialogAccepted: true, allowedTools: ["Bash"] } } };
    writeFileSync(claude, JSON.stringify(before));
    const post = (body: Record<string, unknown>) => ctx.api().request("POST", "/definitions", { idea: IDEA, ...body });

    // Unchecked: today's refusal, and nothing is created.
    const untrusted = join(ctx.root, "untrusted-app");
    expect((await post({ path: untrusted })).body).toMatchObject({ message: expect.stringContaining("Claude Code does not trust") as string });
    expect(existsSync(untrusted)).toBe(false);
    // A folder Forge did not create is never trusted: the existing clone, a folder with files.
    expect((await post({ path: ctx.repo, trust: true })).body).toMatchObject({ message: expect.stringContaining("only a folder it creates") as string });
    mkdirSync(join(ctx.root, "full"));
    writeFileSync(join(ctx.root, "full", "x.txt"), "");
    expect((await post({ path: join(ctx.root, "full"), trust: true })).body).toMatchObject({ message: expect.stringContaining("only a folder it creates") as string });
    expect(existsSync(join(ctx.root, "full", ".git"))).toBe(false);
    expect(JSON.parse(readFileSync(claude, "utf8"))).toEqual(before);
    // A config Forge cannot read refuses the start before anything is set up, so a retry can still trust the folder.
    writeFileSync(claude, "{ broken");
    const broken = join(ctx.root, "broken-config-app");
    expect(await post({ path: broken, trust: true })).toMatchObject({ status: 409, body: { message: expect.stringContaining("cannot read") as string } });
    expect(existsSync(broken)).toBe(false);
    writeFileSync(claude, JSON.stringify(before));

    const path = join(ctx.root, "trusted-app");
    const res = await post({ path, trust: true });
    expect(res.status).toBe(201);
    expect((res.body as DefinitionView).setup).toMatchObject({ createdFolder: true, trusted: true });
    expect(JSON.parse(readFileSync(claude, "utf8"))).toEqual({ ...before, projects: { ...before.projects, [path]: { hasTrustDialogAccepted: true } } });
  }, 60_000);

  it("creates a private or public GitHub repository with gh, refuses over an existing origin, and stops on gh's error", async () => {
    const gh = repoCreatingGh(scratch());
    cleanups.push(() => removeScratch(join(gh.bin, "..")));
    const ctx = await setup({}, { ghBin: gh.bin });
    const post = (body: Record<string, unknown>) => ctx.api().request("POST", "/definitions", { idea: IDEA, ...body });

    // The empty clone already has origin: Forge never replaces it.
    expect((await post({ path: ctx.repo, github: "private" })).body).toMatchObject({ message: expect.stringContaining("already has an origin remote") as string });
    expect(gh.calls()).toEqual([]);
    expect(ctx.git("remote", "get-url", "origin").trim()).toBe(ctx.origin);
    expect((await post({ path: join(ctx.root, "x"), github: "internal" })).status).toBe(400);
    expect((await post({ path: join(ctx.root, "my app"), github: "public" })).body).toMatchObject({ message: expect.stringContaining("cannot be a GitHub repository name") as string });
    expect(existsSync(join(ctx.root, "my app"))).toBe(false);

    // gh fails (not authenticated): its exact error, the local repository stays, with no remote.
    writeFileSync(join(gh.bin, "..", "gh-fail"), "");
    const failing = join(ctx.root, "failing-app");
    expect((await post({ path: failing, github: "public" })).body).toMatchObject({ message: "GitHub repository not created: HTTP 401: Bad credentials (https://api.github.com/user)" });
    expect(execFileSync("git", ["-C", failing, "remote"], { encoding: "utf8" })).toBe("");
    expect(execFileSync("git", ["-C", failing, "log", "--format=%s"], { encoding: "utf8" })).toBe("chore: start the project\n");
    expect(((await ctx.api().request("GET", "/definitions")).body as unknown[]).length).toBe(0);
    rmSync(join(gh.bin, "..", "gh-fail"));

    const path = join(ctx.root, "shared-app");
    const res = await post({ path, github: "private" });
    expect(res.status).toBe(201);
    expect((res.body as DefinitionView).setup).toEqual({ createdFolder: true, initializedGit: true, initialCommit: true, github: { visibility: "private", url: "https://github.com/sd8956/shared-app" }, trusted: false });
    expect(gh.calls().at(-1)).toEqual(["repo", "create", "shared-app", "--private", "--source", path, "--remote", "origin", "--push"]);
    expect(execFileSync("git", ["-C", path, "remote", "get-url", "origin"], { encoding: "utf8" }).trim()).toBe(gh.remote);
    expect(execFileSync("git", ["-C", gh.remote, "log", "--format=%s", "main"], { encoding: "utf8" })).toBe("chore: start the project\n");
    expect(gh.calls().map((c) => c[3])).toEqual(["--public", "--private"]);
  }, 60_000);
});
