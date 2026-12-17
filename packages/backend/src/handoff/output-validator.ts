import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { REPORT_STATUSES, type ReportStepInput, type StepKind } from "@forge/shared";
import { z } from "zod";
import type { PipelineStep } from "../pipeline/pipeline.js";
import type { ReviewLens } from "../domain/review-depth.js";
import { evidenceManifest, isBlockingSeverity, SEVERITIES, STEP_CONTRACTS, type EvidenceManifest, type PreexistingFinding, type ReviewFinding, type SeverityCounts } from "./contracts.js";
import { parseFrontmatter } from "./frontmatter.js";
import { preexistingCountIssues, verifyPreexistingOnBase } from "./security-base.js";
import { insideDir } from "./paths.js";

export const commonFrontmatter = z.object({
  step: z.string(),
  task: z.string(),
  attempt: z.number().int().min(1),
  status: z.enum(REPORT_STATUSES),
  summary: z.string().trim().min(1),
  artifacts: z.array(z.string().min(1)),
});

export interface CommandResult {
  ok: boolean;
  output: string;
}

export interface ReportContext {
  kind: StepKind;
  taskId: string;
  attempt: number;
  worktreePath: string;
  /** Absolute path of the step's output directory. */
  outputDir: string;
  exit: PipelineStep["exit"];
  reported: ReportStepInput;
  /** Absolute path of the backlog task file. */
  taskSpecPath: string;
  /** Absolute path of the test plan written by the latest successful plan step. */
  testPlanPath?: string | undefined;
  /** PR threads the step was asked to answer (review_fix). */
  threadIds?: string[] | undefined;
  /** Lenses the backend assigned from the task diff (code_review). */
  lenses?: ReviewLens[] | undefined;
  /** The run's base commit (security): pre-existing findings are checked against it. */
  baseCommit?: string | undefined;
  runCommand: (command: string, cwd: string) => Promise<CommandResult>;
}

export type ReportValidation = { ok: true; frontmatter: Record<string, unknown> } | { ok: false; issues: string[] };

const ids = (text: string, pattern: RegExp) => [...new Set(text.match(pattern) ?? [])];

/** The absolute path of `path` when it is relative and stays inside `dir` (no `..` escape); otherwise null. */
function zodIssues(prefix: string, error: z.ZodError): string[] {
  return error.issues.map((i) => `${prefix}${i.path.join(".") || "(root)"}: ${i.message}`);
}

/**
 * Checks a step's report before accepting it: the `output.md` schema, that it
 * agrees with the report, that the artifacts exist and, for `done`, the step's
 * exit criteria. Returns every problem so the agent can fix them in one go.
 */
export async function validateReport(ctx: ReportContext): Promise<ReportValidation> {
  const issues: string[] = [];
  const outputFile = join(ctx.outputDir, "output.md");
  if (!existsSync(outputFile)) return { ok: false, issues: [`Missing ${relative(ctx.worktreePath, outputFile)}`] };

  const parsed = parseFrontmatter(readFileSync(outputFile, "utf8"));
  if (!parsed.ok) return { ok: false, issues: [parsed.error] };

  const common = commonFrontmatter.safeParse(parsed.data);
  if (!common.success) return { ok: false, issues: zodIssues("output.md frontmatter ", common.error) };
  const fm = common.data;
  const done = ctx.reported.status === "done";

  const expected = { step: ctx.kind, task: ctx.taskId, attempt: ctx.attempt, status: ctx.reported.status };
  for (const [key, value] of Object.entries(expected)) {
    if (fm[key as keyof typeof fm] !== value) issues.push(`output.md frontmatter ${key} is ${JSON.stringify(fm[key as keyof typeof fm])}, expected ${JSON.stringify(value)}`);
  }

  const contract = STEP_CONTRACTS[ctx.kind];
  const extrasSchema = done || ctx.kind === "security" ? contract.extras : contract.extras.partial();
  const extras = extrasSchema.safeParse(parsed.data);
  if (!extras.success) issues.push(...zodIssues("output.md frontmatter ", extras.error));

  for (const artifact of new Set([...fm.artifacts, ...ctx.reported.artifacts])) {
    const absolute = insideDir(ctx.worktreePath, artifact);
    if (!absolute) issues.push(`Artifact ${artifact} must be a path relative to the worktree root`);
    else if (!existsSync(absolute)) issues.push(`Artifact ${artifact} does not exist`);
  }

  if (done) issues.push(...checkExitCriteria(ctx, extras.success ? (extras.data) : {}));
  if (issues.length > 0) return { ok: false, issues };

  if (done && ctx.kind === "security") {
    const onBase = await verifyPreexistingOnBase((extras.success ? extras.data.preexisting_findings : []) as PreexistingFinding[], ctx);
    if (onBase.length > 0) return { ok: false, issues: onBase };
  }

  if (done && ctx.exit.tdd_evidence) {
    const order = await checkTestFirst(ctx, extras.success ? extras.data : {});
    if (order.length > 0) return { ok: false, issues: order };
  }

  if (done && ctx.exit.command) {
    const result = await ctx.runCommand(ctx.exit.command, ctx.worktreePath);
    const advice =
      ctx.kind === "e2e"
        ? "every case must pass, also the ones that were there before. Update a spec only when the task changes what it expects on purpose; when the app is wrong, report `failed` with the case"
        : "fix it before reporting done";
    if (!result.ok) return { ok: false, issues: [`\`${ctx.exit.command}\` failed; ${advice}:\n${result.output}`] };
  }
  return { ok: true, frontmatter: parsed.data as Record<string, unknown> };
}

const PR_SECTIONS = ["Why", "What changed", "Scope", "Tradeoffs", "Blast radius", "Verification"];
const PR_MAX_LINES = 40;

/** The PR body (`pr.md`) is a brief a reviewer reads in a minute: six sections, at most 40 lines. */
function checkPrBrief(ctx: ReportContext): string[] {
  const file = join(ctx.outputDir, "pr.md");
  if (!existsSync(file)) return [];
  const body = readFileSync(file, "utf8").trimEnd();
  const issues = PR_SECTIONS.filter((title) => !new RegExp(`^##\\s+${title}\\s*$`, "mi").test(body)).map((title) => `pr.md has no \`## ${title}\` section`);
  const lines = body.split("\n").length;
  if (lines > PR_MAX_LINES) issues.push(`pr.md has ${lines} lines; keep the PR body to ${PR_MAX_LINES} (link long tables instead)`);
  return issues;
}

/** code_review: exactly the assigned lenses were reviewed, and no introduced BLOCKER or CRITICAL finding stands. */
function checkReviewClean(ctx: ReportContext, extras: Record<string, unknown>): string[] {
  if (!ctx.lenses) return ["The backend could not assign the review lenses for this step; report blocked"];
  const assigned = new Set<string>(ctx.lenses);
  const reported = (extras.lenses ?? []) as ReviewLens[];
  const issues: string[] = [];
  // Same set, no repeats: a lens reported twice must not stand in for one that was skipped.
  if (new Set(reported).size !== reported.length || reported.length !== assigned.size || !reported.every((l) => assigned.has(l))) {
    issues.push(`lenses is [${reported.join(", ")}], but the backend assigned [${ctx.lenses.join(", ")}]; review exactly the assigned lenses`);
  }
  for (const f of (extras.findings ?? []) as ReviewFinding[]) {
    if (!assigned.has(f.lens)) issues.push(`Finding ${f.id} is from lens ${f.lens}, which was not assigned`);
    if (isBlockingSeverity(f.severity) && f.origin === "introduced" && f.refuter !== "refuted") {
      issues.push(`Cannot report done with blocking finding ${f.id} (${f.severity} at ${f.location}); report failed with what development must change`);
    }
  }
  return issues;
}

interface TddEntry {
  cases: string[];
  red_commit: string;
}

/** Test plan cases with their type (`- Type: unit`), from `### TC-xx` sections. */
function caseTypes(plan: string): { id: string; type: string }[] {
  return plan
    .split(/^(?=#{2,4}\s+TC-\d+)/m)
    .map((section) => ({ id: /^#{2,4}\s+(TC-\d+)/.exec(section)?.[1], type: /^\s*-\s*Type:\s*([\w-]+)/im.exec(section)?.[1]?.toLowerCase() ?? "" }))
    .filter((c): c is { id: string; type: string } => Boolean(c.id));
}

/** Development: every unit or integration case has red/green evidence whose failing test is one of the commits. */
function checkTddEvidence(ctx: ReportContext, extras: Record<string, unknown>): string[] {
  const issues: string[] = [];
  const tdd = (extras.tdd ?? []) as TddEntry[];
  const commits = (extras.commits ?? []) as string[];
  if (tdd.length === 0) issues.push("tdd: list each test written first (cases, red, red_commit, green)");
  for (const red of new Set(tdd.map((t) => t.red_commit))) {
    if (!commits.includes(red)) issues.push(`tdd: red_commit ${red} is not in commits`);
  }
  if (ctx.testPlanPath && existsSync(ctx.testPlanPath)) {
    const covered = new Set(tdd.flatMap((t) => t.cases));
    for (const c of caseTypes(readFileSync(ctx.testPlanPath, "utf8"))) {
      if ((c.type === "unit" || c.type === "integration") && !covered.has(c.id)) issues.push(`tdd: ${c.id} (${c.type}) has no red/green evidence`);
    }
  }
  return issues;
}

/** The commit that added each failing test is an earlier commit of the branch than its tip, so the fix came after it. */
async function checkTestFirst(ctx: ReportContext, extras: Record<string, unknown>): Promise<string[]> {
  const issues: string[] = [];
  for (const red of new Set(((extras.tdd ?? []) as TddEntry[]).map((t) => t.red_commit))) {
    const result = await ctx.runCommand(`git merge-base --is-ancestor ${red} HEAD && test "$(git rev-list --count ${red}..HEAD)" -gt 0`, ctx.worktreePath);
    if (!result.ok) issues.push(`tdd: red_commit ${red} must be an earlier commit of this branch than the fix (commit the failing test first)`);
  }
  return issues;
}

function checkExitCriteria(ctx: ReportContext, extras: Record<string, unknown>): string[] {
  const issues: string[] = [];
  const rel = (p: string) => relative(ctx.worktreePath, p);

  for (const file of ctx.exit.requires) {
    if (!existsSync(join(ctx.outputDir, file))) issues.push(`Missing required file ${rel(join(ctx.outputDir, file))}`);
  }

  if (ctx.exit.every_ac_has_tc) {
    const testPlan = join(ctx.outputDir, "test-plan.md");
    if (existsSync(testPlan) && existsSync(ctx.taskSpecPath)) {
      const plan = readFileSync(testPlan, "utf8");
      if (ids(plan, /\bTC-\d+\b/g).length === 0) issues.push("test-plan.md has no TC-xx cases");
      const missing = ids(readFileSync(ctx.taskSpecPath, "utf8"), /\bAC-\d+\b/g).filter((ac) => !new RegExp(`\\b${ac}\\b`).test(plan));
      if (missing.length) issues.push(`test-plan.md does not cover ${missing.join(", ")}`);
    }
  }

  if (ctx.exit.max_severity) {
    const findings = (extras.findings ?? {}) as Partial<Record<(typeof SEVERITIES)[number], number>>;
    const allowed = ctx.exit.max_severity === "none" ? -1 : SEVERITIES.indexOf(ctx.exit.max_severity);
    const blocking = SEVERITIES.filter((s, i) => i > allowed && (findings[s] ?? 0) > 0);
    if (blocking.length) issues.push(`Cannot report done with ${blocking.join(" and ")} findings; report failed instead`);
  }

  if (ctx.kind === "security") issues.push(...preexistingCountIssues(extras.preexisting as SeverityCounts | undefined, (extras.preexisting_findings ?? []) as PreexistingFinding[]));
  if (ctx.exit.all_cases_pass) issues.push(...checkEvidence(ctx, extras));
  if (ctx.exit.tdd_evidence) issues.push(...checkTddEvidence(ctx, extras));
  if (ctx.exit.pr_created) issues.push(...checkPrBrief(ctx));
  if (ctx.exit.review_clean) issues.push(...checkReviewClean(ctx, extras));

  if (ctx.exit.threads_answered) {
    const answered = new Set(((extras.threads ?? []) as { id: string }[]).map((t) => t.id));
    const missing = (ctx.threadIds ?? []).filter((id) => !answered.has(id));
    if (missing.length) issues.push(`output.md does not answer ${missing.join(", ")}`);
  }
  return issues;
}

/** Every acceptance criterion and covered FR of the task has a met verdict that cites cases of the manifest. */
function checkVerdicts(ctx: ReportContext, manifest: EvidenceManifest, cases: Map<string, unknown>): string[] {
  const spec = existsSync(ctx.taskSpecPath) ? readFileSync(ctx.taskSpecPath, "utf8") : "";
  const covers = /^\s*-\s*Covers:\s*(.+)$/im.exec(spec)?.[1] ?? "";
  const expected = [...ids(spec, /\bAC-\d+\b/g), ...ids(covers, /\bFR-\d+\b/g)];
  const given = [...manifest.criteria, ...manifest.requirements];
  const issues: string[] = [];
  for (const v of given) {
    if (v.verdict === "unmet") issues.push(`${v.id} is unmet; report failed when a criterion is not met`);
    for (const tc of v.cases) if (!cases.has(tc)) issues.push(`${v.id} cites ${tc}, which is not in the manifest`);
  }
  const seen = new Set(given.map((v) => v.id));
  for (const id of expected) if (!seen.has(id)) issues.push(`evidence/manifest.json has no verdict for ${id}`);
  return issues;
}

/**
 * Every e2e case of the test plan shows its screen with data chosen to break the layout (empty, one item, long
 * text, many rows), or says why that cannot apply: a rule only in a prompt was skipped in a real run.
 */
function checkWorstCase(ctx: ReportContext, manifest: EvidenceManifest, evidenceDir: string): string[] {
  if (!ctx.testPlanPath || !existsSync(ctx.testPlanPath)) return [];
  const e2e = new Set(caseTypes(readFileSync(ctx.testPlanPath, "utf8")).filter((c) => c.type === "e2e").map((c) => c.id));
  const issues: string[] = [];
  for (const c of manifest.cases) {
    if (!e2e.has(c.id)) continue;
    const worst = c.worst_case;
    if (!worst) {
      issues.push(`${c.id} is an e2e case: add worst_case shots (empty, one item, long text, many rows) or worst_case.not_applicable with the reason`);
    } else if ("files" in worst) {
      for (const f of worst.files) {
        const absolute = insideDir(evidenceDir, f);
        if (!absolute) issues.push(`${c.id} worst-case file ${f} must be inside the evidence directory`);
        else if (!/^worst-/.test(basename(f))) issues.push(`${c.id} worst-case file ${f} must be named worst-<what>`);
        else if (!existsSync(absolute)) issues.push(`${c.id} worst-case file ${f} does not exist`);
      }
    } else if (worst.not_applicable.trim().length < 20) {
      issues.push(`${c.id} worst_case.not_applicable must say why in a sentence`);
    }
  }
  return issues;
}

function checkEvidence(ctx: ReportContext, extras: Record<string, unknown>): string[] {
  const file = join(ctx.outputDir, "evidence", "manifest.json");
  if (!existsSync(file)) return [];
  let manifest;
  try {
    const parsed = evidenceManifest.safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (!parsed.success) return zodIssues("evidence/manifest.json ", parsed.error);
    manifest = parsed.data;
  } catch {
    return ["evidence/manifest.json is not valid JSON"];
  }
  const issues: string[] = [];
  const planned = ctx.testPlanPath && existsSync(ctx.testPlanPath) ? ids(readFileSync(ctx.testPlanPath, "utf8"), /\bTC-\d+\b/g) : [];
  const byId = new Map(manifest.cases.map((c) => [c.id, c]));
  const missing = planned.filter((tc) => !byId.has(tc));
  if (missing.length) issues.push(`evidence/manifest.json has no result for ${missing.join(", ")}`);
  for (const c of manifest.cases) {
    if (c.result !== "passed") issues.push(`${c.id} is ${c.result}; report failed when a case does not pass`);
    if (c.files.length === 0) issues.push(`${c.id} has no evidence files`);
    for (const f of c.files) {
      const absolute = insideDir(dirname(file), f);
      if (!absolute) issues.push(`${c.id} evidence file ${f} must be inside the evidence directory`);
      else if (!existsSync(absolute)) issues.push(`${c.id} evidence file ${f} does not exist`);
    }
  }
  issues.push(...checkWorstCase(ctx, manifest, dirname(file)));
  issues.push(...checkVerdicts(ctx, manifest, byId));
  const tests = extras.tests as { total?: number; failed?: number } | undefined;
  if (tests && tests.total !== manifest.cases.length) issues.push(`frontmatter tests.total is ${tests.total}, manifest has ${manifest.cases.length} cases`);
  return issues;
}
