import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import {
  DEFINITION_STAGES,
  type DefinitionMode,
  type DefinitionModeSuggestion,
  type DefinitionStage,
  type DefinitionView,
  type GitHubVisibility,
  type ProjectSetupReport,
  type ReportStepInput,
} from "@forge/shared";
import { parse } from "yaml";
import type { ForgeConfig } from "../config.js";
import type { DefinitionStore } from "../db/definition-store.js";
import type { ProjectStore } from "../db/project-store.js";
import type { DefinitionRow, StepRow } from "../db/schema.js";
import type { StepStore } from "../db/step-store.js";
import { nextStage, stageAgent, stageKind, stageOfKind, suggestedMode } from "../domain/definition.js";
import { prototypeScreens, validateStage, type FactoryFiles } from "../domain/definition-validators.js";
import { readClaudeConfig, trustFolder } from "../runs/trust.js";
import type { GitHubClient } from "../github/github-client.js";
import { BaseSync } from "../runs/base-sync.js";
import type { StepService } from "../steps/step-service.js";
import { createFolder, createGitHubRepository, folderStatus, githubRepoName, gitIdentity, initRepository, SetupError } from "./project-setup.js";
import { renderStageInput } from "./stage-input.js";
import { writeProjectFiles } from "./template.js";

const git = promisify(execFile);
export const DEFINITION_BRANCH = "forge/definition";

export class DefinitionError extends Error {}

/** What Forge sets up on start, besides the folder and git: the GitHub repository and Claude Code's trust. */
export interface BeginOptions {
  github?: GitHubVisibility;
  /** Mark the folder trusted in Claude Code; refused for a folder Forge did not create (unless it is empty). */
  trust?: boolean;
}

const isDirectory = (path: string): boolean => existsSync(path) && statSync(path).isDirectory();

interface Deps {
  config: ForgeConfig;
  github?: GitHubClient;
  store: DefinitionStore;
  steps: StepService;
  stepStore: StepStore;
  projects: ProjectStore;
  now?: () => number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/** Every file under `.factory/` of a worktree except run handoffs, keyed by repo-relative path. */
export function readFactory(worktree: string): FactoryFiles {
  const files: FactoryFiles = {};
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      const rel = relative(worktree, path);
      if (rel === ".factory/runs" || rel === ".factory/steps") continue;
      if (statSync(path).isDirectory()) walk(path);
      else if (statSync(path).size <= 512 * 1024) files[rel] = readFileSync(path, "utf8");
    }
  };
  walk(join(worktree, ".factory"));
  return files;
}

/** A project name made from its folder, until intake decides one. */
function folderProjectName(repoPath: string): string {
  return basename(repoPath).toLowerCase().replace(/[^a-z0-9-]+/g, "-");
}

/**
 * Runs a project's definition: six stages, each a Claude Code session in the
 * definition worktree, each ending in a person's gate. Sessions only write
 * `.factory/`; Forge writes the project's conventions, commits approved stages and opens
 * the definition pull request. The stage status moves only through the table.
 */
export class DefinitionService {
  private ready = false;
  private readonly now: () => number;

  constructor(private readonly deps: Deps) {
    this.now = deps.now ?? Date.now;
  }

  // ------------------------------------------------------------------ begin

  /** The mode to offer for a folder: existing when git tracks code there. A folder that is not a repository is new. */
  async suggestMode(path: string): Promise<DefinitionModeSuggestion> {
    const repoPath = resolve(path);
    if (!isAbsolute(path)) return suggestedMode([]);
    const folder = await folderStatus(repoPath, this.deps.config.claudeConfigFile);
    if (!folder.git) return { ...suggestedMode([]), folder };
    // Untracked files count too: code not committed yet is still the project's code.
    const tracked = await this.git(repoPath, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).then((out) => out.split("\0"), () => []);
    return { ...suggestedMode(tracked), folder };
  }

  /**
   * Starts a definition. For a new project the folder may not exist yet (Forge creates it, never more than the last
   * segment) or may not be a repository (Forge runs `git init` with a README and a first commit). On request, Forge
   * then marks a folder it created trusted in Claude Code and creates the GitHub repository with gh. Everything is
   * checked before anything is changed; an existing project still needs a repository with its code committed.
   */
  async begin(path: string, idea: string, mode: DefinitionMode = "new", opts: BeginOptions = {}): Promise<DefinitionView> {
    const github = opts.github ?? "none";
    const repoPath = resolve(path);
    if (!isAbsolute(path)) throw new DefinitionError(`Not a directory: ${repoPath}`);
    const folder = await folderStatus(repoPath, this.deps.config.claudeConfigFile);
    const isFile = !folder.exists && existsSync(repoPath);
    if (!folder.exists && (mode === "existing" || isFile)) throw new DefinitionError(`Not a directory: ${repoPath}`);
    if (!folder.exists && !isDirectory(dirname(repoPath))) throw new DefinitionError(`Not a directory: ${dirname(repoPath)}. Forge creates only the last folder of the path.`);
    if (!folder.git && mode === "existing") throw new DefinitionError(`Not a git repository: ${repoPath}. Clone it or run git init there first.`);
    // Forge trusts only what it sets up from nothing: a folder it creates now, or one with nothing in it.
    const createdByForge = !folder.exists || folder.empty;
    const trust = opts.trust === true && !folder.trusted;
    if (trust && !createdByForge) {
      throw new DefinitionError(`Forge trusts only a folder it creates (or an empty one); ${repoPath} already has files. Run \`claude\` in that folder once and accept the trust dialog.`);
    }
    if (trust) {
      // Checked before anything is set up: a folder left half set up could never be trusted on a retry.
      try {
        readClaudeConfig(this.deps.config.claudeConfigFile);
      } catch (error) {
        throw new DefinitionError((error as Error).message, { cause: error });
      }
    }
    if (this.deps.config.checkTrust && !folder.trusted && !trust) {
      throw new DefinitionError(`Claude Code does not trust ${repoPath} yet. Run \`claude\` in that folder once and accept the trust dialog.`);
    }
    if (github !== "none") {
      if (folder.origin) throw new DefinitionError(`${repoPath} already has an origin remote; Forge does not replace it. Choose "None" for the GitHub repository.`);
      try {
        githubRepoName(repoPath);
      } catch (error) {
        throw new DefinitionError((error as Error).message, { cause: error });
      }
    }
    const existing = this.deps.projects.getByPath(repoPath);
    if (existing && this.deps.store.get(existing.id)) throw new DefinitionError(`${repoPath} already has a definition`);
    if (existsSync(join(repoPath, ".factory", "project.yaml"))) throw new DefinitionError(`${repoPath} already has a .factory/project.yaml; it is defined already.`);

    const setup: ProjectSetupReport = { createdFolder: false, initializedGit: false, initialCommit: false, github: null, trusted: false };
    try {
      if (!folder.exists) {
        createFolder(dirname(repoPath), basename(repoPath));
        setup.createdFolder = true;
      }
      if (!folder.git) {
        await initRepository(repoPath, idea);
        setup.initializedGit = true;
        setup.initialCommit = true;
      }
    } catch (error) {
      if (error instanceof SetupError) throw new DefinitionError(error.message, { cause: error });
      throw error;
    }

    // Worktrees need a commit to branch from; an empty clone has none yet.
    const hasCommit = await this.git(repoPath, ["rev-parse", "--verify", "HEAD"]).then(() => true, () => false);
    // The stages of an existing project read its code in the worktree, so the code must be committed.
    if (mode === "existing" && !hasCommit) throw new DefinitionError(`${repoPath} has no commit yet; commit its code first, or define it as a new project.`);
    if (mode === "existing") {
      // Never trim the whole output: each line starts with a two-character status that may begin with a space.
      const pending = (await this.git(repoPath, ["status", "--porcelain", "--untracked-files=normal"])).split("\n").filter((l) => l.trim() !== "");
      if (pending.length > 0) {
        const files = pending.slice(0, 5).map((l) => l.slice(3)).join(", ");
        throw new DefinitionError(`${repoPath} has uncommitted changes (${files}); commit them first so the stages can read them.`);
      }
    }
    if (!hasCommit) {
      await this.git(repoPath, [...(await gitIdentity(repoPath)), "commit", "--allow-empty", "-q", "-m", "chore: start the project"]);
      setup.initialCommit = true;
    }
    if (trust) {
      trustFolder(this.deps.config.claudeConfigFile, repoPath);
      setup.trusted = true;
    }
    if (github !== "none") {
      try {
        setup.github = { visibility: github, url: await createGitHubRepository(this.deps.config.ghBin, repoPath, github) };
      } catch (error) {
        if (error instanceof SetupError) throw new DefinitionError(error.message, { cause: error });
        throw error;
      }
    }
    const worktreePath = join(repoPath, ".worktrees", "definition");
    if (!existsSync(worktreePath)) {
      const branchExists = await this.git(repoPath, ["rev-parse", "--verify", DEFINITION_BRANCH]).then(() => true, () => false);
      await this.git(repoPath, ["worktree", "add", "-q", ...(branchExists ? [worktreePath, DEFINITION_BRANCH] : ["-b", DEFINITION_BRANCH, worktreePath])]);
    }
    // The worktree lives inside the repo; keep it out of `git status` without touching tracked files.
    this.exclude(repoPath, ".worktrees/");

    const name = folderProjectName(repoPath);
    writeProjectFiles(this.deps.config.pluginDir, worktreePath, mode);
    await this.commit(worktreePath, ["."], "chore: add the project conventions");

    const project = this.deps.projects.upsert(repoPath, { fallbackName: name });
    this.deps.store.create({ projectId: project.id, repoPath, worktreePath, branch: DEFINITION_BRANCH, idea, mode });
    this.deps.store.recordEvent(project.id, "definition_started", { repoPath, mode, setup });
    await this.startStage(project.id, "intake");
    return { ...this.view(project.id), setup };
  }

  // ----------------------------------------------------------------- stages

  async startStage(projectId: string, stage: DefinitionStage): Promise<void> {
    const def = this.mustGet(projectId);
    const row = this.deps.store.stage(projectId, stage);
    const kind = stageKind(stage);
    const taskId = `DEF-${projectId.slice(0, 8)}`;
    const attempt = this.attemptFor(def, taskId, kind);
    const outputDir = `.factory/runs/${taskId}/${kind}/${attempt}`;
    const previous = row.stepId ? this.deps.stepStore.get(row.stepId) : undefined;
    const approved = this.deps.store
      .stages(projectId)
      .filter((s) => s.status === "approved")
      .map((s) => ({ stage: s.stage, summary: s.summary }));
    const input = renderStageInput({
      stage,
      stepKind: kind,
      taskId,
      attempt,
      outputDir,
      idea: def.idea,
      mode: def.mode,
      approved,
      changes: row.status === "changes_requested" && row.feedback ? { feedback: row.feedback, previousOutput: previous ? relative(def.worktreePath, previous.outputPath) : null } : undefined,
    });
    const stepId = randomUUID();
    // One snapshot of Forge's plugin for the stage's agent, skills and settings. Taken before the
    // stage starts: a failure here leaves the stage as it was.
    const plugin = await this.deps.steps.sessionPlugin();
    if (!this.deps.store.transition(projectId, stage, "start", { stepId, lastError: null })) {
      throw new DefinitionError(`${stage} is ${row.status}; it cannot start`);
    }
    try {
      await this.deps.steps.start({
        id: stepId,
        runId: null,
        projectPath: def.repoPath,
        taskId,
        kind,
        attempt,
        agent: stageAgent(stage),
        model: "opus",
        memoryProject: this.memoryProject(def),
        worktreePath: def.worktreePath,
        plugin,
        // Always Forge's: a project is not defined yet, so it has no settings of its own.
        settingsTemplate: join(plugin.dir, "forge", "steps", "definition.settings.json"),
        inputPath: join(def.worktreePath, outputDir, "input.md"),
        outputPath: join(def.worktreePath, outputDir, "output.md"),
        input,
        prompt: `Read ${join(def.worktreePath, outputDir, "input.md")} and run the step it describes.`,
        // Stages talk with the person, so they get twice a step's time.
        timeoutMs: this.deps.config.defaultTimeoutMs * 2,
      });
    } catch (error) {
      // The step failed to launch: its status change already moved the stage back to pending.
      this.deps.log?.(`definition stage ${stage} did not launch`, { error: String(error) });
    }
  }

  /** report_stage: the files the stage must leave are checked before the person sees them. */
  validateReport(step: StepRow, input: ReportStepInput): Promise<{ ok: true } | { ok: false; issues: string[] }> {
    const stage = stageOfKind(step.kind);
    if (!stage || input.status !== "done") return Promise.resolve({ ok: true });
    const issues: string[] = [];
    if (!existsSync(step.outputPath)) issues.push(`${relative(step.worktreePath, step.outputPath)} is missing`);
    const result = validateStage(stage, readFactory(step.worktreePath), { mode: this.modeOf(step.id) });
    if (!result.ok) issues.push(...result.issues);
    return Promise.resolve(issues.length ? { ok: false, issues } : { ok: true });
  }

  onStepChanged(step: StepRow): void {
    if (!this.ready) return;
    this.apply(step);
  }

  private apply(step: StepRow): void {
    const row = this.deps.store.byStep(step.id);
    if (!row || row.status !== "running") return;
    if (step.status === "done") {
      const result = validateStage(row.stage, readFactory(step.worktreePath), { mode: this.mustGet(row.projectId).mode });
      this.deps.store.transition(row.projectId, row.stage, "report", { summary: result.ok ? result.summary : null, feedback: null }, { stepId: step.id });
    } else if (step.status === "failed" || step.status === "blocked") {
      const why = step.status === "blocked" ? `The session reported blocked: ${step.summary ?? ""}`.trim() : `The session ended without a valid report (${step.exitReason ?? "unknown"}).`;
      this.deps.store.transition(row.projectId, row.stage, "session_failed", { lastError: why }, { stepId: step.id });
    }
  }

  /** Called after listen: applies outcomes of stage sessions that ended while the backend was down. */
  reconcile(): void {
    this.ready = true;
    for (const def of this.deps.store.list()) {
      for (const row of this.deps.store.stages(def.projectId)) {
        const step = row.stepId ? this.deps.stepStore.get(row.stepId) : undefined;
        if (step) this.apply(step);
      }
    }
  }

  async retry(projectId: string, stage: DefinitionStage): Promise<void> {
    if (this.deps.store.stage(projectId, stage).status !== "pending") throw new DefinitionError(`${stage} is not waiting to start`);
    this.ensureTurn(projectId, stage);
    await this.startStage(projectId, stage);
  }

  // ------------------------------------------------------------------- gate

  approveScreen(projectId: string, screen: string): void {
    const def = this.mustGet(projectId);
    const row = this.deps.store.stage(projectId, "design");
    if (row.status !== "in_review") throw new DefinitionError("The design is not in review");
    if (!prototypeScreens(Object.keys(readFactory(def.worktreePath))).includes(screen)) throw new DefinitionError(`Unknown screen ${screen}`);
    this.deps.store.update(projectId, "design", { approvedScreens: [...new Set([...row.approvedScreens, screen])] });
    this.deps.store.recordEvent(projectId, "screen_approved", { screen });
  }

  async approve(projectId: string, stage: DefinitionStage): Promise<DefinitionView> {
    const def = this.mustGet(projectId);
    const row = this.deps.store.stage(projectId, stage);
    if (row.status !== "in_review") throw new DefinitionError(`${stage} is ${row.status}, not in review`);
    const files = readFactory(def.worktreePath);
    const result = validateStage(stage, files, { mode: def.mode });
    if (!result.ok) throw new DefinitionError(`The ${stage} files changed and no longer pass: ${result.issues.join("; ")}`);
    if (stage === "design") {
      const left = prototypeScreens(Object.keys(files)).filter((s) => !row.approvedScreens.includes(s));
      if (left.length) throw new DefinitionError(`Approve every screen first: ${left.join(", ")}`);
    }
    const commit = await this.commit(def.worktreePath, [".factory"], `docs(definition): approve the ${stage.replace("_", " ")}`);
    this.deps.store.transition(projectId, stage, "approve", { approvedAt: this.now(), commit, summary: result.summary });
    const next = nextStage(stage);
    if (next) await this.startStage(projectId, next);
    else await this.openPullRequest(def);
    return this.view(projectId);
  }

  async requestChanges(projectId: string, stage: DefinitionStage, feedback: string): Promise<DefinitionView> {
    if (!this.deps.store.transition(projectId, stage, "request_changes", { feedback, approvedScreens: [] })) {
      throw new DefinitionError(`${stage} is ${this.deps.store.stage(projectId, stage).status}, not in review`);
    }
    await this.startStage(projectId, stage);
    return this.view(projectId);
  }

  private async openPullRequest(def: DefinitionRow): Promise<void> {
    try {
      const base = (await this.git(def.repoPath, ["rev-parse", "--abbrev-ref", "HEAD"])).trim() || "main";
      // A new repository has no base branch on GitHub yet, and a PR needs one.
      if (!(await this.git(def.repoPath, ["ls-remote", "--heads", "origin", base])).trim()) await this.git(def.repoPath, ["push", "-q", "-u", "origin", base]);
      await this.git(def.worktreePath, ["push", "-q", "-u", "origin", DEFINITION_BRANCH]);
      const stages = this.deps.store.stages(def.projectId).map((s) => `- ${s.stage.replace("_", " ")}: ${s.summary ?? "approved"} (${s.commit ?? ""})`);
      const body = ["Project definition approved stage by stage in the Forge panel.", "", ...stages, "", "Merge it to let the Execution panel plan and run the backlog."].join("\n");
      const { stdout } = await promisify(execFile)(this.deps.config.ghBin, ["pr", "create", "--base", base, "--head", DEFINITION_BRANCH, "--title", "docs: project definition", "--body", body], {
        cwd: def.worktreePath,
        encoding: "utf8",
      });
      const url = /https:\/\/\S+/.exec(stdout)?.[0] ?? stdout.trim();
      this.deps.store.setPrUrl(def.projectId, url);
      this.deps.store.recordEvent(def.projectId, "definition_pr_opened", { url });
    } catch (error) {
      this.deps.store.recordEvent(def.projectId, "definition_pr_failed", { error: String((error as { stderr?: string }).stderr ?? error).slice(0, 500) });
    }
  }

  // ------------------------------------------------------------------- view

  view(projectId: string): DefinitionView {
    const def = this.mustGet(projectId);
    const root = this.root(def);
    const files = Object.keys(readFactory(root)).sort();
    const fileVersions = Object.fromEntries(files.map((f) => [f, Math.floor(statSync(join(root, f)).mtimeMs)]));
    return {
      fileVersions,
      mergedAt: def.mergedAt,
      projectId,
      repoPath: def.repoPath,
      worktreePath: def.worktreePath,
      branch: def.branch,
      idea: def.idea,
      mode: def.mode,
      prUrl: def.prUrl,
      files,
      prototypeScreens: prototypeScreens(files),
      stages: this.deps.store.stages(projectId).map((s) => ({
        stage: s.stage,
        status: s.status,
        summary: s.summary,
        stepId: s.stepId,
        feedback: s.feedback,
        lastError: s.lastError,
        approvedScreens: s.approvedScreens,
        approvedAt: s.approvedAt,
        commit: s.commit,
      })),
    };
  }

  /** A file of the definition worktree, only under `.factory/` (never handoffs or settings). */
  filePath(projectId: string, path: string): string | null {
    const def = this.mustGet(projectId);
    const base = this.root(def);
    const root = join(base, ".factory");
    const full = resolve(base, path);
    const rel = relative(root, full);
    if (rel.startsWith("..") || isAbsolute(rel) || rel.startsWith("runs") || rel.startsWith("steps")) return null;
    return existsSync(full) && statSync(full).isFile() ? full : null;
  }

  get(projectId: string): DefinitionRow | undefined {
    return this.deps.store.get(projectId);
  }

  list(): { projectId: string; repoPath: string; prUrl: string | null }[] {
    return this.deps.store.list().map((d) => ({ projectId: d.projectId, repoPath: d.repoPath, prUrl: d.prUrl }));
  }

  // ------------------------------------------------------------ PR merge

  private timer: NodeJS.Timeout | undefined;
  private watching: Promise<void> | undefined;
  private readonly baseSync = new BaseSync(0);

  /** Polls open definition PRs; a merge updates the clone, so the backlog is ready to plan. */
  startWatching(intervalMs: number): void {
    if (this.timer || !this.deps.github) return;
    this.timer = setInterval(() => {
      this.watching ??= this.checkMerges().finally(() => (this.watching = undefined));
    }, intervalMs);
    this.timer.unref();
  }

  async stopWatching(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.watching;
  }

  async checkMerges(): Promise<void> {
    for (const def of this.deps.store.list().filter((d) => d.prUrl && !d.mergedAt)) {
      const match = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(def.prUrl ?? "");
      if (!match || !this.deps.github) continue;
      try {
        const snapshot = await this.deps.github.snapshot(match[1]!, Number(match[2]));
        if (snapshot.state === "MERGED") await this.onMerged(def);
      } catch (error) {
        this.deps.store.recordEvent(def.projectId, "definition_watch_error", { error: String(error).slice(0, 300) });
      }
    }
  }

  /** Pull the merged definition into the clone, drop the worktree and refresh the project. */
  private async onMerged(def: DefinitionRow): Promise<void> {
    const base = (await this.git(def.repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "main")).trim();
    const synced = await this.baseSync.sync(def.repoPath, base);
    if (synced.status === "blocked" || synced.status === "no_remote") {
      const why = synced.status === "blocked" ? synced.why : "the clone has no origin remote";
      this.deps.store.recordEvent(def.projectId, "definition_pull_blocked", { why });
      return;
    }
    if (!existsSync(join(def.repoPath, ".factory", "project.yaml"))) {
      this.deps.store.recordEvent(def.projectId, "definition_pull_blocked", { why: `${base} has no .factory/project.yaml after the pull` });
      return;
    }
    await this.git(def.repoPath, ["worktree", "remove", "--force", def.worktreePath]).catch(() => undefined);
    this.deps.projects.upsert(def.repoPath);
    this.deps.store.setMerged(def.projectId);
    this.deps.store.recordEvent(def.projectId, "definition_merged", { base, prUrl: def.prUrl });
  }

  // -------------------------------------------------------------- internals

  /** Engram project of a definition: the name decided at intake, the folder's name before that. */
  private memoryProject(def: DefinitionRow): string {
    const file = join(def.worktreePath, ".factory", "project.yaml");
    const name = existsSync(file) ? (parse(readFileSync(file, "utf8")) as { name?: unknown } | null)?.name : undefined;
    return typeof name === "string" && name ? name : folderProjectName(def.repoPath);
  }

  /** Where the definition lives: the worktree while it is being written, the clone once merged. */
  private root(def: DefinitionRow): string {
    return def.mergedAt ? def.repoPath : def.worktreePath;
  }

  private ensureTurn(projectId: string, stage: DefinitionStage): void {
    const index = DEFINITION_STAGES.indexOf(stage);
    const earlier = this.deps.store.stages(projectId).slice(0, index);
    if (earlier.some((s) => s.status !== "approved")) throw new DefinitionError(`Approve the earlier stages before ${stage}`);
  }

  /** The mode of the definition a stage session belongs to; new when the step is not a stage's. */
  private modeOf(stepId: string): DefinitionMode {
    const row = this.deps.store.byStep(stepId);
    return (row && this.deps.store.get(row.projectId)?.mode) ?? "new";
  }

  private mustGet(projectId: string): DefinitionRow {
    const def = this.deps.store.get(projectId);
    if (!def) throw new DefinitionError(`No definition for project ${projectId}`);
    return def;
  }

  private attemptFor(def: DefinitionRow, taskId: string, kind: string): number {
    const dir = join(def.worktreePath, ".factory", "runs", taskId, kind);
    let n = 1;
    while (existsSync(join(dir, String(n)))) n++;
    return n;
  }

  private async git(cwd: string, args: string[]): Promise<string> {
    return (await git("git", ["-C", cwd, ...args], { encoding: "utf8" })).stdout;
  }

  /** Commits the given paths if they changed; returns the short commit of HEAD. */
  private async commit(cwd: string, paths: string[], message: string): Promise<string> {
    await this.git(cwd, ["add", "--", ...paths.filter((p) => p === "." || existsSync(join(cwd, p)))]);
    const staged = await this.git(cwd, ["diff", "--cached", "--quiet"]).then(() => false, () => true);
    if (staged) await this.git(cwd, [...(await gitIdentity(cwd)), "commit", "-q", "-m", message]);
    return (await this.git(cwd, ["rev-parse", "--short", "HEAD"])).trim();
  }

  private exclude(repoPath: string, pattern: string): void {
    const file = join(repoPath, ".git", "info", "exclude");
    try {
      const text = existsSync(file) ? readFileSync(file, "utf8") : "";
      if (!text.split("\n").includes(pattern)) {
        appendFileSync(file, `${text.endsWith("\n") || !text ? "" : "\n"}${pattern}\n`);
      }
    } catch {
      // Not fatal: the worktree just shows up as untracked.
    }
  }
}
