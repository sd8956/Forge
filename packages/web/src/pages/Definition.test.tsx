import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DefinitionMode, DefinitionModeSuggestion, DefinitionView, FolderStatus, ProjectSetupReport } from "../api.js";
import { DefinitionPage, StartDefinition } from "./Definition.js";

const view = (mode: DefinitionMode): DefinitionView => ({
  projectId: "p1",
  repoPath: "/code/shop",
  worktreePath: "/code/shop/.worktrees/definition",
  branch: "forge/definition",
  idea: "Add a CSV export of the orders",
  mode,
  prUrl: null,
  files: [],
  fileVersions: {},
  mergedAt: null,
  prototypeScreens: [],
  stages: (["intake", "requirements", "architecture", "test_strategy", "design", "backlog"] as const).map((stage) => ({
    stage,
    status: stage === "intake" ? "in_review" : "pending",
    summary: null,
    stepId: null,
    feedback: null,
    lastError: null,
    approvedScreens: [],
    approvedAt: null,
    commit: null,
  })),
});

/** Answers the form's requests: the suggested mode per path, the folder browser, and the start of a definition. */
function stubApi(suggested: Record<string, DefinitionModeSuggestion>, opts: { setup?: ProjectSetupReport; refuse?: string } = {}) {
  const posts: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init: RequestInit = {}) => {
      const url = new URL(path, "http://panel");
      if (init.method === "POST" && url.pathname === "/definitions") {
        const body = JSON.parse(typeof init.body === "string" ? init.body : "{}") as { mode: DefinitionMode };
        posts.push(body);
        if (opts.refuse) return Promise.resolve(new Response(JSON.stringify({ error: "definition_refused", message: opts.refuse }), { status: 409 }));
        return Promise.resolve(new Response(JSON.stringify({ ...view(body.mode), ...(opts.setup ? { setup: opts.setup } : {}) }), { status: 201 }));
      }
      if (url.pathname === "/fs/dirs" && init.method === "POST") {
        const body = JSON.parse(typeof init.body === "string" ? init.body : "{}") as { parent: string; name: string };
        return Promise.resolve(new Response(JSON.stringify({ name: body.name, path: `${body.parent}/${body.name}`, git: false, defined: false }), { status: 201 }));
      }
      if (url.pathname === "/fs/dirs") {
        const listing = { path: "/home/me", parent: "/home", truncated: false, entries: [{ name: "shop", path: "/home/me/shop", git: true, defined: false }] };
        return Promise.resolve(new Response(JSON.stringify(listing), { status: 200 }));
      }
      if (url.pathname === "/definitions/mode") {
        const answer = suggested[url.searchParams.get("path") ?? ""] ?? { mode: "new", codeFiles: 0 };
        return Promise.resolve(new Response(JSON.stringify(answer), { status: 200 }));
      }
      return Promise.resolve(new Response('{"error":"not_found"}', { status: 404 }));
    }),
  );
  return posts;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const fill = (path: string) => {
  fireEvent.change(screen.getByLabelText("Repository path"), { target: { value: path } });
  fireEvent.change(screen.getByLabelText("The idea, in your words"), { target: { value: "Add a CSV export of the orders" } });
};

describe("StartDefinition", () => {
  it("suggests an existing project for a repository with code, and the person can change it", async () => {
    const posts = stubApi({ "/code/shop": { mode: "existing", codeFiles: 42 } });
    const started = vi.fn();
    render(<StartDefinition onStarted={started} />);
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "New project" }).checked).toBe(true);
    fill("/code/shop");
    await waitFor(() => expect(screen.getByRole<HTMLInputElement>("radio", { name: "Existing project (it already has code)" }).checked).toBe(true));
    expect(screen.getByText(/tracks 42 files besides README/)).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "New project" }));
    fireEvent.click(screen.getByRole("button", { name: "Start the definition" }));
    await waitFor(() => expect(started).toHaveBeenCalled());
    expect(posts).toEqual([{ path: "/code/shop", idea: "Add a CSV export of the orders", mode: "new" }]);
  });

  it("suggests a new project for an empty repository and sends the mode the person picks", async () => {
    const posts = stubApi({});
    render(<StartDefinition onStarted={() => undefined} />);
    fill("/code/empty");
    await screen.findByText(/no code yet/);
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "New project" }).checked).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: "Existing project (it already has code)" }));
    fireEvent.click(screen.getByRole("button", { name: "Start the definition" }));
    await waitFor(() => expect(posts).toEqual([{ path: "/code/empty", idea: "Add a CSV export of the orders", mode: "existing" }]));
  });
});

const folder = (status: Partial<FolderStatus>): FolderStatus => ({ exists: true, git: true, empty: false, origin: false, trusted: true, ...status });
const plan = () => within(screen.getByRole("list", { name: "What Forge will do" })).getAllByRole("listitem").map((li) => li.textContent);

describe("StartDefinition setup", () => {
  it("browses to a folder, creates a new one that fills the path, and says what Forge will set up", async () => {
    const posts = stubApi({ "/home/me/new-app": { mode: "new", codeFiles: 0, folder: folder({ exists: false, git: false, trusted: false }) } });
    render(<StartDefinition onStarted={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "Browse" }));
    await screen.findByRole("option", { name: "shop" });
    fireEvent.click(screen.getByRole("button", { name: "New folder" }));
    fireEvent.change(screen.getByLabelText("New folder name"), { target: { value: "new-app" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>("Repository path").value).toBe("/home/me/new-app"));
    expect(screen.queryByRole("region", { name: "Folder browser" })).toBeNull();
    fireEvent.change(screen.getByLabelText("The idea, in your words"), { target: { value: "Add a CSV export of the orders" } });
    // Forge created the folder: it offers to trust it, checked by default.
    const trust = await screen.findByRole<HTMLInputElement>("checkbox", { name: "Trust this folder in Claude Code" });
    expect(trust.checked).toBe(true);
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "None" }).checked).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: "Private" }));
    expect(plan()).toEqual([
      "Create the folder new-app in /home/me",
      "Run git init (branch main), add a README.md and make the first commit",
      "Create the private GitHub repository new-app with gh and push to it",
      "Trust the folder in Claude Code",
      "Add Forge's conventions on the forge/definition branch and start the intake session",
    ]);
    fireEvent.click(trust);
    expect(plan()).not.toContain("Trust the folder in Claude Code");
    fireEvent.click(trust);
    fireEvent.click(screen.getByRole("button", { name: "Start the definition" }));
    await waitFor(() => expect(posts).toEqual([{ path: "/home/me/new-app", idea: "Add a CSV export of the orders", mode: "new", github: "private", trust: true }]));
  });

  it("selecting a folder fills the path and refreshes the suggested mode, even after the person picked one", async () => {
    stubApi({ "/home/me": { mode: "existing", codeFiles: 3, folder: folder({}) } });
    render(<StartDefinition onStarted={() => undefined} />);
    fireEvent.click(screen.getByRole("radio", { name: "New project" }));
    fireEvent.click(screen.getByRole("button", { name: "Browse" }));
    await screen.findByRole("option", { name: "shop" });
    fireEvent.click(screen.getByRole("button", { name: "Use this folder" }));
    expect(screen.getByLabelText<HTMLInputElement>("Repository path").value).toBe("/home/me");
    expect(screen.queryByRole("region", { name: "Folder browser" })).toBeNull();
    await waitFor(() => expect(screen.getByRole<HTMLInputElement>("radio", { name: "Existing project (it already has code)" }).checked).toBe(true));
  });

  it("offers no trust for a folder with files, and refuses a GitHub repository over an existing origin", async () => {
    stubApi({ "/code/shop": { mode: "new", codeFiles: 0, folder: folder({ origin: true, trusted: false }) } });
    render(<StartDefinition onStarted={() => undefined} />);
    fill("/code/shop");
    await screen.findByText(/already has an origin remote/);
    expect(screen.queryByRole("checkbox", { name: "Trust this folder in Claude Code" })).toBeNull();
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "Private" }).disabled).toBe(true);
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "Public" }).disabled).toBe(true);
    expect(plan()).toEqual(["Add Forge's conventions on the forge/definition branch and start the intake session"]);
  });

  it("shows the backend's refusal as an alert", async () => {
    stubApi({}, { refuse: "GitHub repository not created: HTTP 401: Bad credentials" });
    render(<StartDefinition onStarted={() => undefined} />);
    fill("/code/app");
    fireEvent.click(screen.getByRole("button", { name: "Start the definition" }));
    expect((await screen.findByRole("alert")).textContent).toBe("GitHub repository not created: HTTP 401: Bad credentials");
  });
});

describe("DefinitionPage", () => {
  it("says what Forge set up when the definition started", () => {
    const project = { id: "p1", name: "shop", repoPath: "/code/shop", remote: null, defaultBranch: "main" };
    stubApi({});
    const setup: ProjectSetupReport = { createdFolder: true, initializedGit: true, initialCommit: true, github: { visibility: "public", url: "https://github.com/me/shop" }, trusted: true };
    const { rerender } = render(<DefinitionPage project={project} view={{ ...view("new"), setup }} onChanged={() => undefined} />);
    const note = screen.getByRole("status", { name: "Project setup" });
    expect(note.textContent).toContain("Created the folder");
    expect(note.textContent).toContain("Ran git init with a README.md and the first commit");
    expect(within(note).getByRole("link", { name: "https://github.com/me/shop" })).toBeTruthy();
    expect(note.textContent).toContain("Trusted the folder in Claude Code");
    // A later view (without the report) keeps the note until the person dismisses it.
    rerender(<DefinitionPage project={project} view={view("new")} onChanged={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("status", { name: "Project setup" })).toBeNull();
  });

  it("shows whether the definition is for a new or an existing project", () => {
    const project = { id: "p1", name: "shop", repoPath: "/code/shop", remote: null, defaultBranch: "main" };
    stubApi({});
    const { rerender } = render(<DefinitionPage project={project} view={view("existing")} onChanged={() => undefined} />);
    expect(screen.getByTestId("definition-mode").textContent).toBe("Existing project");
    rerender(<DefinitionPage project={project} view={view("new")} onChanged={() => undefined} />);
    expect(screen.getByTestId("definition-mode").textContent).toBe("New project");
  });
});
