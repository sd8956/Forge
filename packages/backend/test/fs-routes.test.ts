import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FolderEntry, FolderListing } from "@forge/shared";
import { afterEach, describe, expect, it } from "vitest";
import { startBackend } from "../src/app.js";
import { Api, removeScratch, scratch, StubMemory, testConfig } from "./helpers.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  const root = scratch();
  const backend = await startBackend(testConfig(root), { memory: new StubMemory() });
  cleanups.push(() => removeScratch(root));
  cleanups.push(() => backend.close());
  return { root, api: new Api(backend.url, backend.token) };
}

describe("folder browser routes", () => {
  it("lists the subdirectories of a folder, with the git and defined flags, and hides dot-folders unless asked", async () => {
    const { root, api } = await setup();
    const dir = join(root, "code");
    mkdirSync(join(dir, "app", ".git"), { recursive: true });
    mkdirSync(join(dir, "defined", ".factory"), { recursive: true });
    writeFileSync(join(dir, "defined", ".factory", "project.yaml"), "name: d\n");
    mkdirSync(join(dir, ".cache"));
    writeFileSync(join(dir, "file.txt"), "");
    const res = await api.request("GET", `/fs/dirs?path=${encodeURIComponent(dir)}`);
    expect(res).toEqual({
      status: 200,
      body: {
        path: dir,
        parent: root,
        truncated: false,
        entries: [
          { name: "app", path: join(dir, "app"), git: true, defined: false },
          { name: "defined", path: join(dir, "defined"), git: false, defined: true },
        ],
      },
    });
    const hidden = (await api.request("GET", `/fs/dirs?path=${encodeURIComponent(dir)}&hidden=1`)).body as FolderListing;
    expect(hidden.entries.map((e) => e.name)).toEqual([".cache", "app", "defined"]);
  });

  it("starts at the person's home, caps the listing, and refuses relative paths, files and requests without the token", async () => {
    const { root, api } = await setup();
    const home = join(root, "fake-home");
    mkdirSync(join(home, "projects"), { recursive: true });
    const previous = process.env.HOME;
    process.env.HOME = home;
    try {
      expect((await api.request("GET", "/fs/dirs")).body).toMatchObject({ path: home, entries: [{ name: "projects" }] });
    } finally {
      process.env.HOME = previous;
    }
    const many = join(root, "many");
    for (let i = 0; i < 510; i++) mkdirSync(join(many, `d${i}`), { recursive: true });
    const capped = (await api.request("GET", `/fs/dirs?path=${encodeURIComponent(many)}`)).body as FolderListing;
    expect(capped.entries).toHaveLength(500);
    expect(capped.truncated).toBe(true);
    expect((await api.request("GET", "/fs/dirs?path=code/app")).status).toBe(400);
    writeFileSync(join(root, "file"), "");
    expect(await api.request("GET", `/fs/dirs?path=${encodeURIComponent(join(root, "file"))}`)).toMatchObject({ status: 404, body: { message: expect.stringContaining("Not a directory") as string } });
    expect((await api.request("GET", `/fs/dirs?path=${encodeURIComponent(root)}`, undefined, null)).status).toBe(401);
    expect((await api.request("POST", "/fs/dirs", { parent: root, name: "x" }, null)).status).toBe(401);
    expect(existsSync(join(root, "x"))).toBe(false);
  });

  it("creates a new folder with a valid name inside an existing folder", async () => {
    const { root, api } = await setup();
    const created = await api.request("POST", "/fs/dirs", { parent: root, name: "new-app" });
    expect(created).toEqual({ status: 201, body: { name: "new-app", path: join(root, "new-app"), git: false, defined: false } satisfies FolderEntry });
    expect(existsSync(join(root, "new-app"))).toBe(true);
    expect(await api.request("POST", "/fs/dirs", { parent: root, name: "new-app" })).toMatchObject({ status: 409, body: { message: expect.stringContaining("already exists") as string } });
    for (const name of ["a/b", "..", ".secret", ""]) expect((await api.request("POST", "/fs/dirs", { parent: root, name })).status, name).toBe(400);
    expect((await api.request("POST", "/fs/dirs", { parent: "relative", name: "x" })).status).toBe(400);
    expect((await api.request("POST", "/fs/dirs", { parent: root, name: ".secret", hidden: true })).status).toBe(201);
  });
});
