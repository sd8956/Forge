import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PreexistingFinding } from "./contracts.js";
import { lockfileHasPackage, preexistingCountIssues, verifyPreexistingOnBase } from "./security-base.js";

let repo: string;
let base: string;
const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" });
function write(rel: string, content: string) {
  mkdirSync(join(repo, rel, ".."), { recursive: true });
  writeFileSync(join(repo, rel), content);
}

const packageLock = (deps: Record<string, string>) =>
  JSON.stringify({
    name: "demo",
    lockfileVersion: 3,
    packages: { "": { name: "demo" }, ...Object.fromEntries(Object.entries(deps).map(([name, version]) => [`node_modules/${name}`, { version }])) },
  });

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "forge-security-base-"));
  git("init", "-q", "-b", "main");
  write("package-lock.json", packageLock({ express: "4.17.1", lodash: "4.17.20" }));
  write("src/app.js", "const a = 1;\nconst b = 2;\neval(input);\nconst c = 3;\n");
  write("src/view.js", "export const view = (t) => t;\nel.innerHTML = title;\n");
  git("add", ".");
  git("commit", "-qm", "base");
  base = git("rev-parse", "HEAD").trim();
  git("checkout", "-q", "-b", "feat/TASK-001");
  // The task bumps lodash, adds left-pad, rewrites line 3 of app.js, inserts a line above view.js's sink and adds a file.
  write("package-lock.json", packageLock({ express: "4.17.1", lodash: "4.17.21", "left-pad": "1.3.0" }));
  write("src/app.js", "const a = 1;\nconst b = 2;\neval(other);\nconst c = 3;\n");
  write("src/view.js", "import x from 'x';\nexport const view = (t) => t;\nel.innerHTML = title;\n");
  write("src/new.js", "eval(input);\n");
  git("add", ".");
  git("commit", "-qm", "task");
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

const dependency = (pkg: string, version: string, lockfile = "package-lock.json"): PreexistingFinding => ({
  severity: "high",
  kind: "dependency",
  package: pkg,
  version,
  lockfile,
  summary: `${pkg} has a known CVE`,
});
const code = (location: string): PreexistingFinding => ({ severity: "critical", kind: "code", location, summary: "eval of user input" });
const verify = (findings: PreexistingFinding[]) => verifyPreexistingOnBase(findings, { worktreePath: repo, baseCommit: base });

describe("verifyPreexistingOnBase", () => {
  it("accepts a dependency that is in the base lockfile at the same version", async () => {
    expect(await verify([dependency("express", "4.17.1")])).toEqual([]);
  });

  it("refuses a dependency the task added or whose version it bumped", async () => {
    expect(await verify([dependency("left-pad", "1.3.0"), dependency("lodash", "4.17.21")])).toEqual([
      "left-pad@1.3.0 is not in package-lock.json at the base commit; it was introduced by this task: count it in findings",
      "lodash@4.17.21 is not in package-lock.json at the base commit; it was introduced by this task: count it in findings",
    ]);
  });

  it("refuses a dependency the task removed, since it is not in the code under review", async () => {
    expect(await verify([dependency("lodash", "4.17.20")])).toEqual(["lodash@4.17.20 is not in package-lock.json in the worktree; list only findings on the code under review"]);
  });

  it("refuses a lockfile that is missing at the base or outside the worktree", async () => {
    expect(await verify([dependency("express", "4.17.1", "pnpm-lock.yaml"), dependency("express", "4.17.1", "../package-lock.json")])).toEqual([
      "express@4.17.1 is not in pnpm-lock.yaml at the base commit; it was introduced by this task: count it in findings",
      "preexisting_findings: lockfile ../package-lock.json must be a path relative to the worktree root",
    ]);
  });

  it("accepts a code finding on a line the task did not change, even when lines above it moved", async () => {
    expect(await verify([code("src/app.js:1"), code("src/view.js:3")])).toEqual([]);
  });

  it("refuses a code finding on a line the task changed or in a file the task added", async () => {
    expect(await verify([code("src/app.js:3"), code("src/new.js:1"), code("src/view.js:1")])).toEqual([
      "src/app.js:3 is not unchanged from the base; count it in findings",
      "src/new.js:1 is not unchanged from the base; count it in findings",
      "src/view.js:1 is not unchanged from the base; count it in findings",
    ]);
  });

  it("refuses a code finding that cites a folder instead of a file", async () => {
    expect(await verify([code("src:1")])).toEqual(["src:1 is not unchanged from the base; count it in findings"]);
  });

  it("refuses a code finding on an uncommitted change and a location that is not path:line inside the worktree", async () => {
    write("src/app.js", "const a = 2;\nconst b = 2;\neval(other);\nconst c = 3;\n");
    expect(await verify([code("src/app.js:1"), code("src/app.js:99"), code("src/app.js"), code("../outside.js:1")])).toEqual([
      "src/app.js:1 is not unchanged from the base; count it in findings",
      "src/app.js:99 is not unchanged from the base; count it in findings",
      "preexisting_findings: location src/app.js must be path:line, relative to the worktree root",
      "preexisting_findings: location ../outside.js:1 must be path:line, relative to the worktree root",
    ]);
  });

  it("refuses every entry when the base commit is unknown, and needs nothing when the list is empty", async () => {
    const noBase = { worktreePath: repo, baseCommit: undefined };
    expect(await verifyPreexistingOnBase([], noBase)).toEqual([]);
    expect(await verifyPreexistingOnBase([code("src/app.js:1")], noBase)).toEqual([
      "The backend could not find the base commit to verify preexisting_findings; count them in findings or report blocked",
    ]);
  });
});

describe("preexistingCountIssues", () => {
  it("requires the preexisting counts to match the list by severity", () => {
    const none = { critical: 0, high: 0, medium: 0, low: 0 };
    expect(preexistingCountIssues(undefined, [])).toEqual([]);
    expect(preexistingCountIssues({ ...none, high: 1 }, [dependency("express", "4.17.1")])).toEqual([]);
    expect(preexistingCountIssues({ ...none, high: 1 }, [])).toEqual([
      "preexisting.high is 1, but preexisting_findings lists 0 high findings; list every pre-existing finding with its evidence",
    ]);
    expect(preexistingCountIssues(undefined, [code("src/app.js:1")])).toEqual([
      "preexisting.critical is 0, but preexisting_findings lists 1 critical findings; list every pre-existing finding with its evidence",
    ]);
  });
});

describe("lockfileHasPackage", () => {
  it("reads pnpm-lock.yaml keys of every lockfile version, with scopes and peer suffixes", () => {
    const v9 = "packages:\n\n  express@4.17.1:\n    resolution: {integrity: x}\n\n  '@types/node@20.1.0':\n    resolution: {}\n\n  react-dom@18.2.0(react@18.2.0):\n    dependencies: {}\n";
    expect(lockfileHasPackage("pnpm-lock.yaml", v9, "express", "4.17.1")).toBe(true);
    expect(lockfileHasPackage("pnpm-lock.yaml", v9, "@types/node", "20.1.0")).toBe(true);
    expect(lockfileHasPackage("pnpm-lock.yaml", v9, "react-dom", "18.2.0")).toBe(true);
    expect(lockfileHasPackage("pnpm-lock.yaml", v9, "express", "4.17.2")).toBe(false);
    // A dependency line names a package and a version, but it is not an entry of that package at that version.
    expect(lockfileHasPackage("pnpm-lock.yaml", "  /express@4.17.1:\n    dependencies:\n      react: 18.2.0\n", "react", "18.2.0")).toBe(false);
    expect(lockfileHasPackage("pnpm-lock.yaml", "  /express@4.17.1:\n", "express", "4.17.1")).toBe(true);
    expect(lockfileHasPackage("pnpm-lock.yaml", "  /express/4.17.1:\n", "express", "4.17.1")).toBe(true);
    expect(lockfileHasPackage("pnpm-lock.yaml", "  /my-express@4.17.1:\n", "express", "4.17.1")).toBe(false);
  });

  it("reads package-lock.json v1 to v3 and npm-shrinkwrap.json, matching name and version of the same entry", () => {
    const v3 = JSON.stringify({ packages: { "": {}, "node_modules/a/node_modules/qs": { version: "6.5.2" }, "node_modules/express": { version: "4.17.1" } } });
    expect(lockfileHasPackage("package-lock.json", v3, "qs", "6.5.2")).toBe(true);
    expect(lockfileHasPackage("sub/npm-shrinkwrap.json", v3, "express", "4.17.1")).toBe(true);
    expect(lockfileHasPackage("package-lock.json", v3, "express", "6.5.2")).toBe(false);
    const v1 = JSON.stringify({ dependencies: { express: { version: "4.17.1", dependencies: { qs: { version: "6.5.2" } } } } });
    expect(lockfileHasPackage("package-lock.json", v1, "qs", "6.5.2")).toBe(true);
    expect(lockfileHasPackage("package-lock.json", v1, "qs", "4.17.1")).toBe(false);
    expect(lockfileHasPackage("package-lock.json", "not json", "qs", "6.5.2")).toBe(false);
  });

  it("reads yarn.lock classic and berry entries", () => {
    const classic = 'express@^4.17.0, express@~4.17.1:\n  version "4.17.1"\n  resolved "x"\n\n"@babel/core@^7.0.0":\n  version "7.1.0"\n';
    expect(lockfileHasPackage("yarn.lock", classic, "express", "4.17.1")).toBe(true);
    expect(lockfileHasPackage("yarn.lock", classic, "@babel/core", "7.1.0")).toBe(true);
    expect(lockfileHasPackage("yarn.lock", classic, "express", "7.1.0")).toBe(false);
    const berry = '"express@npm:^4.17.0":\n  version: 4.17.1\n  resolution: "express@npm:4.17.1"\n';
    expect(lockfileHasPackage("yarn.lock", berry, "express", "4.17.1")).toBe(true);
  });

  it("falls back to the name and the version on the same or the next line for other lockfiles", () => {
    const cargo = '[[package]]\nname = "serde"\nversion = "1.0.100"\n\n[[package]]\nname = "rand"\nversion = "0.8.5"\n';
    expect(lockfileHasPackage("Cargo.lock", cargo, "serde", "1.0.100")).toBe(true);
    expect(lockfileHasPackage("Cargo.lock", cargo, "serde", "0.8.5")).toBe(false);
    expect(lockfileHasPackage("requirements.txt", "django==3.2.1\n", "django", "3.2.1")).toBe(true);
    expect(lockfileHasPackage("go.sum", "github.com/x/y v1.2.3 h1:abc=\n", "github.com/x/y", "v1.2.3")).toBe(true);
  });
});
