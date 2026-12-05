import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFolderRequest, folderListQuery } from "@forge/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createFolder, createGitHubRepository, folderStatus, githubRepoName, initRepository, listFolders, SetupError } from "./project-setup.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const scratch = () => {
  const root = mkdtempSync(join(tmpdir(), "forge-setup-"));
  roots.push(root);
  return root;
};
const git = (repo: string, ...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });

/**
 * A fake `gh` for `gh repo create`: it records its arguments, and with FAIL set it fails like gh does when the
 * name is taken (after adding the remote, to prove Forge leaves no partial remote behind). Otherwise it adds
 * `origin` as a local bare repository and pushes, like `--source --remote origin --push`.
 */
function fakeGh(root: string, fail?: string): { bin: string; calls: () => string[][]; origin: string } {
  const bin = join(root, "gh");
  const origin = join(root, "remote.git");
  const log = join(root, "gh-calls.jsonl");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const source = args[args.indexOf("--source") + 1];
execFileSync("git", ["-C", source, "remote", "add", "origin", ${JSON.stringify(origin)}]);
${fail ? `process.stderr.write(${JSON.stringify(fail)}); process.exit(1);` : ""}
execFileSync("git", ["-C", source, "push", "-q", "-u", "origin", "HEAD"]);
process.stdout.write("https://github.com/sd/" + args[2] + "\\n");
`,
  );
  chmodSync(bin, 0o755);
  return { bin, origin, calls: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) : []) };
}

describe("listFolders", () => {
  it("lists subdirectories only, says which are repositories and which are defined, and hides dot-folders unless asked", () => {
    const root = scratch();
    mkdirSync(join(root, "beta", ".git"), { recursive: true });
    mkdirSync(join(root, "Alpha", ".factory"), { recursive: true });
    writeFileSync(join(root, "Alpha", ".factory", "project.yaml"), "name: alpha\n");
    mkdirSync(join(root, ".hidden"));
    writeFileSync(join(root, "notes.txt"), "a file\n");
    const listing = listFolders(root, { hidden: false });
    expect(listing).toEqual({
      path: root,
      parent: join(root, ".."),
      truncated: false,
      entries: [
        { name: "Alpha", path: join(root, "Alpha"), git: false, defined: true },
        { name: "beta", path: join(root, "beta"), git: true, defined: false },
      ],
    });
    expect(listFolders(root, { hidden: true }).entries.map((e) => e.name)).toEqual([".hidden", "Alpha", "beta"]);
  });

  it("caps the listing, stops at the filesystem root and refuses what is not a directory", () => {
    const root = scratch();
    for (let i = 0; i < 503; i++) mkdirSync(join(root, `d${String(i).padStart(3, "0")}`));
    const listing = listFolders(root, { hidden: false });
    expect(listing.entries).toHaveLength(500);
    expect(listing.truncated).toBe(true);
    expect(listFolders("/", { hidden: false }).parent).toBeNull();
    writeFileSync(join(root, "file"), "");
    expect(() => listFolders(join(root, "file"), { hidden: false })).toThrow(SetupError);
    expect(() => listFolders(join(root, "missing"), { hidden: false })).toThrow(/Not a directory/);
  });

  it("validates the query: relative paths are refused", () => {
    expect(folderListQuery.safeParse({ path: "code/app" }).success).toBe(false);
    expect(folderListQuery.parse({ path: "/code", hidden: "1" })).toEqual({ path: "/code", hidden: true });
    expect(folderListQuery.parse({})).toEqual({ hidden: false });
  });
});

describe("createFolder", () => {
  it("creates one child folder and returns it", () => {
    const root = scratch();
    expect(createFolder(root, "new-app")).toEqual({ name: "new-app", path: join(root, "new-app"), git: false, defined: false });
    expect(existsSync(join(root, "new-app"))).toBe(true);
    expect(() => createFolder(root, "new-app")).toThrow(/already exists/);
    expect(() => createFolder(join(root, "missing"), "x")).toThrow(/Not a directory/);
  });

  it("validates the name: no slashes, no dot-names, no leading dot unless hidden folders are shown, a reasonable length", () => {
    const ok = (name: string, hidden = false) => createFolderRequest.safeParse({ parent: "/code", name, hidden }).success;
    expect(ok("my-app")).toBe(true);
    for (const bad of ["a/b", "a\\b", "..", ".", "", "x".repeat(101), ".config"]) expect(ok(bad), bad).toBe(false);
    expect(ok(".config", true)).toBe(true);
    expect(createFolderRequest.safeParse({ parent: "code", name: "x" }).success).toBe(false);
  });
});

describe("initRepository", () => {
  it("initialises git on main with a README of the project and its idea, in a first commit", async () => {
    const root = scratch();
    const repo = join(root, "shortener");
    mkdirSync(repo);
    await initRepository(repo, "A link shortener for a small team.\nMore lines.");
    expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("main");
    expect(git(repo, "log", "--format=%s")).toBe("chore: start the project\n");
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("# shortener\n\nA link shortener for a small team.\n");
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it("keeps a README the folder already has and commits only it", async () => {
    const root = scratch();
    const repo = join(root, "app");
    mkdirSync(repo);
    writeFileSync(join(repo, "README.md"), "# Mine\n");
    writeFileSync(join(repo, "notes.txt"), "not mine to commit\n");
    await initRepository(repo, "An idea worth ten characters");
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("# Mine\n");
    expect(git(repo, "ls-files")).toBe("README.md\n");
  });
});

describe("folderStatus", () => {
  it("says whether the folder exists, is empty, is a repository with an origin, and is trusted", async () => {
    const root = scratch();
    const claude = join(root, "claude.json");
    expect(await folderStatus(join(root, "missing"), claude)).toEqual({ exists: false, git: false, empty: false, origin: false, trusted: false });
    mkdirSync(join(root, "empty"));
    expect(await folderStatus(join(root, "empty"), claude)).toMatchObject({ exists: true, empty: true, git: false });
    const repo = join(root, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "remote", "add", "origin", "git@github.com:o/r.git");
    writeFileSync(claude, JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true } } }));
    expect(await folderStatus(repo, claude)).toEqual({ exists: true, git: true, empty: false, origin: true, trusted: true });
  });
});

describe("createGitHubRepository", () => {
  const repoWithCommit = async (root: string, name = "shortener") => {
    const repo = join(root, name);
    mkdirSync(repo);
    await initRepository(repo, "A link shortener for a small team.");
    return repo;
  };

  it("creates a private or public repository from the folder's name, sets origin and pushes", async () => {
    const root = scratch();
    const repo = await repoWithCommit(root);
    const gh = fakeGh(root);
    expect(await createGitHubRepository(gh.bin, repo, "private")).toBe("https://github.com/sd/shortener");
    expect(gh.calls()).toEqual([["repo", "create", "shortener", "--private", "--source", repo, "--remote", "origin", "--push"]]);
    expect(git(repo, "remote", "get-url", "origin").trim()).toBe(gh.origin);
    expect(git(gh.origin, "log", "--format=%s", "main")).toBe("chore: start the project\n");

    const other = await repoWithCommit(root, "public-app");
    const gh2 = fakeGh(scratch());
    await createGitHubRepository(gh2.bin, other, "public");
    expect(gh2.calls()[0]).toContain("--public");
  });

  it("stops with gh's exact error and leaves no remote behind", async () => {
    const root = scratch();
    const repo = await repoWithCommit(root);
    const gh = fakeGh(root, "GraphQL: Name already exists on this account (createRepository)\n");
    await expect(createGitHubRepository(gh.bin, repo, "private")).rejects.toThrow("GitHub repository not created: GraphQL: Name already exists on this account (createRepository)");
    expect(git(repo, "remote")).toBe("");
    expect(git(repo, "log", "--format=%s")).toBe("chore: start the project\n");
  });

  it("refuses a folder that already has an origin, and keeps it", async () => {
    const root = scratch();
    const repo = await repoWithCommit(root);
    git(repo, "remote", "add", "origin", "git@github.com:o/mine.git");
    const gh = fakeGh(scratch());
    await expect(createGitHubRepository(gh.bin, repo, "public")).rejects.toThrow(/already has an origin remote/);
    expect(gh.calls()).toEqual([]);
    expect(git(repo, "remote", "get-url", "origin").trim()).toBe("git@github.com:o/mine.git");
  });

  it("says so when gh is not installed", async () => {
    const root = scratch();
    const repo = await repoWithCommit(root);
    await expect(createGitHubRepository(join(root, "no-gh"), repo, "private")).rejects.toThrow(/GitHub repository not created: .*ENOENT/);
  });

  it("takes a valid GitHub name from the folder, or refuses", () => {
    expect(githubRepoName("/code/my_app.v2")).toBe("my_app.v2");
    expect(() => githubRepoName("/code/my app")).toThrow(/cannot be a GitHub repository name/);
    // A leading dash would reach gh as an option, not as the repository name.
    expect(() => githubRepoName("/code/-h")).toThrow(/cannot be a GitHub repository name/);
    expect(() => githubRepoName("/code/--help")).toThrow(/cannot be a GitHub repository name/);
    expect(() => githubRepoName("/code/ñandú")).toThrow(SetupError);
  });
});
