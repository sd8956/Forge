import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeProjectFiles } from "./template.js";

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A plugin with Semgrep rules and an empty target, in a scratch directory outside the repo. */
function setup(files: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "forge-template-"));
  scratch.push(root);
  const plugin = join(root, "plugin");
  const target = join(root, "project");
  mkdirSync(join(plugin, "forge", "semgrep"), { recursive: true });
  writeFileSync(join(plugin, "forge", "semgrep", "forge.yml"), "rules: [forge]\n");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(target, path)), { recursive: true });
    writeFileSync(join(target, path), content);
  }
  mkdirSync(target, { recursive: true });
  const read = (path: string) => readFileSync(join(target, path), "utf8");
  return { plugin, target, read };
}

const PROJECT_OWN = {
  ".gitignore": "# build output\ndist/\n\nnode_modules/\n",
  ".semgrep/forge.yml": "rules: [project]\n",
  ".claude/skills/repo-conventions/SKILL.md": "---\nname: repo-conventions\n---\nOur own conventions.\n",
};

describe("writeProjectFiles", () => {
  it("writes a new project's files as before, merging an existing .gitignore", () => {
    const empty = setup();
    expect(writeProjectFiles(empty.plugin, empty.target)).toEqual([".claude/skills/repo-conventions/SKILL.md", ".semgrep/forge.yml", ".gitignore"]);
    expect(empty.read(".gitignore")).toBe(".worktrees/\n.factory/runs/\nnode_modules/\ntest-results/\nplaywright-report/\n");
    expect(empty.read(".semgrep/forge.yml")).toBe("rules: [forge]\n");
    expect(empty.read(".claude/skills/repo-conventions/SKILL.md")).toContain("name: repo-conventions");

    // New mode keeps replacing Forge's files, and rewrites .gitignore without blank lines or repeats.
    const owned = setup(PROJECT_OWN);
    writeProjectFiles(owned.plugin, owned.target, "new");
    expect(owned.read(".gitignore")).toBe("# build output\ndist/\nnode_modules/\n.worktrees/\n.factory/runs/\ntest-results/\nplaywright-report/\n");
    expect(owned.read(".semgrep/forge.yml")).toBe("rules: [forge]\n");
    expect(owned.read(".claude/skills/repo-conventions/SKILL.md")).toContain("Read .factory/architecture.md");
  });

  it("never overwrites an existing project's files: it appends missing .gitignore lines and keeps its rules and conventions", () => {
    const { plugin, target, read } = setup(PROJECT_OWN);
    expect(writeProjectFiles(plugin, target, "existing")).toEqual([".gitignore"]);
    expect(read(".gitignore")).toBe("# build output\ndist/\n\nnode_modules/\n.worktrees/\n.factory/runs/\ntest-results/\nplaywright-report/\n");
    expect(read(".semgrep/forge.yml")).toBe("rules: [project]\n");
    expect(read(".claude/skills/repo-conventions/SKILL.md")).toBe(PROJECT_OWN[".claude/skills/repo-conventions/SKILL.md"]);
  });

  it("adds what an existing project lacks, and nothing when it has it all", () => {
    const { plugin, target, read } = setup({ ".gitignore": "dist/" });
    expect(writeProjectFiles(plugin, target, "existing")).toEqual([".claude/skills/repo-conventions/SKILL.md", ".semgrep/forge.yml", ".gitignore"]);
    expect(read(".gitignore")).toBe("dist/\n.worktrees/\n.factory/runs/\nnode_modules/\ntest-results/\nplaywright-report/\n");
    expect(read(".semgrep/forge.yml")).toBe("rules: [forge]\n");
    expect(writeProjectFiles(plugin, target, "existing")).toEqual([]);
    expect(read(".gitignore")).toBe("dist/\n.worktrees/\n.factory/runs/\nnode_modules/\ntest-results/\nplaywright-report/\n");
  });

  it("keeps an existing project's repo-conventions skill even without a SKILL.md", () => {
    const { plugin, target } = setup({ ".claude/skills/repo-conventions/README.md": "ours\n" });
    expect(writeProjectFiles(plugin, target, "existing")).toEqual([".semgrep/forge.yml", ".gitignore"]);
  });
});
