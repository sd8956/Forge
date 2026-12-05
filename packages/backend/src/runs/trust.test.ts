import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isTrusted, trustFolder } from "./trust.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const scratch = () => {
  const root = mkdtempSync(join(tmpdir(), "forge-trust-"));
  roots.push(root);
  return root;
};

describe("isTrusted", () => {
  it("reads the trust Claude Code stores for a folder or one of its parents", () => {
    const root = scratch();
    const file = join(root, "claude.json");
    expect(isTrusted(file, "/code/app")).toBe(false);
    writeFileSync(file, JSON.stringify({ projects: { "/code": { hasTrustDialogAccepted: true }, "/code/denied": { hasTrustDialogAccepted: false } } }));
    expect(isTrusted(file, "/code/app")).toBe(true);
    expect(isTrusted(file, "/code/denied/sub")).toBe(false);
    expect(isTrusted(file, "/other")).toBe(false);
  });
});

describe("trustFolder", () => {
  it("marks the folder trusted the way Claude Code stores it, keeping every other key", () => {
    const root = scratch();
    const file = join(root, "claude.json");
    const before = { numStartups: 7, theme: "dark", projects: { "/code/old": { hasTrustDialogAccepted: true, allowedTools: ["Bash"] }, "/code/app": { allowedTools: ["Read"], history: [] } } };
    writeFileSync(file, JSON.stringify(before), { mode: 0o600 });
    trustFolder(file, "/code/app");
    const after = JSON.parse(readFileSync(file, "utf8")) as typeof before & { projects: Record<string, unknown> };
    expect(after).toEqual({ ...before, projects: { ...before.projects, "/code/app": { allowedTools: ["Read"], history: [], hasTrustDialogAccepted: true } } });
    expect(isTrusted(file, "/code/app")).toBe(true);
    // Written atomically: no temporary file is left next to it, and its permissions stay.
    expect(readdirSync(root)).toEqual(["claude.json"]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("creates the file when Claude Code has none yet", () => {
    const root = scratch();
    const file = join(root, "claude.json");
    trustFolder(file, "/code/new");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ projects: { "/code/new": { hasTrustDialogAccepted: true } } });
  });

  it("writes through a symlinked config, keeping the link (dotfiles setups)", () => {
    const root = scratch();
    const real = join(root, "dotfiles-claude.json");
    const link = join(root, "claude.json");
    writeFileSync(real, JSON.stringify({ theme: "dark" }));
    symlinkSync(real, link);
    trustFolder(link, "/code/app");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, "utf8"))).toEqual({ theme: "dark", projects: { "/code/app": { hasTrustDialogAccepted: true } } });
  });

  it("keeps a dangling symlinked config a link, creating the file it points to", () => {
    const root = scratch();
    const real = join(root, "dotfiles", "claude.json");
    mkdirSync(join(root, "dotfiles"));
    const link = join(root, "claude.json");
    symlinkSync(real, link);
    trustFolder(link, "/code/app");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, "utf8"))).toEqual({ projects: { "/code/app": { hasTrustDialogAccepted: true } } });
  });

  it("never overwrites a file it cannot read as JSON", () => {
    const root = scratch();
    const file = join(root, "claude.json");
    writeFileSync(file, "{ not json");
    expect(() => trustFolder(file, "/code/app")).toThrow(/cannot read/);
    expect(readFileSync(file, "utf8")).toBe("{ not json");
  });
});
