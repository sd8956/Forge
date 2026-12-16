import type { ChangePath, ChangeRequestStatus, ChangeRequestSummary, ChangeRequestView, ChangeStage } from "./api.js";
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
};

export const changeStatus = (status: ChangeRequestStatus) => STATUS[status];

/** Open requests first, then merged ones; the newest first within each. */
export function byChangeOrder(a: ChangeRequestSummary, b: ChangeRequestSummary): number {
  const merged = (cr: ChangeRequestSummary) => (cr.status === "merged" ? 1 : 0);
  return merged(a) - merged(b) || b.number - a.number;
}

const TASK_FILE = /^\.factory\/(backlog\/(TASK-\d+)\.md)$/;

/**
 * The documents a change request shows, as paths relative to `.factory/`: its request, the requirements, the design
 * notes, and the TASK files that are not on the base branch yet (`backlogIds`, the clone's tasks). Once merged its
 * tasks are in the Backlog, so none is new.
 */
export function changeDocuments(view: ChangeRequestView, backlogIds: readonly string[]): { docs: string[]; tasks: string[] } {
  const known = new Set(backlogIds);
  const has = (path: string) => view.files.includes(`.factory/${path}`);
  const request = `changes/${view.code}.md`;
  const design = view.files.filter((f) => /^\.factory\/design\/[^/]+\.md$/.test(f)).map((f) => f.replace(".factory/", ""));
  const docs = [...(has(request) ? [request] : []), ...(has("requirements.md") ? ["requirements.md"] : []), ...(view.path === "staged" ? design : [])];
  const tasks = view.mergedAt
    ? []
    : view.files.flatMap((f) => {
        const match = TASK_FILE.exec(f);
        return match?.[1] && match[2] && !known.has(match[2]) ? [match[1]] : [];
      });
  return { docs, tasks };
}
