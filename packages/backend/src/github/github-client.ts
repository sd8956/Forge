import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { MergeablePr } from "../domain/change-merge.js";
import type { PrSnapshot } from "./pr-diff.js";

const run = promisify(execFile);

export interface GitHubClient {
  snapshot(slug: string, prNumber: number): Promise<PrSnapshot>;
  /** Tail of the failed log of a GitHub Actions run, from a check's details URL. */
  failedCheckLog(slug: string, checkUrl: string | null): Promise<string | null>;
  /** Logins with write (push) access to the repository. */
  writers(slug: string): Promise<string[]>;
  /** What decides whether a PR can merge: its head, base, checks and files, or the commit that merged it. */
  mergeStatus(slug: string, prNumber: number): Promise<PrMergeStatus>;
  /** Merges a PR with a merge commit, only while its head is `headSha`; never bypasses GitHub's rules. */
  merge(slug: string, prNumber: number, headSha: string): Promise<void>;
  /** Closes an open PR without merging it; its branch stays. */
  close(slug: string, prNumber: number, comment: string): Promise<void>;
}

export type PrMergeStatus = MergeablePr | { state: "MERGED"; mergeCommit: string | null; baseRef: string; addedFiles: string[] };

export class GitHubError extends Error {
  /** `detail` is the first line gh printed, without its failure mark. */
  constructor(
    message: string,
    readonly detail: string = message,
  ) {
    super(message);
  }
}

const checkRollup = z.array(
  z.looseObject({
    __typename: z.string().optional(),
    name: z.string().optional(),
    workflowName: z.string().optional(),
    startedAt: z.string().nullable().optional(),
    context: z.string().optional(),
    status: z.string().optional(),
    conclusion: z.string().nullable().optional(),
    state: z.string().optional(),
    detailsUrl: z.string().nullable().optional(),
    targetUrl: z.string().nullable().optional(),
  }),
);

/** Check runs and commit statuses as one list; a commit status has only a state, kept as its conclusion. */
const toChecks = (rollup: z.infer<typeof checkRollup>): PrSnapshot["checks"] =>
  rollup.map((c) =>
    c.__typename === "StatusContext"
      ? { name: c.context ?? "status", status: "COMPLETED", conclusion: c.state ?? "", url: c.targetUrl ?? null }
      : { name: c.name ?? "check", status: c.status ?? "", conclusion: c.conclusion ?? "", url: c.detailsUrl ?? null },
  );

/** The latest run of each check: after a re-run GitHub may list the old one too. GitHub's own merge state covers the rest. */
function latestRuns(rollup: z.infer<typeof checkRollup>): z.infer<typeof checkRollup> {
  // A run that has not finished is always the latest: a queued one has no start time yet.
  const order = (check: (typeof rollup)[number]) => (check.status === "COMPLETED" ? (check.startedAt ?? "") : "9999");
  const latest = new Map<string, (typeof rollup)[number]>();
  for (const check of rollup) {
    const key = JSON.stringify([check.__typename, check.workflowName, check.name ?? check.context]);
    const other = latest.get(key);
    if (!other || order(check) >= order(other)) latest.set(key, check);
  }
  return [...latest.values()];
}

const prView = z.object({
  state: z.enum(["OPEN", "MERGED", "CLOSED"]),
  headRefOid: z.string(),
  mergeable: z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]).optional(),
  baseRefName: z.string().optional(),
  baseRefOid: z.string().optional(),
  statusCheckRollup: checkRollup.default([]),
});

const mergeView = z.object({
  state: z.enum(["OPEN", "MERGED", "CLOSED"]),
  isDraft: z.boolean(),
  headRefOid: z.string(),
  baseRefName: z.string(),
  baseRefOid: z.string(),
  mergeable: z.string(),
  mergeStateStatus: z.string(),
  mergeCommit: z.object({ oid: z.string() }).nullable(),
  changedFiles: z.number(),
  statusCheckRollup: checkRollup.nullable(),
});
const changedFile = z.object({ path: z.string(), previousPath: z.string().nullable(), status: z.string() });

const comment = z.object({ id: z.number(), login: z.string(), body: z.string().nullable(), url: z.string() });
const reviewComment = comment.extend({ path: z.string().nullable(), line: z.number().nullable() });
const review = comment.extend({ state: z.string() });

/** `gh api --paginate --jq '.[] | {...}'` prints one compact JSON object per line. */
function lines<T>(stdout: string, schema: z.ZodType<T>): T[] {
  return stdout
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => schema.parse(JSON.parse(l)));
}

/** A `gh` that hangs must not hold the requests waiting behind it. */
export const GH_TIMEOUT_MS = 120_000;

/** GitHub through the `gh` CLI, so Forge reuses the person's existing GitHub login. */
export class GhCliClient implements GitHubClient {
  constructor(private readonly ghBin = "gh") {}

  async snapshot(slug: string, prNumber: number): Promise<PrSnapshot> {
    const view = prView.parse(JSON.parse(await this.gh(["pr", "view", String(prNumber), "--repo", slug, "--json", "state,headRefOid,statusCheckRollup,mergeable,baseRefName,baseRefOid"])));
    const pull = `repos/${slug}/pulls/${prNumber}`;
    const [reviewComments, issueComments, reviews] = await Promise.all([
      this.gh(["api", `${pull}/comments`, "--paginate", "--jq", ".[] | {id, login: .user.login, body, path, line: (.line // .original_line), url: .html_url}"]),
      this.gh(["api", `repos/${slug}/issues/${prNumber}/comments`, "--paginate", "--jq", ".[] | {id, login: .user.login, body, url: .html_url}"]),
      this.gh(["api", `${pull}/reviews`, "--paginate", "--jq", ".[] | {id, login: .user.login, body, state, url: .html_url}"]),
    ]);
    return {
      state: view.state,
      headSha: view.headRefOid,
      checks: toChecks(view.statusCheckRollup),
      reviewComments: lines(reviewComments, reviewComment).map((c) => ({ ...c, body: c.body ?? "" })),
      issueComments: lines(issueComments, comment).map((c) => ({ ...c, body: c.body ?? "" })),
      reviews: lines(reviews, review).map((c) => ({ ...c, body: c.body ?? "" })),
      mergeable: view.mergeable,
      baseRef: view.baseRefName,
      baseSha: view.baseRefOid,
    };
  }

  async mergeStatus(slug: string, prNumber: number): Promise<PrMergeStatus> {
    const fields = "state,isDraft,headRefOid,baseRefName,baseRefOid,mergeable,mergeStateStatus,mergeCommit,changedFiles,statusCheckRollup";
    const view = mergeView.parse(JSON.parse(await this.gh(["pr", "view", String(prNumber), "--repo", slug, "--json", fields])));
    // `gh pr view --json files` stops at 100 files; the API lists every page.
    const files = lines(await this.gh(["api", `repos/${slug}/pulls/${prNumber}/files`, "--paginate", "--jq", ".[] | {path: .filename, previousPath: (.previous_filename // null), status}"]), changedFile);
    if (view.state === "MERGED") {
      return { state: "MERGED", mergeCommit: view.mergeCommit?.oid ?? null, baseRef: view.baseRefName, addedFiles: files.filter((f) => f.status === "added").map((f) => f.path) };
    }
    return {
      state: view.state,
      draft: view.isDraft,
      headSha: view.headRefOid,
      baseRef: view.baseRefName,
      baseSha: view.baseRefOid,
      mergeable: view.mergeable,
      mergeState: view.mergeStateStatus,
      checks: toChecks(latestRuns(view.statusCheckRollup ?? [])),
      files: files.map(({ path, previousPath }) => ({ path, previousPath })),
      changedFiles: view.changedFiles,
    };
  }

  async merge(slug: string, prNumber: number, headSha: string): Promise<void> {
    await this.gh(["pr", "merge", String(prNumber), "--repo", slug, "--merge", "--match-head-commit", headSha]);
  }

  /** Closes an open PR without merging it; its branch stays. */
  async close(slug: string, prNumber: number, comment: string): Promise<void> {
    await this.gh(["pr", "close", String(prNumber), "--repo", slug, "--comment", comment]);
  }

  async writers(slug: string): Promise<string[]> {
    const out = await this.gh(["api", `repos/${slug}/collaborators`, "--paginate", "--jq", ".[] | {login, push: .permissions.push}"]);
    return lines(out, z.object({ login: z.string(), push: z.boolean().nullable() }))
      .filter((c) => c.push)
      .map((c) => c.login);
  }

  async failedCheckLog(slug: string, checkUrl: string | null): Promise<string | null> {
    const runId = /\/actions\/runs\/(\d+)/.exec(checkUrl ?? "")?.[1];
    if (!runId) return null;
    try {
      return (await this.gh(["run", "view", runId, "--repo", slug, "--log-failed"])).slice(-4000);
    } catch {
      return null;
    }
  }

  private async gh(args: string[]): Promise<string> {
    try {
      return (await run(this.ghBin, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: GH_TIMEOUT_MS })).stdout;
    } catch (error) {
      // gh prints nothing when it could not run at all.
      const stderr = ((error as { stderr?: string }).stderr ?? "").trim() || String(error);
      const detail = stderr.split("\n")[0]!.replace(/^[X✗!]\s+/, "").slice(0, 300);
      throw new GitHubError(`gh ${args.slice(0, 3).join(" ")} failed: ${stderr.slice(0, 300)}`, detail);
    }
  }
}
