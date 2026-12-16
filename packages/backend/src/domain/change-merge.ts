/** What GitHub reports about a change request's pull request, as the merge decision needs it. */
export interface MergeablePr {
  state: "OPEN" | "CLOSED";
  draft: boolean;
  headSha: string;
  baseRef: string;
  baseSha: string;
  /** MERGEABLE, CONFLICTING, or UNKNOWN while GitHub is still computing it. */
  mergeable: string;
  /** GitHub's mergeStateStatus: CLEAN, HAS_HOOKS, BLOCKED, BEHIND, DIRTY, UNSTABLE, UNKNOWN... */
  mergeState: string;
  checks: { name: string; status: string; conclusion: string }[];
  files: { path: string; previousPath: string | null }[];
  /** How many files GitHub says the diff has; `files` must list them all. */
  changedFiles: number;
}

export interface MergeFacts {
  /** Full commit the person's last approval produced. */
  approvedCommit: string;
  baseBranch: string;
  /** The PR opened moments ago: checks may exist and not be listed yet. */
  justOpened: boolean;
  /** Forge's last `gh pr merge` on what GitHub reported as `seen`; `error` is null when GitHub accepted it. */
  lastAttempt: MergeAttempt | null;
  pr: MergeablePr;
}

export interface MergeAttempt {
  seen: string;
  error: string | null;
}

export type MergeDecision = { action: "merge" } | { action: "wait" } | { action: "blocked"; reason: string };

/** The definition documents a change request writes; a diff that touches anything else is left for the person. */
const DOCUMENTS = [".factory/requirements.md", ".factory/backlog/", ".factory/changes/", ".factory/design/", ".factory/prototype/"];
const isDocument = (path: string) => DOCUMENTS.some((allowed) => (allowed.endsWith("/") ? path.startsWith(allowed) : path === allowed));

const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
/** A commit status (not a check run) that has not finished reports one of these as its state. */
const PENDING = new Set(["PENDING", "EXPECTED"]);
const isPending = (check: MergeablePr["checks"][number]) => check.status !== "COMPLETED" || PENDING.has(check.conclusion);

const list = (items: string[]) => (items.length > 3 ? `${items.slice(0, 3).join(", ")} and ${items.length - 3} more` : items.join(", "));
const blocked = (reason: string): MergeDecision => ({ action: "blocked", reason });

/** Everything a merge depends on, as one value: a refused merge is tried again only when it changes. */
export function mergeFingerprint(pr: MergeablePr): string {
  const checks = pr.checks.map((c) => `${c.name}:${c.status}:${c.conclusion}`).sort();
  return JSON.stringify([pr.state, pr.draft, pr.headSha, pr.baseRef, pr.baseSha, pr.mergeable, pr.mergeState, checks]);
}

/**
 * Whether Forge merges an approved change request now. It merges only the commit the person approved, only definition
 * documents, and only when GitHub allows it with every check passed; otherwise it waits for GitHub to finish, or says
 * what the person has to do. Pure.
 */
export function decideMerge({ approvedCommit, baseBranch, justOpened, lastAttempt, pr }: MergeFacts): MergeDecision {
  if (pr.state === "CLOSED") return blocked("The pull request was closed without merging; reopen it on GitHub, or discard the request.");
  if (pr.headSha !== approvedCommit) {
    return blocked(`The pull request changed after your approval: its last commit is ${pr.headSha.slice(0, 7)}, not the approved ${approvedCommit.slice(0, 7)}; review it and merge it on GitHub.`);
  }
  if (pr.baseRef !== baseBranch) return blocked(`The pull request merges into ${pr.baseRef}, not ${baseBranch}; change its base branch on GitHub.`);
  if (pr.files.length === 0 || pr.files.length !== pr.changedFiles) return blocked("GitHub did not list every file of the pull request; review it and merge it on GitHub.");
  const others = [...new Set(pr.files.flatMap((f) => [f.path, ...(f.previousPath ? [f.previousPath] : [])]).filter((path) => !isDocument(path)))];
  if (others.length) return blocked(`The pull request also changes ${list(others)}, which a change request does not write; review it and merge it on GitHub.`);
  if (pr.draft) return blocked("The pull request is a draft; mark it as ready for review on GitHub.");
  if (pr.mergeable === "CONFLICTING" || pr.mergeState === "DIRTY") return blocked(`The pull request conflicts with ${baseBranch}; resolve the conflict and merge it on GitHub.`);
  const failed = pr.checks.filter((c) => !isPending(c) && !PASSED.has(c.conclusion));
  if (failed.length) return blocked(`The pull request's check ${list(failed.map((c) => c.name))} failed; fix it or run it again on GitHub.`);

  if (pr.checks.some(isPending)) return { action: "wait" };
  if (pr.mergeable !== "MERGEABLE" || pr.mergeState === "UNKNOWN") return { action: "wait" };
  if (justOpened && pr.checks.length === 0) return { action: "wait" };

  if (pr.mergeState === "BLOCKED") return blocked(`${baseBranch} is protected on GitHub and the pull request does not meet its rules yet (a review, for example); merge it on GitHub.`);
  if (pr.mergeState === "BEHIND") return blocked(`The pull request is behind ${baseBranch} and GitHub asks for it to be up to date; update it and merge it on GitHub.`);
  if (pr.mergeState !== "CLEAN" && pr.mergeState !== "HAS_HOOKS") return blocked(`The pull request is not ready to merge: GitHub reports it as ${pr.mergeState.toLowerCase()}; check it on GitHub.`);

  if (lastAttempt && lastAttempt.seen === mergeFingerprint(pr)) return blocked(lastAttempt.error ?? "GitHub accepted the merge, but the pull request is still open; check it on GitHub.");
  return { action: "merge" };
}
