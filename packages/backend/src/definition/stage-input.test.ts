import { DEFINITION_STAGES, type DefinitionStage } from "@forge/shared";
import { describe, expect, it } from "vitest";
import { renderStageInput, type StageInputContext } from "./stage-input.js";

const context = (stage: DefinitionStage, extra: Partial<StageInputContext> = {}): StageInputContext => ({
  stage,
  stepKind: `def_${stage}`,
  taskId: "DEF-12345678",
  attempt: 1,
  outputDir: `.factory/runs/DEF-12345678/def_${stage}/1`,
  idea: "Add a CSV export of the orders.",
  approved: [],
  ...extra,
});

const section = (input: string, heading: string) => input.split(`## ${heading}\n\n`)[1]?.split("\n## ")[0] ?? "";

describe("renderStageInput", () => {
  it("leaves a new project's input as it was", () => {
    for (const stage of DEFINITION_STAGES) {
      const input = renderStageInput(context(stage));
      expect(renderStageInput(context(stage, { mode: "new" }))).toBe(input);
      expect(input).not.toContain("existing project");
    }
    expect(section(renderStageInput(context("backlog")), "Write (only inside `.factory/`)")).toContain("the first task sets up the project so `make check` and `make e2e` work");
  });

  it("tells every stage of an existing project to read the code and cover only what comes next", () => {
    for (const stage of DEFINITION_STAGES) {
      const input = renderStageInput(context(stage, { mode: "existing" }));
      expect(input, stage).toContain("## This is an existing project");
      // No product setup task: the new-mode first task never appears for an existing project.
      expect(input, stage).not.toContain("the first task sets up the project");
    }
  });

  it("gives an existing project's intake, architecture and backlog their own goals", () => {
    const intake = renderStageInput(context("intake", { mode: "existing" }));
    expect(section(intake, "Goal")).toContain("Read the code first (README, manifests, layout, scripts, tests, CI)");
    expect(section(intake, "Goal")).toContain("the person's idea is what to build next");
    expect(section(intake, "Read")).toContain("CI workflows");
    expect(section(intake, "Write (only inside `.factory/`)")).toContain("`## What exists`");
    expect(section(intake, "Write (only inside `.factory/`)")).toContain("the person's own words quoted (`> ...`) for each new need");

    const requirements = renderStageInput(context("requirements", { mode: "existing" }));
    expect(section(requirements, "Write (only inside `.factory/`)")).toContain("`## Existing behaviour`");
    expect(section(requirements, "Write (only inside `.factory/`)")).toContain("only for new or changed behaviour");

    const architecture = renderStageInput(context("architecture", { mode: "existing" }));
    expect(section(architecture, "Goal")).toContain("Document the stack, layout and conventions the code already has");
    const writes = section(architecture, "Write (only inside `.factory/`)");
    expect(writes).toContain("`Status: existing`");
    // The pipeline runs make targets, so commands are make targets that wrap the project's real scripts.
    expect(writes).toContain("make targets that call the scripts the project already has");
    expect(writes).toContain("`make check` → `pnpm test`");

    const testStrategy = renderStageInput(context("test_strategy", { mode: "existing" }));
    expect(section(testStrategy, "Goal")).toContain("Start from the test setup the project already has");

    const design = renderStageInput(context("design", { mode: "existing" }));
    expect(section(design, "Write (only inside `.factory/`)")).toContain("`No screen changes: <why>`");
    expect(section(design, "Write (only inside `.factory/`)")).toContain("naming the library already installed");
    // A CLI or an API has nothing to design: project.yaml's platforms decide, and components.md says why.
    expect(section(design, "Read")).toContain("`.factory/project.yaml`");
    expect(section(design, "Write (only inside `.factory/`)")).toContain("no UI platform (web, mobile, android, ios, desktop)");
    expect(section(design, "Write (only inside `.factory/`)")).toContain("`No UI: <why>`");
    expect(renderStageInput(context("design"))).not.toContain("No UI");

    const backlog = renderStageInput(context("backlog", { mode: "existing" }));
    expect(section(backlog, "Goal")).toContain("on the existing code");
    expect(section(backlog, "Write (only inside `.factory/`)")).toContain("TASK-001 — Connect the project to Forge");
    expect(section(backlog, "Write (only inside `.factory/`)")).toContain("without changing how the app behaves");
  });
});
