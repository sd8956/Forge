import { describe, expect, it } from "vitest";
import { renderChangeStageInput, type ChangeStageInputContext } from "./change-input.js";

const context = (extra: Partial<ChangeStageInputContext> = {}): ChangeStageInputContext => ({
  stage: "change",
  path: "quick",
  taskId: "CR-001",
  attempt: 1,
  outputDir: ".factory/runs/CR-001/def_change/1",
  request: "Add a CSV export of the todos.\nThe file opens in a spreadsheet.",
  ids: { fr: "FR-004", nfr: "NFR-05", task: "TASK-003", frs: ["FR-001", "FR-002", "FR-003"], nfrs: ["NFR-01", "NFR-04"], tasks: ["TASK-001", "TASK-002"] },
  reads: [".factory/changes/CR-001.md", ".factory/requirements.md", ".factory/backlog/"],
  approved: [],
  ...extra,
});

const section = (input: string, heading: string) => input.split(`## ${heading}\n\n`)[1]?.split("\n## ")[0] ?? "";

describe("renderChangeStageInput", () => {
  it("gives the Quick stage the request, the base branch's ids, the next free ids and how to escalate", () => {
    const input = renderChangeStageInput(context());
    expect(input).toContain("# Step input: def_change — CR-001");
    expect(input).toContain("- Step: `def_change`");
    expect(input).toContain("- Change request: CR-001\n- New FR ids start at: FR-004\n- New NFR ids start at: NFR-05\n- New task ids start at: TASK-003");
    expect(section(input, "The request, in the person's words")).toBe("> Add a CSV export of the todos.\n> The file opens in a spreadsheet.\n");
    expect(section(input, "On the base branch")).toBe("- FRs: FR-001, FR-002, FR-003\n- NFRs: NFR-01, NFR-04\n- Tasks: TASK-001, TASK-002\n");
    expect(section(input, "This is a change request")).toContain('`Source: change CR-001 "<exact words from the request>"`');
    expect(section(input, "Write (only inside `.factory/`)")).toContain("`.factory/requirements.md`");
    expect(section(input, "Write (only inside `.factory/`)")).toContain("`.factory/backlog/TASK-003.md`");
    expect(section(input, "Read")).toBe("- `.factory/changes/CR-001.md`\n- `.factory/requirements.md`\n- `.factory/backlog/`\n");
    const escalate = section(input, "When it is not small: propose Staged");
    expect(escalate).toContain("new or changed screens, or more than 3 tasks");
    expect(escalate).toContain("escalate:\n  reason:");
    expect(input).not.toContain("## Changes the person asked for");
  });

  it("runs the Staged stages in change mode, without the escalation, listing what was approved", () => {
    const requirements = renderChangeStageInput(context({ stage: "requirements", path: "staged", outputDir: ".factory/runs/CR-001/def_requirements/1" }));
    expect(requirements).toContain("- Step: `def_requirements`");
    expect(requirements).not.toContain("propose Staged");
    expect(section(requirements, "Write (only inside `.factory/`)")).not.toContain("backlog");
    const design = renderChangeStageInput(context({ stage: "design", path: "staged", approved: [{ stage: "requirements", summary: "1 new FR" }] }));
    expect(section(design, "Approved so far")).toBe("- Requirements (1 new FR)\n");
    expect(section(design, "Write (only inside `.factory/`)")).toContain("`No screen changes: <why>`");
    const backlog = renderChangeStageInput(context({ stage: "backlog", path: "staged" }));
    expect(section(backlog, "Write (only inside `.factory/`)")).toContain("may depend on tasks already on the base branch");
  });

  it("passes on what the person said: changes to make, or a declined escalation", () => {
    const input = renderChangeStageInput(context({ attempt: 2, feedback: { text: "The person declined switching to Staged: continue in Quick.", previousOutput: ".factory/runs/CR-001/def_change/1/output.md" } }));
    expect(section(input, "Changes the person asked for")).toContain("> The person declined switching to Staged: continue in Quick.");
    expect(section(input, "Changes the person asked for")).toContain("Your previous report: `.factory/runs/CR-001/def_change/1/output.md`");
  });
});
