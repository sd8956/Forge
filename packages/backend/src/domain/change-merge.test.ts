import { describe, expect, it } from "vitest";
import { decideMerge, mergeFingerprint, type MergeFacts, type MergeablePr } from "./change-merge.js";

const APPROVED = "a".repeat(40);
const file = (path: string, previousPath: string | null = null) => ({ path, previousPath });
const check = (status: string, conclusion: string, name = "test") => ({ name, status, conclusion });

const facts = (pr: Partial<MergeablePr> = {}, rest: Partial<Omit<MergeFacts, "pr">> = {}): MergeFacts => {
  const files = pr.files ?? [file(".factory/requirements.md"), file(".factory/backlog/TASK-004.md"), file(".factory/changes/CR-001.md"), file(".factory/design/components.md"), file(".factory/prototype/export.html")];
  return {
    approvedCommit: APPROVED,
    baseBranch: "main",
    justOpened: false,
    lastAttempt: null,
    ...rest,
    pr: { state: "OPEN", draft: false, headSha: APPROVED, baseRef: "main", baseSha: "b1", mergeable: "MERGEABLE", mergeState: "CLEAN", checks: [check("COMPLETED", "SUCCESS")], changedFiles: files.length, ...pr, files },
  };
};
const blocked = (reason: string) => ({ action: "blocked", reason: expect.stringContaining(reason) as string });

describe("decideMerge", () => {
  it("merges the approved commit when GitHub can merge it and every check passed", () => {
    expect(decideMerge(facts())).toEqual({ action: "merge" });
    expect(decideMerge(facts({ mergeState: "HAS_HOOKS", checks: [check("COMPLETED", "SKIPPED"), check("COMPLETED", "NEUTRAL")] }))).toEqual({ action: "merge" });
    expect(decideMerge(facts({ checks: [] }))).toEqual({ action: "merge" });
  });

  it.each([
    ["a running check", { checks: [check("IN_PROGRESS", "")], mergeState: "BLOCKED" }, {}],
    ["a pending commit status", { checks: [check("COMPLETED", "PENDING")], mergeState: "UNSTABLE" }, {}],
    ["an unknown mergeability", { mergeable: "UNKNOWN", mergeState: "UNKNOWN" }, {}],
    ["an unknown merge state", { mergeState: "UNKNOWN" }, {}],
    ["checks GitHub has not listed yet", { checks: [] }, { justOpened: true }],
  ] as const)("waits for %s", (_what, pr, rest) => {
    expect(decideMerge(facts(pr as Partial<MergeablePr>, rest))).toEqual({ action: "wait" });
  });

  it.each([
    ["a closed pull request", { state: "CLOSED" }, "was closed without merging"],
    ["another head", { headSha: "c".repeat(40) }, "its last commit is ccccccc, not the approved aaaaaaa"],
    ["another base", { baseRef: "develop" }, "merges into develop, not main"],
    ["a draft", { draft: true }, "is a draft"],
    ["a conflict", { mergeable: "CONFLICTING", mergeState: "DIRTY" }, "conflicts with main"],
    ["a failed check", { checks: [check("COMPLETED", "FAILURE", "lint"), check("IN_PROGRESS", "", "e2e")], mergeState: "UNSTABLE" }, "lint failed"],
    ["a check with an unknown conclusion", { checks: [check("COMPLETED", "STALE", "lint")] }, "lint failed"],
    ["branch protection", { mergeState: "BLOCKED" }, "main is protected"],
    ["a branch behind its base", { mergeState: "BEHIND" }, "is behind main"],
    ["a state it does not know", { mergeState: "UNSTABLE" }, "GitHub reports it as unstable"],
  ] as const)("is blocked by %s", (_what, pr, reason) => {
    expect(decideMerge(facts(pr as unknown as Partial<MergeablePr>))).toEqual(blocked(reason));
  });

  it.each([
    ["code", [file("src/server.js")], "src/server.js"],
    ["Forge's own settings", [file(".factory/pipeline.yaml")], ".factory/pipeline.yaml"],
    ["the project settings", [file(".factory/project.yaml")], ".factory/project.yaml"],
    ["a path that only starts like an allowed one", [file(".factory/requirements.md.sh"), file(".factory/backlogs/x")], ".factory/requirements.md.sh, .factory/backlogs/x"],
    ["a file moved out of the code", [file(".factory/design/server.js", "src/server.js")], "src/server.js"],
  ])("is blocked by a diff that touches %s", (_what, files, named) => {
    expect(decideMerge(facts({ files }))).toEqual(blocked(`also changes ${named}`));
  });

  it("is blocked when GitHub did not list every changed file", () => {
    expect(decideMerge(facts({ changedFiles: 4000 }))).toEqual(blocked("did not list every file"));
    expect(decideMerge(facts({ files: [], changedFiles: 0 }))).toEqual(blocked("did not list every file"));
  });

  it("does not try again what GitHub refused until what it reports changes", () => {
    const seen = mergeFingerprint(facts().pr);
    expect(decideMerge(facts({}, { lastAttempt: { seen, error: "GitHub did not merge it: no." } }))).toEqual({ action: "blocked", reason: "GitHub did not merge it: no." });
    // Accepted, yet still open: the person looks at it instead of Forge asking again.
    expect(decideMerge(facts({}, { lastAttempt: { seen, error: null } }))).toEqual(blocked("accepted the merge"));
    expect(decideMerge(facts({ baseSha: "b2" }, { lastAttempt: { seen, error: "GitHub did not merge it: no." } }))).toEqual({ action: "merge" });
    expect(decideMerge(facts({ checks: [] }, { lastAttempt: { seen, error: "GitHub did not merge it: no." } }))).toEqual({ action: "merge" });
  });
});
