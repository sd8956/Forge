import { execFile } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { gitIdentity } from "./project-setup.js";

const run = promisify(execFile);

/** git in `cwd`; rejects on a non-zero exit. */
export async function git(cwd: string, args: string[]): Promise<string> {
  return (await run("git", ["-C", cwd, ...args], { encoding: "utf8" })).stdout;
}

/** Commits the given paths if they changed; returns the short commit of HEAD. */
export async function commitPaths(cwd: string, paths: string[], message: string): Promise<string> {
  await git(cwd, ["add", "--", ...paths.filter((p) => p === "." || existsSync(join(cwd, p)))]);
  const staged = await git(cwd, ["diff", "--cached", "--quiet"]).then(() => false, () => true);
  if (staged) await git(cwd, [...(await gitIdentity(cwd)), "commit", "-q", "-m", message]);
  return (await git(cwd, ["rev-parse", "--short", "HEAD"])).trim();
}

/** Adds a pattern to `.git/info/exclude` (shared by every worktree), without touching tracked files. */
export function excludePattern(repoPath: string, pattern: string): void {
  const file = join(repoPath, ".git", "info", "exclude");
  try {
    const text = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (!text.split("\n").includes(pattern)) {
      appendFileSync(file, `${text.endsWith("\n") || !text ? "" : "\n"}${pattern}\n`);
    }
  } catch {
    // Not fatal: the path just shows up as untracked.
  }
}

/** The branch the clone has checked out (`main` when it cannot tell). */
export async function currentBranch(repoPath: string): Promise<string> {
  return (await git(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "main")).trim() || "main";
}
