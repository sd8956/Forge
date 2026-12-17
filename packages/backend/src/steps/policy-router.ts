import type { ReportStepInput } from "@forge/shared";
import type { StepRow } from "../db/schema.js";
import type { StepPolicy } from "./step-service.js";

type StageOwner = Pick<StepPolicy, "validateReport" | "onStepChanged">;

/**
 * Sends each step to its owner: stage sessions (`def_*`) to the change request service when their task id is a change
 * request's (`CR-001`), otherwise to the definition service; pipeline steps to the run service.
 */
export function routeStepPolicy(runs: StepPolicy, definition: StageOwner, changes: StageOwner = definition): StepPolicy {
  const isStage = (step: StepRow) => step.kind.startsWith("def_");
  const stageOwner = (step: StepRow) => (step.taskId.startsWith("CR-") ? changes : definition);
  return {
    validateReport: (step: StepRow, input: ReportStepInput, signal?: AbortSignal) =>
      isStage(step) ? stageOwner(step).validateReport(step, input, signal) : runs.validateReport(step, input, signal),
    // Stages have no exit command to run when the agent stops.
    stopCheck: (step: StepRow) => (isStage(step) ? Promise.resolve(null) : runs.stopCheck(step)),
    onStepChanged: (step: StepRow) => (isStage(step) ? stageOwner(step).onStepChanged(step) : runs.onStepChanged(step)),
  };
}
