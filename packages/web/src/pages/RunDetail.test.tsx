import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunDetail as Detail } from "../api.js";
import { RunDetail } from "./RunDetail.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const step = (extra: Partial<Detail["steps"][number]> = {}): Detail["steps"][number] => ({
    id: "s1", runId: "r1", taskId: "TASK-017", kind: "design", attempt: 1, model: "opus", permissionPrompts: 0, toolDenials: 0, agent: "a", status: "blocked", tmuxSession: "t",
    claudeSessionId: "c", worktreePath: "/w", inputPath: "/w/.factory/runs/TASK-017/design/1/input.md", outputPath: "/w/.factory/runs/TASK-017/design/1/output.md", transcriptPath: null,
    exitReason: "reported_blocked", summary: "ADR-0004 limits bodies to 4 KB.\nMay this route take 256 KB?", artifacts: [".factory/runs/TASK-017/design/1/design.md"], startedAt: 1000, endedAt: 2000, deadlineAt: null, ...extra,
  });
const detail = (extra: Partial<Detail> = {}): Detail => ({
  id: "r1", taskId: "TASK-017", projectPath: "/repo", branch: "feat/TASK-017", baseBranch: "main", status: "needs_human", currentStep: "design", attempts: {}, prUrl: null, prNumber: null,
  mode: "build", reviewRound: 0, exitReason: "blocked:design", createdAt: 0, endedAt: null, task: null, steps: [step()], memories: { available: true, items: [] }, prThreads: [], events: [], ...extra,
});

function show(run: Detail, resume: { status: number; message: string } = { status: 200, message: "Run is running; current step design." }) {
  const posts: { path: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", vi.fn((path: string, init: RequestInit = {}) => {
    if (init.method === "POST") {
      posts.push({ path, body: JSON.parse(init.body as string) });
      return Promise.resolve(new Response(JSON.stringify({ ok: resume.status === 200, message: resume.message }), { status: resume.status }));
    }
    return Promise.resolve(new Response(JSON.stringify(path.endsWith("/evidence") ? { testPlan: [], evidenceDir: null, cases: [], tests: null, security: null } : run), { status: 200 }));
  }));
  render(<RunDetail id="r1" now={0} />);
  return posts;
}

describe("RunDetail", () => {
  it("shows what a blocked step needs, and continues with the person's answer", async () => {
    const posts = show(detail());
    const card = within(await screen.findByRole("region", { name: "Your decision" }));
    expect(card.getByText(/Technical design needs your decision/)).toBeTruthy();
    expect(card.getByText(/May this route take 256 KB\?/)).toBeTruthy();
    expect(card.getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual(["/runs/r1/files?path=design%2F1%2Fdesign.md", "/runs/r1/files?path=design%2F1%2Foutput.md"]);
    // One way to go on, not two: the header's Resume would run the step again without an answer.
    expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
    const send = card.getByRole<HTMLButtonElement>("button", { name: "Answer and continue" });
    expect(send.disabled).toBe(true);
    fireEvent.change(card.getByLabelText("Your answer"), { target: { value: "  Accept it on this route only. " } });
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    await waitFor(() => expect(posts).toEqual([{ path: "/runs/r1/resume", body: { mergeBase: false, answer: "Accept it on this route only." } }]));
    expect(await screen.findByText("Run is running; current step design.")).toBeTruthy();
  });

  it("keeps the answer when it could not be sent", async () => {
    show(detail(), { status: 409, message: "Run is cancelled; nothing to resume." });
    const card = within(await screen.findByRole("region", { name: "Your decision" }));
    fireEvent.change(card.getByLabelText("Your answer"), { target: { value: "Accept it." } });
    fireEvent.click(card.getByRole("button", { name: "Answer and continue" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).not.toBe(""));
    expect(card.getByLabelText<HTMLTextAreaElement>("Your answer").value).toBe("Accept it.");
  });

  it("can run the step again without an answer", async () => {
    const posts = show(detail());
    fireEvent.click(await screen.findByRole("button", { name: "Run again without an answer" }));
    await waitFor(() => expect(posts).toEqual([{ path: "/runs/r1/resume", body: { mergeBase: false } }]));
  });

  it("asks nothing when the step waits in its terminal, and keeps Resume", async () => {
    show(detail({ exitReason: null, steps: [step({ status: "done", exitReason: "reported_done" })] }));
    expect(await screen.findByRole("button", { name: "Resume" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Your decision" })).toBeNull();
  });

  it("shows a step's files formatted, always the one picked last", async () => {
    show(detail({ status: "running", exitReason: null }));
    const replies = new Map<string, (r: Response) => void>();
    const base = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((path, init) => (typeof path === "string" && path.includes("/files?") ? new Promise((resolve) => replies.set(path, resolve)) : base(path, init)));
    fireEvent.click(await screen.findByRole("tab", { name: "Artifacts" }));
    fireEvent.click(screen.getByRole("button", { name: "design/1/output.md" }));
    fireEvent.click(screen.getByRole("button", { name: "design/1/design.md" }));
    const [first, second] = [...replies.values()];
    second!(new Response("# The design"));
    expect(await screen.findByRole("heading", { name: "The design" })).toBeTruthy();
    first!(new Response("# The output"));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole("heading", { name: "The output" })).toBeNull();
    expect(screen.getByRole("link", { name: "Open the original" }).getAttribute("href")).toBe("/runs/r1/files?path=design%2F1%2Fdesign.md");

    fireEvent.click(screen.getByRole("button", { name: "design/1/output.md" }));
    [...replies.values()][0]!(new Response("{}", { status: 404 }));
    expect((await screen.findByRole("alert")).textContent).toContain("could not be read");
  });

  it("lists the decisions the person already made", async () => {
    show(detail({ status: "running", exitReason: null, steps: [step(), step({ id: "s2", attempt: 2, status: "done", summary: "Designed." })], events: [{ id: 1, entity: "run", entityId: "r1", type: "transition", ts: 5, payload: { event: "resume", step: "design", question: "May it?", answer: "Accept it." } }] }));
    const decisions = within(await screen.findByRole("region", { name: "Decisions" }));
    expect(decisions.getByText("Accept it.")).toBeTruthy();
    expect(decisions.getByText("Technical design")).toBeTruthy();
  });
});
