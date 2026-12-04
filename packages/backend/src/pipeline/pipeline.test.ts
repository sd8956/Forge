import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadPipeline, modelFor, parsePipeline, PipelineError } from "./pipeline.js";

const VALID = `
version: 1
defaults: { max_attempts: 3, timeout_minutes: 45 }
steps:
  - { id: plan, agent: forge-planner, model: opus, settings: steps/planner.settings.json,
      exit: { requires: [plan.md, test-plan.md], every_ac_has_tc: true } }
  - { id: development, agent: forge-developer, model: { default: sonnet, L: opus },
      settings: steps/developer.settings.json, exit: { requires: [dev-notes.md], command: make check } }
  - { id: security, agent: forge-security, model: opus, settings: steps/security.settings.json,
      exit: { requires: [security-report.md], max_severity: medium },
      on_fail: { goto: development, max_attempts: 2 } }
`;

describe("parsePipeline", () => {
  it("parses a valid pipeline and applies defaults", () => {
    const pipeline = parsePipeline(VALID);
    expect(pipeline.steps.map((s) => s.id)).toEqual(["plan", "development", "security"]);
    expect(pipeline.steps[0]).toMatchObject({ timeout_minutes: 45, max_attempts: 3 });
    expect(pipeline.steps[1]?.exit).toMatchObject({ command: "make check", every_ac_has_tc: false, all_cases_pass: false });
    expect(pipeline.steps[2]?.on_fail).toEqual({ goto: "development", max_attempts: 2 });
  });

  it("parses the review loop and defaults max_rounds", () => {
    const withReview = parsePipeline(`${VALID}review:\n  fix: { id: review_fix, agent: forge-review-fixer, model: sonnet, settings: steps/review-fixer.settings.json, exit: { threads_answered: true } }\n  then: [security]\n`);
    expect(withReview.review).toMatchObject({ max_rounds: 3, fix: { id: "review_fix", max_attempts: 3 }, then: ["security"] });
    expect(parsePipeline(VALID).review).toBeUndefined();
  });

  it("rejects a review loop that names steps outside the pipeline", () => {
    expect(() => parsePipeline(`${VALID}review:\n  fix: { id: review_fix, agent: forge-review-fixer, model: sonnet, settings: s.json }\n  then: [e2e]\n`)).toThrow("not in the pipeline");
  });

  it("accepts a code_review step that must be clean, after e2e and before pr", () => {
    const pipeline = parsePipeline(`${VALID}  - { id: e2e, agent: forge-tester, model: sonnet, settings: s.json }
  - { id: code_review, agent: forge-code-reviewer, model: opus, settings: steps/code-reviewer.settings.json,
      exit: { requires: [code-review.md], review_clean: true }, on_fail: { goto: development, max_attempts: 3 } }
  - { id: pr, agent: forge-pr, model: sonnet, settings: s.json }
`);
    expect(pipeline.steps.map((s) => s.id)).toEqual(["plan", "development", "security", "e2e", "code_review", "pr"]);
    expect(pipeline.steps[4]?.exit).toMatchObject({ requires: ["code-review.md"], review_clean: true });
    expect(pipeline.steps[0]?.exit.review_clean).toBe(false);
  });

  it("picks the model by task size, falling back to the default", () => {
    const [plan, dev] = parsePipeline(VALID).steps;
    expect(modelFor(plan!, "L")).toBe("opus");
    expect(modelFor(dev!, "L")).toBe("opus");
    expect(modelFor(dev!, "S")).toBe("sonnet");
    expect(modelFor(dev!, undefined)).toBe("sonnet");
  });

  const invalid: [string, string, string][] = [
    ["unknown step kind", VALID.replace("id: plan", "id: deploy"), "deploy"],
    ["duplicate ids", VALID.replace("id: development", "id: plan"), "Duplicate step id"],
    ["on_fail to a later step", VALID.replace("goto: development", "goto: security"), "earlier step"],
    ["on_fail to a missing step", VALID.replace("goto: development", "goto: design"), "earlier step"],
    ["unknown field", VALID.replace("model: opus, settings: steps/planner", "modle: opus, settings: steps/planner"), "modle"],
    ["absolute settings path", VALID.replace("steps/planner.settings.json", "/etc/passwd"), "relative"],
    ["path escaping the project", VALID.replace("steps/planner.settings.json", "../x.json"), "relative"],
    ["agent outside the forge namespace", VALID.replace("agent: forge-planner", "agent: planner"), "forge-"],
    ["wrong version", VALID.replace("version: 1", "version: 2"), "version"],
    ["not YAML", "steps: [", "YAML"],
  ];

  it.each(invalid)("rejects %s", (_name, text, message) => {
    expect(() => parsePipeline(text)).toThrow(PipelineError);
    expect(() => parsePipeline(text)).toThrow(message);
  });
});

describe("loadPipeline", () => {
  let dir: string;
  let plugin: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "forge-pipeline-"));
    plugin = mkdtempSync(join(tmpdir(), "forge-plugin-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(plugin, { recursive: true, force: true });
  });

  it("fails clearly when neither the project nor the plugin has a pipeline", () => {
    expect(() => loadPipeline(dir, plugin)).toThrow("Missing pipeline");
  });

  it("uses the plugin's default pipeline when the project has none", () => {
    mkdirSync(join(plugin, "forge"));
    writeFileSync(join(plugin, "forge", "pipeline.yaml"), VALID);
    expect(loadPipeline(dir, plugin).steps).toHaveLength(3);
  });

  it("uses the project's own .factory/pipeline.yaml over the plugin's", () => {
    mkdirSync(join(plugin, "forge"));
    writeFileSync(join(plugin, "forge", "pipeline.yaml"), VALID);
    mkdirSync(join(dir, ".factory"));
    writeFileSync(join(dir, ".factory", "pipeline.yaml"), "version: 1\nsteps:\n  - { id: plan, agent: forge-planner, model: opus, settings: steps/planner.settings.json }\n");
    expect(loadPipeline(dir, plugin).steps.map((s) => s.id)).toEqual(["plan"]);
  });

  it("reads the pipeline from a snapshot and the shipped versions from the plugin's git history", () => {
    // The source plugin's history holds an old default the project still has a copy of.
    const old = "version: 1\nsteps:\n  - { id: plan, agent: forge-planner, model: opus, settings: steps/planner.settings.json }\n";
    const git = (...args: string[]) => execFileSync("git", ["-C", plugin, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { stdio: "ignore" });
    mkdirSync(join(plugin, "forge"));
    writeFileSync(join(plugin, "forge", "pipeline.yaml"), old);
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "old default");
    writeFileSync(join(plugin, "forge", "pipeline.yaml"), VALID);
    git("commit", "-q", "-am", "new default");
    const snapshot = mkdtempSync(join(tmpdir(), "forge-snapshot-"));
    mkdirSync(join(snapshot, "forge"));
    writeFileSync(join(snapshot, "forge", "pipeline.yaml"), VALID);
    mkdirSync(join(dir, ".factory"));
    writeFileSync(join(dir, ".factory", "pipeline.yaml"), old);
    try {
      expect(loadPipeline(dir, snapshot, plugin).steps).toHaveLength(3);
      // Without the history the old copy looks like the project's own pipeline.
      expect(loadPipeline(dir, snapshot).steps).toHaveLength(1);
    } finally {
      rmSync(snapshot, { recursive: true, force: true });
    }
  });
});
