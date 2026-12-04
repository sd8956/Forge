import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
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

/** Git's blob id of some content, so a file can be compared with every version in Forge's history. */
function blobId(content: Buffer): string {
  return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}

const shipped = new Map<string, Set<string>>();

/**
 * Blob ids of every version of a plugin file in the history of the repository that holds the
 * plugin, following renames (template files used to live in `fixtures/demo-project/.factory/`).
 * Empty when the plugin is not in a git repository. Cached for the life of the process: a Forge
 * update restarts it.
 */
function shippedVersions(pluginDir: string, rel: string): Set<string> {
  const key = `${pluginDir}\0${rel}`;
  let ids = shipped.get(key);
  if (!ids) {
    ids = new Set();
    try {
      const log = execFileSync("git", ["-C", pluginDir, "log", "--format=", "--raw", "--no-abbrev", "--follow", "--", join("forge", rel)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      for (const match of log.matchAll(/^:\d+ \d+ ([0-9a-f]{40}) ([0-9a-f]{40})/gm)) {
        for (const id of [match[1], match[2]]) if (id && !/^0+$/.test(id)) ids.add(id);
      }
    } catch {
      // Not a git repository: only the current file counts as shipped.
    }
    shipped.set(key, ids);
  }
  return ids;
}

/**
 * A Forge configuration file (`pipeline.yaml`, `steps/<step>.settings.json`,
 * `orchestrator.settings.json`), given relative to `.factory/`: the project's own copy when the
 * project customized it, otherwise the plugin's default under `forge/`. A copy identical to any
 * version Forge ever shipped (left by the old template copy and template sync) is not a
 * customization, so those projects follow Forge's updates.
 *
 * `pluginDir` is where the file is read: a session's plugin snapshot, which is not a git
 * repository. `historyDir` is the plugin's source directory, whose git history lists the shipped
 * versions; it defaults to `pluginDir`.
 */
export function forgeFile(projectPath: string, pluginDir: string, rel: string, historyDir = pluginDir): string {
  const own = join(projectPath, ".factory", rel);
  const plugin = join(pluginDir, "forge", rel);
  if (!existsSync(own)) return plugin;
  const id = blobId(readFileSync(own));
  const current = existsSync(plugin) ? blobId(readFileSync(plugin)) : null;
  return id === current || shippedVersions(historyDir, rel).has(id) ? plugin : own;
}
