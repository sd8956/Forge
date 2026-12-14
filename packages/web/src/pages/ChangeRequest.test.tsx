import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChangePath, ChangeRequestView, ChangeStageView, Project } from "../api.js";
import { ChangeRequestPage, ChangeRequestRoute, StartChangeRequest } from "./ChangeRequest.js";

const project: Project = { id: "p1", name: "shop", repoPath: "/code/shop", remote: null, defaultBranch: "main" };

const stage = (name: ChangeStageView["stage"], extra: Partial<ChangeStageView> = {}): ChangeStageView => ({
  stage: name,
  status: "pending",
  summary: null,
  stepId: null,
  feedback: null,
  lastError: null,
  approvedScreens: [],
  approvedAt: null,
  commit: null,
  ...extra,
});

const view = (path: ChangePath, extra: Partial<ChangeRequestView> = {}): ChangeRequestView => ({
  id: "cr1",
  projectId: "p1",
  number: 1,
  code: "CR-001",
  title: "Export the orders as CSV",
  path,
  status: "in_progress",
  branch: "forge/change-001",
  prUrl: null,
  mergedAt: null,
  currentStage: path === "quick" ? "change" : "requirements",
  createdAt: 0,
  updatedAt: 0,
  request: "Export the orders as CSV",
  repoPath: "/code/shop",
  worktreePath: "/code/shop/.worktrees/change-001",
  baseBranch: "main",
  baseCommit: "abc1234",
  escalation: null,
  lastError: null,
  stages: path === "quick" ? [stage("change", { status: "in_review" })] : [stage("requirements", { status: "in_review" }), stage("design"), stage("backlog")],
  files: [".factory/changes/CR-001.md", ".factory/requirements.md", ".factory/backlog/TASK-001.md", ".factory/backlog/TASK-002.md"],
  fileVersions: {},
  prototypeScreens: [],
  newScreens: [],
  ...extra,
});

/** Answers every request with `answer` (a view by default) and records the POSTs with their bodies. */
function stubApi(answer: (path: string, body: unknown) => { status: number; body: unknown }) {
  const posts: { path: string; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init: RequestInit = {}) => {
      if (init.method === "POST") {
        const body: unknown = JSON.parse(typeof init.body === "string" ? init.body : "{}");
        posts.push({ path, body });
        const reply = answer(path, body);
        return Promise.resolve(new Response(JSON.stringify(reply.body), { status: reply.status }));
      }
      return Promise.resolve(new Response("# file", { status: 200 }));
    }),
  );
  return posts;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("StartChangeRequest", () => {
  it("asks for the request and a path, with the guidance, and starts the change request", async () => {
    const posts = stubApi(() => ({ status: 201, body: view("staged") }));
    const started = vi.fn();
    render(<StartChangeRequest project={project} onStarted={started} />);
    expect(screen.getByText("One or two tasks without new screens → Quick. New screens or more tasks → Staged.")).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>("radio", { name: /Quick/ }).checked).toBe(true);
    fireEvent.change(screen.getByLabelText("What do you want to add?"), { target: { value: "  Export the orders as CSV  " } });
    fireEvent.click(screen.getByRole("radio", { name: /Staged/ }));
    expect(screen.getByRole<HTMLInputElement>("radio", { name: /Staged/ }).checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Start the change request" }));
    await waitFor(() => expect(started).toHaveBeenCalledWith(expect.objectContaining({ number: 1, path: "staged" })));
    expect(posts).toEqual([{ path: "/projects/p1/changes", body: { request: "Export the orders as CSV", path: "staged" } }]);
  });

  it("refuses an empty request without calling the backend", () => {
    const posts = stubApi(() => ({ status: 201, body: view("quick") }));
    render(<StartChangeRequest project={project} onStarted={() => undefined} />);
    fireEvent.change(screen.getByLabelText("What do you want to add?"), { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "Start the change request" }));
    expect(screen.getByRole("alert").textContent).toBe("Describe what you want to add.");
    expect(posts).toEqual([]);
  });

  it("shows the backend's refusal as an alert", async () => {
    stubApi(() => ({ status: 409, body: { error: "change_refused", message: "The project has no definition merged" } }));
    render(<StartChangeRequest project={project} onStarted={() => undefined} />);
    fireEvent.change(screen.getByLabelText("What do you want to add?"), { target: { value: "Export the orders" } });
    fireEvent.click(screen.getByRole("button", { name: "Start the change request" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The project has no definition merged");
  });
});

describe("ChangeRequestPage", () => {
  it("shows the agent's reason when it proposes Staged, and switches or keeps Quick", async () => {
    const proposed = view("quick", { status: "escalation_proposed", escalation: { reason: "It needs an export screen and 4 tasks." }, stages: [stage("change")] });
    const posts = stubApi((path) => ({ status: 200, body: path.endsWith("accept") ? view("staged") : view("quick", { stages: [stage("change", { status: "running" })] }) }));
    const changed = vi.fn();
    render(<ChangeRequestPage project={project} view={proposed} backlogIds={[]} onChanged={changed} />);
    const escalation = screen.getByRole("region", { name: "The agent proposes Staged" });
    expect(escalation.textContent).toContain("It needs an export screen and 4 tasks.");
    // No gate while the person decides.
    expect(screen.queryByRole("region", { name: "Gate" })).toBeNull();
    fireEvent.click(within(escalation).getByRole("button", { name: "Keep Quick" }));
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    fireEvent.click(within(escalation).getByRole("button", { name: "Switch to Staged" }));
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
    expect(posts.map((p) => p.path)).toEqual(["/projects/p1/changes/1/escalation/decline", "/projects/p1/changes/1/escalation/accept"]);
  });

  it("approves, asks for changes and retries a stage through the change request's routes", async () => {
    const posts = stubApi(() => ({ status: 200, body: view("staged") }));
    const changed = vi.fn();
    const { rerender } = render(<ChangeRequestPage project={project} view={view("staged")} backlogIds={[]} onChanged={changed} />);
    const gate = screen.getByRole("region", { name: "Gate" });
    expect(gate.textContent).toContain("Gate · Requirements");
    expect(gate.textContent).toContain("Approving starts the ui design");
    fireEvent.click(within(gate).getByRole("button", { name: "Request changes" }));
    fireEvent.change(within(gate).getByLabelText("What should change"), { target: { value: "Add a filter by date" } });
    fireEvent.click(within(gate).getByRole("button", { name: "Send the changes" }));
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    fireEvent.click(within(screen.getByRole("region", { name: "Gate" })).getByRole("button", { name: "Approve and continue" }));
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
    rerender(<ChangeRequestPage project={project} view={view("staged", { stages: [stage("requirements", { lastError: "The session crashed" }), stage("design"), stage("backlog")] })} backlogIds={[]} onChanged={changed} />);
    const stopped = screen.getByRole("region", { name: "Gate" });
    expect(stopped.textContent).toContain("The session crashed");
    fireEvent.click(within(stopped).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(3));
    expect(posts).toEqual([
      { path: "/projects/p1/changes/1/stages/requirements/changes", body: { feedback: "Add a filter by date" } },
      { path: "/projects/p1/changes/1/stages/requirements/approve", body: {} },
      { path: "/projects/p1/changes/1/stages/requirements/retry", body: {} },
    ]);
  });

  it("says the last Quick approval opens the pull request, and shows the request and its new tasks as documents", async () => {
    stubApi(() => ({ status: 200, body: view("quick") }));
    render(<ChangeRequestPage project={project} view={view("quick")} backlogIds={["TASK-001"]} onChanged={() => undefined} />);
    expect(screen.getByRole("region", { name: "Gate" }).textContent).toContain("Approving opens the pull request");
    expect(screen.getByRole("list", { name: "Change request stages" }).textContent).toContain("Requirements and tasks");
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["CR-001.md", "requirements.md", "New tasks"]);
    // Only the tasks that are not on the base branch yet.
    const fetched = () => vi.mocked(fetch).mock.calls.map((c) => (typeof c[0] === "string" ? c[0] : ""));
    await waitFor(() => expect(fetched()).toContain("/projects/p1/changes/1/files/backlog/TASK-002.md"));
    expect(fetched()).not.toContain("/projects/p1/changes/1/files/backlog/TASK-001.md");
  });

  it("approves the new prototype screens of the design stage one by one", async () => {
    const design = view("staged", {
      currentStage: "design",
      stages: [stage("requirements", { status: "approved" }), stage("design", { status: "in_review", approvedScreens: ["export.html"] }), stage("backlog")],
      files: [".factory/changes/CR-001.md", ".factory/requirements.md", ".factory/prototype/index.html", ".factory/prototype/export.html", ".factory/prototype/report.html"],
      prototypeScreens: ["export.html", "index.html", "report.html"],
      newScreens: ["export.html", "report.html"],
    });
    const posts = stubApi(() => ({ status: 200, body: design }));
    const changed = vi.fn();
    render(<ChangeRequestPage project={project} view={design} backlogIds={[]} onChanged={changed} />);
    fireEvent.click(screen.getByRole("tab", { name: "Prototype" }));
    const screens = screen.getByLabelText("Screens");
    // Only the screens this request adds or changes.
    expect(within(screens).queryByRole("button", { name: "index.html" })).toBeNull();
    expect(within(screens).getByText("Approved")).toBeTruthy();
    fireEvent.click(within(screens).getByRole("button", { name: "Approve screen report.html" }));
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(posts).toEqual([{ path: "/projects/p1/changes/1/screens/approve", body: { screen: "report.html" } }]);
  });

  it("says so when approving a screen fails", async () => {
    const design = view("staged", {
      currentStage: "design",
      stages: [stage("requirements", { status: "approved" }), stage("design", { status: "in_review" }), stage("backlog")],
      files: [".factory/changes/CR-001.md", ".factory/prototype/export.html"],
      prototypeScreens: ["export.html"],
      newScreens: ["export.html"],
    });
    stubApi(() => ({ status: 409, body: { error: "change_refused", message: "The design stage is not waiting for approval" } }));
    render(<ChangeRequestPage project={project} view={design} backlogIds={[]} onChanged={() => undefined} />);
    fireEvent.click(screen.getByRole("tab", { name: "Prototype" }));
    fireEvent.click(within(screen.getByLabelText("Screens")).getByRole("button", { name: "Approve screen export.html" }));
    expect((await screen.findByRole("alert")).textContent).toContain("The design stage is not waiting for approval");
  });

  it("never lets a poll that started before an approval undo it", async () => {
    const inReview = view("quick");
    const approved = view("quick", { status: "pr_open", prUrl: "https://github.com/me/shop/pull/9", stages: [stage("change", { status: "approved" })] });
    const gets: ((v: ChangeRequestView) => void)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init: RequestInit = {}) => {
        if (init.method === "POST") return Promise.resolve(new Response(JSON.stringify(approved), { status: 200 }));
        if (path.endsWith("/changes/1")) return new Promise<Response>((resolve) => gets.push((v) => resolve(new Response(JSON.stringify(v), { status: 200 }))));
        return Promise.resolve(new Response("# file", { status: 200 }));
      }),
    );
    const { rerender } = render(<ChangeRequestRoute project={project} number={1} now={1} backlogIds={[]} onChanged={() => undefined} />);
    gets[0]?.(inReview);
    const approve = await screen.findByRole("button", { name: /Approve/ });
    rerender(<ChangeRequestRoute project={project} number={1} now={2} backlogIds={[]} onChanged={() => undefined} />);
    fireEvent.click(approve);
    await screen.findByRole("link", { name: "Change request PR" });
    gets[1]?.(inReview);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByRole("link", { name: "Change request PR" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
  });

  const done = (extra: Partial<ChangeRequestView>) => view("quick", { currentStage: null, stages: [stage("change", { status: "approved", summary: "1 new FR · 1 new task" })], ...extra });

  it("retries the pull request when opening it failed", async () => {
    const posts = stubApi(() => ({ status: 200, body: done({ status: "pr_open", prUrl: "https://github.com/me/shop/pull/9" }) }));
    const changed = vi.fn();
    render(<ChangeRequestPage project={project} view={done({ lastError: "The pull request was not opened: gh: not logged in" })} backlogIds={[]} onChanged={changed} />);
    expect(screen.getByText("The pull request was not opened: gh: not logged in")).toBeTruthy();
    // A double click sends one request.
    fireEvent.click(screen.getByRole("button", { name: "Retry the pull request" }));
    fireEvent.click(screen.getByRole("button", { name: "Retry the pull request" }));
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(posts.map((p) => p.path)).toEqual(["/projects/p1/changes/1/pr"]);
  });

  it("links the open pull request, and says where the tasks went once merged", () => {
    stubApi(() => ({ status: 200, body: {} }));
    const { rerender } = render(<ChangeRequestPage project={project} view={done({ status: "pr_open", prUrl: "https://github.com/me/shop/pull/9" })} backlogIds={[]} onChanged={() => undefined} />);
    expect(screen.getByRole("link", { name: "Change request PR" }).getAttribute("href")).toBe("https://github.com/me/shop/pull/9");
    expect(screen.getByText(/Merge the pull request/)).toBeTruthy();
    rerender(<ChangeRequestPage project={project} view={done({ status: "merged", prUrl: "https://github.com/me/shop/pull/9", mergedAt: 5 })} backlogIds={["TASK-001", "TASK-002"]} onChanged={() => undefined} />);
    expect(screen.getByText("Merged: its tasks are in the Backlog.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open the Backlog" }).getAttribute("href")).toBe("#/");
  });
});
