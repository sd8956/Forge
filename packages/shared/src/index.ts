import { z } from "zod";

/** Lifecycle of one pipeline step (one Claude Code session). */
export const STEP_STATUSES = ["queued", "running", "needs_human", "done", "blocked", "failed"] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

export const TERMINAL_STEP_STATUSES: readonly StepStatus[] = ["done", "blocked", "failed"];

export function isTerminalStepStatus(status: StepStatus): boolean {
  return TERMINAL_STEP_STATUSES.includes(status);
}

/** Lifecycle of one pipeline run (one task through every step). */
export const RUN_STATUSES = ["queued", "running", "waiting_review", "needs_human", "done", "failed", "cancelled"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/** Pipeline step kinds the backend knows how to hand off and validate, in pipeline order. */
export const STEP_KINDS = ["plan", "design", "development", "security", "e2e", "code_review", "pr", "review_fix"] as const;
export type StepKind = (typeof STEP_KINDS)[number];

/** Statuses an agent may report through the `report_step` MCP tool. */
export const REPORT_STATUSES = ["done", "blocked", "failed"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

export const reportStepInputShape = {
  status: z.enum(REPORT_STATUSES).describe("done: the step's exit criteria are met; blocked: cannot continue without outside input; failed: the step could not be completed"),
  summary: z.string().trim().min(1).max(4000).describe("Short summary of what the step produced or why it stopped"),
  artifacts: z
    .array(z.string().trim().min(1).max(500))
    .max(100)
    .describe("Paths of the files this step produced, relative to the worktree root"),
};
export const reportStepInput = z.object(reportStepInputShape);
export type ReportStepInput = z.infer<typeof reportStepInput>;

/** Common fields Claude Code sends to every hook. Unknown fields are kept. */
const hookBase = z.looseObject({
  session_id: z.string().min(1),
  transcript_path: z.string().optional(),
  cwd: z.string().optional(),
  permission_mode: z.string().optional(),
  hook_event_name: z.string(),
});

export const stopHookInput = hookBase.extend({
  hook_event_name: z.literal("Stop"),
  stop_hook_active: z.boolean().default(false),
  background_tasks: z.array(z.unknown()).optional(),
  last_assistant_message: z.string().optional(),
});
export type StopHookInput = z.infer<typeof stopHookInput>;

export const notificationHookInput = hookBase.extend({
  hook_event_name: z.literal("Notification"),
  notification_type: z.string().optional(),
  message: z.string().optional(),
  title: z.string().optional(),
});
export type NotificationHookInput = z.infer<typeof notificationHookInput>;

export const sessionEndHookInput = hookBase.extend({
  hook_event_name: z.literal("SessionEnd"),
  reason: z.string().optional(),
});
export type SessionEndHookInput = z.infer<typeof sessionEndHookInput>;

/** The turn ended on an API error; `error` is the matcher value (rate_limit, server_error, ...). */
export const stopFailureHookInput = hookBase.extend({
  hook_event_name: z.literal("StopFailure"),
  error: z.string().default("unknown"),
  last_assistant_message: z.string().optional(),
});
export type StopFailureHookInput = z.infer<typeof stopFailureHookInput>;

const usageWindow = z.object({ used_percentage: z.number().min(0).max(100), resets_at: z.number().int().positive() });
/** What Forge's statusLine script forwards from Claude Code's status line input. */
export const usageReportInput = z.object({
  session_id: z.string().min(1).optional(),
  rate_limits: z.looseObject({ five_hour: usageWindow.optional(), seven_day: usageWindow.optional() }),
});
export type UsageReportInput = z.infer<typeof usageReportInput>;

export const preToolUseHookInput = hookBase.extend({
  hook_event_name: z.literal("PreToolUse"),
  tool_name: z.string(),
  tool_input: z.record(z.string(), z.unknown()).default({}),
});
export type PreToolUseHookInput = z.infer<typeof preToolUseHookInput>;

/** PostToolUse and UserPromptSubmit: the session is doing something. */
export const activityHookInput = hookBase.extend({
  hook_event_name: z.enum(["PostToolUse", "UserPromptSubmit"]),
  tool_name: z.string().optional(),
});
export type ActivityHookInput = z.infer<typeof activityHookInput>;

/** Notification types that mean a person must look at the session. */
export const ATTENTION_NOTIFICATION_TYPES = ["permission_prompt", "idle_prompt"] as const;

/** Body of `POST /runs`. */
export const startRunRequest = z.object({
  projectPath: z.string().min(1),
  taskId: z.string().regex(/^TASK-\d{3,}$/, "taskId must look like TASK-001"),
});
export type StartRunRequest = z.infer<typeof startRunRequest>;

/** Public view of a run returned by the HTTP API. */
export interface RunView {
  id: string;
  taskId: string;
  projectPath: string;
  branch: string;
  baseBranch: string;
  status: RunStatus;
  currentStep: StepKind;
  attempts: Partial<Record<StepKind, number>>;
  prUrl: string | null;
  prNumber: number | null;
  mode: "build" | "review";
  reviewRound: number;
  exitReason: string | null;
  createdAt: number;
  endedAt: number | null;
}

/** Public view of a step returned by the HTTP API. */
export interface StepView {
  id: string;
  runId: string | null;
  taskId: string;
  kind: string;
  attempt: number;
  model: string | null;
  permissionPrompts: number;
  toolDenials: number;
  agent: string;
  status: StepStatus;
  tmuxSession: string;
  claudeSessionId: string;
  worktreePath: string;
  inputPath: string;
  outputPath: string;
  transcriptPath: string | null;
  exitReason: string | null;
  summary: string | null;
  artifacts: string[];
  startedAt: number | null;
  endedAt: number | null;
  deadlineAt: number | null;
}

/** Input of the orchestrator's `propose_plan` tool: tasks in waves, each with the modules it touches. */
export const proposePlanShape = {
  rationale: z.string().trim().min(1).max(4000).describe("Why this order: dependencies, risk and what can run in parallel"),
  waves: z
    .array(
      z.object({
        tasks: z
          .array(
            z.object({
              id: z.string().regex(/^TASK-\d{3,}$/),
              modules: z.array(z.string().trim().min(1).max(200)).max(20).describe("Folders or files the task changes, such as src/server or public"),
              priority: z.number().int().min(0).max(100).optional(),
            }),
          )
          .min(1),
      }),
    )
    .max(20)
    .describe("Wave 1 first. A task may depend only on merged tasks or tasks in earlier waves"),
};
export const proposePlanInput = z.object(proposePlanShape);

export interface PlanTaskView {
  id: string;
  taskId: string;
  title: string;
  wave: number;
  modules: string[];
  priority: number;
  dependsOn: string[];
  state: "planned" | "queued" | "launched" | "cancelled";
  waitReason: string | null;
  runId: string | null;
  runStatus: RunStatus | null;
}

export interface PlanView {
  id: string;
  projectPath: string;
  status: "proposed" | "approved" | "rejected" | "done" | "cancelled";
  rationale: string;
  proposedBy: string;
  createdAt: number;
  decidedAt: number | null;
  tasks: PlanTaskView[];
}

export interface UsageWindowView {
  percent: number;
  resetsAt: number;
}

export interface QueueView {
  paused: { reason: string; source: "manual" | "rate_limit"; since: number; until: number | null } | null;
  usage: { fiveHour: UsageWindowView | null; sevenDay: UsageWindowView | null; reportedAt: number } | null;
  usagePausePercent: number;
  maxConcurrency: number;
  /** Runs holding a session slot (queued, running, needs_human). */
  active: { runId: string; taskId: string; projectPath: string; status: RunStatus; currentStep: string }[];
  queued: (PlanTaskView & { planId: string; projectPath: string })[];
}

export const queuePauseRequest = z.object({ reason: z.string().trim().min(1).max(200).default("Paused by a person") });
export const orchestratorStartRequest = z.object({ prompt: z.string().trim().max(4000).optional() });

/** The six stages of a project definition, in order. */
export const DEFINITION_STAGES = ["intake", "requirements", "architecture", "test_strategy", "design", "backlog"] as const;
export type DefinitionStage = (typeof DEFINITION_STAGES)[number];
export type DefinitionStageStatus = "pending" | "running" | "in_review" | "changes_requested" | "approved";

/**
 * A new project is designed from the idea; an existing one (it already has code) is documented from its code, and
 * the definition covers only what the person wants to build next (ADR 0017).
 */
export const DEFINITION_MODES = ["new", "existing"] as const;
export type DefinitionMode = (typeof DEFINITION_MODES)[number];

/** The mode Forge suggests for a repository: existing when it tracks files besides README, LICENSE, .gitignore and .github/. */
export interface DefinitionModeSuggestion {
  mode: DefinitionMode;
  /** Tracked files that count as code (every tracked file but README, LICENSE, .gitignore and .github/). */
  codeFiles: number;
  /** What is at the path now, so the start form can say what Forge will set up (absolute paths only). */
  folder?: FolderStatus;
}

/** The state of the folder a definition would start in. */
export interface FolderStatus {
  exists: boolean;
  /** A git repository (it has a `.git`). */
  git: boolean;
  /** An existing folder with nothing in it, not even hidden files. */
  empty: boolean;
  /** The repository has an `origin` remote. */
  origin: boolean;
  /** Claude Code already trusts the folder or one of its parents. */
  trusted: boolean;
}

/** Whether Forge creates a GitHub repository for a new definition, and how visible it is. */
export const GITHUB_VISIBILITIES = ["none", "private", "public"] as const;
export type GitHubVisibility = (typeof GITHUB_VISIBILITIES)[number];

/** What Forge set up before a definition's first stage (only in the response that starts it). */
export interface ProjectSetupReport {
  createdFolder: boolean;
  initializedGit: boolean;
  /** A README.md and the first commit, "chore: start the project". */
  initialCommit: boolean;
  github: { visibility: Exclude<GitHubVisibility, "none">; url: string } | null;
  /** Forge marked the folder trusted in Claude Code's config. */
  trusted: boolean;
}

export interface DefinitionStageView {
  stage: DefinitionStage;
  status: DefinitionStageStatus;
  /** Latest validation summary, such as "14 FR · 6 NFR". */
  summary: string | null;
  stepId: string | null;
  feedback: string | null;
  lastError: string | null;
  /** Prototype screens the person approved (design stage only). */
  approvedScreens: string[];
  approvedAt: number | null;
  commit: string | null;
}

export interface DefinitionView {
  projectId: string;
  repoPath: string;
  worktreePath: string;
  branch: string;
  idea: string;
  mode: DefinitionMode;
  prUrl: string | null;
  stages: DefinitionStageView[];
  /** Files under .factory/ in the definition worktree (relative paths). */
  files: string[];
  /** Modification time of each file, so the panel reloads what a session rewrote. */
  fileVersions: Record<string, number>;
  /** Set once the definition PR merged and the clone was updated. */
  mergedAt: number | null;
  prototypeScreens: string[];
  /** Only in the response that started the definition: what Forge set up first. */
  setup?: ProjectSetupReport;
}

export const startDefinitionRequest = z.object({
  path: z.string().trim().min(1),
  idea: z.string().trim().min(10).max(8000),
  mode: z.enum(DEFINITION_MODES).default("new"),
  github: z.enum(GITHUB_VISIBILITIES).default("none"),
  /** Mark the folder trusted in Claude Code; honoured only for a folder Forge creates (or an empty one). */
  trust: z.boolean().default(false),
});

/** The folder browser of the start form: subdirectories only, never files. */
export const FOLDER_LISTING_CAP = 500;
const absolutePath = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .refine((p) => p.startsWith("/"), "The path must be absolute")
  .refine((p) => !p.includes("\0"), "The path has a NUL character");
export const folderListQuery = z.object({
  path: absolutePath.optional(),
  hidden: z.enum(["0", "1", "true", "false"]).default("0").transform((v) => v === "1" || v === "true"),
});
export const createFolderRequest = z
  .object({
    parent: absolutePath,
    name: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .refine((n) => !/[/\\\0]/.test(n), "A folder name cannot contain slashes")
      .refine((n) => n !== "." && n !== "..", "A folder name cannot be . or .."),
    hidden: z.boolean().default(false),
  })
  .refine((r) => r.hidden || !r.name.startsWith("."), { message: "A folder name cannot start with a dot unless hidden folders are shown", path: ["name"] });
export interface FolderEntry {
  name: string;
  path: string;
  /** A git repository. */
  git: boolean;
  /** It has `.factory/project.yaml` already. */
  defined: boolean;
}
export interface FolderListing {
  path: string;
  /** Null at the filesystem root. */
  parent: string | null;
  entries: FolderEntry[];
  /** More subdirectories than FOLDER_LISTING_CAP; the rest are not listed. */
  truncated: boolean;
}
/**
 * A change request adds requirements and tasks to a project whose definition merged. Quick: one session writes the new
 * FRs and tasks behind one gate; Staged: requirements, design and backlog, one gate each.
 */
export const CHANGE_PATHS = ["quick", "staged"] as const;
export type ChangePath = (typeof CHANGE_PATHS)[number];
/** Every stage a change request may have: `change` (Quick) or the three Staged ones. */
export const CHANGE_STAGES = ["change", "requirements", "design", "backlog"] as const;
export type ChangeStage = (typeof CHANGE_STAGES)[number];
/**
 * in_progress: its stages run; escalation_proposed: the Quick agent proposes Staged and waits for the person;
 * pr_open: every stage approved and the PR opened; merged: the PR merged and the clone pulled it;
 * discarded: the person dropped it; its branch and folder stay.
 */
export const CHANGE_REQUEST_STATUSES = ["in_progress", "escalation_proposed", "pr_open", "merged", "discarded"] as const;
export type ChangeRequestStatus = (typeof CHANGE_REQUEST_STATUSES)[number];
/** Still being defined or merged; a project has one open request at a time. */
export const isOpenChange = (status: ChangeRequestStatus) => status !== "merged" && status !== "discarded";

export interface ChangeStageView {
  stage: ChangeStage;
  status: DefinitionStageStatus;
  /** Latest validation summary, counting only new items ("2 new FR · 1 new task"). */
  summary: string | null;
  stepId: string | null;
  feedback: string | null;
  lastError: string | null;
  approvedScreens: string[];
  approvedAt: number | null;
  commit: string | null;
}

export interface ChangeRequestSummary {
  id: string;
  projectId: string;
  number: number;
  /** `CR-001`. */
  code: string;
  title: string;
  path: ChangePath;
  status: ChangeRequestStatus;
  branch: string;
  prUrl: string | null;
  mergedAt: number | null;
  /** The first stage that is not approved; null once every stage is. */
  currentStage: ChangeStage | null;
  /** Why Forge could not merge the approved PR; null while it waits for checks and once merged. */
  mergeBlocked: string | null;
  /** The request waits for the person: a gate, an escalation, a failed stage or PR, or a blocked merge. */
  needsPerson: boolean;
  createdAt: number;
  updatedAt: number;
}

/** A requirement a change request adds, as written in requirements.md. */
export interface NewRequirement {
  id: string;
  title: string;
  /** The requirement's markdown, without its heading. */
  body: string;
  /** Why it is an assumption, when its `Source:` is not a quote of the request. */
  assumption: string | null;
}

/** A task a change request adds, as written in its TASK file. */
export interface NewTask {
  id: string;
  title: string;
  size: string | null;
  covers: string[];
  dependsOn: string[];
}

export interface ChangeRequestView extends ChangeRequestSummary {
  /** What this request adds, compared with its base commit; kept after the merge. */
  newRequirements: NewRequirement[];
  newTasks: NewTask[];
  /** The request in the person's words, as saved in `.factory/changes/CR-xxx.md`. */
  request: string;
  repoPath: string;
  worktreePath: string;
  baseBranch: string;
  baseCommit: string;
  /** Set while the Quick agent proposes switching to Staged. */
  escalation: { reason: string } | null;
  /** Why the last attempt to open the PR failed, if it did. */
  lastError: string | null;
  stages: ChangeStageView[];
  /** Files under .factory/ of the worktree, or of the clone once merged (relative paths). */
  files: string[];
  fileVersions: Record<string, number>;
  prototypeScreens: string[];
  /** Prototype screens this request adds or changes: the ones the person approves. */
  newScreens: string[];
}

export const startChangeRequest = z.object({
  request: z.string().trim().min(1, "Describe what to add").max(8000),
  path: z.enum(CHANGE_PATHS),
});
/** What a Quick change session writes in its output.md frontmatter to propose Staged instead of writing files. */
export const changeEscalation = z.object({ reason: z.string().trim().min(3).max(2000) });

export const definitionModeQuery = z.object({ path: z.string().trim().min(1).max(4096) });
export const requestChangesRequest = z.object({ feedback: z.string().trim().min(3).max(8000) });
export const approveScreenRequest = z.object({ screen: z.string().trim().min(1).max(200) });
