import { describe, expect, it } from "vitest";
import { decideUpdate } from "./decision.js";

const clean = { branch: "main", dirty: [], ahead: 0, behind: 2 };

describe("decideUpdate", () => {
  it("skips on another branch and names it", () => {
    expect(decideUpdate({ ...clean, branch: "feat/central-template" })).toEqual({
      action: "skip",
      outcome: "not_on_main",
      detail: "On branch feat/central-template, not main: Forge updates itself only on main.",
    });
    expect(decideUpdate({ ...clean, branch: null })).toMatchObject({ action: "skip", outcome: "not_on_main", detail: expect.stringContaining("detached HEAD") as string });
  });

  it("skips when the tree has local changes", () => {
    expect(decideUpdate({ ...clean, dirty: [" M README.md", "?? notes.txt"] })).toEqual({
      action: "skip",
      outcome: "local_changes",
      detail: "2 local changes (README.md, notes.txt): commit or discard them so Forge can update.",
    });
  });

  it("skips when main has commits that origin/main does not", () => {
    expect(decideUpdate({ ...clean, ahead: 1, behind: 3 })).toEqual({
      action: "skip",
      outcome: "diverged",
      detail: "main has 1 commit not on origin/main (and is 3 behind): Forge does not merge or rebase, push or reset main by hand.",
    });
  });

  it("is up to date when origin/main has nothing new", () => {
    expect(decideUpdate({ ...clean, behind: 0 })).toEqual({ action: "skip", outcome: "up_to_date", detail: "main is up to date with origin/main." });
  });

  it("updates when main is only behind origin/main", () => {
    expect(decideUpdate(clean)).toEqual({ action: "update", behind: 2 });
  });

  it("checks the branch first, then local changes, then divergence", () => {
    expect(decideUpdate({ branch: "dev", dirty: ["?? x"], ahead: 1, behind: 1 })).toMatchObject({ outcome: "not_on_main" });
    expect(decideUpdate({ branch: "main", dirty: ["?? x"], ahead: 1, behind: 1 })).toMatchObject({ outcome: "local_changes" });
  });
});
