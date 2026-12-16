import type { ChangePath, ChangeRequestStatus, ChangeRequestSummary, ChangeRequestView, ChangeStage, ChangeStageView } from "./api.js";
import { PROTOTYPE } from "./definition.js";
import type { Tone } from "./status.js";

export const CHANGE_STAGE_LABELS: Record<ChangeStage, string> = {
  change: "Requirements and tasks",
  requirements: "Requirements",
  design: "UI design",
  backlog: "Backlog",
};

export const CHANGE_PATH_LABELS: Record<ChangePath, string> = { quick: "Quick", staged: "Staged" };

const STATUS: Record<ChangeRequestStatus, { tone: Tone; label: string }> = {
  in_progress: { tone: "running", label: "In progress" },
  escalation_proposed: { tone: "needs_attention", label: "Proposes Staged" },
  pr_open: { tone: "awaiting_review", label: "PR open" },
  merged: { tone: "done", label: "Merged" },
  discarded: { tone: "queued", label: "Discarded" },
};

export const changeStatus = (status: ChangeRequestStatus) => STATUS[status];

/** Still being defined or merged. The shared package has the same rule, but importing it here would bundle its schemas. */
export const isOpenChange = (status: ChangeRequestStatus) => status !== "merged" && status !== "discarded";

/** Open requests first, then merged and discarded ones; the newest first within each. */
export function byChangeOrder(a: ChangeRequestSummary, b: ChangeRequestSummary): number {
  const closed = (cr: ChangeRequestSummary) => (isOpenChange(cr.status) ? 0 : 1);
  return closed(a) - closed(b) || b.number - a.number;
}

/**
 * What an open change request is doing, in plain words for its card. The summary does not say whether a stage waits
 * for a review or failed, so the card adds `detail` (the request's view) when the request needs the person.
 */
export function changeProgress(cr: ChangeRequestSummary, detail: Pick<ChangeRequestView, "stages" | "lastError"> | null): string {
  if (cr.status === "escalation_proposed") return "Proposes Staged · waiting for your answer";
  if (cr.currentStage) {
    const label = CHANGE_STAGE_LABELS[cr.currentStage];
    if (!cr.needsPerson) return `${label} · in progress`;
    const stage = detail?.stages.find((s) => s.stage === cr.currentStage);
    if (stage?.status === "in_review") return `${label} · waiting for your review`;
    // Waiting for the person without a review: its session did not finish, and the person starts it again.
    return stage ? `${label} · stopped${stage.lastError ? `: ${stage.lastError}` : ""}` : `${label} · waiting for you`;
  }
  if (cr.mergeBlocked) return `Merge blocked: ${cr.mergeBlocked}`;
  if (cr.prUrl || cr.status === "pr_open") return "Merging its pull request";
  return cr.needsPerson ? (detail?.lastError ?? "Its pull request was not opened") : "Opening its pull request";
}

/** The tabs of what the request adds, before its whole documents. */
export const NEW_REQUIREMENTS = "New requirements";
export const NEW_TASKS = "New tasks";

const requestDocument = (view: ChangeRequestView) => `changes/${view.code}.md`;
const designDocuments = (view: ChangeRequestView) => view.files.filter((f) => /^\.factory\/design\/([^/]+\.md|tokens\.json)$/.test(f)).map((f) => f.replace(".factory/", ""));

/** The whole documents a change request shows, as paths relative to `.factory/`: its request, the requirements and the design notes. */
export function changeDocuments(view: ChangeRequestView): string[] {
  return [requestDocument(view), "requirements.md"].filter((path) => view.files.includes(`.factory/${path}`)).concat(view.path === "staged" ? designDocuments(view) : []);
}

/** The tabs a stage opens on, best first: what it produced, else what the request has so far. */
export function producedTabs(view: ChangeRequestView, stage: ChangeStageView): string[] {
  const before = [NEW_REQUIREMENTS, requestDocument(view)];
  switch (stage.stage) {
    case "requirements":
      return before;
    case "design":
      // A design with no new screens leaves only its notes to review.
      return [PROTOTYPE, ...(stage.status === "in_review" ? designDocuments(view) : []), ...before];
    default:
      return [NEW_TASKS, ...before];
  }
}
