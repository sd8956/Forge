import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ChangeRequestSummary } from "../api.js";
import { ChangeRequestList } from "./ChangeRequestList.js";

afterEach(cleanup);

const change = (number: number, status: ChangeRequestSummary["status"]): ChangeRequestSummary => ({
  id: `c${number}`,
  projectId: "p1",
  number,
  code: `CR-00${number}`,
  title: `Change ${number}`,
  path: "quick",
  status,
  branch: `forge/change-00${number}`,
  prUrl: null,
  mergedAt: null,
  currentStage: null,
  mergeBlocked: null,
  needsPerson: false,
  createdAt: number,
  updatedAt: number,
});

describe("ChangeRequestList", () => {
  it("lists open requests, then merged ones, and folds the discarded ones", () => {
    render(<ChangeRequestList changes={[change(1, "merged"), change(2, "discarded"), change(3, "in_progress"), change(4, "discarded")]} />);
    const discarded = screen.getByRole("group");
    expect(discarded.hasAttribute("open")).toBe(false);
    expect(within(discarded).getByText("Discarded (2)")).toBeTruthy();
    const hrefs = (root: HTMLElement) => [...root.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(hrefs(discarded)).toEqual(["#/changes/4", "#/changes/2"]);
    expect(hrefs(screen.getByRole("region", { name: "Change requests" }))).toEqual(["#/changes/3", "#/changes/1", "#/changes/4", "#/changes/2"]);
  });

  it("shows nothing for a project without requests", () => {
    const { container } = render(<ChangeRequestList changes={[]} />);
    expect(container.innerHTML).toBe("");
  });
});
