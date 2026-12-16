import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { BaseSync } from "../runs/base-sync.js";
import { GH_TIMEOUT_MS } from "../github/github-client.js";
import { git } from "./stage-git.js";

/**
 * Pushes a docs branch (a definition or a change request) and opens its pull request with gh. A new repository has no
 * base branch on GitHub yet, and a PR needs one, so the base is pushed first when origin lacks it. Returns the PR URL.
 */
export async function openDocsPullRequest(opts: { ghBin: string; repoPath: string; worktreePath: string; base: string; branch: string; title: string; body: string }): Promise<string> {
  if (!(await git(opts.repoPath, ["ls-remote", "--heads", "origin", opts.base])).trim()) await git(opts.repoPath, ["push", "-q", "-u", "origin", opts.base]);
  await git(opts.worktreePath, ["push", "-q", "-u", "origin", opts.branch]);
  const existing = await findDocsPullRequest(opts.ghBin, opts.repoPath, opts.branch);
  if (existing) return existing;
  const { stdout } = await promisify(execFile)(opts.ghBin, ["pr", "create", "--base", opts.base, "--head", opts.branch, "--title", opts.title, "--body", opts.body], {
    cwd: opts.worktreePath,
    encoding: "utf8",
    timeout: GH_TIMEOUT_MS,
  });
  return /https:\/\/\S+/.exec(stdout)?.[0] ?? stdout.trim();
}

/**
 * The URL of the open PR of a docs branch, if there is one: GitHub may have created it although `gh pr create` failed
 * or never answered. A PR from a fork can have the same branch name, and is not it.
 */
export async function findDocsPullRequest(ghBin: string, repoPath: string, branch: string): Promise<string | null> {
  const args = ["pr", "list", "--head", branch, "--state", "open", "--json", "url,isCrossRepository", "--jq", "map(select(.isCrossRepository | not))[0].url // empty"];
  const { stdout } = await promisify(execFile)(ghBin, args, { cwd: repoPath, encoding: "utf8", timeout: GH_TIMEOUT_MS });
  return stdout.trim() || null;
}

/** `owner/repo` and the number of a GitHub pull request URL. */
export function pullRequestRef(url: string | null): { repo: string; number: number } | null {
  const match = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(url ?? "");
  return match ? { repo: match[1]!, number: Number(match[2]) } : null;
}

/** The error text of a failed git or gh call, kept short for an event. */
export const commandError = (error: unknown) => String((error as { stderr?: string }).stderr ?? error).slice(0, 500);

/**
 * After a docs PR merged: fast-forward the clone's base branch and drop the worktree. Refuses (and keeps the worktree)
 * when the clone cannot be updated, when the base branch does not have `mergeCommit` (if given) after the pull, or when
 * `.factory/project.yaml` is not there.
 */
export async function pullMergedDocs(baseSync: BaseSync, repoPath: string, base: string, worktreePath: string, mergeCommit: string | null = null): Promise<{ ok: true } | { ok: false; why: string }> {
  const synced = await baseSync.sync(repoPath, base);
  if (synced.status === "blocked") return { ok: false, why: synced.why };
  if (synced.status === "no_remote") return { ok: false, why: "the clone has no origin remote" };
  if (mergeCommit && !(await git(repoPath, ["merge-base", "--is-ancestor", mergeCommit, base]).then(() => true, () => false))) {
    return { ok: false, why: `${base} in the clone does not have the merge commit ${mergeCommit.slice(0, 7)}` };
  }
  if (!existsSync(join(repoPath, ".factory", "project.yaml"))) return { ok: false, why: `${base} has no .factory/project.yaml after the pull` };
  await git(repoPath, ["worktree", "remove", "--force", worktreePath]).catch(() => undefined);
  return { ok: true };
}
