import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FolderListing } from "../api.js";
import { FolderBrowser } from "./FolderBrowser.js";

/** A small filesystem: the home folder, its parent and a code folder, as the backend lists them. */
const TREE: Record<string, FolderListing> = {
  "/home/me": {
    path: "/home/me",
    parent: "/home",
    truncated: false,
    entries: [
      { name: "code", path: "/home/me/code", git: false, defined: false },
      { name: "notes", path: "/home/me/notes", git: true, defined: false },
    ],
  },
  "/home/me/code": { path: "/home/me/code", parent: "/home/me", truncated: false, entries: [{ name: "shop", path: "/home/me/code/shop", git: true, defined: true }] },
  "/home": { path: "/home", parent: "/", truncated: false, entries: [{ name: "me", path: "/home/me", git: false, defined: false }] },
};

function stubFs() {
  const requests: string[] = [];
  const created: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init: RequestInit = {}) => {
      const url = new URL(path, "http://panel");
      requests.push(`${init.method ?? "GET"} ${url.pathname}${url.search}`);
      if (url.pathname === "/fs/dirs" && init.method === "POST") {
        const body = JSON.parse(typeof init.body === "string" ? init.body : "{}") as { parent: string; name: string };
        created.push(body);
        if (body.name === "taken") return Promise.resolve(new Response(JSON.stringify({ message: "/home/me/taken already exists" }), { status: 409 }));
        return Promise.resolve(new Response(JSON.stringify({ name: body.name, path: `${body.parent}/${body.name}`, git: false, defined: false }), { status: 201 }));
      }
      if (url.pathname === "/fs/dirs") {
        const listing = TREE[url.searchParams.get("path") ?? "/home/me"];
        if (!listing) return Promise.resolve(new Response(JSON.stringify({ message: "Not a directory" }), { status: 404 }));
        const hidden = url.searchParams.get("hidden") === "1";
        return Promise.resolve(new Response(JSON.stringify(hidden ? { ...listing, entries: [{ name: ".config", path: `${listing.path}/.config`, git: false, defined: false }, ...listing.entries] } : listing), { status: 200 }));
      }
      return Promise.resolve(new Response("{}", { status: 404 }));
    }),
  );
  return { requests, created };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("FolderBrowser", () => {
  it("starts at home, opens folders with the keyboard or a click, goes up, and selects the folder it shows", async () => {
    stubFs();
    const selected = vi.fn();
    render(<FolderBrowser start={null} onSelect={selected} onClose={() => undefined} />);
    const list = await screen.findByRole("listbox", { name: "Folders" });
    expect(screen.getByTestId("folder-browser-path").textContent).toBe("/home/me");
    expect(within(list).getAllByRole("option").map((o) => o.getAttribute("aria-label"))).toEqual(["code", "notes"]);
    expect(within(list).getByRole("option", { name: "notes" }).textContent).toContain("git");
    // Arrow down to "notes", up to "code", Enter opens it.
    fireEvent.keyDown(list, { key: "ArrowDown" });
    fireEvent.keyDown(list, { key: "ArrowUp" });
    fireEvent.keyDown(list, { key: "Enter" });
    await waitFor(() => expect(screen.getByTestId("folder-browser-path").textContent).toBe("/home/me/code"));
    expect(screen.getByRole("option", { name: "shop" }).textContent).toContain("defined");
    fireEvent.click(screen.getByRole("button", { name: "Parent folder" }));
    await waitFor(() => expect(screen.getByTestId("folder-browser-path").textContent).toBe("/home/me"));
    fireEvent.click(screen.getByRole("option", { name: "code" }));
    await waitFor(() => expect(screen.getByTestId("folder-browser-path").textContent).toBe("/home/me/code"));
    fireEvent.click(screen.getByRole("button", { name: "Use this folder" }));
    expect(selected).toHaveBeenCalledWith("/home/me/code");
  });

  it("shows hidden folders only when asked, and starts at the given folder, or at home when it cannot be listed", async () => {
    const { requests } = stubFs();
    render(<FolderBrowser start="/missing/new-app" onSelect={() => undefined} onClose={() => undefined} />);
    await waitFor(() => expect(screen.getByTestId("folder-browser-path").textContent).toBe("/home/me"));
    expect(requests.slice(0, 2)).toEqual(["GET /fs/dirs?path=%2Fmissing%2Fnew-app", "GET /fs/dirs"]);
    expect(screen.queryByRole("option", { name: ".config" })).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "Show hidden folders" }));
    expect(await screen.findByRole("option", { name: ".config" })).toBeTruthy();
  });

  it("creates a new folder in the one it shows and selects it, and shows refusals as alerts", async () => {
    const { created } = stubFs();
    const selected = vi.fn();
    render(<FolderBrowser start="/home/me" onSelect={selected} onClose={() => undefined} />);
    await screen.findByRole("listbox", { name: "Folders" });
    fireEvent.click(screen.getByRole("button", { name: "New folder" }));
    fireEvent.change(screen.getByLabelText("New folder name"), { target: { value: "taken" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect((await screen.findByRole("alert")).textContent).toBe("/home/me/taken already exists");
    fireEvent.change(screen.getByLabelText("New folder name"), { target: { value: "new-app" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(selected).toHaveBeenCalledWith("/home/me/new-app"));
    expect(created).toEqual([
      { parent: "/home/me", name: "taken", hidden: false },
      { parent: "/home/me", name: "new-app", hidden: false },
    ]);
  });

  it("shows the folder clicked last even when an earlier listing answers later", async () => {
    let releaseSlow: () => void = () => undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string) => {
        const url = new URL(path, "http://panel");
        const listing = TREE[url.searchParams.get("path") ?? "/home/me"];
        const response = () => new Response(JSON.stringify(listing), { status: 200 });
        // The code folder answers only after the person has already gone up to /home.
        if (url.searchParams.get("path") === "/home/me/code") return new Promise<Response>((resolve) => (releaseSlow = () => resolve(response())));
        return Promise.resolve(response());
      }),
    );
    render(<FolderBrowser start={null} onSelect={() => undefined} onClose={() => undefined} />);
    await screen.findByRole("listbox", { name: "Folders" });
    fireEvent.click(screen.getByRole("option", { name: "code" }));
    fireEvent.click(screen.getByRole("button", { name: "Parent folder" }));
    await waitFor(() => expect(screen.getByTestId("folder-browser-path").textContent).toBe("/home"));
    releaseSlow();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId("folder-browser-path").textContent).toBe("/home");
  });

  it("closes with Escape", async () => {
    stubFs();
    const closed = vi.fn();
    render(<FolderBrowser start={null} onSelect={() => undefined} onClose={closed} />);
    fireEvent.keyDown(await screen.findByRole("listbox", { name: "Folders" }), { key: "Escape" });
    expect(closed).toHaveBeenCalled();
  });
});
