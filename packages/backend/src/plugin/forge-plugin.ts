import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Forge hands its agents, skills, default pipeline and step settings to every session as one
 * Claude Code plugin, passed with `--plugin-dir`, instead of copying them into each project.
 * Claude Code namespaces plugin agents and skills with the plugin name: `forge:<name>`.
 */
export const PLUGIN_NAME = "forge";

/** Where the plugin keeps a Forge agent's definition. */
export function pluginAgentFile(pluginDir: string, agent: string): string {
  return join(pluginDir, "agents", `${agent}.md`);
}

/** The flags that run one of Forge's agents as the session's main thread. */
export function agentLaunchArgs(pluginDir: string, agent: string): string[] {
  return ["--plugin-dir", pluginDir, "--agent", `${PLUGIN_NAME}:${agent}`];
}

/**
 * A Forge configuration file (`pipeline.yaml`, `steps/<step>.settings.json`,
 * `orchestrator.settings.json`), given relative to `.factory/`: the project's own copy when it
 * has one, otherwise the plugin's default under `forge/`.
 */
export function forgeFile(projectPath: string, pluginDir: string, rel: string): string {
  const own = join(projectPath, ".factory", rel);
  return existsSync(own) ? own : join(pluginDir, "forge", rel);
}
