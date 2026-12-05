import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DefinitionMode, DefinitionView } from "../api.js";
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

/** Answers the form's requests: the suggested mode per path, and the start of a definition. */
function stubApi(suggested: Record<string, { mode: DefinitionMode; codeFiles: number }>) {
  const posts: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init: RequestInit = {}) => {
      const url = new URL(path, "http://panel");
      if (init.method === "POST" && url.pathname === "/definitions") {
        const body = JSON.parse(typeof init.body === "string" ? init.body : "{}") as { mode: DefinitionMode };
        posts.push(body);
        return Promise.resolve(new Response(JSON.stringify(view(body.mode)), { status: 201 }));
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

describe("DefinitionPage", () => {
  it("shows whether the definition is for a new or an existing project", () => {
    const project = { id: "p1", name: "shop", repoPath: "/code/shop", remote: null, defaultBranch: "main" };
    stubApi({});
    const { rerender } = render(<DefinitionPage project={project} view={view("existing")} onChanged={() => undefined} />);
    expect(screen.getByTestId("definition-mode").textContent).toBe("Existing project");
    rerender(<DefinitionPage project={project} view={view("new")} onChanged={() => undefined} />);
    expect(screen.getByTestId("definition-mode").textContent).toBe("New project");
  });
});
