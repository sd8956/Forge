import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ForgeConfig } from "../config.js";
import type { StepLaunchSpec, StepService } from "../steps/step-service.js";

/** One stage session of a definition or a change request: a Claude Code step without a run, in a docs worktree. */
export interface StageSessionSpec {
  repoPath: string;
  worktreePath: string;
  /** `DEF-<project>` or `CR-001`: names the session and its handoff folder. */
  taskId: string;
  kind: StepLaunchSpec["kind"];
  agent: string;
  memoryProject: string;
  /** The session's input.md, given its attempt and output directory. */
  input: (ctx: { attempt: number; outputDir: string }) => string;
  /** Moves the stage to running with this step id; false when the stage cannot start now. */
  begin: (stepId: string) => boolean;
  /** The error to throw when `begin` refuses. */
  refused: () => Error;
}

export interface StageSessionDeps {
  config: ForgeConfig;
  steps: StepService;
  log?: ((msg: string, extra?: Record<string, unknown>) => void) | undefined;
}

/** The next attempt of a stage: one more than the handoff folders it already has. */
export function stageAttempt(worktreePath: string, taskId: string, kind: string): number {
  const dir = join(worktreePath, ".factory", "runs", taskId, kind);
  let n = 1;
  while (existsSync(join(dir, String(n)))) n++;
  return n;
}

/**
 * Starts a stage session: Opus with the stage's agent, Forge's definition settings (no Stop hook, so it can ask the
 * person), writing only `.factory/`, with twice a step's time. A launch failure moves the stage back through its
 * step's status change; it is logged, not thrown.
 */
export async function startStageSession(deps: StageSessionDeps, spec: StageSessionSpec): Promise<void> {
  const attempt = stageAttempt(spec.worktreePath, spec.taskId, spec.kind);
  const outputDir = `.factory/runs/${spec.taskId}/${spec.kind}/${attempt}`;
  const input = spec.input({ attempt, outputDir });
  const stepId = randomUUID();
  // One snapshot of Forge's plugin for the stage's agent, skills and settings. Taken before the
  // stage starts: a failure here leaves the stage as it was.
  const plugin = await deps.steps.sessionPlugin();
  if (!spec.begin(stepId)) throw spec.refused();
  try {
    await deps.steps.start({
      id: stepId,
      runId: null,
      projectPath: spec.repoPath,
      taskId: spec.taskId,
      kind: spec.kind,
      attempt,
      agent: spec.agent,
      model: "opus",
      memoryProject: spec.memoryProject,
      worktreePath: spec.worktreePath,
      plugin,
      // Always Forge's: stage sessions write documents, never code, whatever the project's own settings say.
      settingsTemplate: join(plugin.dir, "forge", "steps", "definition.settings.json"),
      inputPath: join(spec.worktreePath, outputDir, "input.md"),
      outputPath: join(spec.worktreePath, outputDir, "output.md"),
      input,
      prompt: `Read ${join(spec.worktreePath, outputDir, "input.md")} and run the step it describes.`,
      // Stages talk with the person, so they get twice a step's time.
      timeoutMs: deps.config.defaultTimeoutMs * 2,
    });
  } catch (error) {
    // The step failed to launch: its status change already moved the stage back to pending.
    deps.log?.(`stage ${spec.kind} of ${spec.taskId} did not launch`, { error: String(error) });
  }
}
