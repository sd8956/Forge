import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentLaunchArgs, forgeFile, pluginAgentFile } from "./forge-plugin.js";

let root: string;
let project: string;
let plugin: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "forge-plugin-"));
  project = join(root, "project");
  plugin = join(root, "plugin");
  mkdirSync(join(project, ".factory", "steps"), { recursive: true });
  mkdirSync(join(plugin, "forge", "steps"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("forge plugin", () => {
  it("launches an agent from the plugin directory under the forge namespace", () => {
    expect(agentLaunchArgs(plugin, "forge-planner")).toEqual(["--plugin-dir", plugin, "--agent", "forge:forge-planner"]);
    expect(pluginAgentFile(plugin, "forge-planner")).toBe(join(plugin, "agents", "forge-planner.md"));
  });

  it("uses the plugin's file when the project has none", () => {
    writeFileSync(join(plugin, "forge", "steps", "planner.settings.json"), "{}");
    expect(forgeFile(project, plugin, "steps/planner.settings.json")).toBe(join(plugin, "forge", "steps", "planner.settings.json"));
  });

  it("lets a project's own .factory file override the plugin's", () => {
    writeFileSync(join(plugin, "forge", "steps", "planner.settings.json"), "{}");
    writeFileSync(join(project, ".factory", "steps", "planner.settings.json"), "{}");
    expect(forgeFile(project, plugin, "steps/planner.settings.json")).toBe(join(project, ".factory", "steps", "planner.settings.json"));
  });
});
