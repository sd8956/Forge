import type { UpdateOutcome } from "./decision.js";
import type { UpdateStatus } from "./self-update-service.js";

/** Outcomes that leave Forge on an older version than origin/main because something went wrong. */
const FAILED: readonly UpdateOutcome[] = ["update_failed", "check_failed", "fetch_failed", "waiting_for_fix"];

/** A few words after an outcome whose name alone does not say what happens next. */
const OUTCOME_NOTE: Partial<Record<UpdateOutcome, string>> = {
  waiting_for_fix: "waiting for a new commit on origin/main",
};

/** What `forge update status|check` prints, and its exit code: 1 when the last check failed or waits for a fix. */
export function updateReport(status: UpdateStatus): { text: string; exitCode: number } {
  const lines: string[] = [];
  const v = status.version;
  lines.push(v ? `Running ${v.commit.slice(0, 7)} ${v.subject} (${v.date})` : "Running version unknown: not a git clone");
  if (status.restartNeeded && status.head) {
    lines.push(`Restart needed: the code on disk (${status.head.slice(0, 7)}) is not the running version. Restart Forge to run it.`);
  }
  lines.push(status.intervalMs ? `Checks every ${Math.round(status.intervalMs / 1000)} s` : "Automatic checks are off");
  const last = status.lastCheck;
  if (!last) lines.push("Not checked yet.");
  else {
    const note = OUTCOME_NOTE[last.outcome];
    lines.push(`Last check ${new Date(last.at).toISOString()}: ${last.outcome}${note ? ` (${note})` : ""}`, last.detail);
  }
  return { text: lines.join("\n"), exitCode: last && FAILED.includes(last.outcome) ? 1 : 0 };
}
