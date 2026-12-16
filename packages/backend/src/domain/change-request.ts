import { isOpenChange, type ChangePath, type ChangeRequestStatus, type ChangeStage, type DefinitionStageStatus } from "@forge/shared";

const STAGES: Readonly<Record<ChangePath, readonly ChangeStage[]>> = {
  // One session writes the new FRs and tasks; one gate.
  quick: ["change"],
  // The definition's requirements, design (skippable with no screen changes) and backlog, one gate each.
  staged: ["requirements", "design", "backlog"],
};

/** The stages of a change request, in order. */
export function changeStages(path: ChangePath): readonly ChangeStage[] {
  return STAGES[path];
}

/** The stage after `stage` on the request's path; null after the last one or for a stage not on the path. */
export function nextChangeStage(path: ChangePath, stage: ChangeStage): ChangeStage | null {
  const stages = STAGES[path];
  const index = stages.indexOf(stage);
  return index < 0 ? null : (stages[index + 1] ?? null);
}

/** What each stage writes, under the worktree: a folder (ending in "/") or a file. Anything else keeps what was approved. */
const STAGE_FILES: Readonly<Record<ChangeStage, readonly string[]>> = {
  change: [".factory/requirements.md", ".factory/backlog/"],
  requirements: [".factory/requirements.md"],
  design: [".factory/design/", ".factory/prototype/"],
  backlog: [".factory/backlog/"],
};

export const changeStageFiles = (stage: ChangeStage) => STAGE_FILES[stage];
/** The files in them the panel shows at the stage's gate. */
const TASK_FILE = /^\.factory\/backlog\/TASK-\d{3,}\.md$/;
const REQUIREMENTS_FILE = /^\.factory\/requirements\.md$/;
const SHOWN: Readonly<Record<ChangeStage, readonly RegExp[]>> = {
  change: [REQUIREMENTS_FILE, TASK_FILE],
  requirements: [REQUIREMENTS_FILE],
  design: [/^\.factory\/design\/([^/]+\.md|tokens\.json)$/, /^\.factory\/prototype\/[^/]+\.html$/],
  backlog: [TASK_FILE],
};

/** The issues of the paths a stage changed that are not its own: its gate does not show them, so approving it must not take them. */
export function foreignChanges(stage: ChangeStage, changed: readonly string[]): string[] {
  return changed.filter((path) => !SHOWN[stage].some((shown) => shown.test(path))).map((path) => `${path} is not one of the ${stage} stage's files; put it back as it was`);
}

/** Step kind and agent of a change stage's session: Staged reuses the definition agents in change mode. */
export const changeStageKind = (stage: ChangeStage) => `def_${stage}` as const;
export const changeStageAgent = (stage: ChangeStage) => `forge-def-${stage}`;

/** `CR-001`: the request's code, also the task id of its sessions (session names carry a project key). */
export const changeCode = (n: number) => `CR-${String(n).padStart(3, "0")}`;
export const changeBranch = (n: number) => `forge/change-${String(n).padStart(3, "0")}`;
export const changeWorktreeName = (n: number) => `change-${String(n).padStart(3, "0")}`;

const TITLE_MAX = 60;

/** A short title from the request: its first sentence of the first line, capitalized, at most 60 characters. */
export function changeTitle(request: string): string {
  const line = request.trim().split("\n")[0]?.trim() ?? "";
  const sentence = (/^(.+?[.!?])(\s|$)/.exec(line)?.[1] ?? line).replace(/[.!?]+$/, "").trim();
  const capitalized = sentence.charAt(0).toUpperCase() + sentence.slice(1);
  if (capitalized.length <= TITLE_MAX) return capitalized;
  const cut = capitalized.slice(0, TITLE_MAX);
  const space = cut.lastIndexOf(" ");
  return `${(space > 20 ? cut.slice(0, space) : cut).replace(/[\s,;:]+$/, "")}…`;
}

export type ChangeRequestEvent = "escalate" | "accept_escalation" | "decline_escalation" | "open_pr" | "merge" | "discard";

const TRANSITIONS: Record<ChangeRequestStatus, Partial<Record<ChangeRequestEvent, ChangeRequestStatus>>> = {
  in_progress: { escalate: "escalation_proposed", open_pr: "pr_open", discard: "discarded" },
  // The person accepts (the request switches to Staged) or declines (the Quick stage runs again); either way it goes on.
  escalation_proposed: { accept_escalation: "in_progress", decline_escalation: "in_progress", discard: "discarded" },
  pr_open: { merge: "merged", discard: "discarded" },
  merged: {},
  discarded: {},
};

/** The only way a change request changes status; null when the event does not apply. */
export function nextChangeRequestStatus(from: ChangeRequestStatus, event: ChangeRequestEvent): ChangeRequestStatus | null {
  return TRANSITIONS[from][event] ?? null;
}

export interface ChangeProgress {
  status: ChangeRequestStatus;
  /** The stages of the request's path, in order. */
  stages: readonly { stage: ChangeStage; status: DefinitionStageStatus }[];
  mergeBlocked: string | null;
  /** Forge is starting a session or opening the pull request right now. */
  busy: boolean;
}

/** What an open change request waits for, and whether it is the person or Forge (or GitHub) that moves it; null once merged or discarded. */
export function changeWait({ status, stages, mergeBlocked, busy }: ChangeProgress): { on: "person" | "forge"; what: string } | null {
  if (!isOpenChange(status)) return null;
  if (status === "escalation_proposed") return { on: "person", what: "your answer to its proposal to switch to Staged" };
  if (status === "pr_open") return mergeBlocked ? { on: "person", what: `its pull request to merge (${mergeBlocked})` } : { on: "forge", what: "its pull request to merge" };
  const current = stages.find((s) => s.status !== "approved");
  if (!current) return busy ? { on: "forge", what: "its pull request to open" } : { on: "person", what: "you to open its pull request again" };
  if (current.status === "in_review") return { on: "person", what: `your review of its ${current.stage} stage` };
  if (current.status === "running" || busy) return { on: "forge", what: `its ${current.stage} session to finish` };
  return { on: "person", what: `you to start its ${current.stage} stage again` };
}
