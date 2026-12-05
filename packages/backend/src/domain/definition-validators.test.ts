import { describe, expect, it } from "vitest";
import { validateStage, type FactoryFiles } from "./definition-validators.js";

const requirements = `# Requirements

### FR-001 Shorten a link

Source: intake "paste a long link and get a short one"

- Given a valid URL, when I press "Shorten", then I see a short link.
- Given an invalid URL, when I press "Shorten", then the page shows \`Enter a valid URL\`.

### FR-002 Open a short link

Source: intake "the short link   opens the original page"

- Given a short link, when I open it, then I am redirected to the original URL.

## Non-functional requirements

- NFR-01 Performance: redirects answer in under 50 ms (p95).
- NFR-02 Accessibility: every control has a visible label.
`;
const projectYaml = "name: shortener\nplatforms: [web]\ncommands:\n  check: make check\n  e2e: make e2e\n  up: make up\n";
const threat = "# Threat model\n\n## Component: API\n\n| Threat | STRIDE | Mitigation |\n| --- | --- | --- |\n| Fake user | Spoofing | none needed |\n| Edit links | Tampering | validation |\n| Deny actions | Repudiation | logs |\n| Leak URLs | Information disclosure | no listing |\n| Flood | Denial of service | rate limit |\n| Admin | Elevation of privilege | no admin |\n";
const task = (id: string, covers: string, deps = "none", acs = "- AC-1 (FR-001) Given x, when y, then z.") => `# ${id} — Something\n\n- Covers: ${covers}\n- Size: S\n- Depends on: ${deps}\n\n## Acceptance criteria\n\n${acs}\n`;

const base: FactoryFiles = {
  ".factory/intake.md": "# Intake\n\nA link shortener for a small team.\n\n> I want to paste a long link and get a short one, and the short link\n> opens the original page.\n",
  ".factory/project.yaml": projectYaml,
  ".factory/requirements.md": requirements,
  ".factory/architecture.md": "# Architecture\n\nNode server.",
  ".factory/adr/0001-node.md": "# ADR 0001\n",
  ".factory/threat-model.md": threat,
  ".factory/test-strategy.md": "# Test strategy\n\nPlaywright for the web. Evidence: a screenshot per step.",
  ".factory/design/tokens.json": '{"color": {"brand": "#c2410c"}, "radius": {"card": "10px"}, "typography": {"body": "Inter, sans-serif"}}',
  ".factory/design/components.md": "# Components\n\n## Toast\n\n- Library: Sonner\n- States: success, error\n\n## Link list\n\n- Library: hand-built: a plain list, no library covers it better\n",
  ".factory/prototype/index.html": "<!doctype html><title>x</title>",
  ".factory/backlog/TASK-001.md": task("TASK-001", "FR-001"),
  ".factory/backlog/TASK-002.md": task("TASK-002", "FR-002", "TASK-001", "- AC-1 (FR-002) Given a, when b, then c."),
};
const without = (files: FactoryFiles, ...paths: string[]) => Object.fromEntries(Object.entries(files).filter(([p]) => !paths.includes(p)));
const issues = (stage: Parameters<typeof validateStage>[0], files: FactoryFiles, options?: Parameters<typeof validateStage>[2]) => {
  const result = validateStage(stage, files, options);
  return result.ok ? [] : result.issues;
};

describe("validateStage", () => {
  it("accepts a complete definition with a summary per stage", () => {
    expect(validateStage("intake", base)).toEqual({ ok: true, summary: "shortener · web" });
    expect(validateStage("requirements", base)).toEqual({ ok: true, summary: "2 FR · 2 NFR" });
    expect(validateStage("architecture", base)).toEqual({ ok: true, summary: "1 ADR · STRIDE" });
    expect(validateStage("test_strategy", base)).toEqual({ ok: true, summary: "Test strategy ready" });
    expect(validateStage("design", base)).toEqual({ ok: true, summary: "1 screen" });
    expect(validateStage("backlog", base)).toEqual({ ok: true, summary: "2 tasks" });
  });

  it("checks the intake and project.yaml", () => {
    expect(issues("intake", without(base, ".factory/intake.md"))).toEqual([".factory/intake.md is missing"]);
    expect(issues("intake", { ...base, ".factory/project.yaml": "platforms: [web]\n" })).toEqual([".factory/project.yaml: name: Invalid input: expected string, received undefined"]);
  });

  it("needs requirement IDs with Given/When/Then criteria and measurable NFRs", () => {
    const bad = requirements.replace("- Given a short link, when I open it, then I am redirected to the original URL.", "- It redirects.").replace("in under 50 ms (p95)", "fast").replace("### FR-002", "### FR-001");
    expect(issues("requirements", { ...base, ".factory/requirements.md": bad })).toEqual([
      "FR-001 appears more than once",
      "FR-001 has a criterion that is not Given/When/Then: It redirects.",
      'NFR-01 is not measurable (add a number, such as a latency or a percentage, or a rule like "every ...")',
    ]);
    expect(issues("requirements", { ...base, ".factory/requirements.md": "# Requirements\n" })).toEqual(["requirements.md has no functional requirements (### FR-001 ...)", "requirements.md has no non-functional requirements (- NFR-01 ...)"]);
  });

  it("traces every FR to a verbatim quote of the intake, or marks it as an assumption", () => {
    const traced = requirements
      .replace('Source: intake "paste a long link and get a short one"\n\n', "")
      .replace('Source: intake "the short link   opens the original page"', 'Source: intake "it opens the page fast"');
    expect(issues("requirements", { ...base, ".factory/requirements.md": traced })).toEqual([
      'FR-001 has no source (add `Source: intake "<exact words from intake.md>"` or `Source: assumption: <why>`)',
      'FR-002 quotes text that is not in intake.md: "it opens the page fast"',
    ]);
    const assumed = requirements.replace('Source: intake "the short link   opens the original page"', "Source: assumption: redirects are implied by a link shortener");
    expect(validateStage("requirements", { ...base, ".factory/requirements.md": assumed })).toEqual({ ok: true, summary: "2 FR · 2 NFR · 1 assumption" });
    expect(issues("requirements", { ...base, ".factory/requirements.md": requirements.replace('Source: intake "the short link   opens the original page"', "Source: assumption:") })).toEqual([
      "FR-002 marks an assumption without saying why",
    ]);
  });

  it("needs an ADR, every STRIDE category and the commands the pipeline runs", () => {
    expect(issues("architecture", { ...without(base, ".factory/adr/0001-node.md"), ".factory/threat-model.md": threat.replace("Repudiation", "Other"), ".factory/project.yaml": "name: x\n" })).toEqual([
      ".factory/adr/ has no ADR",
      "threat-model.md does not cover Repudiation",
      "project.yaml has no commands.check (the development step runs it)",
      "project.yaml has no commands.e2e (the e2e step runs it)",
    ]);
  });

  it("needs Maestro in the test strategy of a mobile project, and Playwright is not required there", () => {
    const mobile = { ...base, ".factory/project.yaml": "name: app\nplatforms: [android, ios]\n" };
    expect(issues("test_strategy", { ...mobile, ".factory/test-strategy.md": "# Test strategy\n\nPlaywright. Evidence: screenshots." })).toEqual([
      "test-strategy.md must use Maestro for the mobile platforms (android, ios), as the e2e step runs Maestro flows there",
    ]);
    expect(issues("test_strategy", { ...mobile, ".factory/test-strategy.md": "# Test strategy\n\nMaestro flows on an Android emulator. Evidence: a screenshot per step." })).toEqual([]);
    expect(issues("test_strategy", { ...base, ".factory/project.yaml": "name: app\nplatforms: [mobile]\n", ".factory/test-strategy.md": "Evidence only." })).toHaveLength(1);
  });

  it("needs a test strategy that names the evidence", () => {
    expect(issues("test_strategy", { ...base, ".factory/test-strategy.md": "# Test strategy\n\nPlaywright." })).toEqual(["test-strategy.md must say which evidence each case type needs"]);
  });

  it("needs valid tokens, a component inventory and at least one prototype screen", () => {
    expect(issues("design", { ...without(base, ".factory/prototype/index.html", ".factory/design/components.md"), ".factory/design/tokens.json": "{nope" })).toEqual([
      ".factory/design/tokens.json is not valid JSON",
      ".factory/design/components.md is missing",
      ".factory/prototype/ has no HTML screen",
    ]);
  });

  it("lets an existing project skip the prototype only when components.md says no screen changes, with a reason", () => {
    const noScreens = without(base, ".factory/prototype/index.html");
    const unchanged = { ...noScreens, ".factory/design/components.md": `${base[".factory/design/components.md"]!}\nNo screen changes: the new export runs from the command line.\n` };
    expect(validateStage("design", unchanged, { mode: "existing" })).toEqual({ ok: true, summary: "no screen changes" });
    expect(issues("design", noScreens, { mode: "existing" })).toEqual([
      ".factory/prototype/ has no HTML screen (an existing project whose screens do not change says `No screen changes: <why>` in components.md)",
    ]);
    expect(issues("design", { ...unchanged, ".factory/design/components.md": `${base[".factory/design/components.md"]!}\nNo screen changes:\n` }, { mode: "existing" })).toHaveLength(1);
    // The reason must be on the same line: text on the next lines is not a reason.
    expect(issues("design", { ...unchanged, ".factory/design/components.md": "# Components\n\nNo screen changes:\n\n## Button\n- Library: shadcn/ui\n" }, { mode: "existing" })).toHaveLength(1);
    expect(issues("design", { ...unchanged, ".factory/design/components.md": `${base[".factory/design/components.md"]!}\n**No screen changes:** a CLI change.\n` }, { mode: "existing" })).toEqual([]);
    // A new project always has a prototype; the line changes nothing there.
    expect(issues("design", unchanged)).toEqual([".factory/prototype/ has no HTML screen"]);
    expect(issues("design", unchanged, { mode: "new" })).toEqual([".factory/prototype/ has no HTML screen"]);
    // Screens of an existing project are checked as usual.
    expect(validateStage("design", base, { mode: "existing" })).toEqual({ ok: true, summary: "1 screen" });
  });

  it("lets an existing project with no UI platform skip tokens, components and screens when components.md says No UI, with a reason", () => {
    const cli = { ...without(base, ".factory/design/tokens.json", ".factory/prototype/index.html"), ".factory/project.yaml": "name: tool\nplatforms: [cli]\n" };
    const noUi = { ...cli, ".factory/design/components.md": "# Components\n\nNo UI: a command-line tool; its output is plain text.\n" };
    expect(validateStage("design", noUi, { mode: "existing" })).toEqual({ ok: true, summary: "no UI" });
    expect(validateStage("design", { ...noUi, ".factory/project.yaml": "name: api\nplatforms: [API, cli]\n" }, { mode: "existing" })).toEqual({ ok: true, summary: "no UI" });
    expect(validateStage("design", { ...noUi, ".factory/design/components.md": "# Components\n\n- **No UI:** an HTTP API only.\n" }, { mode: "existing" })).toEqual({ ok: true, summary: "no UI" });
    // An empty reason, or one on the next line, is not a reason: the usual design is needed.
    const emptyReason = issues("design", { ...noUi, ".factory/design/components.md": "# Components\n\nNo UI:\n\nA command-line tool.\n" }, { mode: "existing" });
    expect(emptyReason).toEqual([
      ".factory/design/tokens.json is missing (an existing project with no UI platform says `No UI: <why>` in components.md instead)",
      "components.md lists no components (one ## <Component> section each)",
      ".factory/prototype/ has no HTML screen (an existing project whose screens do not change says `No screen changes: <why>` in components.md)",
    ]);
    // An existing project with a UI platform still needs tokens and components, whatever components.md says.
    for (const platforms of ["[web]", "[cli, Desktop]", "[ios]", "[android]", "[mobile]"]) {
      const ui = issues("design", { ...noUi, ".factory/project.yaml": `name: app\nplatforms: ${platforms}\n` }, { mode: "existing" });
      expect(ui, platforms).toEqual(expect.arrayContaining([".factory/design/tokens.json is missing", "components.md lists no components (one ## <Component> section each)"]));
    }
    // A new project always gets the full design.
    expect(issues("design", noUi)).toEqual([
      ".factory/design/tokens.json is missing",
      "components.md lists no components (one ## <Component> section each)",
      ".factory/prototype/ has no HTML screen",
    ]);
  });

  it("needs radius, color and typography tokens, and a library named for every component", () => {
    const files = {
      ...base,
      ".factory/design/tokens.json": '{"colors": {"brand": "#c2410c"}, "radius": {}}',
      ".factory/design/components.md": "# Components\n\n## Toast\n\n- States: success\n\n## Drawer\n\n- Library: Vaul\n",
    };
    expect(issues("design", files)).toEqual([
      ".factory/design/tokens.json has no radius tokens (the defaults of a component library are not a choice)",
      ".factory/design/tokens.json has no typography tokens (the defaults of a component library are not a choice)",
      "components.md: Toast names no library (- Library: <name>, or - Library: hand-built: <why>)",
    ]);
    expect(issues("design", { ...base, ".factory/design/components.md": "# Components\n\nA toast and a list.\n" })).toEqual(["components.md lists no components (one ## <Component> section each)"]);
  });

  it("checks that backlog tasks cover existing requirements, have criteria and form a DAG", () => {
    const files = {
      ...base,
      ".factory/backlog/TASK-001.md": task("TASK-001", "FR-009", "TASK-002", "No criteria"),
      ".factory/backlog/TASK-002.md": task("TASK-002", "FR-001", "TASK-001").replace("- Size: S", "- Size: XL"),
      ".factory/backlog/TASK-003.md": task("TASK-003", "FR-001", "TASK-404"),
    };
    expect(issues("backlog", files)).toEqual([
      "TASK-001 covers FR-009, which is not in requirements.md",
      "TASK-001 has no acceptance criteria (- AC-1 (FR-001) ...)",
      "TASK-002 has no size (S, M or L)",
      "TASK-003 depends on TASK-404, which is not in the backlog",
      "Dependency cycle: TASK-001 → TASK-002 → TASK-001",
      "FR-002 is not covered by any task",
    ]);
    // A task may cover a non-functional requirement on its own.
    expect(issues("backlog", { ...base, ".factory/backlog/TASK-003.md": task("TASK-003", "NFR-01").replace("(FR-001)", "(NFR-01)") })).toEqual([]);
    expect(issues("backlog", { ...base, ".factory/backlog/TASK-003.md": task("TASK-003", "NFR-07") })).toEqual(["TASK-003 covers NFR-07, which is not in requirements.md"]);
    expect(issues("backlog", without(base, ".factory/backlog/TASK-001.md", ".factory/backlog/TASK-002.md"))).toEqual([".factory/backlog/ has no tasks (TASK-001.md ...)"]);
  });
});
