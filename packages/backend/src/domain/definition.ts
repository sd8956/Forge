import type { DefinitionModeSuggestion, DefinitionStage, DefinitionStageStatus } from "@forge/shared";
import { DEFINITION_STAGES } from "@forge/shared";

export type DefinitionEvent = "start" | "report" | "session_failed" | "escalate" | "approve" | "request_changes";

const TRANSITIONS: Record<DefinitionStageStatus, Partial<Record<DefinitionEvent, DefinitionStageStatus>>> = {
  pending: { start: "running" },
  // A session that ends without a valid report goes back to pending, so a person can start it again. A Quick change
  // session that proposes Staged (escalate) waits there too, until the person accepts or declines.
  running: { report: "in_review", session_failed: "pending", escalate: "pending" },
  in_review: { approve: "approved", request_changes: "changes_requested" },
  changes_requested: { start: "running" },
  approved: {},
};

/** The only way a definition stage changes status; null when the event does not apply. */
export function nextStageStatus(from: DefinitionStageStatus, event: DefinitionEvent): DefinitionStageStatus | null {
  return TRANSITIONS[from][event] ?? null;
}

export function nextStage(stage: DefinitionStage): DefinitionStage | null {
  return DEFINITION_STAGES[DEFINITION_STAGES.indexOf(stage) + 1] ?? null;
}

/** Step kind and agent of a stage's session. */
export const stageKind = (stage: DefinitionStage) => `def_${stage}` as const;
export const stageAgent = (stage: DefinitionStage) => `forge-def-${stage.replace("_", "-")}`;
export function stageOfKind(kind: string): DefinitionStage | null {
  const stage = kind.startsWith("def_") ? kind.slice(4) : "";
  return (DEFINITION_STAGES as readonly string[]).includes(stage) ? (stage as DefinitionStage) : null;
}

/** Files a new GitHub repository may start with; they do not make a project existing. */
const STARTER_FILE = /^(?:readme|license|licence|copying)(?:\.[^/]*)?$|^\.gitignore$|^\.github\//i;

/** Tracked files that count as code: every tracked file but README, LICENSE, .gitignore and .github/. */
export function codeFiles(tracked: string[]): string[] {
  return tracked.filter((path) => path.trim() && !STARTER_FILE.test(path));
}

/** The mode Forge suggests for a repository from its tracked files; the person can change it. */
export function suggestedMode(tracked: string[]): DefinitionModeSuggestion {
  const count = codeFiles(tracked).length;
  return { mode: count > 0 ? "existing" : "new", codeFiles: count };
}
