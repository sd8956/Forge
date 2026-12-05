import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DefinitionView, Project } from "./api.js";
import { App } from "./App.js";

const projects: Project[] = [{ id: "p1", name: "shop", repoPath: "/code/shop", remote: null, defaultBranch: "main" }];

const definitionOf = (projectId: string, idea: string): DefinitionView => ({
  projectId,
  repoPath: `/code/${projectId}`,
  worktreePath: `/code/${projectId}/.worktrees/definition`,
  branch: "forge/definition",
  idea,
  mode: "new",
  prUrl: null,
  files: [],
  fileVersions: {},
  mergedAt: null,
  prototypeScreens: [],
  stages: (["intake", "requirements", "architecture", "test_strategy", "design", "backlog"] as const).map((stage) => ({
    stage,
    status: stage === "intake" ? "running" : "pending",
    summary: null,
    stepId: null,
    feedback: null,
    lastError: null,
    approvedScreens: [],
    approvedAt: null,
    commit: null,
  })),
});

/** Answers the panel's requests from a table and records the requests that change something. */
function stubApi(routes: Record<string, () => unknown>) {
  const posts: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init: RequestInit = {}) => {
      const key = `${init.method ?? "GET"} ${path}`;
      if (init.method === "POST") posts.push(`${key} ${typeof init.body === "string" ? init.body : ""}`);
      const route = routes[key];
      return Promise.resolve(route ? new Response(JSON.stringify(route()), { status: 200 }) : new Response('{"error":"not_found"}', { status: 404 }));
    }),
  );
  return posts;
}

beforeEach(() => {
  // The panel listens for backend events; tests have no backend.
  vi.stubGlobal(
    "WebSocket",
    class {
      onmessage: unknown = null;
      onclose: unknown = null;
      close() {}
    },
  );
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
});

describe("App new project entry", () => {
  it("opens the new project form from the picker while a defined project is selected, then shows the new definition", async () => {
    let list = [...projects];
    const posts = stubApi({
      "GET /projects": () => list,
      "GET /runs": () => [],
      "GET /projects/p1/backlog": () => [],
      "GET /projects/p1/plans": () => [],
      "GET /projects/p1/orchestrator": () => ({ session: null }),
      "GET /projects/p2/backlog": () => [],
      "GET /projects/p2/plans": () => [],
      "GET /projects/p2/orchestrator": () => ({ session: null }),
      "GET /definitions": () => [{ projectId: "p1", repoPath: "/code/shop", prUrl: null }],
      "GET /projects/p1/definition": () => definitionOf("p1", "The shop idea"),
      "GET /projects/p2/definition": () => definitionOf("p2", "A link shortener for a small team"),
      "POST /definitions": () => {
        list = [...projects, { id: "p2", name: "links", repoPath: "/code/links", remote: null, defaultBranch: "main" }];
        return definitionOf("p2", "A link shortener for a small team");
      },
    });
    location.hash = "#/definition";
    render(<App />);
    // The selected project has a definition, so the Definition page shows it and not the form.
    expect(await screen.findByText(/shop · The shop idea/)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Define a new project" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Project.*shop/ }));
    fireEvent.click(screen.getByRole("option", { name: "+ New project" }));
    expect(await screen.findByRole("heading", { name: "Define a new project" })).toBeTruthy();
    expect(location.hash).toBe("#/definition/new");
    expect(screen.getByRole("link", { name: "Definition" }).className).toBe("active");

    fireEvent.change(screen.getByLabelText("Repository path"), { target: { value: "/code/links" } });
    fireEvent.change(screen.getByLabelText("The idea, in your words"), { target: { value: "A link shortener for a small team" } });
    fireEvent.click(screen.getByRole("button", { name: "Start the definition" }));
    // The panel selects the new project and shows its definition.
    expect(await screen.findByText(/links · A link shortener/)).toBeTruthy();
    expect(location.hash).toBe("#/definition");
    expect(posts.some((p) => p.startsWith("POST /definitions"))).toBe(true);
  });

  it("still shows the form on the Definition page of a project without a definition", async () => {
    stubApi({
      "GET /projects": () => projects,
      "GET /runs": () => [],
      "GET /definitions": () => [],
    });
    location.hash = "#/definition";
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Define a new project" })).toBeTruthy();
  });
});
