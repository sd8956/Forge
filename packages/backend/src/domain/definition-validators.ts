import type { ChangeStage, DefinitionMode, DefinitionStage, NewRequirement, NewTask } from "@forge/shared";
import { parse } from "yaml";
import { parseBacklogTask, projectConfigSchema } from "../projects/project-config.js";

/** Files of a definition worktree, keyed by repo-relative path (`.factory/...`). */
export type FactoryFiles = Record<string, string>;

/**
 * What a change request validates against: the `.factory/` files of the base branch it started from, and the request
 * in the person's words. Items on the base branch cannot change; new ones continue its numbering.
 */
export interface Baseline {
  files: FactoryFiles;
  request: string;
  /** `CR-001`: the id a new FR's `Source:` line quotes. */
  changeId: string;
}

/** How the definition runs: a new project, or one that already has code; with a baseline, a change request. */
export interface StageOptions {
  mode: DefinitionMode;
  baseline?: Baseline | undefined;
}

export type StageValidation = { ok: true; summary: string } | { ok: false; issues: string[] };

const STRIDE = ["Spoofing", "Tampering", "Repudiation", "Information disclosure", "Denial of service", "Elevation of privilege"];

const result = (issues: string[], summary: string): StageValidation => (issues.length ? { ok: false, issues } : { ok: true, summary });
const missing = (path: string) => `${path} is missing`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function yamlOf(files: FactoryFiles): Record<string, unknown> | null {
  try {
    const data = parse(files[".factory/project.yaml"] ?? "") as unknown;
    return data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Bullet items of a markdown section; indented lines continue the previous bullet. */
function bullets(section: string): string[] {
  const items: string[] = [];
  for (const line of section.split("\n")) {
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (bullet) items.push(bullet[1]!.trim());
    else if (/^\s{2,}\S/.test(line) && items.length) items[items.length - 1] += ` ${line.trim()}`;
  }
  return items;
}

/** Functional requirement IDs (`### FR-001 ...` headings) of requirements.md. */
export function requirementIds(text: string): string[] {
  return [...text.matchAll(/^#{2,4}\s+(FR-\d{3,})\b/gm)].map((m) => m[1]!);
}

function intake(files: FactoryFiles): StageValidation {
  const issues: string[] = [];
  if (!files[".factory/intake.md"]?.trim()) issues.push(missing(".factory/intake.md"));
  if (files[".factory/project.yaml"] === undefined) return result([...issues, missing(".factory/project.yaml")], "");
  const parsed = projectConfigSchema.safeParse(yamlOf(files) ?? {});
  if (!parsed.success) issues.push(...parsed.error.issues.map((i) => `.factory/project.yaml: ${i.path.join(".")}: ${i.message}`));
  return result(issues, parsed.success ? `${parsed.data.name} · ${parsed.data.platforms.join(", ") || "no platform"}` : "");
}

/** Text compared word for word: markdown quote markers, curly quotes and runs of whitespace do not count. */
const normalized = (text: string) =>
  text
    .replace(/^\s*>\s?/gm, "")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .trim();

/** An FR's `Source:` line, or undefined when it has none. */
const sourceOf = (section: string) => /^Source:\s*(.*)$/m.exec(section)?.[1]?.trim() || undefined;
/** The reason of an assumption source (empty when it gives none); null when the source is not an assumption. */
const assumptionOf = (source: string) => /^assumption:?\s*(.*)$/i.exec(source)?.[1]?.trim() ?? null;

/** An FR's `Source:` line: a verbatim quote of the intake, or an assumption with its reason. */
function sourceIssue(id: string, section: string, intakeText: string): { issue?: string; assumption?: boolean } {
  const source = sourceOf(section);
  if (!source) return { issue: `${id} has no source (add \`Source: intake "<exact words from intake.md>"\` or \`Source: assumption: <why>\`)` };
  const assumption = assumptionOf(source);
  if (assumption !== null) return assumption ? { assumption: true } : { issue: `${id} marks an assumption without saying why` };
  const quote = /^intake:?\s*["\u201C](.+)["\u201D]$/i.exec(source)?.[1];
  if (!quote) return { issue: `${id} has a source that is neither \`intake "<quote>"\` nor \`assumption: <why>\`: ${source}` };
  return normalized(intakeText).includes(normalized(quote)) ? {} : { issue: `${id} quotes text that is not in intake.md: "${quote}"` };
}

function requirements(files: FactoryFiles, options: StageOptions): StageValidation {
  if (options.baseline) {
    const check = changeRequirements(files, options.baseline);
    return result(check.issues, `${check.newFrs.length} new FR${check.newNfrs ? ` · ${check.newNfrs} new NFR` : ""}${check.assumptions ? ` · ${plural(check.assumptions, "assumption")}` : ""}`);
  }
  const text = files[".factory/requirements.md"];
  if (text === undefined) return result([missing(".factory/requirements.md")], "");
  const intakeText = files[".factory/intake.md"] ?? "";
  const issues: string[] = [];
  let assumptions = 0;
  const sections = text.split(/^(?=#{1,4}\s)/m);
  const seen = new Set<string>();
  let frs = 0;
  for (const section of sections) {
    const id = /^#{2,4}\s+(FR-\d{3,})\b/.exec(section)?.[1];
    if (!id) continue;
    frs++;
    if (seen.has(id)) issues.push(`${id} appears more than once`);
    seen.add(id);
    const source = sourceIssue(id, section, intakeText);
    if (source.issue) issues.push(source.issue);
    if (source.assumption) assumptions++;
    const criteria = bullets(section);
    if (criteria.length === 0) issues.push(`${id} has no acceptance criteria`);
    for (const c of criteria) {
      // "When" is optional for a state check ("Given no todos, then ...").
      if (!/\bgiven\b/i.test(c) || !/\bthen\b/i.test(c)) issues.push(`${id} has a criterion that is not Given/When/Then: ${c}`);
    }
  }
  const nfrs = [...text.matchAll(/^\s*[-*]\s*(NFR-\d{2,})\b(.*)$/gm)];
  for (const [, id, rest] of nfrs) {
    // Measurable: a number (latency, percentage) or a rule that holds everywhere ("every control has a label").
    if (!/\d/.test(rest ?? "") && !/\b(every|all|each|no|never|none|always|only)\b/i.test(rest ?? "")) {
      issues.push(`${id} is not measurable (add a number, such as a latency or a percentage, or a rule like "every ...")`);
    }
  }
  if (frs === 0) issues.push("requirements.md has no functional requirements (### FR-001 ...)");
  if (nfrs.length === 0) issues.push("requirements.md has no non-functional requirements (- NFR-01 ...)");
  return result(issues, `${frs} FR · ${nfrs.length} NFR${assumptions ? ` · ${plural(assumptions, "assumption")}` : ""}`);
}

function architecture(files: FactoryFiles): StageValidation {
  const issues: string[] = [];
  if (!files[".factory/architecture.md"]?.trim()) issues.push(missing(".factory/architecture.md"));
  const adrs = Object.keys(files).filter((p) => /^\.factory\/adr\/[^/]+\.md$/.test(p)).length;
  if (adrs === 0) issues.push(".factory/adr/ has no ADR");
  const threat = files[".factory/threat-model.md"];
  if (threat === undefined) issues.push(missing(".factory/threat-model.md"));
  else for (const category of STRIDE) if (!threat.toLowerCase().includes(category.toLowerCase())) issues.push(`threat-model.md does not cover ${category}`);
  const commands = (yamlOf(files)?.commands ?? {}) as Record<string, unknown>;
  if (typeof commands.check !== "string") issues.push("project.yaml has no commands.check (the development step runs it)");
  if (typeof commands.e2e !== "string") issues.push("project.yaml has no commands.e2e (the e2e step runs it)");
  return result(issues, `${plural(adrs, "ADR")} · STRIDE`);
}

const MOBILE_PLATFORMS = new Set(["mobile", "android", "ios"]);
/** Platforms with a user interface, whose design needs tokens, components and screens. */
const UI_PLATFORMS = new Set(["web", "desktop", ...MOBILE_PLATFORMS]);

/** The `platforms` of project.yaml, lower-case. */
const platformsOf = (files: FactoryFiles) => ((yamlOf(files)?.platforms as unknown[] | undefined) ?? []).map((p) => String(p).toLowerCase());

function testStrategy(files: FactoryFiles): StageValidation {
  const text = files[".factory/test-strategy.md"];
  if (!text?.trim()) return result([missing(".factory/test-strategy.md")], "");
  const issues = /evidence/i.test(text) ? [] : ["test-strategy.md must say which evidence each case type needs"];
  // The e2e step runs Maestro flows for mobile platforms (maestro-evidence skill), so the strategy must plan for it.
  const mobile = platformsOf(files).filter((p) => MOBILE_PLATFORMS.has(p));
  if (mobile.length && !/\bmaestro\b/i.test(text)) {
    issues.push(`test-strategy.md must use Maestro for the mobile platforms (${mobile.join(", ")}), as the e2e step runs Maestro flows there`);
  }
  return result(issues, "Test strategy ready");
}

/** Prototype screens: HTML files directly under .factory/prototype/. */
export function prototypeScreens(paths: string[]): string[] {
  return paths
    .filter((p) => /^\.factory\/prototype\/[^/]+\.html$/.test(p))
    .map((p) => p.slice(".factory/prototype/".length))
    .sort();
}

/** Token groups a design must choose, with the key names accepted for each. */
const TOKEN_GROUPS: [string, string[]][] = [
  ["color", ["color", "colors", "palette"]],
  ["radius", ["radius", "radii", "borderradius", "border-radius", "rounded"]],
  ["typography", ["typography", "font", "fonts", "fontfamily", "font-family", "type"]],
];

const hasValue = (value: unknown) => (typeof value === "string" ? value.trim() !== "" : Boolean(value) && typeof value === "object" && Object.keys(value as object).length > 0);

function tokenIssues(parsed: Record<string, unknown>): string[] {
  const keys = new Map(Object.entries(parsed).map(([k, v]) => [k.toLowerCase(), v]));
  return TOKEN_GROUPS.filter(([, names]) => !names.some((n) => hasValue(keys.get(n)))).map(
    ([group]) => `.factory/design/tokens.json has no ${group} tokens (the defaults of a component library are not a choice)`,
  );
}

/** Every `## <Component>` section of components.md names the library it comes from, or why it is hand-built. */
function componentIssues(text: string): string[] {
  const sections = text.split(/^(?=#{2,3}\s)/m).filter((section) => /^#{2,3}\s/.test(section));
  if (sections.length === 0) return ["components.md lists no components (one ## <Component> section each)"];
  return sections
    .filter((section) => !/^\s*(?:[-*]\s*)?Library:\s*\S/im.test(section))
    .map((section) => `components.md: ${/^#{2,3}\s+(.+)$/m.exec(section)?.[1]?.trim()} names no library (- Library: <name>, or - Library: hand-built: <why>)`);
}

/**
 * An existing project may leave its screens as they are: components.md then says so in a
 * `No screen changes: <why>` line, and the prototype may be empty.
 */
// The reason must be on the same line ([ \t], not \s, which crosses newlines); bold markers are allowed.
const NO_SCREEN_CHANGES = /^[ \t]*(?:[-*][ \t]*)?(?:\*\*|__)?No screen changes:(?:\*\*|__)?[ \t]*\S/im;
/**
 * An existing project with no UI platform (a CLI or an API) has nothing to design: components.md says so in a
 * `No UI: <why>` line, with the same rules as `No screen changes:`, and needs no tokens, components or screens.
 */
const NO_UI = /^[ \t]*(?:[-*][ \t]*)?(?:\*\*|__)?No UI:(?:\*\*|__)?[ \t]*\S/im;

function design(files: FactoryFiles, options: StageOptions): StageValidation {
  if (options.baseline) return changeDesign(files, options.baseline);
  const components = files[".factory/design/components.md"];
  const withoutUi = options.mode === "existing" && !platformsOf(files).some((p) => UI_PLATFORMS.has(p));
  if (withoutUi && components && NO_UI.test(components)) return result([], "no UI");
  const issues = designFileIssues(files, withoutUi);
  const screens = prototypeScreens(Object.keys(files)).length;
  const unchanged = options.mode === "existing" && NO_SCREEN_CHANGES.test(components ?? "");
  if (screens === 0 && !unchanged) {
    issues.push(
      options.mode === "existing"
        ? ".factory/prototype/ has no HTML screen (an existing project whose screens do not change says `No screen changes: <why>` in components.md)"
        : ".factory/prototype/ has no HTML screen",
    );
  }
  return result(issues, screens === 0 && unchanged ? "no screen changes" : plural(screens, "screen"));
}

/** Tokens and the component inventory, as every design with screens needs them. */
function designFileIssues(files: FactoryFiles, withoutUi: boolean): string[] {
  const components = files[".factory/design/components.md"];
  const issues: string[] = [];
  const tokens = files[".factory/design/tokens.json"];
  if (tokens === undefined) {
    issues.push(withoutUi ? `${missing(".factory/design/tokens.json")} (an existing project with no UI platform says \`No UI: <why>\` in components.md instead)` : missing(".factory/design/tokens.json"));
  } else {
    try {
      const parsed = JSON.parse(tokens) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) issues.push(".factory/design/tokens.json must be a JSON object");
      else issues.push(...tokenIssues(parsed as Record<string, unknown>));
    } catch {
      issues.push(".factory/design/tokens.json is not valid JSON");
    }
  }
  if (!components?.trim()) issues.push(missing(".factory/design/components.md"));
  else issues.push(...componentIssues(components));
  return issues;
}

function backlog(files: FactoryFiles, options: StageOptions): StageValidation {
  if (options.baseline) {
    const check = changeBacklog(files, options.baseline);
    return result(check.issues, plural(check.newTasks.length, "new task"));
  }
  const tasks = Object.keys(files)
    .map((p) => /^\.factory\/backlog\/(TASK-\d{3,})\.md$/.exec(p)?.[1])
    .filter((id): id is string => Boolean(id))
    .sort();
  if (tasks.length === 0) return result([".factory/backlog/ has no tasks (TASK-001.md ...)"], "");
  const requirementsText = files[".factory/requirements.md"] ?? "";
  const frs = new Set(requirementIds(requirementsText));
  const nfrs = new Set([...requirementsText.matchAll(/^\s*[-*]\s*(NFR-\d{2,})\b/gm)].map((m) => m[1]!));
  const issues: string[] = [];
  const deps = new Map<string, string[]>();
  const covered = new Set<string>();
  for (const id of tasks) {
    const text = files[`.factory/backlog/${id}.md`] ?? "";
    // A task covers functional requirements, or a non-functional one on its own (a health endpoint for NFR-01).
    const covers = /^\s*-\s*Covers:\s*(.+)$/im.exec(text)?.[1]?.match(/\bN?FR-\d{2,}\b/g) ?? [];
    if (covers.length === 0) issues.push(`${id} covers no requirement (- Covers: FR-001)`);
    for (const req of covers) {
      if (frs.has(req) || nfrs.has(req)) covered.add(req);
      else issues.push(`${id} covers ${req}, which is not in requirements.md`);
    }
    if (!/^\s*[-*]\s*AC-\d+/m.test(text)) issues.push(`${id} has no acceptance criteria (- AC-1 (FR-001) ...)`);
    if (!/^\s*-\s*Size:\s*[SML]\b/im.test(text)) issues.push(`${id} has no size (S, M or L)`);
    const line = /^\s*-\s*Depends on:\s*(.+)$/im.exec(text)?.[1] ?? "";
    const list = [...new Set(line.match(/\bTASK-\d{3,}\b/g) ?? [])];
    for (const dep of list) if (!tasks.includes(dep)) issues.push(`${id} depends on ${dep}, which is not in the backlog`);
    deps.set(id, list.filter((d) => tasks.includes(d)));
  }
  const cycle = findCycle(tasks, deps);
  if (cycle) issues.push(`Dependency cycle: ${cycle.join(" → ")}`);
  for (const fr of [...frs].sort()) if (!covered.has(fr)) issues.push(`${fr} is not covered by any task`);
  return result(issues, plural(tasks.length, "task"));
}

function findCycle(nodes: string[], edges: Map<string, string[]>): string[] | null {
  const state = new Map<string, "visiting" | "done">();
  const path: string[] = [];
  const visit = (node: string): string[] | null => {
    if (state.get(node) === "done") return null;
    if (state.get(node) === "visiting") return [...path.slice(path.indexOf(node)), node];
    state.set(node, "visiting");
    path.push(node);
    for (const next of edges.get(node) ?? []) {
      const found = visit(next);
      if (found) return found;
    }
    path.pop();
    state.set(node, "done");
    return null;
  };
  for (const node of nodes) {
    const found = visit(node);
    if (found) return found;
  }
  return null;
}

const VALIDATORS: Record<DefinitionStage, (files: FactoryFiles, options: StageOptions) => StageValidation> = {
  intake,
  requirements,
  architecture,
  test_strategy: testStrategy,
  design,
  backlog,
};

/** Checks what a stage must leave in `.factory/` before a person reviews it. Pure. */
export function validateStage(stage: DefinitionStage, files: FactoryFiles, options: StageOptions = { mode: "new" }): StageValidation {
  return VALIDATORS[stage](files, options);
}

/**
 * Checks a change request's stage against the base branch. The Quick `change` stage writes requirements and backlog
 * together, so both are checked; the Staged stages are the definition's, in change mode.
 */
export function validateChangeStage(stage: ChangeStage, files: FactoryFiles, baseline: Baseline, mode: DefinitionMode = "existing"): StageValidation {
  if (stage !== "change") return validateStage(stage, files, { mode, baseline });
  const requirementsCheck = changeRequirements(files, baseline);
  const backlogCheck = changeBacklog(files, baseline);
  const { assumptions } = requirementsCheck;
  return result(
    [...requirementsCheck.issues, ...backlogCheck.issues],
    `${requirementsCheck.newFrs.length} new FR · ${plural(backlogCheck.newTasks.length, "new task")}${assumptions ? ` · ${plural(assumptions, "assumption")}` : ""}`,
  );
}

// ------------------------------------------------------------ change requests

const REQUIREMENTS = ".factory/requirements.md";
const idNumber = (id: string) => Number(/\d+$/.exec(id)?.[0] ?? 0);
const formatId = (prefix: string, n: number, width: number) => `${prefix}-${String(n).padStart(width, "0")}`;
const byNumber = (a: string, b: string) => idNumber(a) - idNumber(b);
/** A section or a file compared for edits: trailing spaces and surrounding blank lines do not count. */
const comparable = (text: string) => text.replace(/[ \t]+$/gm, "").trim();

/** `[id, section]` for every `### FR-xxx` section of requirements.md, in order (a repeated id appears twice). */
function frSections(text: string): [string, string][] {
  return text.split(/^(?=#{1,4}\s)/m).flatMap((section): [string, string][] => {
    const id = /^#{2,4}\s+(FR-\d{3,})\b/.exec(section)?.[1];
    return id ? [[id, section]] : [];
  });
}

/** `[id, line]` for every `- NFR-xx` bullet. */
function nfrLines(text: string): [string, string][] {
  return [...text.matchAll(/^\s*[-*]\s*(NFR-\d{2,})\b.*$/gm)].map((m) => [m[1]!, m[0].trim()]);
}

function taskIdsOf(files: FactoryFiles): string[] {
  return Object.keys(files)
    .map((p) => /^\.factory\/backlog\/(TASK-\d{3,})\.md$/.exec(p)?.[1])
    .filter((id): id is string => Boolean(id))
    .sort(byNumber);
}

const maxNumber = (ids: string[]) => ids.reduce((max, id) => Math.max(max, idNumber(id)), 0);
const lastOf = (ids: string[]) => [...ids].sort(byNumber).at(-1);

/** The ids on the base branch and the first free ones, for a change request's stage input. */
export function nextChangeIds(baseFiles: FactoryFiles): { fr: string; nfr: string; task: string; frs: string[]; nfrs: string[]; tasks: string[] } {
  const text = baseFiles[REQUIREMENTS] ?? "";
  const frs = [...new Set(frSections(text).map(([id]) => id))].sort(byNumber);
  const nfrs = [...new Set(nfrLines(text).map(([id]) => id))].sort(byNumber);
  const tasks = taskIdsOf(baseFiles);
  return { fr: formatId("FR", maxNumber(frs) + 1, 3), nfr: formatId("NFR", maxNumber(nfrs) + 1, 2), task: formatId("TASK", maxNumber(tasks) + 1, 3), frs, nfrs, tasks };
}

/** The FRs and tasks a change request adds, as its documents describe them. */
export function changeItems(files: FactoryFiles, baseFiles: FactoryFiles): { frs: NewRequirement[]; tasks: NewTask[] } {
  const baseFrs = new Set(frSections(baseFiles[REQUIREMENTS] ?? "").map(([id]) => id));
  const baseTasks = new Set(taskIdsOf(baseFiles));
  const frs = frSections(files[REQUIREMENTS] ?? "")
    .filter(([id]) => !baseFrs.has(id))
    .map(([id, section]) => ({
      id,
      title: new RegExp(`^#{2,4}\\s+${id}\\s*[—:-]?\\s*(.*)$`, "m").exec(section)?.[1]?.trim() ?? "",
      body: section.replace(/^.*\n?/, "").trim(),
      assumption: assumptionOf(sourceOf(section) ?? "") || null,
    }));
  const baseNfrs = new Set(nfrLines(baseFiles[REQUIREMENTS] ?? "").map(([id]) => id));
  for (const [id, line] of nfrLines(files[REQUIREMENTS] ?? "").filter(([id]) => !baseNfrs.has(id))) {
    // `- NFR-01 <area>: <rule>`; an NFR has no `Source:` line.
    const [, title = "", body = ""] = /^[-*]\s*NFR-\d+\s*[—:-]?\s*(?:([^:]*):\s*)?(.*)$/.exec(line) ?? [];
    frs.push({ id, title: title.trim(), body: body.trim(), assumption: null });
  }
  const tasks = taskIdsOf(files)
    .filter((id) => !baseTasks.has(id))
    .map((id) => parseBacklogTask(id, files[`.factory/backlog/${id}.md`] ?? ""));
  return { frs, tasks };
}

/** Prototype screens a change request adds or changes. */
export function newPrototypeScreens(files: FactoryFiles, baseFiles: FactoryFiles): string[] {
  return prototypeScreens(Object.keys(files)).filter((screen) => files[`.factory/prototype/${screen}`] !== baseFiles[`.factory/prototype/${screen}`]);
}

/** A new FR's `Source:` line: a verbatim quote of the change request, or an assumption with its reason. */
function changeSourceIssue(id: string, section: string, baseline: Baseline): { issue?: string; assumption?: boolean } {
  const source = sourceOf(section);
  if (!source) return { issue: `${id} has no source (add \`Source: change ${baseline.changeId} "<exact words from the request>"\` or \`Source: assumption: <why>\`)` };
  const assumption = assumptionOf(source);
  if (assumption !== null) return assumption ? { assumption: true } : { issue: `${id} marks an assumption without saying why` };
  const quoted = /^change:?\s+(CR-\d{3,}):?\s*["\u201C](.+)["\u201D]$/i.exec(source);
  if (!quoted) return { issue: `${id} has a source that is neither \`change ${baseline.changeId} "<quote>"\` nor \`assumption: <why>\`: ${source}` };
  const [, changeId, quote] = quoted as unknown as [string, string, string];
  if (changeId.toUpperCase() !== baseline.changeId) return { issue: `${id} quotes ${changeId}, but this is ${baseline.changeId}` };
  return normalized(baseline.request).includes(normalized(quote)) ? {} : { issue: `${id} quotes text that is not in the change request ${baseline.changeId}: "${quote}"` };
}

/**
 * requirements.md of a change request: the base branch's FR sections and NFR lines stay as they are (they are not
 * checked again: the change cannot fix them), and new ones continue the numbering and are checked as in a definition.
 */
function changeRequirements(files: FactoryFiles, baseline: Baseline): { issues: string[]; newFrs: string[]; newNfrs: number; assumptions: number } {
  const text = files[REQUIREMENTS];
  if (text === undefined) return { issues: [missing(REQUIREMENTS)], newFrs: [], newNfrs: 0, assumptions: 0 };
  const baseText = baseline.files[REQUIREMENTS] ?? "";
  const issues: string[] = [];

  const baseFrs = new Map(frSections(baseText));
  const current = frSections(text);
  const currentIds = new Set(current.map(([id]) => id));
  for (const id of baseFrs.keys()) if (!currentIds.has(id)) issues.push(`${id} was removed; requirements on the base branch cannot change`);
  const lastFr = lastOf([...baseFrs.keys()]);
  const nextFr = formatId("FR", maxNumber([...baseFrs.keys()]) + 1, 3);
  const seen = new Set<string>();
  const newFrs: string[] = [];
  let assumptions = 0;
  for (const [id, section] of current) {
    if (seen.has(id)) {
      issues.push(`${id} appears more than once`);
      continue;
    }
    seen.add(id);
    const old = baseFrs.get(id);
    if (old !== undefined) {
      if (comparable(old) !== comparable(section)) issues.push(`${id} changed; requirements on the base branch cannot change (add a new FR instead)`);
      continue;
    }
    newFrs.push(id);
    if (lastFr && idNumber(id) <= idNumber(lastFr)) issues.push(`${id} is not after the last FR on the base branch (${lastFr}); new FRs start at ${nextFr}`);
    const source = changeSourceIssue(id, section, baseline);
    if (source.issue) issues.push(source.issue);
    if (source.assumption) assumptions++;
    const criteria = bullets(section);
    if (criteria.length === 0) issues.push(`${id} has no acceptance criteria`);
    for (const c of criteria) if (!/\bgiven\b/i.test(c) || !/\bthen\b/i.test(c)) issues.push(`${id} has a criterion that is not Given/When/Then: ${c}`);
  }

  const baseNfrs = new Map(nfrLines(baseText));
  const nfrs = nfrLines(text);
  const nfrIds = new Set(nfrs.map(([id]) => id));
  for (const id of baseNfrs.keys()) if (!nfrIds.has(id)) issues.push(`${id} was removed; requirements on the base branch cannot change`);
  const lastNfr = lastOf([...baseNfrs.keys()]);
  const nextNfr = formatId("NFR", maxNumber([...baseNfrs.keys()]) + 1, 2);
  const seenNfrs = new Set<string>();
  let newNfrs = 0;
  for (const [id, line] of nfrs) {
    if (seenNfrs.has(id)) {
      issues.push(`${id} appears more than once`);
      continue;
    }
    seenNfrs.add(id);
    const old = baseNfrs.get(id);
    if (old !== undefined) {
      if (old !== line) issues.push(`${id} changed; requirements on the base branch cannot change (add a new NFR instead)`);
      continue;
    }
    newNfrs++;
    if (lastNfr && idNumber(id) <= idNumber(lastNfr)) issues.push(`${id} is not after the last NFR on the base branch (${lastNfr}); new NFRs start at ${nextNfr}`);
    const rest = line.replace(/^[-*]\s*NFR-\d+/, "");
    if (!/\d/.test(rest) && !/\b(every|all|each|no|never|none|always|only)\b/i.test(rest)) {
      issues.push(`${id} is not measurable (add a number, such as a latency or a percentage, or a rule like "every ...")`);
    }
  }
  if (newFrs.length === 0) issues.push(`requirements.md has no new functional requirement (### ${nextFr} ...)`);
  return { issues, newFrs, newNfrs, assumptions };
}

/**
 * The backlog of a change request: the base branch's tasks stay as they are, new tasks continue the numbering, may
 * depend on any task, and together cover every new FR.
 */
function changeBacklog(files: FactoryFiles, baseline: Baseline): { issues: string[]; newTasks: string[] } {
  const tasks = taskIdsOf(files);
  const baseTasks = taskIdsOf(baseline.files);
  const issues: string[] = [];
  for (const id of baseTasks) {
    const path = `.factory/backlog/${id}.md`;
    if (files[path] === undefined) issues.push(`${id} was removed; tasks on the base branch cannot change`);
    else if (comparable(files[path]) !== comparable(baseline.files[path] ?? "")) issues.push(`${id} changed; tasks on the base branch cannot change (add a new task instead)`);
  }
  const lastTask = lastOf(baseTasks);
  const nextTask = formatId("TASK", maxNumber(baseTasks) + 1, 3);
  const newTasks = tasks.filter((id) => !baseTasks.includes(id));
  if (newTasks.length === 0) issues.push(`.factory/backlog/ has no new task (${nextTask}.md ...)`);

  const requirementsText = files[REQUIREMENTS] ?? "";
  const frs = new Set(requirementIds(requirementsText));
  const nfrs = new Set(nfrLines(requirementsText).map(([id]) => id));
  const baseFrs = new Set(requirementIds(baseline.files[REQUIREMENTS] ?? ""));
  const deps = new Map<string, string[]>();
  const dependsOn = (text: string) => [...new Set(/^\s*-\s*Depends on:\s*(.+)$/im.exec(text)?.[1]?.match(/\bTASK-\d{3,}\b/g) ?? [])];
  for (const id of baseTasks) deps.set(id, dependsOn(files[`.factory/backlog/${id}.md`] ?? "").filter((d) => tasks.includes(d)));
  const covered = new Set<string>();
  for (const id of newTasks) {
    const text = files[`.factory/backlog/${id}.md`] ?? "";
    if (lastTask && idNumber(id) <= idNumber(lastTask)) issues.push(`${id} is not after the last task on the base branch (${lastTask}); new tasks start at ${nextTask}`);
    const covers = /^\s*-\s*Covers:\s*(.+)$/im.exec(text)?.[1]?.match(/\bN?FR-\d{2,}\b/g) ?? [];
    if (covers.length === 0) issues.push(`${id} covers no requirement (- Covers: FR-001)`);
    for (const req of covers) {
      if (frs.has(req) || nfrs.has(req)) covered.add(req);
      else issues.push(`${id} covers ${req}, which is not in requirements.md`);
    }
    if (!/^\s*[-*]\s*AC-\d+/m.test(text)) issues.push(`${id} has no acceptance criteria (- AC-1 (FR-001) ...)`);
    if (!/^\s*-\s*Size:\s*[SML]\b/im.test(text)) issues.push(`${id} has no size (S, M or L)`);
    const list = dependsOn(text);
    for (const dep of list) if (!tasks.includes(dep)) issues.push(`${id} depends on ${dep}, which is not in the backlog`);
    deps.set(id, list.filter((d) => tasks.includes(d)));
  }
  const cycle = findCycle(tasks, deps);
  if (cycle) issues.push(`Dependency cycle: ${cycle.join(" → ")}`);
  for (const fr of [...frs].filter((id) => !baseFrs.has(id)).sort(byNumber)) if (!covered.has(fr)) issues.push(`${fr} is not covered by any new task`);
  return { issues, newTasks };
}

/** The design of a Staged change request: only new or changed screens count, and none is fine with the skip line. */
function changeDesign(files: FactoryFiles, baseline: Baseline): StageValidation {
  const components = files[".factory/design/components.md"];
  const withoutUi = !platformsOf(files).some((p) => UI_PLATFORMS.has(p));
  if (withoutUi && components && NO_UI.test(components)) return result([], "no UI");
  const screens = newPrototypeScreens(files, baseline.files);
  if (screens.length === 0) {
    return NO_SCREEN_CHANGES.test(components ?? "")
      ? result([], "no screen changes")
      : result([".factory/prototype/ has no new or changed screen (a change request without new screens says `No screen changes: <why>` in .factory/design/components.md)"], "");
  }
  return result(designFileIssues(files, false), plural(screens.length, "new screen"));
}
