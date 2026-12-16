import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { changeEscalation, type ChangePath, type ChangeRequestSummary, type ChangeRequestView, type ChangeStage, type ReportStepInput } from "@forge/shared";
import { parse } from "yaml";
import type { ForgeConfig } from "../config.js";
import type { ChangeRequestStore } from "../db/change-request-store.js";
import type { DefinitionStore } from "../db/definition-store.js";
import type { ProjectStore } from "../db/project-store.js";
import type { ChangeRequestRow, StepRow } from "../db/schema.js";
import type { StepStore } from "../db/step-store.js";
import { changeBranch, changeCode, changeStageAgent, changeStageKind, changeStages, changeTitle, changeWorktreeName, nextChangeStage } from "../domain/change-request.js";
import { changeItems, newPrototypeScreens, nextChangeIds, prototypeScreens, validateChangeStage, type Baseline, type FactoryFiles, type StageValidation } from "../domain/definition-validators.js";
import type { GitHubClient } from "../github/github-client.js";
import { BaseSync } from "../runs/base-sync.js";
import type { StepService } from "../steps/step-service.js";
import { renderChangeStageInput } from "./change-input.js";
import { readFactory } from "./definition-service.js";
import { commandError, openDocsPullRequest, pullMergedDocs, pullRequestRef } from "./docs-pull-request.js";
import { commitPaths, currentBranch, excludePattern, git } from "./stage-git.js";
import { quoteBlock } from "./stage-input.js";
import { startStageSession } from "./stage-session.js";

export class ChangeRequestError extends Error {}

interface Deps {
  config: ForgeConfig;
  github?: GitHubClient | undefined;
  store: ChangeRequestStore;
  definitions: DefinitionStore;
  steps: StepService;
  stepStore: StepStore;
  projects: ProjectStore;
  now?: () => number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/** Documents a change stage reads, when the worktree has them. */
const CONTEXT = [".factory/project.yaml", ".factory/requirements.md", ".factory/architecture.md", ".factory/test-strategy.md", ".factory/design/components.md", ".factory/backlog/"];

const STAGE_LABEL: Record<ChangeStage, string> = { change: "change", requirements: "requirements", design: "design", backlog: "backlog" };

/** `.factory/changes/CR-001.md`: the request verbatim under a short title line. */
export const requestFilePath = (code: string) => `.factory/changes/${code}.md`;
const requestFile = (cr: Pick<ChangeRequestRow, "number" | "title" | "request">) => `# ${changeCode(cr.number)} — ${cr.title}\n\n${cr.request}\n`;

/**
 * Change requests: new requirements and tasks for a project whose definition merged, each with its own branch,
 * worktree, stages and PR. Stages are definition-like sessions (one runner for both) checked against the base branch,
 * so what is already on it never changes. A Quick session may propose Staged; the person accepts or declines.
 */
export class ChangeRequestService {
  private ready = false;
  private readonly now: () => number;
  private readonly baseSync = new BaseSync(0);
  private readonly baseCache = new Map<string, FactoryFiles>();
  private readonly beginning = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: Deps) {
    this.now = deps.now ?? Date.now;
  }

  // ------------------------------------------------------------------ begin

  /** Starts a change request; one at a time per project, so numbers and branches never collide. */
  begin(projectId: string, input: { request: string; path: ChangePath }): Promise<ChangeRequestView> {
    const previous = this.beginning.get(projectId) ?? Promise.resolve();
    const next = previous.then(() => this.beginNow(projectId, input));
    this.beginning.set(projectId, next.catch(() => undefined));
    return next;
  }

  private async beginNow(projectId: string, input: { request: string; path: ChangePath }): Promise<ChangeRequestView> {
    const request = input.request.trim();
    if (!request) throw new ChangeRequestError("Describe what to add: the request is empty.");
    const project = this.deps.projects.get(projectId);
    if (!project) throw new ChangeRequestError(`Unknown project ${projectId}`);
    const repoPath = project.repoPath;
    const definition = this.deps.definitions.get(projectId);
    if (definition && !definition.mergedAt) throw new ChangeRequestError(`${repoPath} is still being defined; add tasks once its definition pull request merges.`);
    if (!existsSync(join(repoPath, ".factory", "project.yaml"))) throw new ChangeRequestError(`${repoPath} has no .factory/project.yaml; define the project first.`);
    const base = await currentBranch(repoPath);
    if (base === "HEAD") throw new ChangeRequestError(`${repoPath} is on a detached HEAD; check out its base branch first.`);
    // Branch from the base as GitHub has it, the way a person pulls main before starting.
    const synced = await this.baseSync.sync(repoPath, base);
    if (synced.status === "blocked") throw new ChangeRequestError(`Cannot update ${base} before branching: ${synced.why}.`);
    const baseCommit = (await git(repoPath, ["rev-parse", base])).trim();

    const number = this.deps.store.nextNumber(projectId);
    const code = changeCode(number);
    const branch = changeBranch(number);
    const worktreePath = join(repoPath, ".worktrees", changeWorktreeName(number));
    if (existsSync(worktreePath)) throw new ChangeRequestError(`${worktreePath} already exists; remove it before starting ${code}.`);
    if (await git(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).then(() => true, () => false)) {
      throw new ChangeRequestError(`The branch ${branch} already exists; delete it before starting ${code}.`);
    }
    // Worktrees and stage handoffs stay out of git status and out of the request's commits.
    excludePattern(repoPath, ".worktrees/");
    excludePattern(repoPath, ".factory/runs/");
    await git(repoPath, ["worktree", "add", "-q", "-b", branch, worktreePath, baseCommit]);
    const title = changeTitle(request);
    let cr: ChangeRequestRow;
    try {
      const file = join(worktreePath, requestFilePath(code));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, requestFile({ number, title, request }));
      await commitPaths(worktreePath, [requestFilePath(code)], `docs(${code}): record the change request`);
      cr = this.deps.store.create({ projectId, repoPath, path: input.path, title, request, baseBranch: base, baseCommit });
    } catch (error) {
      // Nothing was recorded: take the worktree and branch back, so starting again can use the same number.
      await git(repoPath, ["worktree", "remove", "--force", worktreePath]).catch(() => undefined);
      await git(repoPath, ["branch", "-D", branch]).catch(() => undefined);
      throw error;
    }
    this.deps.store.recordEvent(cr.id, "change_request_started", { code, path: input.path, branch, baseCommit });
    await this.startStage(cr.id, changeStages(input.path)[0]!);
    return this.view(cr.id);
  }

  // ----------------------------------------------------------------- stages

  async startStage(id: string, stage: ChangeStage): Promise<void> {
    const cr = this.mustGet(id);
    if (cr.status !== "in_progress") throw new ChangeRequestError(`${changeCode(cr.number)} is ${cr.status.replace("_", " ")}; its stages cannot start`);
    const row = this.mustStage(id, stage);
    const code = changeCode(cr.number);
    const previous = row.stepId ? this.deps.stepStore.get(row.stepId) : undefined;
    const approved = this.deps.store
      .stages(id)
      .filter((s) => s.status === "approved")
      .map((s) => ({ stage: s.stage, summary: s.summary }));
    const ids = nextChangeIds(this.baseFiles(cr));
    await startStageSession(this.deps, {
      repoPath: cr.repoPath,
      worktreePath: cr.worktreePath,
      taskId: code,
      kind: changeStageKind(stage),
      agent: changeStageAgent(stage),
      memoryProject: this.deps.projects.get(cr.projectId)?.name ?? basename(cr.repoPath),
      input: ({ attempt, outputDir }) =>
        renderChangeStageInput({
          stage,
          path: cr.path,
          taskId: code,
          attempt,
          outputDir,
          request: cr.request,
          ids,
          reads: [requestFilePath(code), ...CONTEXT.filter((p) => existsSync(join(cr.worktreePath, p)))],
          approved,
          feedback: row.feedback ? { text: row.feedback, previousOutput: previous ? relative(cr.worktreePath, previous.outputPath) : null } : undefined,
        }),
      begin: (stepId) => this.deps.store.transition(id, stage, "start", { stepId, lastError: null }),
      refused: () => new ChangeRequestError(`${stage} is ${row.status}; it cannot start`),
    });
  }

  /** report_stage: the files are checked against the base branch; a Quick session may instead propose Staged. */
  validateReport(step: StepRow, input: ReportStepInput): Promise<{ ok: true } | { ok: false; issues: string[] }> {
    const row = this.deps.store.byStep(step.id);
    const cr = row && this.deps.store.get(row.changeRequestId);
    if (!row || !cr) return Promise.resolve({ ok: true });
    const issues: string[] = [];
    const escalation = readEscalation(step.outputPath);
    if (input.status === "blocked" && escalation) {
      if (row.stage !== "change") issues.push("Only the Quick change stage proposes Staged; report blocked without an `escalate` block to stop for another reason");
      if ("issues" in escalation) issues.push(...escalation.issues);
    } else if (input.status === "done") {
      if (escalation) issues.push("output.md has an `escalate` block but reports done; to propose Staged, report `status: blocked` and write no file");
      if (!existsSync(step.outputPath)) issues.push(`${relative(step.worktreePath, step.outputPath)} is missing`);
      const result = this.check(cr, row.stage, readFactory(step.worktreePath));
      if (!result.ok) issues.push(...result.issues);
    }
    return Promise.resolve(issues.length ? { ok: false, issues } : { ok: true });
  }

  onStepChanged(step: StepRow): void {
    if (!this.ready) return;
    this.apply(step);
  }

  private apply(step: StepRow): void {
    const row = this.deps.store.byStep(step.id);
    const cr = row && this.deps.store.get(row.changeRequestId);
    if (!row || !cr || row.status !== "running") return;
    if (step.status === "done") {
      const result = this.check(cr, row.stage, readFactory(step.worktreePath));
      this.deps.store.transition(cr.id, row.stage, "report", { summary: result.ok ? result.summary : null, feedback: null }, { stepId: step.id });
      return;
    }
    const escalation = step.status === "blocked" && row.stage === "change" ? readEscalation(step.outputPath) : null;
    if (escalation && "reason" in escalation) {
      this.deps.store.transition(cr.id, row.stage, "escalate", { feedback: null, lastError: null }, { stepId: step.id });
      this.deps.store.requestTransition(cr.id, "escalate", { escalationReason: escalation.reason }, { stepId: step.id });
    } else if (step.status === "failed" || step.status === "blocked") {
      const why = step.status === "blocked" ? `The session reported blocked: ${step.summary ?? ""}`.trim() : `The session ended without a valid report (${step.exitReason ?? "unknown"}).`;
      this.deps.store.transition(cr.id, row.stage, "session_failed", { lastError: why }, { stepId: step.id });
    }
  }

  /** Called after listen: applies outcomes of stage sessions that ended while the backend was down. */
  reconcile(): void {
    this.ready = true;
    for (const cr of this.deps.store.list()) {
      for (const row of this.deps.store.stages(cr.id)) {
        const step = row.stepId ? this.deps.stepStore.get(row.stepId) : undefined;
        if (step) this.apply(step);
      }
    }
  }

  async retry(id: string, stage: ChangeStage): Promise<ChangeRequestView> {
    if (this.mustStage(id, stage).status !== "pending") throw new ChangeRequestError(`${stage} is not waiting to start`);
    this.ensureTurn(id, stage);
    await this.startStage(id, stage);
    return this.view(id);
  }

  // ------------------------------------------------------------------- gate

  approveScreen(id: string, screen: string): ChangeRequestView {
    const cr = this.mustGet(id);
    const row = this.mustStage(id, "design");
    if (row.status !== "in_review") throw new ChangeRequestError("The design is not in review");
    if (!newPrototypeScreens(readFactory(cr.worktreePath), this.baseFiles(cr)).includes(screen)) throw new ChangeRequestError(`Unknown new screen ${screen}`);
    this.deps.store.update(id, "design", { approvedScreens: [...new Set([...row.approvedScreens, screen])] });
    this.deps.store.recordEvent(id, "screen_approved", { screen });
    return this.view(id);
  }

  async approve(id: string, stage: ChangeStage): Promise<ChangeRequestView> {
    const cr = this.mustGet(id);
    const row = this.mustStage(id, stage);
    if (row.status !== "in_review") throw new ChangeRequestError(`${stage} is ${row.status}, not in review`);
    const files = readFactory(cr.worktreePath);
    const result = this.check(cr, stage, files);
    if (!result.ok) throw new ChangeRequestError(`The ${stage} files changed and no longer pass: ${result.issues.join("; ")}`);
    if (stage === "design") {
      const left = newPrototypeScreens(files, this.baseFiles(cr)).filter((s) => !row.approvedScreens.includes(s));
      if (left.length) throw new ChangeRequestError(`Approve every new screen first: ${left.join(", ")}`);
    }
    const code = changeCode(cr.number);
    const commit = await commitPaths(cr.worktreePath, [".factory"], `docs(${code}): approve the ${STAGE_LABEL[stage]}`);
    this.deps.store.transition(id, stage, "approve", { approvedAt: this.now(), commit, summary: result.summary });
    const next = nextChangeStage(cr.path, stage);
    if (next) await this.startStage(id, next);
    else await this.openPullRequest(id);
    return this.view(id);
  }

  async requestChanges(id: string, stage: ChangeStage, feedback: string): Promise<ChangeRequestView> {
    this.mustGet(id);
    if (!this.deps.store.transition(id, stage, "request_changes", { feedback, approvedScreens: [] })) {
      throw new ChangeRequestError(`${stage} is ${this.deps.store.stage(id, stage)?.status ?? "not a stage of this request"}, not in review`);
    }
    await this.startStage(id, stage);
    return this.view(id);
  }

  /** The person accepts the Quick agent's proposal: the same request continues in Staged, from requirements. */
  async acceptEscalation(id: string): Promise<ChangeRequestView> {
    const cr = this.mustGet(id);
    if (cr.status !== "escalation_proposed") throw new ChangeRequestError(`${changeCode(cr.number)} has no escalation to accept`);
    // Staged starts from the recorded request: drop anything the Quick session wrote, keeping its handoffs.
    // If they cannot be dropped, Staged would start on the Quick session's files: refuse and change nothing.
    try {
      await git(cr.worktreePath, ["checkout", "--", ".factory"]);
      await git(cr.worktreePath, ["clean", "-fdq", "--", ".factory"]);
    } catch (error) {
      const detail = error instanceof Error ? error.message.split("\n")[0] : String(error);
      throw new ChangeRequestError(`${changeCode(cr.number)} could not discard the Quick session's files in ${cr.worktreePath} (${detail}); nothing changed. Fix the worktree and accept again.`);
    }
    if (!this.deps.store.switchToStaged(id)) throw new ChangeRequestError(`${changeCode(cr.number)} has no escalation to accept`);
    await this.startStage(id, changeStages("staged")[0]!);
    return this.view(id);
  }

  /** The person declines: the Quick stage runs again, told to continue in Quick. */
  async declineEscalation(id: string): Promise<ChangeRequestView> {
    const cr = this.mustGet(id);
    if (cr.status !== "escalation_proposed") throw new ChangeRequestError(`${changeCode(cr.number)} has no escalation to decline`);
    const reason = cr.escalationReason ?? "";
    this.deps.store.update(id, "change", {
      feedback: `The person declined switching to Staged: continue in Quick and write the new requirements and tasks in this session.${reason ? ` You had proposed Staged because: ${reason}` : ""}`,
    });
    if (!this.deps.store.requestTransition(id, "decline_escalation", { escalationReason: null }, { reason })) {
      throw new ChangeRequestError(`${changeCode(cr.number)} has no escalation to decline`);
    }
    await this.startStage(id, "change");
    return this.view(id);
  }

  /** Opens the PR again after it failed (every stage approved, no PR yet). */
  async retryPullRequest(id: string): Promise<ChangeRequestView> {
    const cr = this.mustGet(id);
    if (cr.status !== "in_progress" || this.deps.store.stages(id).some((s) => s.status !== "approved")) throw new ChangeRequestError(`${changeCode(cr.number)} is not waiting for its pull request`);
    await this.openPullRequest(id);
    return this.view(id);
  }

  private async openPullRequest(id: string): Promise<void> {
    const cr = this.mustGet(id);
    const code = changeCode(cr.number);
    try {
      const items = changeItems(readFactory(cr.worktreePath), this.baseFiles(cr));
      const stages = this.deps.store.stages(id).map((s) => `- ${STAGE_LABEL[s.stage]}: ${s.summary ?? "approved"} (${s.commit ?? ""})`);
      const body = [
        `Change request ${code}, approved in the Forge panel (${cr.path === "quick" ? "Quick" : "Staged"}).`,
        "",
        quoteBlock(cr.request),
        "",
        "New requirements:",
        "",
        ...items.frs.map((fr) => `- ${fr.id} ${fr.title}`.trim()),
        "",
        "New tasks:",
        "",
        ...items.tasks.map((task) => `- ${task.id} — ${task.title}`),
        "",
        "Stages:",
        "",
        ...stages,
        "",
        "Merge it to add the new tasks to the Backlog.",
      ].join("\n");
      const url = await openDocsPullRequest({ ghBin: this.deps.config.ghBin, repoPath: cr.repoPath, worktreePath: cr.worktreePath, base: cr.baseBranch, branch: cr.branch, title: `docs: ${code} ${cr.title}`, body });
      this.deps.store.requestTransition(id, "open_pr", { prUrl: url, lastError: null }, { url });
    } catch (error) {
      this.deps.store.setLastError(id, `The pull request was not opened: ${commandError(error)}`);
      this.deps.store.recordEvent(id, "change_pr_failed", { error: commandError(error) });
    }
  }

  // ------------------------------------------------------------------- view

  get(id: string): ChangeRequestRow | undefined {
    return this.deps.store.get(id);
  }

  byNumber(projectId: string, number: number): ChangeRequestRow | undefined {
    return this.deps.store.byNumber(projectId, number);
  }

  list(projectId: string): ChangeRequestSummary[] {
    return this.deps.store.list(projectId).map((cr) => this.summary(cr));
  }

  view(id: string): ChangeRequestView {
    const cr = this.mustGet(id);
    const root = this.root(cr);
    const factory = readFactory(root);
    const files = Object.keys(factory).sort();
    return {
      ...this.summary(cr),
      request: cr.request,
      repoPath: cr.repoPath,
      worktreePath: cr.worktreePath,
      baseBranch: cr.baseBranch,
      baseCommit: cr.baseCommit,
      escalation: cr.status === "escalation_proposed" && cr.escalationReason ? { reason: cr.escalationReason } : null,
      lastError: cr.lastError,
      files,
      fileVersions: Object.fromEntries(files.map((f) => [f, Math.floor(statSync(join(root, f)).mtimeMs)])),
      prototypeScreens: prototypeScreens(files),
      newScreens: newPrototypeScreens(factory, this.baseFiles(cr)),
      stages: this.deps.store.stages(id).map((s) => ({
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

  /** A file under `.factory/` of the request's worktree, or of the clone once merged (never handoffs or settings). */
  filePath(id: string, path: string): string | null {
    const base = this.root(this.mustGet(id));
    const full = resolve(base, path);
    const rel = relative(join(base, ".factory"), full);
    if (rel.startsWith("..") || isAbsolute(rel) || rel.startsWith("runs") || rel.startsWith("steps")) return null;
    return existsSync(full) && statSync(full).isFile() ? full : null;
  }

  private summary(cr: ChangeRequestRow): ChangeRequestSummary {
    return {
      id: cr.id,
      projectId: cr.projectId,
      number: cr.number,
      code: changeCode(cr.number),
      title: cr.title,
      path: cr.path,
      status: cr.status,
      branch: cr.branch,
      prUrl: cr.prUrl,
      mergedAt: cr.mergedAt,
      currentStage: this.deps.store.stages(cr.id).find((s) => s.status !== "approved")?.stage ?? null,
      createdAt: cr.createdAt,
      updatedAt: cr.updatedAt,
    };
  }

  // ------------------------------------------------------------ PR merge

  private timer: NodeJS.Timeout | undefined;
  private watching: Promise<void> | undefined;

  /** Polls open change request PRs; a merge updates the clone, so the new tasks show in the Backlog. */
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
    for (const cr of this.deps.store.list().filter((c) => c.status === "pr_open")) {
      const pr = pullRequestRef(cr.prUrl);
      if (!pr || !this.deps.github) continue;
      try {
        const snapshot = await this.deps.github.snapshot(pr.repo, pr.number);
        if (snapshot.state === "MERGED") await this.onMerged(cr);
      } catch (error) {
        this.deps.store.recordEvent(cr.id, "change_watch_error", { error: String(error).slice(0, 300) });
      }
    }
  }

  /** Pull the merged request into the clone and drop its worktree; the project's definition is not touched. */
  private async onMerged(cr: ChangeRequestRow): Promise<void> {
    const pulled = await pullMergedDocs(this.baseSync, cr.repoPath, cr.baseBranch, cr.worktreePath);
    if (!pulled.ok) {
      this.deps.store.recordEvent(cr.id, "change_pull_blocked", { why: pulled.why });
      return;
    }
    this.deps.projects.upsert(cr.repoPath);
    this.deps.store.requestTransition(cr.id, "merge", { mergedAt: this.now() }, { prUrl: cr.prUrl });
  }

  // -------------------------------------------------------------- internals

  /** The stage's check against the base branch, plus the request file staying as it was recorded. */
  private check(cr: ChangeRequestRow, stage: ChangeStage, files: FactoryFiles): StageValidation {
    const result = validateChangeStage(stage, files, this.baseline(cr));
    const path = requestFilePath(changeCode(cr.number));
    if (files[path] === requestFile(cr)) return result;
    const issue = `${path} changed; it is the request, verbatim: leave it as it is`;
    return { ok: false, issues: [...(result.ok ? [] : result.issues), issue] };
  }

  private baseline(cr: ChangeRequestRow): Baseline {
    return { files: this.baseFiles(cr), request: cr.request, changeId: changeCode(cr.number) };
  }

  /** `.factory/` as it is at the request's base commit (never handoffs or settings); the commit never changes. */
  private baseFiles(cr: ChangeRequestRow): FactoryFiles {
    const cached = this.baseCache.get(cr.id);
    if (cached) return cached;
    const run = (args: string[]) => execFileSync("git", ["-C", cr.repoPath, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const files: FactoryFiles = {};
    for (const path of run(["ls-tree", "-r", "-z", "--name-only", cr.baseCommit, "--", ".factory"]).split("\0").filter(Boolean)) {
      if (path.startsWith(".factory/runs/") || path.startsWith(".factory/steps/")) continue;
      const content = run(["show", `${cr.baseCommit}:${path}`]);
      if (Buffer.byteLength(content) <= 512 * 1024) files[path] = content;
    }
    this.baseCache.set(cr.id, files);
    return files;
  }

  /** Where the request's files live: its worktree while open, the clone once merged. */
  private root(cr: ChangeRequestRow): string {
    return cr.mergedAt ? cr.repoPath : cr.worktreePath;
  }

  private ensureTurn(id: string, stage: ChangeStage): void {
    const stages = this.deps.store.stages(id);
    const index = stages.findIndex((s) => s.stage === stage);
    if (stages.slice(0, index).some((s) => s.status !== "approved")) throw new ChangeRequestError(`Approve the earlier stages before ${stage}`);
  }

  private mustGet(id: string): ChangeRequestRow {
    const cr = this.deps.store.get(id);
    if (!cr) throw new ChangeRequestError(`No change request ${id}`);
    return cr;
  }

  private mustStage(id: string, stage: ChangeStage) {
    const row = this.deps.store.stage(id, stage);
    if (!row) throw new ChangeRequestError(`${stage} is not a stage of this request`);
    return row;
  }
}

/**
 * The `escalate` block of a stage's output.md frontmatter: null when there is none, its reason when it is valid, the
 * problems otherwise.
 */
function readEscalation(outputPath: string): { reason: string } | { issues: string[] } | null {
  if (!existsSync(outputPath)) return null;
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(readFileSync(outputPath, "utf8"))?.[1];
  if (!frontmatter) return null;
  let data: unknown;
  try {
    data = parse(frontmatter);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || !("escalate" in data)) return null;
  const parsed = changeEscalation.safeParse(data.escalate);
  return parsed.success ? { reason: parsed.data.reason } : { issues: parsed.error.issues.map((i) => `output.md: escalate.${i.path.join(".") || "reason"}: ${i.message}`) };
}
