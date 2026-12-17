import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { FileView } from "./FileView.js";

afterEach(cleanup);

const OUTPUT = `---
step: plan
summary: >-
  Plan for storing
  an optional hour.
covered_acs:
  - AC-1
  - AC-2
findings:
  high: 0
---

## Summary

| Case | Covers |
| --- | --- |
| TC-01 | AC-1 |
`;

describe("FileView", () => {
  it("formats markdown, with its front matter as fields above the text", () => {
    render(<FileView path="plan/1/output.md" text={OUTPUT} />);
    expect(screen.getByRole("heading", { name: "Summary" })).toBeTruthy();
    expect(screen.getByRole("cell", { name: "TC-01" })).toBeTruthy();
    const fields = screen.getByRole("group", { name: "Fields" });
    expect([...fields.querySelectorAll("dt")].map((d) => d.textContent)).toEqual(["step", "summary", "covered_acs", "findings"]);
    expect(within(fields).getByText("Plan for storing an optional hour.")).toBeTruthy();
    expect(within(fields).getByText("AC-2")).toBeTruthy();
    expect(within(fields).getByText("high").parentElement?.textContent).toBe("high: 0");
    expect(document.body.textContent).not.toContain("---");
  });

  it("shows markdown without front matter, and front matter it cannot read as it is", () => {
    const { rerender } = render(<FileView path="plan.md" text={"# Plan\n\nText"} />);
    expect(screen.getByRole("heading", { name: "Plan" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Fields" })).toBeNull();
    rerender(<FileView path="output.md" text={"---\nsummary: a: b: c\n---\n\n# Body"} />);
    expect(screen.getByText("summary: a: b: c")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Body" })).toBeTruthy();
  });

  it("never renders the agent's HTML, loads its images or leaves the panel through its links", () => {
    render(<FileView path="a.md" text={'<script>window.hacked = 1</script>\n\n![shot](https://example.com/x.png)\n\n[plan](plan.md) and [docs](https://example.com/docs)'} />);
    expect(document.querySelector("script, img")).toBeNull();
    expect(screen.getByText("shot")).toBeTruthy();
    expect(screen.getAllByRole("link").map((a) => [a.textContent, a.getAttribute("href"), a.getAttribute("target"), a.getAttribute("rel")])).toEqual([["docs", "https://example.com/docs", "_blank", "noreferrer"]]);
    expect(screen.getByText(/plan and/)).toBeTruthy();
  });

  it("shows JSON as a tree whose parts fold", () => {
    render(<FileView path="osv.json" text={'{"results":[{"name":"cross-spawn","fixed":null,"dev":true,"score":7.5}],"errors":[]}'} />);
    expect(screen.getByText('"cross-spawn"')).toBeTruthy();
    expect(screen.getByText("null")).toBeTruthy();
    expect(screen.getByText("7.5")).toBeTruthy();
    expect(screen.getByText("errors").parentElement?.textContent).toBe("errors: []");
    const results = screen.getByRole("button", { name: /results/ });
    expect(results.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(results);
    expect(results.getAttribute("aria-expanded")).toBe("false");
    expect(results.textContent).toContain("1 item");
    expect(screen.queryByText('"cross-spawn"')).toBeNull();
  });

  it("opens a large JSON folded below its first level", () => {
    render(<FileView path="big.json" text={JSON.stringify({ results: [{ name: "x".repeat(60_000) }] })} />);
    expect(screen.getByRole("button", { name: /results/ }).getAttribute("aria-expanded")).toBe("false");
  });

  it("shows broken JSON and other files as plain text", () => {
    const { rerender } = render(<FileView path="a.json" text={'{"a": '} />);
    expect(document.querySelector("pre.doc")?.textContent).toBe('{"a": ');
    rerender(<FileView path="make-check.log" text="# not a heading" />);
    expect(document.querySelector("pre.doc")?.textContent).toBe("# not a heading");
  });
});
