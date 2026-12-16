import { describe, expect, it } from "vitest";
import { changeItems, newPrototypeScreens, nextChangeIds, validateChangeStage, validateStage, type Baseline, type FactoryFiles } from "./definition-validators.js";

// The base branch: FR ids with gaps (up to FR-011), an old FR without a Source line (hand-written before Forge
// checked sources), and three tasks.
const baseRequirements = `# Requirements

### FR-001 Add a todo

- Given the page, when I add "Buy milk", then it appears in the list.

### FR-005 List todos

Source: intake "see my todos"

- Given two todos, when I reload, then both appear.

### FR-011 Count todos

Source: intake "see my todos"

- Given two todos, then the heading reads "Todos (2)".

## Non-functional requirements

- NFR-01 Performance: the page answers in under 200 ms (p95).
`;
const task = (id: string, covers: string, deps = "none", acs = "- AC-1 (FR-001) Given x, when y, then z.") => `# ${id} — Something\n\n- Covers: ${covers}\n- Size: S\n- Depends on: ${deps}\n\n## Acceptance criteria\n\n${acs}\n`;
const baseFiles: FactoryFiles = {
  ".factory/project.yaml": "name: todos\nplatforms: [web]\n",
  ".factory/requirements.md": baseRequirements,
  ".factory/backlog/TASK-001.md": task("TASK-001", "FR-001"),
  ".factory/backlog/TASK-002.md": task("TASK-002", "FR-005", "TASK-001"),
  ".factory/backlog/TASK-003.md": task("TASK-003", "FR-011", "TASK-002"),
};
const request = "Add a CSV export of the todos so I can open them in a spreadsheet.";
const baseline: Baseline = { files: baseFiles, request, changeId: "CR-001" };

const newFr = (id: string, source = `Source: change CR-001 "a CSV export of the todos"`) => `### ${id} Export todos\n\n${source}\n\n- Given two todos, when I press "Export", then I download a CSV file.\n`;
/** requirements.md with new FR sections inserted before the NFR list, as an agent would. */
const withFrs = (...sections: string[]) => baseRequirements.replace("## Non-functional requirements", `${sections.join("\n")}\n## Non-functional requirements`);
const change = (overrides: FactoryFiles = {}): FactoryFiles => ({
  ...baseFiles,
  ".factory/changes/CR-001.md": `# CR-001 — Add a CSV export of the todos\n\n${request}\n`,
  ".factory/requirements.md": withFrs(newFr("FR-012")),
  // A new task may depend on a task already merged.
  ".factory/backlog/TASK-004.md": task("TASK-004", "FR-012", "TASK-001", "- AC-1 (FR-012) Given two todos, when I press Export, then I download a CSV file."),
  ...overrides,
});
const issues = (stage: Parameters<typeof validateChangeStage>[0], files: FactoryFiles) => {
  const result = validateChangeStage(stage, files, baseline);
  return result.ok ? [] : result.issues;
};

describe("validateChangeStage (a change request on a defined project)", () => {
  it("accepts new FRs and tasks after the base branch's, counting only the new items", () => {
    expect(validateChangeStage("change", change(), baseline)).toEqual({ ok: true, summary: "1 new FR · 1 new task" });
    expect(validateChangeStage("requirements", change(), baseline)).toEqual({ ok: true, summary: "1 new FR" });
    expect(validateChangeStage("backlog", change(), baseline)).toEqual({ ok: true, summary: "1 new task" });
    const two = change({
      ".factory/requirements.md": withFrs(newFr("FR-012"), newFr("FR-013", "Source: assumption: a CSV needs a header row")),
      ".factory/backlog/TASK-004.md": task("TASK-004", "FR-012, FR-013", "TASK-003"),
      ".factory/backlog/TASK-005.md": task("TASK-005", "FR-013", "TASK-004"),
    });
    expect(validateChangeStage("requirements", two, baseline)).toEqual({ ok: true, summary: "2 new FR · 1 assumption" });
    expect(validateChangeStage("change", two, baseline)).toEqual({ ok: true, summary: "2 new FR · 2 new tasks · 1 assumption" });
  });

  it("refuses an edit or a removal of an FR on the base branch", () => {
    const edited = change({ ".factory/requirements.md": withFrs(newFr("FR-012")).replace("both appear.", "both appear in order.") });
    expect(issues("requirements", edited)).toEqual(["FR-005 changed; requirements on the base branch cannot change (add a new FR instead)"]);
    const removed = change({ ".factory/requirements.md": withFrs(newFr("FR-012")).replace(/### FR-001[\s\S]*?(?=### FR-005)/, "") });
    expect(issues("requirements", removed)).toEqual(["FR-001 was removed; requirements on the base branch cannot change"]);
    // Trailing spaces and blank lines around a section are not an edit.
    const spaced = change({ ".factory/requirements.md": withFrs(`\n${newFr("FR-012")}`).replace("both appear.\n", "both appear.  \n\n") });
    expect(issues("requirements", spaced)).toEqual([]);
  });

  it("refuses an edit or a removal of a task on the base branch", () => {
    expect(issues("backlog", change({ ".factory/backlog/TASK-003.md": task("TASK-003", "FR-011", "TASK-001") }))).toEqual(["TASK-003 changed; tasks on the base branch cannot change (add a new task instead)"]);
    const files = change();
    delete files[".factory/backlog/TASK-002.md"];
    expect(issues("backlog", files)).toEqual(["TASK-002 was removed; tasks on the base branch cannot change"]);
  });

  it("requires new ids to continue the base branch's numbering", () => {
    const below = change({ ".factory/requirements.md": withFrs(newFr("FR-010")), ".factory/backlog/TASK-004.md": task("TASK-004", "FR-010") });
    expect(issues("requirements", below)).toEqual(["FR-010 is not after the last FR on the base branch (FR-011); new FRs start at FR-012"]);
    // TASK-002 is free on a base branch with a gap, but still before the last task.
    const gap = Object.fromEntries(Object.entries(baseFiles).filter(([path]) => path !== ".factory/backlog/TASK-002.md"));
    const low = Object.fromEntries(Object.entries(change({ ".factory/backlog/TASK-002.md": task("TASK-002", "FR-012") })).filter(([path]) => path !== ".factory/backlog/TASK-004.md"));
    expect(validateChangeStage("backlog", low, { ...baseline, files: gap })).toEqual({ ok: false, issues: ["TASK-002 is not after the last task on the base branch (TASK-003); new tasks start at TASK-004"] });
    const nfr = change({ ".factory/requirements.md": withFrs(newFr("FR-012")).replace("(p95).\n", "(p95).\n- NFR-01 Privacy: every export stays on the device.\n") });
    expect(issues("requirements", nfr)).toEqual(["NFR-01 appears more than once"]);
  });

  it("requires every new FR to be covered by a new task, and needs at least one new FR and task", () => {
    const uncovered = change({ ".factory/requirements.md": withFrs(newFr("FR-012"), newFr("FR-013")) });
    expect(issues("backlog", uncovered)).toEqual(["FR-013 is not covered by any new task"]);
    expect(issues("change", uncovered)).toEqual(["FR-013 is not covered by any new task"]);
    const nothing = { ...baseFiles };
    expect(issues("requirements", nothing)).toEqual(["requirements.md has no new functional requirement (### FR-012 ...)"]);
    expect(issues("backlog", { ...nothing, ".factory/requirements.md": withFrs(newFr("FR-012")) })).toEqual([".factory/backlog/ has no new task (TASK-004.md ...)", "FR-012 is not covered by any new task"]);
    // Dependencies must exist; a cycle among new tasks is refused.
    expect(issues("backlog", change({ ".factory/backlog/TASK-004.md": task("TASK-004", "FR-012", "TASK-009") }))).toEqual(["TASK-004 depends on TASK-009, which is not in the backlog"]);
    const cycle = change({ ".factory/backlog/TASK-004.md": task("TASK-004", "FR-012", "TASK-005"), ".factory/backlog/TASK-005.md": task("TASK-005", "FR-012", "TASK-004") });
    expect(issues("backlog", cycle)).toEqual(["Dependency cycle: TASK-004 → TASK-005 → TASK-004"]);
  });

  it("checks a new FR's Source against the change request, never the intake", () => {
    expect(issues("requirements", change({ ".factory/requirements.md": withFrs(newFr("FR-012", `Source: change CR-001 "an Excel export"`)) }))).toEqual(['FR-012 quotes text that is not in the change request CR-001: "an Excel export"']);
    expect(issues("requirements", change({ ".factory/requirements.md": withFrs(newFr("FR-012", `Source: change CR-002 "a CSV export"`)) }))).toEqual(["FR-012 quotes CR-002, but this is CR-001"]);
    expect(issues("requirements", change({ ".factory/requirements.md": withFrs(newFr("FR-012", `Source: intake "see my todos"`)) }))).toEqual([
      'FR-012 has a source that is neither `change CR-001 "<quote>"` nor `assumption: <why>`: intake "see my todos"',
    ]);
    // Curly quotes and line breaks in the request do not matter, as for the intake.
    expect(issues("requirements", change({ ".factory/requirements.md": withFrs(newFr("FR-012", "Source: change CR-001 “open them in a   spreadsheet”")) }))).toEqual([]);
    expect(issues("requirements", change({ ".factory/requirements.md": withFrs(newFr("FR-012", "")) }))).toEqual(['FR-012 has no source (add `Source: change CR-001 "<exact words from the request>"` or `Source: assumption: <why>`)']);
  });

  it("checks a new NFR and keeps the base NFRs as they are", () => {
    const measurable = change({ ".factory/requirements.md": withFrs(newFr("FR-012")).replace("(p95).\n", "(p95).\n- NFR-02 Export: a CSV of 1000 todos downloads in under 1 s.\n") });
    expect(validateChangeStage("requirements", measurable, baseline)).toEqual({ ok: true, summary: "1 new FR · 1 new NFR" });
    const vague = change({ ".factory/requirements.md": withFrs(newFr("FR-012")).replace("(p95).\n", "(p95).\n- NFR-02 Export: fast.\n") });
    expect(issues("requirements", vague)).toEqual(['NFR-02 is not measurable (add a number, such as a latency or a percentage, or a rule like "every ...")']);
    const edited = change({ ".factory/requirements.md": withFrs(newFr("FR-012")).replace("200 ms", "100 ms") });
    expect(issues("requirements", edited)).toEqual(["NFR-01 changed; requirements on the base branch cannot change (add a new NFR instead)"]);
  });

  it("accepts a design without new screens only with the skip line, and counts only new screens", () => {
    const skip = change({ ".factory/design/components.md": "# Components\n\nNo screen changes: the export is a button on the list.\n" });
    expect(validateChangeStage("design", skip, baseline)).toEqual({ ok: true, summary: "no screen changes" });
    expect(issues("design", change())).toEqual([".factory/prototype/ has no new or changed screen (a change request without new screens says `No screen changes: <why>` in .factory/design/components.md)"]);
    const design = {
      ".factory/design/tokens.json": '{"color": {"brand": "#c2410c"}, "radius": {"card": "10px"}, "typography": {"body": "Inter"}}',
      ".factory/design/components.md": "# Components\n\n## Export button\n\n- Library: Base UI\n",
      ".factory/prototype/index.html": "<!doctype html><title>List</title>",
    };
    const withScreens = { ...baseline, files: { ...baseFiles, ...design } };
    const added = { ...change(), ...design, ".factory/prototype/export.html": "<!doctype html><title>Export</title>" };
    expect(validateChangeStage("design", added, withScreens)).toEqual({ ok: true, summary: "1 new screen" });
    expect(newPrototypeScreens(added, withScreens.files)).toEqual(["export.html"]);
    expect(newPrototypeScreens({ ...added, ".factory/prototype/index.html": "<!doctype html><title>List v2</title>" }, withScreens.files)).toEqual(["export.html", "index.html"]);
    expect(validateChangeStage("design", { ...change(), ...design }, withScreens)).toEqual({ ok: false, issues: [expect.stringContaining("no new or changed screen") as string] });
    // A project without a UI platform says so, as an existing project's definition does.
    const cli = { ...change(), ".factory/project.yaml": "name: todos\nplatforms: [cli]\n", ".factory/design/components.md": "No UI: a command-line tool.\n" };
    expect(validateChangeStage("design", cli, baseline)).toEqual({ ok: true, summary: "no UI" });
  });

  it("does not re-check what is on the base branch, and leaves definitions as they were", () => {
    // FR-001 has no Source line on the base branch; the change cannot fix it, so it is not the change's issue.
    expect(validateStage("requirements", baseFiles)).toMatchObject({ ok: false, issues: expect.arrayContaining([expect.stringContaining("FR-001 has no source")]) as string[] });
    expect(validateChangeStage("requirements", change(), baseline).ok).toBe(true);
    // Without a baseline, validateStage is the definition's check.
    expect(validateStage("requirements", change(), { mode: "new" })).toEqual(validateStage("requirements", change()));
    expect(validateStage("backlog", change())).toEqual({ ok: true, summary: "4 tasks" });
  });

  it("names the next free ids and the new items", () => {
    expect(nextChangeIds(baseFiles)).toEqual({ fr: "FR-012", nfr: "NFR-02", task: "TASK-004", frs: ["FR-001", "FR-005", "FR-011"], nfrs: ["NFR-01"], tasks: ["TASK-001", "TASK-002", "TASK-003"] });
    expect(nextChangeIds({})).toEqual({ fr: "FR-001", nfr: "NFR-01", task: "TASK-001", frs: [], nfrs: [], tasks: [] });
    expect(changeItems(change(), baseFiles)).toMatchObject({ frs: [{ id: "FR-012", title: "Export todos" }], tasks: [{ id: "TASK-004", title: "Something" }] });
  });

  it("describes what a change adds: each new FR with its text and assumption, each new task with its plan", () => {
    const added = changeItems(
      change({
        ".factory/requirements.md": withFrs(newFr("FR-012"), newFr("FR-013", "Source: assumption: a CSV needs a header row")),
        ".factory/backlog/TASK-004.md": task("TASK-004", "FR-012, NFR-01", "TASK-003, TASK-001"),
      }),
      baseFiles,
    );
    expect(added.frs.map((fr) => [fr.id, fr.title, fr.assumption])).toEqual([
      ["FR-012", "Export todos", null],
      ["FR-013", "Export todos", "a CSV needs a header row"],
    ]);
    expect(added.frs[0]?.body).toMatch(/^Source: change CR-001 [^]*then [^\n]*$/);
    expect(added.frs[0]?.body).not.toContain("###");
    expect(added.tasks).toEqual([{ id: "TASK-004", title: "Something", size: "S", covers: ["FR-012", "NFR-01"], dependsOn: ["TASK-003", "TASK-001"] }]);
    expect(changeItems(baseFiles, baseFiles)).toEqual({ frs: [], tasks: [] });
  });

  it("describes a new non-functional requirement too, after the functional ones", () => {
    const files = change({ ".factory/requirements.md": `${withFrs(newFr("FR-012"))}\n- NFR-09 Export: a CSV of 5,000 todos downloads in under 2 s.\n` });
    expect(changeItems(files, baseFiles).frs.slice(1)).toEqual([{ id: "NFR-09", title: "Export", body: "a CSV of 5,000 todos downloads in under 2 s.", assumption: null }]);
  });
});
