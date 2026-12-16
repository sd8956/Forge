import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { parseDependencies } from "../runs/dependencies.js";

/** `.factory/project.yaml`. Unknown keys are kept: the definition panel will add more. */
export const projectConfigSchema = z.looseObject({
  name: z.string().min(1),
  platforms: z.array(z.string()).default([]),
  commands: z.record(z.string(), z.string()).default({}),
  policies: z
    .looseObject({
      /** Lower cap on this project's parallel sessions; Forge's global cap still applies. */
      max_concurrency: z.number().int().min(1).max(10).optional(),
      /**
       * How pipeline steps answer permission prompts: `auto` (default) lets Claude Code's classifier decide, within
       * Forge's deny rules and tool guard; `agent` uses the agent's own mode and locks auto mode (ADR 0010).
       */
      permission_mode: z.enum(["auto", "agent"]).default("auto"),
    })
    .default({ permission_mode: "auto" }),
  review: z
    .looseObject({
      /**
       * Extra GitHub logins whose PR comments the review loop handles, besides everyone with write access to the
       * repository (always included). `"*"` accepts every commenter.
       */
      allowed_authors: z.array(z.string().min(1)).default([]),
      /** Seconds between PR polls for this project. */
      poll_interval_seconds: z.number().int().min(10).max(3600).optional(),
    })
    .default({ allowed_authors: [] }),
});
export type ProjectConfig = z.infer<typeof projectConfigSchema>;

export class ProjectConfigError extends Error {}

export function loadProjectConfig(projectPath: string): ProjectConfig {
  const file = join(projectPath, ".factory", "project.yaml");
  if (!existsSync(file)) throw new ProjectConfigError(`Missing .factory/project.yaml in ${projectPath}`);
  const parsed = projectConfigSchema.safeParse(parse(readFileSync(file, "utf8")));
  if (!parsed.success) {
    throw new ProjectConfigError(`Invalid project.yaml: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  return parsed.data;
}

export interface BacklogTask {
  id: string;
  title: string;
  size: string | null;
  covers: string[];
  dependsOn: string[];
}

/** A `.factory/backlog/TASK-xxx.md` file's plan: its title (the id when it has none), size, coverage and dependencies. */
export function parseBacklogTask(id: string, text: string): BacklogTask {
  const title = new RegExp(`^#\\s*${id}\\s*[—-]\\s*(.+)$`, "m").exec(text)?.[1]?.trim() ?? id;
  const size = /^\s*-\s*Size:\s*([SML])\b/m.exec(text)?.[1] ?? null;
  const covers = /^\s*-\s*Covers:\s*(.+)$/m.exec(text)?.[1]?.match(/\b(FR|NFR)-\d+\b/g) ?? [];
  return { id, title, size, covers, dependsOn: parseDependencies(text) };
}

/** Tasks in `.factory/backlog/`, read from the project's main checkout. */
export function listBacklog(projectPath: string): BacklogTask[] {
  const dir = join(projectPath, ".factory", "backlog");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^TASK-\d{3,}\.md$/.test(f))
    .sort()
    .map((file) => parseBacklogTask(file.replace(/\.md$/, ""), readFileSync(join(dir, file), "utf8")));
}
