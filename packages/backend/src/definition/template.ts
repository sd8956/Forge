import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * What a new project gets: only files that are its own. Forge's agents, skills, pipeline and
 * step settings stay in Forge's plugin and reach every session through `--plugin-dir`.
 * `repo-conventions` is the one project-specific skill, so a new project starts with a generic
 * one that points to the architecture, and the Semgrep rules of the security step start as a copy
 * of Forge's that the project can extend.
 */
export const PROJECT_FILES = [".claude/skills/repo-conventions/SKILL.md", ".semgrep/forge.yml", ".gitignore"];

const GENERIC_CONVENTIONS = `---
name: repo-conventions
description: Coding conventions of this project. Read .factory/architecture.md and its ADRs before changing code. Use in the development step and whenever code is changed.
---

# Repository conventions

The conventions of this project live in \`.factory/architecture.md\` and \`.factory/adr/\`: layout, stack, API
conventions, how to run the build, lint and tests (\`.factory/project.yaml\` \`commands\`), and how commits are
written. Follow them; when they say nothing, keep changes small and consistent with the surrounding code.
`;

const GITIGNORE = [".worktrees/", ".factory/runs/", "node_modules/", "test-results/", "playwright-report/"];

export function writeProjectFiles(pluginDir: string, target: string): string[] {
  const conventions = join(target, ".claude", "skills", "repo-conventions", "SKILL.md");
  mkdirSync(dirname(conventions), { recursive: true });
  writeFileSync(conventions, GENERIC_CONVENTIONS);

  const rules = join(pluginDir, "forge", "semgrep", "forge.yml");
  const written = [".claude/skills/repo-conventions/SKILL.md"];
  if (existsSync(rules)) {
    cpSync(rules, join(target, ".semgrep", "forge.yml"));
    written.push(".semgrep/forge.yml");
  }

  const gitignore = join(target, ".gitignore");
  const lines = existsSync(gitignore) ? readFileSync(gitignore, "utf8").split("\n").filter(Boolean) : [];
  writeFileSync(gitignore, `${[...new Set([...lines, ...GITIGNORE])].join("\n")}\n`);
  return [...written, ".gitignore"];
}
