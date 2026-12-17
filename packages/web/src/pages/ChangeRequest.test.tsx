import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChangePath, ChangeRequestSummary, ChangeRequestView, ChangeStageView, Project } from "../api.js";
import { ChangeRequestPage, ChangeRequestRoute, StartChangeRequest } from "./ChangeRequest.js";

// xterm needs a real browser.
vi.mock("../components/Terminal.js", () => ({ useTmuxTerminal: () => ({ container: { current: null }, state: "open", send: () => undefined }) }));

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
  mergeBlocked: null,
  needsPerson: true,
  newRequirements: [],
  newTasks: [],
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
  location.hash = "";
});

const fetched = () => vi.mocked(fetch).mock.calls.map((c) => (typeof c[0] === "string" ? c[0] : ""));
const tabs = () => screen.getAllByRole("tab").map((t) => t.textContent);
const openTab = () => screen.getByRole("tab", { selected: true }).textContent;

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

  it("links the open change request when the backend refuses a second one", async () => {
    stubApi(() => ({ status: 409, body: { error: "change_refused", message: "CR-002 is still open. Finish it first." } }));
    const summary = (number: number, status: ChangeRequestSummary["status"]): ChangeRequestSummary => ({ ...view("quick"), id: `cr${number}`, number, code: `CR-00${number}`, status });
    render(<StartChangeRequest project={project} changes={[summary(3, "merged"), summary(1, "pr_open"), summary(2, "in_progress")]} onStarted={() => undefined} />);
    // The form's own checks have nothing to do with the open request.
    fireEvent.click(screen.getByRole("button", { name: "Start the change request" }));
    expect(within(screen.getByRole("alert")).queryByRole("link")).toBeNull();
    fireEvent.change(screen.getByLabelText("What do you want to add?"), { target: { value: "Export the orders" } });
    fireEvent.click(screen.getByRole("button", { name: "Start the change request" }));
    const link = await screen.findByRole("link", { name: "Open CR-002" });
    expect(link.getAttribute("href")).toBe("#/changes/2");
    expect(screen.getByRole("alert").textContent).toContain("CR-002 is still open. Finish it first.");
  });

  it("says Forge merges the pull request and queues the tasks", () => {
    stubApi(() => ({ status: 201, body: view("quick") }));
    render(<StartChangeRequest project={project} onStarted={() => undefined} />);
    expect(screen.getByText(/After your last approval, Forge opens its pull request, merges it and queues the tasks/)).toBeTruthy();
  });
});

describe("ChangeRequestPage", () => {
  it("shows the agent's reason when it proposes Staged, and switches or keeps Quick", async () => {
    const proposed = view("quick", { status: "escalation_proposed", escalation: { reason: "It needs an export screen and 4 tasks." }, stages: [stage("change")] });
    const posts = stubApi((path) => ({ status: 200, body: path.endsWith("accept") ? view("staged") : view("quick", { stages: [stage("change", { status: "running" })] }) }));
    const changed = vi.fn();
    render(<ChangeRequestPage project={project} view={proposed} onChanged={changed} />);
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
    const { rerender } = render(<ChangeRequestPage project={project} view={view("staged")} onChanged={changed} />);
    const gate = screen.getByRole("region", { name: "Gate" });
    expect(gate.textContent).toContain("Gate · Requirements");
    expect(gate.textContent).toContain("Approving starts the ui design");
    fireEvent.click(within(gate).getByRole("button", { name: "Request changes" }));
    fireEvent.change(within(gate).getByLabelText("What should change"), { target: { value: "Add a filter by date" } });
    fireEvent.click(within(gate).getByRole("button", { name: "Send the changes" }));
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    fireEvent.click(within(screen.getByRole("region", { name: "Gate" })).getByRole("button", { name: "Approve and continue" }));
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
    rerender(<ChangeRequestPage project={project} view={view("staged", { stages: [stage("requirements", { lastError: "The session crashed" }), stage("design"), stage("backlog")] })} onChanged={changed} />);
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

  it("opens a Quick gate on its new tasks, each with the whole file, and keeps the documents as tabs after them", async () => {
    const quick = view("quick", {
      newRequirements: [{ id: "FR-013", title: "Export the orders", body: "- Given two orders, then a CSV.", assumption: "nobody said which columns" }],
      newTasks: [{ id: "TASK-002", title: "Export button", size: "S", covers: ["FR-013", "FR-014"], dependsOn: ["TASK-001"] }],
    });
    stubApi(() => ({ status: 200, body: quick }));
    render(<ChangeRequestPage project={project} view={quick} onChanged={() => undefined} />);
    expect(screen.getByRole("region", { name: "Gate" }).textContent).toContain("Approving opens the pull request; Forge merges it and queues the tasks");
    expect(screen.getByRole("list", { name: "Change request stages" }).textContent).toContain("Requirements and tasks");
    expect(tabs()).toEqual(["New requirements", "New tasks", "CR-001.md", "requirements.md"]);
    expect(openTab()).toBe("New tasks");
    const list = within(screen.getByTestId("new-tasks"));
    const task = list.getByRole("button", { name: /TASK-002.*Export button/ });
    expect(task.textContent).toContain("Size S");
    expect(task.textContent).toContain("Covers FR-013, FR-014");
    expect(task.textContent).toContain("Depends on TASK-001");
    expect(task.getAttribute("aria-expanded")).toBe("false");
    expect(fetched()).toEqual([]);
    fireEvent.click(task);
    expect(task.getAttribute("aria-expanded")).toBe("true");
    expect(await list.findByRole("heading", { name: "file" })).toBeTruthy();
    expect(fetched()).toEqual(["/projects/p1/changes/1/files/backlog/TASK-002.md"]);
    // Quick has one gate for everything: the assumption must not go unseen behind the other tab.
    fireEvent.click(list.getByRole("button", { name: "Check 1 assumption" }));
    expect(openTab()).toBe("New requirements");
  });

  const withRequirements = (extra: Partial<ChangeRequestView> = {}) =>
    view("staged", {
      files: [".factory/changes/CR-001.md", ".factory/requirements.md", ".factory/design/components.md"],
      newRequirements: [
        { id: "FR-013", title: "Add a task with an hour", body: 'Source: change CR-001 "an hour"\n\n- Given the form, then a **time** field.', assumption: null },
        { id: "FR-014", title: "Keep the hour optional", body: "Source: assumption: the request does not say it.\n\n- Given no hour, then the task is added.", assumption: "the request does not say it." },
      ],
      ...extra,
    });

  it("shows the design tokens too: approving the design takes them", () => {
    stubApi(() => ({ status: 200, body: {} }));
    const files = [".factory/requirements.md", ".factory/design/components.md", ".factory/design/tokens.json", ".factory/design/notes.txt"];
    render(<ChangeRequestPage project={project} view={withRequirements({ files })} onChanged={() => undefined} />);
    expect(tabs()).toEqual(["New requirements", "requirements.md", "components.md", "tokens.json"]);
  });

  it("opens the requirements gate on only the new requirements, with the assumptions first and marked", () => {
    stubApi(() => ({ status: 200, body: {} }));
    render(<ChangeRequestPage project={project} view={withRequirements()} onChanged={() => undefined} />);
    expect(tabs()).toEqual(["New requirements", "CR-001.md", "requirements.md", "components.md"]);
    expect(openTab()).toBe("New requirements");
    const panel = within(screen.getByTestId("new-requirements"));
    expect(panel.getByText("2 new requirements")).toBeTruthy();
    expect(panel.getByText(/1 is an assumption/)).toBeTruthy();
    const items = panel.getAllByRole("article");
    expect(items.map((i) => within(i).getByRole("heading").textContent)).toEqual(["FR-014 · Keep the hour optional", "FR-013 · Add a task with an hour"]);
    expect(within(items[0]!).getByText("Assumption")).toBeTruthy();
    // The reason shows once, in the mark and not again in the body.
    expect(items[0]!.textContent?.split("the request does not say it.")).toHaveLength(2);
    expect(within(items[1]!).queryByText("Assumption")).toBeNull();
    expect(within(items[1]!).getByText("time").tagName).toBe("STRONG");
    expect(items[1]!.textContent).toContain('Source: change CR-001 "an hour"');
  });

  it("moves to the new stage's tab, and never away from a chosen tab while the stage stays the same", () => {
    stubApi(() => ({ status: 200, body: {} }));
    const { rerender } = render(<ChangeRequestPage project={project} view={withRequirements()} onChanged={() => undefined} />);
    fireEvent.click(screen.getByRole("tab", { name: "requirements.md" }));
    rerender(<ChangeRequestPage project={project} view={withRequirements({ fileVersions: { ".factory/requirements.md": 2 } })} onChanged={() => undefined} />);
    expect(openTab()).toBe("requirements.md");
    const designing = { currentStage: "design" as const, newScreens: ["export.html"], prototypeScreens: ["export.html"] };
    rerender(<ChangeRequestPage project={project} view={withRequirements({ ...designing, stages: [stage("requirements", { status: "approved" }), stage("design", { status: "in_review" }), stage("backlog")] })} onChanged={() => undefined} />);
    expect(openTab()).toBe("Prototype");
    fireEvent.click(screen.getByRole("tab", { name: "components.md" }));
    const newTasks = [{ id: "TASK-017", title: "The hour field", size: null, covers: ["FR-013"], dependsOn: [] }];
    const backlog = { ...designing, currentStage: "backlog" as const, newTasks, stages: [stage("requirements", { status: "approved" }), stage("design", { status: "approved", approvedScreens: ["export.html"] }), stage("backlog", { status: "in_review" })] };
    rerender(<ChangeRequestPage project={project} view={withRequirements(backlog)} onChanged={() => undefined} />);
    expect(openTab()).toBe("New tasks");
    expect(tabs()).toEqual(["New requirements", "Prototype", "New tasks", "CR-001.md", "requirements.md", "components.md"]);
  });

  it("opens what the session wrote when it finishes, whatever tab the person read meanwhile, also after asking for changes", () => {
    stubApi(() => ({ status: 200, body: {} }));
    const designing = (status: ChangeStageView["status"], stepId: string) =>
      withRequirements({
        currentStage: "design",
        newScreens: ["export.html"],
        prototypeScreens: ["export.html"],
        stages: [stage("requirements", { status: "approved" }), stage("design", { status, stepId }), stage("backlog")],
      });
    const page = (current: ChangeRequestView) => <ChangeRequestPage project={project} view={current} onChanged={() => undefined} />;
    const { rerender } = render(page(designing("running", "s1")));
    fireEvent.click(screen.getByRole("tab", { name: "New requirements" }));
    rerender(page(designing("running", "s1")));
    expect(openTab()).toBe("New requirements");
    rerender(page(designing("in_review", "s1")));
    expect(openTab()).toBe("Prototype");
    // A tab chosen in the first review does not come back in the second one.
    fireEvent.click(screen.getByRole("tab", { name: "components.md" }));
    rerender(page(designing("changes_requested", "s1")));
    expect(openTab()).toBe("components.md");
    rerender(page(designing("running", "s2")));
    rerender(page(designing("in_review", "s2")));
    expect(openTab()).toBe("Prototype");
  });

  const inDesign = (approvedScreens: string[]) =>
    view("staged", {
      currentStage: "design",
      stages: [stage("requirements", { status: "approved" }), stage("design", { status: "in_review", approvedScreens }), stage("backlog")],
      files: [".factory/changes/CR-001.md", ".factory/requirements.md", ".factory/prototype/index.html", ".factory/prototype/export.html", ".factory/prototype/report.html"],
      prototypeScreens: ["export.html", "index.html", "report.html"],
      newScreens: ["export.html", "report.html"],
    });

  it("opens the design gate on the first screen to approve, and unlocks the stage once every screen is approved", async () => {
    const posts = stubApi(() => ({ status: 200, body: inDesign(["export.html", "report.html"]) }));
    let current = inDesign(["export.html"]);
    const page = () => <ChangeRequestPage project={project} view={current} onChanged={(v) => { current = v; rerender(page()); }} />;
    const { rerender } = render(page());
    expect(openTab()).toBe("Prototype");
    expect(screen.getByTitle("Prototype report.html")).toBeTruthy();
    const screens = within(screen.getByRole("group", { name: "Screens" }));
    // Only the screens this request adds or changes; the whole chip selects one.
    expect(screens.getAllByRole("button").map((b) => b.textContent)).toEqual(["export.htmlApproved", "report.htmlTo approve"]);
    fireEvent.click(screens.getByText("Approved"));
    expect(screen.getByTitle("Prototype export.html")).toBeTruthy();
    expect(screens.getByRole("button", { name: /export\.html/ }).getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector("button button")).toBeNull();

    const gate = within(screen.getByRole("region", { name: "Gate" }));
    const approveStage = () => gate.getByRole<HTMLButtonElement>("button", { name: "Approve and continue" });
    expect(approveStage().disabled).toBe(true);
    const reason = document.getElementById(approveStage().getAttribute("aria-describedby") ?? "");
    expect(reason?.textContent).toContain("Approve every screen first: 1 of 2 approved");
    expect(gate.getByRole<HTMLButtonElement>("button", { name: "Request changes" }).disabled).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Show the next screen" }));
    expect(screen.getByTitle("Prototype report.html")).toBeTruthy();
    expect(screen.getByText("1 of 2 screens approved")).toBeTruthy();
    const approve = screen.getByRole("button", { name: "Approve screen report.html" });
    expect(approve.className).toContain("primary");
    fireEvent.click(approve);
    fireEvent.click(approve);
    expect(await screen.findByText("2 of 2 screens approved")).toBeTruthy();
    expect(posts).toEqual([{ path: "/projects/p1/changes/1/screens/approve", body: { screen: "report.html" } }]);
    expect(screen.queryByRole("button", { name: /^Approve screen/ })).toBeNull();
    expect(approveStage().disabled).toBe(false);
    // The person stays on the screen they just approved.
    expect(screen.getByTitle("Prototype report.html")).toBeTruthy();
  });

  it("shows the next screen to approve after approving one, and the gate leads back to the prototype", async () => {
    stubApi(() => ({ status: 200, body: inDesign(["export.html"]) }));
    let current = inDesign([]);
    const page = () => <ChangeRequestPage project={project} view={current} onChanged={(v) => { current = v; rerender(page()); }} />;
    const { rerender } = render(page());
    expect(screen.getByTitle("Prototype export.html")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approve screen export.html" }));
    expect(await screen.findByTitle("Prototype report.html")).toBeTruthy();
    const gate = within(screen.getByRole("region", { name: "Gate" }));
    expect(gate.queryByRole("button", { name: "Review the screens" })).toBeNull();
    fireEvent.click(within(screen.getByRole("group", { name: "Screens" })).getByRole("button", { name: /export/ }));
    fireEvent.click(screen.getByRole("tab", { name: "requirements.md" }));
    fireEvent.click(gate.getByRole("button", { name: "Review the screens" }));
    expect(openTab()).toBe("Prototype");
    expect(screen.getByTitle("Prototype report.html")).toBeTruthy();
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
    render(<ChangeRequestPage project={project} view={design} onChanged={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "Approve screen export.html" }));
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
    const { rerender } = render(<ChangeRequestRoute project={project} number={1} now={1} onChanged={() => undefined} />);
    gets[0]?.(inReview);
    const approve = await screen.findByRole("button", { name: /Approve/ });
    rerender(<ChangeRequestRoute project={project} number={1} now={2} onChanged={() => undefined} />);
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
    render(<ChangeRequestPage project={project} view={done({ lastError: "The pull request was not opened: gh: not logged in" })} onChanged={changed} />);
    expect(screen.getByText("The pull request was not opened: gh: not logged in")).toBeTruthy();
    // A double click sends one request.
    fireEvent.click(screen.getByRole("button", { name: "Retry the pull request" }));
    fireEvent.click(screen.getByRole("button", { name: "Retry the pull request" }));
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(posts.map((p) => p.path)).toEqual(["/projects/p1/changes/1/pr"]);
  });

  const url = "https://github.com/me/shop/pull/9";

  it("goes to Execution after the last approval, also when the pull request failed, and stays after the others", async () => {
    for (const [from, returned, hash] of [
      [view("quick"), done({ status: "pr_open", prUrl: url }), "#/"],
      [view("quick"), done({ lastError: "The pull request was not opened: gh: not logged in" }), "#/"],
      [view("staged"), view("staged", { currentStage: "design", stages: [stage("requirements", { status: "approved" }), stage("design", { status: "running" }), stage("backlog")] }), "#/changes/1"],
    ] as const) {
      location.hash = "#/changes/1";
      stubApi(() => ({ status: 200, body: returned }));
      const changed = vi.fn();
      render(<ChangeRequestPage project={project} view={from} onChanged={changed} />);
      fireEvent.click(screen.getByRole("button", { name: "Approve and continue" }));
      await waitFor(() => expect(changed).toHaveBeenCalledWith(returned));
      expect(location.hash).toBe(hash);
      cleanup();
    }
  });

  it("leaves the person where they went while the last approval was on its way", async () => {
    location.hash = "#/changes/1";
    stubApi(() => ({ status: 200, body: done({ status: "pr_open", prUrl: url }) }));
    const changed = vi.fn();
    render(<ChangeRequestPage project={project} view={view("quick")} onChanged={changed} />);
    fireEvent.click(screen.getByRole("button", { name: "Approve and continue" }));
    location.hash = "#/settings";
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(location.hash).toBe("#/settings");
  });

  it("discards the request only after the person confirms what that does", async () => {
    const posts = stubApi(() => ({ status: 200, body: view("quick", { status: "discarded" }) }));
    const changed = vi.fn();
    const confirm = vi.fn((_text: string) => false);
    vi.stubGlobal("confirm", confirm);
    render(<ChangeRequestPage project={project} view={view("quick")} onChanged={changed} />);
    fireEvent.click(screen.getByRole("button", { name: "Discard request" }));
    expect(confirm.mock.calls[0]?.[0]).toContain("branch stays");
    expect(posts).toEqual([]);
    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Discard request" }));
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(posts.map((p) => p.path)).toEqual(["/projects/p1/changes/1/discard"]);
  });

  it("says so when discarding fails", async () => {
    stubApi(() => ({ status: 409, body: { error: "change_refused", message: "CR-001's pull request already merged" } }));
    vi.stubGlobal("confirm", () => true);
    render(<ChangeRequestPage project={project} view={view("quick")} onChanged={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "Discard request" }));
    expect((await screen.findByRole("alert")).textContent).toContain("already merged");
  });

  it("shows a discarded or merged request with nothing left to decide", () => {
    stubApi(() => ({ status: 200, body: {} }));
    const { rerender } = render(<ChangeRequestPage project={project} view={view("quick", { status: "discarded" })} onChanged={() => undefined} />);
    expect(screen.getByText(/This request was discarded/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Approve|Request changes|Discard/ })).toBeNull();
    rerender(<ChangeRequestPage project={project} view={done({ status: "merged", mergedAt: 5 })} onChanged={() => undefined} />);
    expect(screen.queryByRole("button", { name: "Discard request" })).toBeNull();
  });

  it("links the open pull request while Forge merges it, and says where the tasks are once merged", () => {
    stubApi(() => ({ status: 200, body: {} }));
    const { rerender } = render(<ChangeRequestPage project={project} view={done({ status: "pr_open", prUrl: url })} onChanged={() => undefined} />);
    expect(screen.getByRole("link", { name: "Change request PR" }).getAttribute("href")).toBe(url);
    expect(screen.getByText(/Forge merges its pull request and queues the tasks/)).toBeTruthy();
    expect(screen.queryByText(/Merge the pull request/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Try the merge again" })).toBeNull();
    rerender(<ChangeRequestPage project={project} view={done({ status: "merged", prUrl: url, mergedAt: 5 })} onChanged={() => undefined} />);
    expect(screen.getByText("Merged: its tasks are in Execution.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open Execution" }).getAttribute("href")).toBe("#/");
  });

  it("says why Forge could not merge, links the pull request, and tries again once per click", async () => {
    const posts = stubApi(() => ({ status: 409, body: { error: "change_refused", message: "GitHub still says no" } }));
    render(<ChangeRequestPage project={project} view={done({ status: "pr_open", prUrl: url, mergeBlocked: "The branch conflicts with main" })} onChanged={() => undefined} />);
    const outcome = within(screen.getByRole("region", { name: "Pull request" }));
    expect(outcome.getByText("The branch conflicts with main")).toBeTruthy();
    expect(outcome.getByRole("link", { name: "Open the pull request" }).getAttribute("href")).toBe(url);
    fireEvent.click(outcome.getByRole("button", { name: "Try the merge again" }));
    fireEvent.click(outcome.getByRole("button", { name: "Try the merge again" }));
    expect((await outcome.findByRole("alert")).textContent).toBe("GitHub still says no");
    expect(posts.map((p) => p.path)).toEqual(["/projects/p1/changes/1/merge"]);
  });
});
