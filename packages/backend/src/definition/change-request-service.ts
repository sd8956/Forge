import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { changeEscalation, isOpenChange, type ChangePath, type ChangeRequestSummary, type ChangeRequestView, type ChangeStage, type ReportStepInput } from "@forge/shared";
import { parse } from "yaml";
import type { ForgeConfig } from "../config.js";
import type { ChangeRequestStore } from "../db/change-request-store.js";
import type { DefinitionStore } from "../db/definition-store.js";
import type { PlanStore } from "../db/plan-store.js";
import type { ProjectStore } from "../db/project-store.js";
import type { RunStore } from "../db/run-store.js";
import type { ChangeRequestRow, StepRow } from "../db/schema.js";
import type { StepStore } from "../db/step-store.js";
import { decideMerge, mergeFingerprint } from "../domain/change-merge.js";
import { changeBranch, changeCode, changeStageAgent, changeStageKind, changeStages, changeTitle, changeWait, changeWorktreeName, foreignChanges, nextChangeStage } from "../domain/change-request.js";
import { changeItems, newPrototypeScreens, nextChangeIds, prototypeScreens, validateChangeStage, type Baseline, type FactoryFiles, type StageValidation } from "../domain/definition-validators.js";
import { planByDependency } from "../domain/plan.js";
import { GitHubError, type GitHubClient, type PrMergeStatus } from "../github/github-client.js";
import { listBacklog } from "../projects/project-config.js";
import { BaseSync } from "../runs/base-sync.js";
import type { StepService } from "../steps/step-service.js";
import { renderChangeStageInput } from "./change-input.js";
import { readFactory } from "./definition-service.js";
import { commandError, findDocsPullRequest, openDocsPullRequest, pullMergedDocs, pullRequestRef } from "./docs-pull-request.js";
import { commitPaths, currentBranch, excludePattern, git } from "./stage-git.js";
import { quoteBlock } from "./stage-input.js";
import { startStageSession } from "./stage-session.js";

export class ChangeRequestError extends Error {}

type MergedPr = Extract<PrMergeStatus, { state: "MERGED" }>;

interface Deps {
  config: ForgeConfig;
  github?: GitHubClient | undefined;
  store: ChangeRequestStore;
  definitions: DefinitionStore;
  steps: StepService;
  stepStore: StepStore;
  projects: ProjectStore;
  /** The queue a merged request's tasks join. */
  plans: PlanStore;
  runs: RunStore;
  now?: () => number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/** Documents a change stage reads, when the worktree has them. */
const CONTEXT = [".factory/project.yaml", ".factory/requirements.md", ".factory/architecture.md", ".factory/adr/", ".factory/threat-model.md", ".factory/test-strategy.md", ".factory/design/components.md", ".factory/backlog/"];

/** How long a PR without checks waits for GitHub to list them, at most one poll. */
const CHECKS_GRACE_MS = 15_000;
const APPROVED_BEFORE_MERGES = "It was approved before Forge merged these pull requests; merge it on GitHub, or ask Forge to merge it.";

const STAGE_LABEL: Record<ChangeStage, string> = { change: "change", requirements: "requirements", design: "design", backlog: "backlog" };

/** `.factory/changes/CR-001.md`: the request verbatim under a short title line. */
export const requestFilePath = (code: string) => `.factory/changes/${code}.md`;
const requestFile = (cr: Pick<ChangeRequestRow, "number" | "title" | "request">) => `# ${changeCode(cr.number)} — ${cr.title}\n\n${cr.request}\n`;

/**
 * Change requests: new requirements and tasks for a project whose definition merged, each with its own branch,
 * worktree, stages and PR. Stages are definition-like sessions (one runner for both) checked against the base branch,
 * so what is already on it never changes. A Quick session may propose Staged; the person accepts or declines. Once
 * every stage is approved, Forge merges the PR (only what was approved, only documents) and queues the new tasks.
 */
export class ChangeRequestService {
  private ready = false;
  private readonly now: () => number;
  private readonly baseSync = new BaseSync(0);
  private readonly committed = new Map<string, FactoryFiles>();
  private readonly beginning = new Map<string, Promise<unknown>>();
  /** Requests Forge is working on right now (an approval, a session starting, a PR opening), with how many works. */
  private readonly busy = new Map<string, number>();
  private settling: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: Deps) {
    this.now = deps.now ?? Date.now;
  }

  // ------------------------------------------------------------------ begin

  /**
   * Starts a change request. A project has one open request at a time, because two would give their new requirements
   * and tasks the same ids; begins of one project run one after another, so two at once still create one.
   */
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
    const open = this.deps.store.list(projectId).find((c) => isOpenChange(c.status));
    if (open) {
      throw new ChangeRequestError(`${changeCode(open.number)} "${open.title}" is still open: it waits for ${this.waitOf(open)?.what ?? "its merge"}. Finish it, or discard it, before adding more tasks.`);
    }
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

  startStage(id: string, stage: ChangeStage): Promise<void> {
    return this.whileBusy(id, () => this.startStageNow(id, stage));
  }

  private async startStageNow(id: string, stage: ChangeStage): Promise<void> {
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

  retry(id: string, stage: ChangeStage): Promise<ChangeRequestView> {
    return this.exclusively(id, () => this.retryNow(id, stage));
  }

  private async retryNow(id: string, stage: ChangeStage): Promise<void> {
    if (this.mustStage(id, stage).status !== "pending") throw new ChangeRequestError(`${stage} is not waiting to start`);
    this.ensureTurn(id, stage);
    await this.startStage(id, stage);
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

  approve(id: string, stage: ChangeStage): Promise<ChangeRequestView> {
    return this.exclusively(id, () => this.approveNow(id, stage));
  }

  private async approveNow(id: string, stage: ChangeStage): Promise<void> {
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
    this.deps.store.setApprovedCommit(id, (await git(cr.worktreePath, ["rev-parse", "HEAD"])).trim());
    this.deps.store.transition(id, stage, "approve", { approvedAt: this.now(), commit, summary: result.summary });
    const next = nextChangeStage(cr.path, stage);
    if (next) await this.startStage(id, next);
    else await this.openPullRequest(id);
  }

  requestChanges(id: string, stage: ChangeStage, feedback: string): Promise<ChangeRequestView> {
    return this.exclusively(id, () => this.requestChangesNow(id, stage, feedback));
  }

  private async requestChangesNow(id: string, stage: ChangeStage, feedback: string): Promise<void> {
    this.mustStage(id, stage);
    if (!this.deps.store.transition(id, stage, "request_changes", { feedback, approvedScreens: [] })) {
      throw new ChangeRequestError(`${stage} is ${this.deps.store.stage(id, stage)?.status ?? "not a stage of this request"}, not in review`);
    }
    await this.startStage(id, stage);
  }

  /** The person accepts the Quick agent's proposal: the same request continues in Staged, from requirements. */
  acceptEscalation(id: string): Promise<ChangeRequestView> {
    return this.exclusively(id, () => this.acceptEscalationNow(id));
  }

  private async acceptEscalationNow(id: string): Promise<void> {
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
  }

  /** The person declines: the Quick stage runs again, told to continue in Quick. */
  declineEscalation(id: string): Promise<ChangeRequestView> {
    return this.exclusively(id, () => this.declineEscalationNow(id));
  }

  private async declineEscalationNow(id: string): Promise<void> {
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
  }

  /** Opens the PR again after it failed (every stage approved, no PR yet). */
  retryPullRequest(id: string): Promise<ChangeRequestView> {
    return this.exclusively(id, () => this.retryPullRequestNow(id));
  }

  private async retryPullRequestNow(id: string): Promise<void> {
    const cr = this.mustGet(id);
    if (cr.status !== "in_progress" || this.deps.store.stages(id).some((s) => s.status !== "approved")) throw new ChangeRequestError(`${changeCode(cr.number)} is not waiting for its pull request`);
    await this.openPullRequest(id);
  }

  /**
   * The person drops the request: its session stops and its PR closes, and the project can take another one. Its
   * branch and folder stay, so nothing it wrote is lost.
   */
  discard(id: string): Promise<ChangeRequestView> {
    // In line with the merges: a request is never merged and discarded at once.
    const next = this.settling.then(() => this.exclusively(id, () => this.discardNow(id)));
    this.settling = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async discardNow(id: string): Promise<void> {
    const cr = this.mustGet(id);
    const code = changeCode(cr.number);
    if (!isOpenChange(cr.status)) throw new ChangeRequestError(`${code} is already ${cr.status}`);
    const ref = pullRequestRef(cr.prUrl ?? (await this.unrecordedPullRequest(cr)));
    if (ref && this.deps.github) {
      try {
        const pr = await this.deps.github.mergeStatus(ref.repo, ref.number);
        // Merged into another branch, its tasks never reach this project's: it can be dropped.
        if (pr.state === "MERGED" && pr.baseRef === cr.baseBranch) throw new ChangeRequestError(`${code}'s pull request already merged; its tasks are on their way to the queue.`);
        if (pr.state === "OPEN") await this.deps.github.close(ref.repo, ref.number, `${code} was discarded in the Forge panel.`);
      } catch (error) {
        if (error instanceof ChangeRequestError) throw error;
        throw new ChangeRequestError(`${code} was not discarded: its pull request could not be closed (${reasonOf(error)}).`);
      }
    }
    // The session stops first: if Forge stops in between, the request is still open and can be discarded again.
    for (const stage of this.deps.store.stages(id)) if (stage.stepId && stage.status === "running") await this.deps.steps.cancel(stage.stepId);
    if (!this.deps.store.requestTransition(id, "discard", { mergeBlocked: null, escalationReason: null }, { prUrl: cr.prUrl })) throw new ChangeRequestError(`${code} changed meanwhile; look at it again.`);
  }

  /** The PR of a request whose PR "was not opened": GitHub may have it. Not being able to ask does not hold the request. */
  private async unrecordedPullRequest(cr: ChangeRequestRow): Promise<string | null> {
    if (this.deps.store.stages(cr.id).some((s) => s.status !== "approved")) return null;
    return findDocsPullRequest(this.deps.config.ghBin, cr.repoPath, cr.branch).catch((error: unknown) => {
      this.watchError(cr.id, error);
      return null;
    });
  }

  private async openPullRequest(id: string): Promise<void> {
    await this.whileBusy(id, () => this.openPullRequestNow(id));
    // Look again as soon as the PR may merge, instead of at the next poll.
    if (!this.timer) return;
    const look = setTimeout(() => {
      this.soon.delete(look);
      void this.settle(id).catch((error: unknown) => this.watchError(id, error));
    }, Math.min(CHECKS_GRACE_MS, this.deps.config.prPollIntervalMs) + 1_000);
    this.soon.add(look.unref());
  }

  private async openPullRequestNow(id: string): Promise<void> {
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
        "Forge merges it once GitHub allows it and its checks pass, then queues the new tasks.",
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
    const added = this.additions(cr, factory);
    return {
      ...this.summary(cr),
      newRequirements: added.frs,
      newTasks: added.tasks,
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

  /** What the request adds: its worktree's items while open; the approved ones once merged, whatever came later. */
  private additions(cr: ChangeRequestRow, current: FactoryFiles): ReturnType<typeof changeItems> {
    if (cr.status !== "merged") return changeItems(current, this.baseFiles(cr));
    try {
      return changeItems(this.approvedFiles(cr), this.baseFiles(cr));
    } catch (error) {
      // The person deleted the request's branch and git dropped its commit: its other facts are still worth showing.
      this.deps.log?.(`cannot read what ${changeCode(cr.number)} added`, { error: String(error) });
      return { frs: [], tasks: [] };
    }
  }

  private waitOf(cr: ChangeRequestRow): ReturnType<typeof changeWait> {
    return changeWait({ status: cr.status, stages: this.deps.store.stages(cr.id), mergeBlocked: this.mergeBlocked(cr), busy: this.busy.has(cr.id) });
  }

  /** Why the merge waits for the person; a PR approved before Forge merged them waits too, and its record is not touched. */
  private mergeBlocked(cr: ChangeRequestRow): string | null {
    return cr.mergeBlocked ?? (cr.status === "pr_open" && !cr.approvedCommit ? APPROVED_BEFORE_MERGES : null);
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
      mergeBlocked: this.mergeBlocked(cr),
      needsPerson: this.waitOf(cr)?.on === "person",
      createdAt: cr.createdAt,
      updatedAt: cr.updatedAt,
    };
  }

  // ------------------------------------------------------------ PR merge

  private timer: NodeJS.Timeout | undefined;
  /** One look at each PR that just opened, before the next poll. */
  private readonly soon = new Set<NodeJS.Timeout>();
  private watching: Promise<void> | undefined;

  /** Polls open change request PRs: merges the approved ones, and takes a merge (Forge's or the person's) into the clone and the queue. */
  startWatching(intervalMs: number): void {
    if (this.timer || !this.deps.github) return;
    this.timer = setInterval(() => {
      this.watching ??= this.checkMerges().finally(() => (this.watching = undefined));
    }, intervalMs);
    this.timer.unref();
  }

  async stopWatching(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    for (const look of this.soon) clearTimeout(look);
    this.timer = undefined;
    await this.watching;
    await this.settling;
  }

  async checkMerges(): Promise<void> {
    for (const cr of this.deps.store.list().filter((c) => c.status === "pr_open")) {
      try {
        await this.settle(cr.id);
      } catch (error) {
        this.watchError(cr.id, error);
      }
    }
  }

  /** The person asks to merge now: the block is cleared and the same checks decide again. */
  async retryMerge(id: string): Promise<ChangeRequestView> {
    const cr = this.mustGet(id);
    if (cr.status !== "pr_open") throw new ChangeRequestError(`${changeCode(cr.number)} has no open pull request to merge`);
    if (!cr.approvedCommit) this.deps.store.setApprovedCommit(id, await this.lastStageCommit(cr));
    this.deps.store.setMergeAttempt(id, null);
    this.deps.store.setMergeBlocked(id, null);
    await this.settle(id, true);
    return this.view(id);
  }

  /** Looks at a request's PR and does what it needs; one at a time, so the poller and the person never merge at once. */
  private settle(id: string, asked = false): Promise<void> {
    const next = this.settling.then(() => this.settleNow(id, asked));
    this.settling = next.catch(() => undefined);
    return next;
  }

  private async settleNow(id: string, asked: boolean): Promise<void> {
    const { store, github } = this.deps;
    const cr = this.mustGet(id);
    const ref = pullRequestRef(cr.prUrl);
    if (cr.status !== "pr_open" || !ref || !github) return;
    let pr: PrMergeStatus;
    try {
      pr = await github.mergeStatus(ref.repo, ref.number);
    } catch (error) {
      // Cleared by the next poll that can read it.
      if (cr.approvedCommit) store.setMergeBlocked(id, `Forge could not read the pull request on GitHub: ${reasonOf(error)}`);
      return this.watchError(id, error);
    }
    if (pr.state === "MERGED") return this.onMerged(cr, pr);
    if (!cr.approvedCommit) return;

    const justOpened = !asked && this.now() - cr.updatedAt < Math.min(CHECKS_GRACE_MS, this.deps.config.prPollIntervalMs);
    const decision = decideMerge({ approvedCommit: cr.approvedCommit, baseBranch: cr.baseBranch, justOpened, lastAttempt: cr.mergeAttempt, pr });
    if (decision.action !== "merge") return store.setMergeBlocked(id, decision.action === "blocked" ? decision.reason : null);

    const seen = mergeFingerprint(pr);
    try {
      await github.merge(ref.repo, ref.number, cr.approvedCommit);
    } catch (error) {
      const why = `GitHub did not merge the pull request: ${reasonOf(error)}`;
      store.setMergeAttempt(id, { seen, error: why });
      return store.setMergeBlocked(id, why);
    }
    store.setMergeAttempt(id, { seen, error: null });
    store.setMergeBlocked(id, null);
    store.recordEvent(id, "change_merged_by_forge", { prUrl: cr.prUrl, commit: cr.approvedCommit });
    // If GitHub does not say it merged yet, the next poll takes it from there.
    const after = await github.mergeStatus(ref.repo, ref.number).catch(() => null);
    if (after?.state === "MERGED") await this.onMerged(cr, after);
  }

  private watchError(id: string, error: unknown): void {
    this.deps.store.recordEvent(id, "change_watch_error", { error: String(error).slice(0, 300) });
  }

  /**
   * Pull the merged request into the clone, drop its worktree and queue its tasks; the project's definition is not
   * touched. The status and the queue change in one transaction: a stop in between leaves the request open, and the
   * next poll finds the merge again, so its tasks are queued exactly once.
   */
  private async onMerged(cr: ChangeRequestRow, pr: MergedPr): Promise<void> {
    const notHere = (why: string) => this.deps.store.setMergeBlocked(cr.id, `The pull request is merged, but its tasks are not here yet: ${why}`);
    const pulled = await pullMergedDocs(this.baseSync, cr.repoPath, cr.baseBranch, cr.worktreePath, pr.mergeCommit);
    if (!pulled.ok) return notHere(pr.baseRef === cr.baseBranch ? `${pulled.why}.` : `it merged into ${pr.baseRef}, not ${cr.baseBranch}; merge ${pr.baseRef} into ${cr.baseBranch}, or discard the request.`);
    const code = changeCode(cr.number);
    let tasks: ReturnType<typeof planByDependency>;
    try {
      this.deps.projects.upsert(cr.repoPath);
      tasks = planByDependency(this.tasksToQueue(cr, pr.addedFiles));
    } catch (error) {
      return notHere(reasonOf(error));
    }
    this.deps.store.requestTransition(cr.id, "merge", { mergedAt: this.now(), mergeBlocked: null, mergeAttempt: null }, { prUrl: cr.prUrl, tasks: tasks.map((t) => t.taskId) }, () => {
      if (tasks.length) this.deps.plans.enqueue(cr.repoPath, `${code} ${cr.title}: its tasks, queued when its pull request merged.`, tasks, code);
    });
  }

  /**
   * The tasks the merged PR added, as the base branch has them now, without the ones that already have a run. GitHub's
   * list and not the approved ids: a person who solved a conflict may have renumbered them, and then an approved id
   * names someone else's task.
   */
  private tasksToQueue(cr: ChangeRequestRow, addedFiles: string[]): ReturnType<typeof listBacklog> {
    const added = new Set(addedFiles);
    const ran = new Set(this.deps.runs.list().filter((r) => r.projectPath === cr.repoPath).map((r) => r.taskId));
    return listBacklog(cr.repoPath).filter((t) => added.has(`.factory/backlog/${t.id}.md`) && !ran.has(t.id));
  }

  // -------------------------------------------------------------- internals

  /**
   * The stage's check against the base branch, plus everything outside its own files staying as the person approved it:
   * an approval commits all of `.factory/`, and its gate shows only what the stage writes.
   */
  private check(cr: ChangeRequestRow, stage: ChangeStage, files: FactoryFiles): StageValidation {
    const result = validateChangeStage(stage, files, this.baseline(cr));
    const path = requestFilePath(changeCode(cr.number));
    const issues = files[path] === requestFile(cr) ? [] : [`${path} changed; it is the request, verbatim: leave it as it is`];
    try {
      issues.push(...foreignChanges(stage, this.changedSinceApproval(cr, stage).filter((changed) => changed !== path)));
    } catch (error) {
      issues.push(`Forge could not compare ${cr.worktreePath} with what was approved: ${commandError(error)}`);
    }
    return issues.length ? { ok: false, issues: [...(result.ok ? [] : result.issues), ...issues] } : result;
  }

  /** The `.factory/` paths an approval of `stage` would commit: what differs from the previous stage's approval. */
  private changedSinceApproval(cr: ChangeRequestRow, stage: ChangeStage): string[] {
    const stages = this.deps.store.stages(cr.id);
    const since = stages[stages.findIndex((s) => s.stage === stage) - 1]?.commit ?? cr.baseCommit;
    const paths = (args: string[]) => execFileSync("git", ["-C", cr.worktreePath, ...args, "-z", "--", ".factory"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean);
    const changed = [...paths(["diff", "--name-only", "--no-renames", since]), ...paths(["ls-files", "--others", "--exclude-standard"])];
    return [...new Set(changed)].filter((path) => !path.startsWith(".factory/runs/"));
  }

  private baseline(cr: ChangeRequestRow): Baseline {
    return { files: this.baseFiles(cr), request: cr.request, changeId: changeCode(cr.number) };
  }

  /** `.factory/` as it is at the request's base commit. */
  private baseFiles(cr: ChangeRequestRow): FactoryFiles {
    return this.filesAt(cr.repoPath, cr.baseCommit);
  }

  /** `.factory/` as the person approved it; the request's branch keeps the commit after the merge. */
  private approvedFiles(cr: ChangeRequestRow): FactoryFiles {
    const commit = cr.approvedCommit ?? this.deps.store.stages(cr.id).at(-1)?.commit;
    if (!commit) throw new ChangeRequestError(`${changeCode(cr.number)} has no approved commit`);
    return this.filesAt(cr.repoPath, commit);
  }

  /** The full commit of the last stage's approval, for requests approved before Forge stored it. */
  private async lastStageCommit(cr: ChangeRequestRow): Promise<string> {
    const commit = this.deps.store.stages(cr.id).at(-1)?.commit;
    const full = commit ? await git(cr.repoPath, ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`]).catch(() => "") : "";
    if (!full.trim()) throw new ChangeRequestError(`${changeCode(cr.number)}'s approved commit is not in ${cr.repoPath}; merge its pull request on GitHub.`);
    return full.trim();
  }

  /** `.factory/` at a commit (never handoffs or settings); a commit never changes, so it is read once. */
  private filesAt(repoPath: string, commit: string): FactoryFiles {
    const key = `${repoPath}\0${commit}`;
    const cached = this.committed.get(key);
    if (cached) return cached;
    const run = (args: string[]) => execFileSync("git", ["-C", repoPath, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const files: FactoryFiles = {};
    for (const path of run(["ls-tree", "-r", "-z", "--name-only", commit, "--", ".factory"]).split("\0").filter(Boolean)) {
      if (path.startsWith(".factory/runs/") || path.startsWith(".factory/steps/")) continue;
      const content = run(["show", `${commit}:${path}`]);
      if (Buffer.byteLength(content) <= 512 * 1024) files[path] = content;
    }
    this.committed.set(key, files);
    return files;
  }

  private async whileBusy<T>(id: string, work: () => Promise<T>): Promise<T> {
    this.busy.set(id, (this.busy.get(id) ?? 0) + 1);
    try {
      return await work();
    } finally {
      const left = this.busy.get(id)! - 1;
      if (left) this.busy.set(id, left);
      else this.busy.delete(id);
    }
  }

  /** What the person asks of a request, one at a time: a second action while the first runs is refused. */
  private async exclusively(id: string, work: () => Promise<unknown>): Promise<ChangeRequestView> {
    const cr = this.mustGet(id);
    if (this.busy.has(id)) throw new ChangeRequestError(`Forge is still working on ${changeCode(cr.number)}; try again in a moment.`);
    await this.whileBusy(id, work);
    // Seen once Forge is done with it: whether it waits for the person depends on that.
    return this.view(id);
  }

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
    const cr = this.mustGet(id);
    if (cr.status === "discarded") throw new ChangeRequestError(`${changeCode(cr.number)} was discarded`);
    return row;
  }
}

/** Why something failed, as the end of a sentence. */
const reasonOf = (error: unknown) => `${(error instanceof GitHubError ? error.detail : error instanceof Error ? error.message.split("\n")[0]! : String(error)).replace(/\.$/, "")}.`;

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
