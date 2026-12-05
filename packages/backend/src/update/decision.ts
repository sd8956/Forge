/** What a self-update check can end in. */
export const UPDATE_OUTCOMES = [
  "not_on_main",
  "local_changes",
  "fetch_failed",
  "diverged",
  "up_to_date",
  "updated",
  "restart_needed",
  "update_failed",
  /** origin/main still points at the commit whose update failed: automatic checks wait for a new one. */
  "waiting_for_fix",
  "check_failed",
] as const;
export type UpdateOutcome = (typeof UPDATE_OUTCOMES)[number];

export const UPDATE_BRANCH = "main";

export interface RepoFacts {
  /** Current branch, or null on a detached HEAD. */
  branch: string | null;
  /** `git status --porcelain` lines. */
  dirty: string[];
  /** Commits on HEAD that origin/main does not have, and the other way round. */
  ahead: number;
  behind: number;
}

export type UpdateDecision = { action: "skip"; outcome: UpdateOutcome; detail: string } | { action: "update"; behind: number };

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * The checks that need no network: Forge updates only the development clone on `main` with a clean tree,
 * so a person's work on another branch, or uncommitted changes, are never touched.
 */
export function preflight(facts: Pick<RepoFacts, "branch" | "dirty">): UpdateDecision | null {
  if (facts.branch !== UPDATE_BRANCH) {
    const where = facts.branch === null ? "On a detached HEAD" : `On branch ${facts.branch}`;
    return { action: "skip", outcome: "not_on_main", detail: `${where}, not ${UPDATE_BRANCH}: Forge updates itself only on ${UPDATE_BRANCH}.` };
  }
  if (facts.dirty.length > 0) {
    const files = facts.dirty.slice(0, 3).map((line) => line.slice(3));
    const more = facts.dirty.length > 3 ? ", …" : "";
    return {
      action: "skip",
      outcome: "local_changes",
      detail: `${plural(facts.dirty.length, "local change")} (${files.join(", ")}${more}): commit or discard them so Forge can update.`,
    };
  }
  return null;
}

/** Whether to fast-forward `main` to `origin/main`, or why not. Pure: the facts come from git. */
export function decideUpdate(facts: RepoFacts): UpdateDecision {
  const skip = preflight(facts);
  if (skip) return skip;
  if (facts.ahead > 0) {
    return {
      action: "skip",
      outcome: "diverged",
      detail: `${UPDATE_BRANCH} has ${plural(facts.ahead, "commit")} not on origin/${UPDATE_BRANCH} (and is ${facts.behind} behind): Forge does not merge or rebase, push or reset ${UPDATE_BRANCH} by hand.`,
    };
  }
  if (facts.behind === 0) return { action: "skip", outcome: "up_to_date", detail: `${UPDATE_BRANCH} is up to date with origin/${UPDATE_BRANCH}.` };
  return { action: "update", behind: facts.behind };
}
