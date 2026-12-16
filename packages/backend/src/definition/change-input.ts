import type { ChangePath, ChangeStage } from "@forge/shared";
import { stringify } from "yaml";
import { changeStageKind } from "../domain/change-request.js";
import type { nextChangeIds } from "../domain/definition-validators.js";
import { changesSection, quoteBlock, reportSection } from "./stage-input.js";

/** More tasks than this, or any new screen, and a Quick request proposes Staged instead. */
export const QUICK_MAX_TASKS = 3;

interface ChangeContract {
  title: string;
  goal: string;
  writes: (ids: ChangeIds, taskId: string) => { path: string; description: string }[];
}

type ChangeIds = ReturnType<typeof nextChangeIds>;

const requirementsWrite = (ids: ChangeIds, taskId: string) => ({
  path: ".factory/requirements.md",
  description:
    `Add new \`### ${ids.fr} <title>\` sections after the existing ones (before \`## Non-functional requirements\`), each with a \`Source:\` line (\`Source: change ${taskId} "<exact words from the request>"\`, or \`Source: assumption: <why>\` when the request does not say it) ` +
    `and bullet criteria written as Given/When/Then with the exact texts the user sees. A new non-functional requirement, if the request needs one, is a new \`- ${ids.nfr} <area>: <measurable rule>\` line in the list. Leave every existing section and line exactly as it is.`,
});

const backlogWrite = (ids: ChangeIds) => ({
  path: `.factory/backlog/${ids.task}.md`,
  description:
    `One new file per task, numbered from ${ids.task}: \`# ${ids.task} — <title>\`, then \`- Covers: <new FRs>\`, \`- Size: S|M|L\`, \`- Depends on: none|TASK-00x\`, \`- Prototype screens: <files or none>\`, a \`## Scope\` paragraph and \`## Acceptance criteria\` with \`- AC-1 (${ids.fr}) Given ..., when ..., then ...\`. ` +
    "Every new FR is covered by a new task; a new task may depend on tasks already on the base branch. The project already runs: no setup task. Never change an existing task file.",
});

const CONTRACTS: Readonly<Record<ChangeStage, ChangeContract>> = {
  change: {
    title: "Change (Quick)",
    goal: "Add the request to the project's definition in one go: the new functional requirements in requirements.md and the small tasks that build them in the backlog.",
    writes: (ids, taskId) => [requirementsWrite(ids, taskId), backlogWrite(ids)],
  },
  requirements: {
    title: "Requirements",
    goal: "Turn the request into new numbered requirements a test can check, after the ones already on the base branch.",
    writes: (ids, taskId) => [requirementsWrite(ids, taskId)],
  },
  design: {
    title: "UI design",
    goal: "Prototype only the screens the request adds or changes, in the UI's current look. When it adds or changes none, say so and write no prototype.",
    writes: () => [
      {
        path: ".factory/design/components.md",
        description:
          "Add the components the new screens need (one `## <Component>` section each, with `- Library: <name>`, its states and screens), keeping the existing sections. When no screen is added or changed, add a line `No screen changes: <why>` and write no prototype. When project.yaml's `platforms` include no UI platform (web, mobile, android, ios, desktop), a line `No UI: <why>` instead.",
      },
      { path: ".factory/design/tokens.json", description: "Only when the new screens need tokens it lacks: add them and keep the existing ones (color, typography and radius are required when there are new screens)." },
      { path: ".factory/prototype/<screen>.html", description: "One self-contained HTML file per new or changed screen only (inline CSS and JS, fake data, no external requests), 360 px to 1440 px wide. The person approves them one by one." },
    ],
  },
  backlog: {
    title: "Backlog",
    goal: "Split the new requirements into small tasks the pipeline can run, each one a pull request, after the tasks already on the base branch.",
    writes: (ids) => [backlogWrite(ids)],
  },
};

export interface ChangeStageInputContext {
  stage: ChangeStage;
  path: ChangePath;
  /** `CR-001`. */
  taskId: string;
  attempt: number;
  outputDir: string;
  request: string;
  /** Ids on the base branch and the first free ones. */
  ids: ChangeIds;
  /** Documents to read, relative to the worktree (only those that exist). */
  reads: string[];
  approved: { stage: ChangeStage; summary: string | null }[];
  /** What the person said: changes to make, or a declined escalation. */
  feedback?: { text: string; previousOutput: string | null } | undefined;
}

const list = (ids: string[]) => (ids.length ? ids.join(", ") : "none");

/** The input.md of a change request's stage. */
export function renderChangeStageInput(ctx: ChangeStageInputContext): string {
  const contract = CONTRACTS[ctx.stage];
  const kind = changeStageKind(ctx.stage);
  const writes = contract.writes(ctx.ids, ctx.taskId);
  const frontmatter = stringify({ step: kind, task: ctx.taskId, attempt: ctx.attempt, status: "done", summary: "One or two sentences on what you wrote.", artifacts: writes.map((w) => w.path) }).trim();
  return [
    `# Step input: ${kind} — ${ctx.taskId}`,
    "",
    `- Step: \`${kind}\``,
    `- Stage: ${contract.title}`,
    `- Attempt: ${ctx.attempt}`,
    `- Output directory: \`${ctx.outputDir}\``,
    `- Change request: ${ctx.taskId}`,
    `- New FR ids start at: ${ctx.ids.fr}`,
    `- New NFR ids start at: ${ctx.ids.nfr}`,
    `- New task ids start at: ${ctx.ids.task}`,
    "",
    "## Goal",
    "",
    contract.goal,
    "",
    "## This is a change request",
    "",
    `The project is defined: its \`.factory/\` documents and code describe what exists. This change request (${ctx.path === "quick" ? "Quick: one session, one approval" : "Staged: requirements, design and backlog, one approval each"}) adds to them. Read the code when you need to (Read, Grep and Glob; never change it).`,
    "",
    "- Never edit or remove an FR section, an NFR line or a task file that is already on the base branch (listed below): Forge refuses the report. Add new ones instead.",
    `- New FRs continue the numbering from ${ctx.ids.fr}, new NFRs from ${ctx.ids.nfr}, new tasks from ${ctx.ids.task}.`,
    `- Every new FR has a \`Source:\` line quoting the request: \`Source: change ${ctx.taskId} "<exact words from the request>"\`, or \`Source: assumption: <why>\`.`,
    "- Every new FR is covered by a new task; a new task may depend on tasks already on the base branch.",
    `- Leave \`.factory/changes/${ctx.taskId}.md\` as it is: it is the request, verbatim.`,
    "",
    "## The request, in the person's words",
    "",
    quoteBlock(ctx.request),
    "",
    "## On the base branch",
    "",
    `- FRs: ${list(ctx.ids.frs)}`,
    `- NFRs: ${list(ctx.ids.nfrs)}`,
    `- Tasks: ${list(ctx.ids.tasks)}`,
    "",
    ...(ctx.path === "staged" ? ["## Approved so far", "", ...(ctx.approved.length ? ctx.approved.map((a) => `- ${CONTRACTS[a.stage].title}${a.summary ? ` (${a.summary})` : ""}`) : ["Nothing yet: this is the first stage."]), ""] : []),
    "## Read",
    "",
    ...ctx.reads.map((r) => `- \`${r}\``),
    "",
    "## Write (only inside `.factory/`)",
    "",
    "Write only these; Forge refuses the report when any other document changed, because the person approves each at its own stage.",
    "",
    ...writes.map((w) => `- \`${w.path}\`: ${w.description}`),
    "",
    ...(ctx.stage === "change"
      ? [
          "## When it is not small: propose Staged",
          "",
          `Quick is for one or two tasks without new screens. If the request needs new or changed screens, or more than ${QUICK_MAX_TASKS} tasks, write no file: write \`${ctx.outputDir}/output.md\` with \`status: blocked\` and this block in its frontmatter, then call \`report_stage\` once with status \`blocked\`:`,
          "",
          "```yaml",
          "escalate:",
          "  reason: <one or two sentences: the new screens, or how many tasks and why>",
          "```",
          "",
          "The person then accepts (the request continues in Staged: requirements, design and backlog, one approval each) or declines (this stage runs again and you continue in Quick).",
          "",
        ]
      : []),
    ...(ctx.feedback ? changesSection(ctx.feedback.text, ctx.feedback.previousOutput) : []),
    ...reportSection(ctx.outputDir, frontmatter),
  ].join("\n");
}
