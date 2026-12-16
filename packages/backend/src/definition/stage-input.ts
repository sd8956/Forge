import type { DefinitionMode, DefinitionStage } from "@forge/shared";
import { stringify } from "yaml";

export interface StageContract {
  title: string;
  goal: string;
  /** Earlier documents to read, relative to the worktree root. */
  reads: string[];
  /** What to read in the project's own code (existing projects). */
  code?: string[];
  /** What the stage must leave in .factory/. */
  writes: { path: string; description: string }[];
}

export const STAGE_CONTRACTS: Readonly<Record<DefinitionStage, StageContract>> = {
  intake: {
    title: "Intake",
    goal: "Understand the idea and its constraints. Ask the person short questions in this session when something essential is missing (platforms, stack, limits); otherwise write it down.",
    reads: [],
    writes: [
      { path: ".factory/intake.md", description: "The idea in plain language, who uses it, platforms (web, mobile, CLI), preferred stack, constraints (budget, infrastructure) and what is out of scope, with the person's own words quoted (`> ...`) for each need so requirements can trace back to them." },
      { path: ".factory/project.yaml", description: "`name` (kebab-case) and `platforms` (list). Leave `commands` for the architecture stage." },
    ],
  },
  requirements: {
    title: "Requirements",
    goal: "Turn the intake into numbered requirements a test can check.",
    reads: [".factory/intake.md"],
    writes: [
      {
        path: ".factory/requirements.md",
        description:
          "`### FR-001 <title>` headings, each with a `Source:` line (`Source: intake \"<exact words from intake.md>\"`, or `Source: assumption: <why>` when the intake does not say it) and bullet criteria written as Given/When/Then with the exact texts the user sees; then a `## Non-functional requirements` list of `- NFR-01 <area>: <measurable rule>` (a number such as a p95 latency, or a rule such as \"every control has a visible label\").",
      },
    ],
  },
  architecture: {
    title: "Architecture and security",
    goal: "Choose the structure and stack, record the decisions and model the threats.",
    reads: [".factory/intake.md", ".factory/requirements.md"],
    writes: [
      { path: ".factory/architecture.md", description: "Bounded contexts or modules with their folders, stack, API conventions, error format and how to run the app locally." },
      { path: ".factory/adr/0001-<decision>.md", description: "One ADR per decision (context, decision, consequences); at least one." },
      { path: ".factory/threat-model.md", description: "STRIDE per component: Spoofing, Tampering, Repudiation, Information disclosure, Denial of service and Elevation of privilege, each with its mitigation." },
      { path: ".factory/project.yaml", description: "Add `commands`: build, lint, unit, check (build + lint + unit), up and e2e, as the pipeline runs them (for example `make check`)." },
    ],
  },
  test_strategy: {
    title: "Test strategy",
    goal: "Decide how every acceptance criterion will be proven.",
    reads: [".factory/requirements.md", ".factory/architecture.md"],
    writes: [
      {
        path: ".factory/test-strategy.md",
        description: "Tool per platform (Playwright for web, Maestro on an emulator or simulator for mobile, HTTP tests for APIs), environments, seed data, how to start the app (`make up`), and which evidence each case type must leave (screenshots, request/response, reports).",
      },
    ],
  },
  design: {
    title: "UI design",
    goal: "Design the interface as tokens, a component inventory and a clickable prototype with fake data.",
    reads: [".factory/requirements.md", ".factory/architecture.md"],
    writes: [
      { path: ".factory/design/tokens.json", description: "Design tokens as a JSON object: color, typography, radius (required, chosen for this product rather than a component library's defaults) and spacing." },
      { path: ".factory/design/components.md", description: "Component inventory: one `## <Component>` section each, with `- Library: <name>` (or `- Library: hand-built: <why>`), its states and the screens that use it." },
      { path: ".factory/prototype/<screen>.html", description: "One self-contained HTML file per screen (inline CSS and JS, fake data, no external requests) that lays out well from 360 px to 1440 px wide. The person approves them one by one." },
    ],
  },
  backlog: {
    title: "Backlog",
    goal: "Split the requirements into small tasks the pipeline can run, each one a pull request.",
    reads: [".factory/requirements.md", ".factory/architecture.md", ".factory/test-strategy.md", ".factory/design/components.md"],
    writes: [
      {
        path: ".factory/backlog/TASK-001.md",
        description:
          "One file per task: `# TASK-001 — <title>`, then `- Covers: FR-001, FR-002`, `- Size: S|M|L`, `- Depends on: none|TASK-00x`, `- Prototype screens: <files or none>`, a `## Scope` paragraph and `## Acceptance criteria` with `- AC-1 (FR-001) Given ..., when ..., then ...`. Every requirement must be covered; the first task sets up the project so `make check` and `make e2e` work.",
      },
    ],
  },
};

/**
 * An existing project (it already has code, ADR 0017): the stages read the code and document what is
 * there, and the definition covers only what the person wants to build next. Only what differs from
 * a new project is listed; a write's description is replaced by path.
 */
const EXISTING_CONTRACTS: Readonly<Record<DefinitionStage, Partial<Pick<StageContract, "goal" | "reads" | "code">> & { writes?: Record<string, string> }>> = {
  intake: {
    goal: "Describe the project as it is and what the person wants next. Read the code first (README, manifests, layout, scripts, tests, CI) and write down what exists; the person's idea is what to build next. Ask short questions in this session when something essential about the new work is missing; otherwise write it down.",
    code: [
      "`README` and the docs it links.",
      "The manifests and their scripts (`package.json`, `pyproject.toml`, `go.mod`, `Cargo.toml`, `Gemfile`, `pom.xml`, ...), and `Makefile` targets if there is one.",
      "The folder layout and the entry points.",
      "The tests and their configuration.",
      "CI workflows (`.github/workflows/` and the like).",
    ],
    writes: {
      ".factory/intake.md":
        "A `## What exists` section: what the project does today, its users, platforms, stack, layout, scripts, tests and CI, as the code shows them (name the files you read). Then what the person wants to build next: who uses it, constraints and what is out of scope, with the person's own words quoted (`> ...`) for each new need so requirements can trace back to them.",
      ".factory/project.yaml": "`name` (kebab-case, the project's own name as its manifest or README gives it) and `platforms` (list). Leave `commands` for the architecture stage.",
    },
  },
  requirements: {
    goal: "Turn what the person wants to build next into numbered requirements a test can check. What the project already does is context, not a requirement.",
    writes: {
      ".factory/requirements.md":
        "A short `## Existing behaviour` section first: what the project already does that the new work relies on, as plain bullets without FR ids. Then `### FR-001 <title>` headings only for new or changed behaviour, each with a `Source:` line (`Source: intake \"<exact words from intake.md>\"`, or `Source: assumption: <why>` when the intake does not say it) and bullet criteria written as Given/When/Then with the exact texts the user sees; then a `## Non-functional requirements` list of `- NFR-01 <area>: <measurable rule>` for the new work (a number such as a p95 latency, or a rule such as \"every control has a visible label\").",
    },
  },
  architecture: {
    goal: "Document the stack, layout and conventions the code already has, record the decisions it already made and the ones the new work needs, and model the threats.",
    code: ["The manifests and their scripts, and `Makefile` targets if there is one.", "The folder layout, entry points and configuration.", "How the code writes APIs, errors and data access today."],
    writes: {
      ".factory/architecture.md": "The modules with their folders, stack, API conventions, error format, coding conventions and how to run the app locally, as the code has them today; then what the new work adds or changes.",
      ".factory/adr/0001-<decision>.md":
        "One ADR per decision (context, decision, consequences); at least one. A decision the code already made gets `Status: existing` and names where the code shows it; a new decision gets `Status: accepted`.",
      ".factory/threat-model.md": "STRIDE per component, existing and new: Spoofing, Tampering, Repudiation, Information disclosure, Denial of service and Elevation of privilege, each with its mitigation (what the code already does, or what the new work adds).",
      ".factory/project.yaml":
        "Add `commands`: build, lint, unit, check (build + lint + unit), up and e2e. Forge's pipeline runs make targets, so each command is one of the make targets that call the scripts the project already has (for example `make check` → `pnpm test`, `make lint` → `npm run lint`): list in architecture.md which script each target calls, and which ones the project still lacks (often e2e). The backlog's first task adds those targets.",
    },
  },
  test_strategy: {
    goal: "Start from the test setup the project already has (runners, configuration, folders, CI) and decide how every new acceptance criterion will be proven.",
    code: ["The test folders, their runners and configuration.", "The CI workflows that run them."],
    writes: {
      ".factory/test-strategy.md":
        "The test setup that exists and how it grows: tool per platform for the new cases (Playwright for web, Maestro on an emulator or simulator for mobile, HTTP tests for APIs), environments, seed data, how to start the app (`commands.up` of project.yaml), and which evidence each case type must leave (screenshots, request/response, reports).",
    },
  },
  design: {
    goal: "Describe the interface the project already has as tokens and a component inventory, and prototype only the screens the new work adds or changes. A project with no UI (a CLI or an API) has nothing to design and says so.",
    reads: [".factory/requirements.md", ".factory/architecture.md", ".factory/project.yaml"],
    code: ["The styles, theme or Tailwind configuration (colors, type, radius, spacing).", "The UI components and the libraries installed for them (the manifest's dependencies)."],
    writes: {
      ".factory/design/tokens.json": "The design tokens the UI already uses, as a JSON object: color, typography, radius (required) and spacing, taken from its styles or theme. Not written when components.md says `No UI: <why>`.",
      ".factory/design/components.md":
        "Component inventory of the UI as it is plus what the new work adds: one `## <Component>` section each, with `- Library: <name>` naming the library already installed (or `- Library: hand-built: <where in the code>`), its states and the screens that use it. When no screen is added or changed, add a line `No screen changes: <why>` and write no prototype. When project.yaml's `platforms` include no UI platform (web, mobile, android, ios, desktop), write only this file with a line `No UI: <why>` (the reason on the same line) and no tokens, components or prototype.",
      ".factory/prototype/<screen>.html":
        "One self-contained HTML file per new or changed screen only (inline CSS and JS, fake data, no external requests), in the UI's current look, that lays out well from 360 px to 1440 px wide. The person approves them one by one.",
    },
  },
  backlog: {
    goal: "Split the new requirements into small tasks the pipeline can run on the existing code, each one a pull request.",
    reads: [".factory/requirements.md", ".factory/architecture.md", ".factory/test-strategy.md", ".factory/design/components.md", ".factory/project.yaml"],
    writes: {
      ".factory/backlog/TASK-001.md":
        "One file per task: `# TASK-001 — <title>`, then `- Covers: FR-001, FR-002`, `- Size: S|M|L`, `- Depends on: none|TASK-00x`, `- Prototype screens: <files or none>`, a `## Scope` paragraph and `## Acceptance criteria` with `- AC-1 (FR-001) Given ..., when ..., then ...`. Tasks cover only the requirements of requirements.md, and every FR must be covered. The project already runs, so there is no product setup task; the first task is `# TASK-001 — Connect the project to Forge`: it adds the make targets of project.yaml calling the scripts architecture.md lists (and the e2e evidence helper of the test strategy), without changing how the app behaves, and covers the first new FR's groundwork or an NFR. Every other task depends on it.",
    },
  },
};

/** A stage's contract for a new or an existing project. */
export function stageContract(stage: DefinitionStage, mode: DefinitionMode = "new"): StageContract {
  const base = STAGE_CONTRACTS[stage];
  if (mode === "new") return base;
  const { writes, ...rest } = EXISTING_CONTRACTS[stage];
  return { ...base, ...rest, writes: base.writes.map((w) => ({ path: w.path, description: writes?.[w.path] ?? w.description })) };
}

const EXISTING_PROJECT = [
  "## This is an existing project",
  "",
  "The repository already has code. Read it before you write (Read, Grep and Glob; never change it): the definition documents what exists and covers only what the person wants to build next.",
  "",
];

export interface StageInputContext {
  stage: DefinitionStage;
  stepKind: string;
  taskId: string;
  attempt: number;
  outputDir: string;
  idea: string;
  /** New project (the default) or one that already has code. */
  mode?: DefinitionMode;
  /** Approved stages, in order, with their summaries. */
  approved: { stage: DefinitionStage; summary: string | null }[];
  /** Set when the person asked for changes. */
  changes?: { feedback: string; previousOutput: string | null } | undefined;
}

/** The stage's `input.md`: everything the session needs to start. */
export function renderStageInput(ctx: StageInputContext): string {
  const mode = ctx.mode ?? "new";
  const contract = stageContract(ctx.stage, mode);
  const frontmatter = stringify({ step: ctx.stepKind, task: ctx.taskId, attempt: ctx.attempt, status: "done", summary: "One or two sentences on what you wrote.", artifacts: contract.writes.map((w) => w.path) }).trim();
  return [
    `# Step input: ${ctx.stepKind} — ${ctx.taskId}`,
    "",
    `- Step: \`${ctx.stepKind}\``,
    `- Stage: ${contract.title}`,
    `- Attempt: ${ctx.attempt}`,
    `- Output directory: \`${ctx.outputDir}\``,
    "",
    "## Goal",
    "",
    contract.goal,
    "",
    ...(mode === "existing" ? EXISTING_PROJECT : []),
    "## The idea, in the person's words",
    "",
    quoteBlock(ctx.idea),
    "",
    "## Approved so far",
    "",
    ...(ctx.approved.length ? ctx.approved.map((a) => `- ${STAGE_CONTRACTS[a.stage].title}${a.summary ? ` (${a.summary})` : ""}`) : ["Nothing yet: this is the first stage."]),
    "",
    "## Read",
    "",
    ...(contract.reads.length ? contract.reads.map((r) => `- \`${r}\``) : contract.code ? [] : ["- Nothing besides this file."]),
    ...(contract.code ? [...(contract.reads.length ? [""] : []), "In the project's code:", "", ...contract.code.map((c) => `- ${c}`)] : []),
    "",
    "## Write (only inside `.factory/`)",
    "",
    ...contract.writes.map((w) => `- \`${w.path}\`: ${w.description}`),
    "",
    ...(ctx.changes ? changesSection(ctx.changes.feedback, ctx.changes.previousOutput) : []),
    ...reportSection(ctx.outputDir, frontmatter),
  ].join("\n");
}

/** The person's words as a markdown quote. */
export const quoteBlock = (text: string) => "> " + text.trim().split("\n").join("\n> ");

/** What the person asked when they reviewed the stage, and where the previous report is. */
export function changesSection(feedback: string, previousOutput: string | null): string[] {
  return [
    "## Changes the person asked for",
    "",
    "You already wrote this stage once and the person reviewed it. Change what they ask and keep the rest.",
    "",
    quoteBlock(feedback),
    "",
    ...(previousOutput ? [`Your previous report: \`${previousOutput}\``, ""] : []),
  ];
}

/** How a stage session ends: output.md with this frontmatter, then `report_stage`. */
export function reportSection(outputDir: string, frontmatter: string): string[] {
  return [
    "## When you are done",
    "",
    `1. Write \`${outputDir}/output.md\` with this frontmatter and a short summary below it:`,
    "",
    "```yaml",
    "---",
    frontmatter,
    "---",
    "```",
    "",
    "2. Call the `report_stage` tool of the `factory` MCP server once with the same status, summary and artifacts. Forge checks the files and shows them to the person, who approves or asks for changes. Do not commit: Forge commits approved stages.",
    "",
  ];
}
