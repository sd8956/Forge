import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BacklogTask, ChangeRequestSummary, Project, QueueView, RunSummary } from "../api.js";
import { Board, columnOf } from "./Board.js";

const project: Project = { id: "p1", name: "demo-project", repoPath: "/repo", remote: null, defaultBranch: "main" };
const step = (kind: string, status: string, extra: Record<string, unknown> = {}) =>
  ({ id: `${kind}-s`, runId: "r", taskId: "TASK-001", kind, attempt: 1, model: "opus", permissionPrompts: 0, toolDenials: 0, agent: "a", status, tmuxSession: "t", claudeSessionId: "c", worktreePath: "/w", inputPath: "i", outputPath: "o", transcriptPath: null, exitReason: null, summary: null, artifacts: [], startedAt: 1000, endedAt: null, deadlineAt: null, ...extra }) as RunSummary["latestStep"];
const run = (taskId: string, status: RunSummary["status"], currentStep: RunSummary["currentStep"], latest: RunSummary["latestStep"], extra: Partial<RunSummary> = {}): RunSummary => ({
  id: `run-${taskId}`,
  taskId,
  projectPath: "/repo",
  branch: `feat/${taskId}`,
  baseBranch: "main",
  status,
  currentStep,
  attempts: {},
  prUrl: null,
  prNumber: null,
  mode: "build",
  reviewRound: 0,
  exitReason: null,
  createdAt: 0,
  endedAt: null,
  latestStep: latest,
  ...extra,
});
const backlog: BacklogTask[] = [
  { id: "TASK-001", title: "Add and list todos", size: "S", covers: [], dependsOn: [], latestRun: null },
  { id: "TASK-002", title: "Show the todo count", size: "S", covers: [], dependsOn: ["TASK-001"], latestRun: null },
  { id: "TASK-003", title: "Health endpoint", size: "S", covers: [], dependsOn: [], latestRun: null },
];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("columnOf", () => {
  it("places open runs on their current step and closed runs on their outcome", () => {
    expect(columnOf(run("TASK-001", "running", "security", step("security", "running")))).toBe("security");
    expect(columnOf(run("TASK-001", "running", "e2e", step("security", "done")))).toBe("e2e");
    // A PR waiting for review, and its review rounds, stay on the board in the Review column.
    expect(columnOf(run("TASK-001", "waiting_review", "pr", step("pr", "done")))).toBe("review");
    expect(columnOf(run("TASK-001", "running", "review_fix", step("review_fix", "running"), { mode: "review" }))).toBe("review");
    expect(columnOf(run("TASK-001", "done", "pr", step("pr", "done")))).toBe("done");
    expect(columnOf(run("TASK-001", "cancelled", "pr", null))).toBe("closed");
  });
});

describe("Board", () => {
  it("shows a run in code review in its own column, between E2E and the pull request", () => {
    render(<Board project={project} runs={[run("TASK-001", "running", "code_review", step("code_review", "running"))]} backlog={backlog} now={61_000} onChanged={() => undefined} />);
    expect(within(screen.getByRole("region", { name: "Code review" })).getByText("Add and list todos")).toBeTruthy();
    const names = screen.getAllByRole("region").map((r) => r.getAttribute("aria-label"));
    expect(names.indexOf("Code review")).toBe(names.indexOf("E2E tests") + 1);
    expect(names.indexOf("Pull request")).toBe(names.indexOf("Code review") + 1);
  });

  it("shows each task once, in its column, with labelled states and the attention counter", () => {
    const runs = [
      run("TASK-001", "needs_human", "development", step("development", "needs_human", { permissionPrompts: 2 })),
      run("TASK-003", "waiting_review", "pr", step("pr", "done"), { prUrl: "https://x/pull/4", prNumber: 4 }),
    ];
    render(<Board project={project} runs={runs} backlog={backlog} now={61_000} onChanged={() => undefined} />);
    const development = screen.getByRole("region", { name: "Development" });
    expect(within(development).getByText("Add and list todos")).toBeTruthy();
    expect(within(development).getByText("Needs attention")).toBeTruthy();
    expect(within(development).getByText(/2 prompts/)).toBeTruthy();
    const review = within(screen.getByRole("region", { name: "Review" }));
    expect(review.getByText("Health endpoint")).toBeTruthy();
    expect(review.getByText("Awaiting review")).toBeTruthy();
    // The PR number opens the PR on GitHub; the rest of the card still opens the run.
    const prLink = review.getByRole("link", { name: "PR #4" });
    expect(prLink.getAttribute("href")).toBe("https://x/pull/4");
    expect(prLink.getAttribute("target")).toBe("_blank");
    expect(review.getByRole("link", { name: /Health endpoint/ }).getAttribute("href")).toBe("#/runs/run-TASK-003");
    fireEvent.click(screen.getByRole("tab", { name: /Pull requests/ }));
    const prs = within(screen.getByRole("tabpanel", { name: "Pull requests" }));
    expect(prs.getByText("PR #4")).toBeTruthy();
    expect(prs.getByText("Awaiting review")).toBeTruthy();
    expect(screen.getByText("Need attention").parentElement?.textContent).toContain("1");
  });

  it("lists not-started tasks with the dependency they wait for", () => {
    render(<Board project={project} runs={[]} backlog={backlog} now={0} onChanged={() => undefined} />);
    fireEvent.click(screen.getByRole("tab", { name: /Backlog/ }));
    expect(screen.getByText("Waits for TASK-001 merge")).toBeTruthy();
    expect(screen.getAllByText("Ready")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Launch TASK-003" })).toBeTruthy();
  });

  it("shows one list at a time behind tabs that carry their counts", () => {
    const runs = [run("TASK-001", "waiting_review", "pr", step("pr", "done"), { prUrl: "https://x/pull/4", prNumber: 4 })];
    render(<Board project={project} runs={runs} backlog={backlog} now={0} onChanged={() => undefined} />);
    expect(screen.getByRole("tab", { name: "Queued 0" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Pull requests 1" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Backlog 2" })).toBeTruthy();
    expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
    fireEvent.click(screen.getByRole("tab", { name: "Backlog 2" }));
    expect(screen.getByRole("tab", { name: "Backlog 2" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel", { name: "Backlog" })).toBeTruthy();
    expect(screen.queryByRole("tabpanel", { name: "Pull requests" })).toBeNull();
    expect(screen.queryByTestId("pr-row-TASK-001")).toBeNull();
  });

  it("pages long lists ten at a time", () => {
    const many: BacklogTask[] = Array.from({ length: 23 }, (_, i) => ({ id: `TASK-${String(i + 1).padStart(3, "0")}`, title: `Task ${i + 1}`, size: "S", covers: [], dependsOn: [], latestRun: null }));
    render(<Board project={project} runs={[]} backlog={many} now={0} onChanged={() => undefined} />);
    fireEvent.click(screen.getByRole("tab", { name: /Backlog/ }));
    const panel = within(screen.getByRole("tabpanel", { name: "Backlog" }));
    expect(panel.getAllByRole("button", { name: /^Launch TASK/ })).toHaveLength(10);
    expect(panel.getByText("1–10 of 23")).toBeTruthy();
    expect(panel.getByRole<HTMLButtonElement>("button", { name: "Previous page" }).disabled).toBe(true);
    fireEvent.click(panel.getByRole("button", { name: "Next page" }));
    expect(panel.getByText("11–20 of 23")).toBeTruthy();
    expect(panel.getByRole("button", { name: "Launch TASK-011" })).toBeTruthy();
    expect(panel.queryByRole("button", { name: "Launch TASK-001" })).toBeNull();
    fireEvent.click(panel.getByRole("button", { name: "Next page" }));
    expect(panel.getAllByRole("button", { name: /^Launch TASK/ })).toHaveLength(3);
    expect(panel.getByRole<HTMLButtonElement>("button", { name: "Next page" }).disabled).toBe(true);
  });

  it("lists open pull requests first, then merged ones from the newest", () => {
    const runs = [
      run("TASK-001", "done", "pr", step("pr", "done"), { prNumber: 1, endedAt: 1_000 }),
      run("TASK-002", "done", "pr", step("pr", "done"), { prNumber: 2, endedAt: 3_000 }),
      run("TASK-003", "waiting_review", "pr", step("pr", "done"), { prNumber: 3 }),
    ];
    render(<Board project={project} runs={runs} backlog={backlog} now={0} onChanged={() => undefined} />);
    fireEvent.click(screen.getByRole("tab", { name: /Pull requests/ }));
    const rows = within(screen.getByRole("tabpanel", { name: "Pull requests" })).getAllByTestId(/^pr-row-/);
    expect(rows.map((r) => r.getAttribute("data-testid"))).toEqual(["pr-row-TASK-003", "pr-row-TASK-002", "pr-row-TASK-001"]);
  });

  const change = (number: number, status: ChangeRequestSummary["status"], extra: Partial<ChangeRequestSummary> = {}): ChangeRequestSummary => ({
    id: `cr${number}`,
    projectId: "p1",
    number,
    code: `CR-${String(number).padStart(3, "0")}`,
    title: `Change ${number}`,
    path: "quick",
    status,
    branch: `forge/change-${number}`,
    prUrl: null,
    mergedAt: status === "merged" ? 1 : null,
    currentStage: status === "in_progress" ? "change" : null,
    mergeBlocked: null,
    needsPerson: false,
    createdAt: number,
    updatedAt: number,
    ...extra,
  });

  it("opens the add-tasks form from the Backlog tab", () => {
    location.hash = "#/";
    render(<Board project={project} runs={[]} backlog={backlog} now={0} onChanged={() => undefined} />);
    fireEvent.click(screen.getByRole("tab", { name: /Backlog/ }));
    fireEvent.click(within(screen.getByRole("tabpanel", { name: "Backlog" })).getByRole("button", { name: "+ Add tasks" }));
    expect(location.hash).toBe("#/changes/new");
  });

  it("opens the add-tasks form from the page header, whatever list is open", () => {
    location.hash = "#/";
    render(<Board project={project} runs={[]} backlog={backlog} now={0} onChanged={() => undefined} />);
    fireEvent.click(screen.getByRole("tab", { name: /Queued/ }));
    const header = screen.getByRole("button", { name: "Launch tasks" }).parentElement!;
    fireEvent.click(within(header).getByRole("button", { name: "+ Add tasks" }));
    expect(location.hash).toBe("#/changes/new");
  });

  it("keeps the Backlog to tasks: closed change requests are in Definition", () => {
    render(<Board project={project} runs={[]} backlog={backlog} now={0} onChanged={() => undefined} changes={[change(1, "merged"), change(2, "discarded")]} />);
    fireEvent.click(screen.getByRole("tab", { name: /Backlog/ }));
    expect(screen.queryByText(/CR-00/)).toBeNull();
  });

  it("launches every task of the backlog at once and shows the queue", async () => {
    const posts: string[] = [];
    vi.stubGlobal("fetch", vi.fn((path: string, init: RequestInit = {}) => {
      if (init.method === "POST") posts.push(path);
      return Promise.resolve(new Response(JSON.stringify({ queued: ["TASK-001"] }), { status: 200 }));
    }));
    const changed = vi.fn();
    render(<Board project={project} runs={[]} backlog={backlog} now={0} onChanged={changed} />);
    fireEvent.click(screen.getByRole("tab", { name: /Backlog/ }));
    fireEvent.click(screen.getByRole("button", { name: "Launch all" }));
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(posts).toEqual([`/projects/${project.id}/backlog/launch`]);
    expect(screen.getByRole("tab", { name: /Queued/ }).getAttribute("aria-selected")).toBe("true");
  });

  it("offers nothing to launch when no task is left", () => {
    render(<Board project={project} runs={[]} backlog={[]} now={0} onChanged={() => undefined} />);
    fireEvent.click(screen.getByRole("tab", { name: /Backlog/ }));
    expect(screen.queryByRole("button", { name: "Launch all" })).toBeNull();
  });

  const columnNames = () => [...screen.getByLabelText("Pipeline board").querySelectorAll("section")].map((r) => r.getAttribute("aria-label"));
  const queueOf = (tasks: Partial<QueueView["queued"][number]>[]): QueueView => ({
    paused: null,
    usage: null,
    usagePausePercent: 90,
    maxConcurrency: 2,
    active: [],
    queued: tasks.map((t) => ({ taskId: "TASK-002", title: "Show the todo count", planId: "plan", projectPath: "/repo", waitReason: null, ...t }) as QueueView["queued"][number]),
  });
  /** Answers the detail a card asks for when its request needs the person. */
  const stubDetail = (detail: Record<string, unknown>) => vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify(detail), { status: 200 }))));

  it("has no Definition or Queued column without cards for them", () => {
    render(<Board project={project} runs={[]} backlog={backlog} now={0} onChanged={() => undefined} changes={[change(1, "merged")]} queue={queueOf([{ projectPath: "/other" }])} />);
    expect(columnNames()).toHaveLength(8);
    expect(columnNames()[0]).toBe("Plan + test plan");
  });

  it("shows each open change request first, in plain words, and why each queued task waits", async () => {
    stubDetail({ stages: [{ stage: "requirements", status: "approved", lastError: null }, { stage: "design", status: "in_review", lastError: null }], lastError: null });
    const changes = [
      change(1, "merged"),
      change(2, "in_progress", { path: "staged", currentStage: "design", needsPerson: true }),
      change(3, "in_progress", { path: "staged", currentStage: "backlog" }),
      change(4, "pr_open"),
      change(5, "pr_open", { mergeBlocked: "The branch conflicts with main", needsPerson: true }),
      change(6, "in_progress", { currentStage: null }),
      change(7, "escalation_proposed", { needsPerson: true }),
    ];
    render(<Board project={project} runs={[run("TASK-001", "needs_human", "development", step("development", "needs_human"))]} backlog={backlog} now={0} onChanged={() => undefined} changes={changes} queue={queueOf([{ waitReason: "Waits for TASK-001" }, { taskId: "TASK-003", title: "Health endpoint" }])} />);
    expect(columnNames().slice(0, 3)).toEqual(["Definition", "Queued", "Plan + test plan"]);
    const definition = within(screen.getByRole("region", { name: "Definition" }));
    expect(await definition.findByText("UI design · waiting for your review")).toBeTruthy();
    const texts = new Map(definition.getAllByTestId(/^change-card-/).map((c) => [c.getAttribute("data-testid"), c.textContent]));
    expect([...texts.keys()]).toEqual(["change-card-CR-007", "change-card-CR-006", "change-card-CR-005", "change-card-CR-004", "change-card-CR-003", "change-card-CR-002"]);
    expect(texts.get("change-card-CR-003")).toContain("Backlog · in progress");
    expect(texts.get("change-card-CR-004")).toContain("Merging its pull request");
    expect(texts.get("change-card-CR-005")).toContain("Merge blocked: The branch conflicts with main");
    expect(texts.get("change-card-CR-006")).toContain("Opening its pull request");
    expect(texts.get("change-card-CR-007")).toContain("Proposes Staged · waiting for your answer");
    const card = definition.getByTestId("change-card-CR-002");
    expect(card.className).toContain("attention");
    expect(within(card).getByRole("link", { name: /CR-002.*Change 2/ }).getAttribute("href")).toBe("#/changes/2");
    expect(definition.getByTestId("change-card-CR-003").className).not.toContain("attention");
    const queued = within(screen.getByRole("region", { name: "Queued" }));
    expect(queued.getByTestId("queued-card-TASK-002").textContent).toContain("Waits for TASK-001");
    expect(queued.getByTestId("queued-card-TASK-003").textContent).toContain("Starting");
    // One run and three change requests wait for the person.
    expect(screen.getByText("Need attention").parentElement?.textContent).toBe("Need attention4");
  });

  it("says when a stage or the pull request of a change request failed, instead of asking for a review", async () => {
    stubDetail({ stages: [{ stage: "change", status: "pending", lastError: "The session crashed" }], lastError: null });
    const { rerender } = render(<Board project={project} runs={[]} backlog={[]} now={0} onChanged={() => undefined} changes={[change(2, "in_progress", { needsPerson: true })]} />);
    expect(await screen.findByText("Requirements and tasks · stopped: The session crashed")).toBeTruthy();
    stubDetail({ stages: [{ stage: "change", status: "approved", lastError: null }], lastError: "The pull request was not opened: gh: not logged in" });
    rerender(<Board project={project} runs={[]} backlog={[]} now={0} onChanged={() => undefined} changes={[change(2, "in_progress", { needsPerson: true, currentStage: null, updatedAt: 9 })]} />);
    expect(await screen.findByText("The pull request was not opened: gh: not logged in")).toBeTruthy();
  });
});
