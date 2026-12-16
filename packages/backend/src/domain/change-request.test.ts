import { describe, expect, it } from "vitest";
import {
  foreignChanges,
  changeBranch,
  changeCode,
  changeStageAgent,
  changeStageKind,
  changeStages,
  changeTitle,
  changeWait,
  nextChangeRequestStatus,
  nextChangeStage,
} from "./change-request.js";
import { nextStageStatus } from "./definition.js";

describe("change request stages", () => {
  it("has one change stage in Quick and three in Staged", () => {
    expect(changeStages("quick")).toEqual(["change"]);
    expect(changeStages("staged")).toEqual(["requirements", "design", "backlog"]);
  });

  it("gives the next stage of the request's own list", () => {
    expect(nextChangeStage("quick", "change")).toBeNull();
    expect(nextChangeStage("staged", "requirements")).toBe("design");
    expect(nextChangeStage("staged", "design")).toBe("backlog");
    expect(nextChangeStage("staged", "backlog")).toBeNull();
    // A stage that is not on the request's path has no next one.
    expect(nextChangeStage("quick", "requirements")).toBeNull();
    expect(nextChangeStage("staged", "change")).toBeNull();
  });

  it("names the sessions: the Quick stage has its own agent, Staged reuses the definition agents", () => {
    expect(changeStageKind("change")).toBe("def_change");
    expect(changeStageKind("backlog")).toBe("def_backlog");
    expect(changeStageAgent("change")).toBe("forge-def-change");
    expect(changeStageAgent("design")).toBe("forge-def-design");
  });

  it("numbers requests per project and names their branch", () => {
    expect(changeCode(1)).toBe("CR-001");
    expect(changeCode(42)).toBe("CR-042");
    expect(changeCode(1234)).toBe("CR-1234");
    expect(changeBranch(7)).toBe("forge/change-007");
  });

  it("makes a short title from the request", () => {
    expect(changeTitle("Add a CSV export of the todos.\nThe file opens in a spreadsheet.")).toBe("Add a CSV export of the todos");
    expect(changeTitle("  export todos  ")).toBe("Export todos");
    const long = changeTitle("Let people share a todo list with a teammate by email and see who changed what and when it happened");
    expect(long.length).toBeLessThanOrEqual(61);
    expect(long).toBe("Let people share a todo list with a teammate by email and…");
  });
});

describe("what a stage may change", () => {
  it.each([
    ["change", [".factory/requirements.md", ".factory/backlog/TASK-004.md"], [".factory/design/tokens.json", ".factory/backlog/notes.md", ".factory/project.yaml"]],
    ["requirements", [".factory/requirements.md"], [".factory/backlog/TASK-004.md", ".factory/prototype/a.html"]],
    ["design", [".factory/design/components.md", ".factory/design/tokens.json", ".factory/prototype/a.html"], [".factory/requirements.md", ".factory/design/notes.txt", ".factory/prototype/a.js"]],
    ["backlog", [".factory/backlog/TASK-004.md"], [".factory/backlog/notes.md", ".factory/requirements.md", ".factory/steps/plan.settings.json"]],
  ] as const)("%s changes only the files its gate shows", (stage, own, foreign) => {
    expect(foreignChanges(stage, own)).toEqual([]);
    expect(foreignChanges(stage, [...own, ...foreign]).map((issue) => issue.split(" ")[0])).toEqual(foreign);
  });
});

describe("change request status transitions", () => {
  it.each([
    ["in_progress", "escalate", "escalation_proposed"],
    ["escalation_proposed", "accept_escalation", "in_progress"],
    ["escalation_proposed", "decline_escalation", "in_progress"],
    ["in_progress", "open_pr", "pr_open"],
    ["pr_open", "merge", "merged"],
    ["in_progress", "discard", "discarded"],
    ["escalation_proposed", "discard", "discarded"],
    ["pr_open", "discard", "discarded"],
    ["merged", "discard", null],
    ["discarded", "discard", null],
    ["discarded", "merge", null],
    ["in_progress", "merge", null],
    ["escalation_proposed", "open_pr", null],
    ["merged", "escalate", null],
    ["pr_open", "escalate", null],
  ] as const)("%s --%s--> %s", (from, event, to) => {
    expect(nextChangeRequestStatus(from, event)).toBe(to);
  });

  it("lets a running stage stop on an escalation, back to pending", () => {
    expect(nextStageStatus("running", "escalate")).toBe("pending");
    expect(nextStageStatus("in_review", "escalate")).toBeNull();
  });
});

describe("what a change request waits for", () => {
  const stage = (status: "pending" | "running" | "in_review" | "changes_requested" | "approved", name: "requirements" | "design" = "requirements") => ({ stage: name, status });
  const wait = (over: Partial<Parameters<typeof changeWait>[0]>) => changeWait({ status: "in_progress", stages: [stage("running")], mergeBlocked: null, busy: false, ...over });

  it.each([
    ["a stage in review", { stages: [stage("approved"), stage("in_review", "design")] }, "your review of its design stage"],
    ["a proposed escalation", { status: "escalation_proposed", stages: [stage("pending")] }, "your answer to its proposal to switch to Staged"],
    ["a stage that stopped", { stages: [stage("pending")] }, "you to start its requirements stage again"],
    ["a pull request that was not opened", { stages: [stage("approved")] }, "you to open its pull request again"],
    ["a blocked merge", { status: "pr_open", stages: [stage("approved")], mergeBlocked: "It conflicts with main." }, "its pull request to merge (It conflicts with main.)"],
  ] as const)("needs the person for %s", (_what, over, what) => {
    expect(wait(over as Parameters<typeof wait>[0])).toEqual({ on: "person", what });
  });

  it.each([
    ["a running session", {}, "its requirements session to finish"],
    ["a session being started", { stages: [stage("pending")], busy: true }, "its requirements session to finish"],
    ["a pull request being opened", { stages: [stage("approved")], busy: true }, "its pull request to open"],
    ["checks", { status: "pr_open", stages: [stage("approved")] }, "its pull request to merge"],
  ] as const)("goes on by itself during %s", (_what, over, what) => {
    expect(wait(over as Parameters<typeof wait>[0])).toEqual({ on: "forge", what });
  });

  it("waits for nothing once merged", () => {
    expect(wait({ status: "merged", stages: [stage("approved")] })).toBeNull();
  });
});
