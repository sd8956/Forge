import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ForgeConfig } from "../config.js";
import type { PlanStore } from "../db/plan-store.js";
import type { ProjectRow } from "../db/schema.js";
import { shellQuote, type Tmux } from "../runner/tmux.js";
import { agentLaunchArgs, forgeFile, pluginAgentFile } from "../plugin/forge-plugin.js";
import { sessionPlugin, type SessionPlugin } from "../plugin/plugin-snapshots.js";
import { isTrusted } from "../runs/trust.js";

export const ORCHESTRATOR_AGENT = "forge-orchestrator";
const SETTINGS_TEMPLATE = "orchestrator.settings.json";
/** Tools the orchestrator never gets, whatever the template or agent file say. */
export const ORCHESTRATOR_DISALLOWED_TOOLS = ["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit", "WebFetch", "WebSearch", "Agent", "Task"];

const DEFAULT_PROMPT =
  "Call list_backlog, read the specs of the tasks that are not merged yet in .factory/backlog/, and propose an execution plan with propose_plan. Then tell me the plan is ready for approval in the panel.";

export interface OrchestratorSession {
  projectId: string;
  tmuxSession: string;
  startedAt: number;
  /** Snapshot of Forge's plugin the session runs from; absent when snapshots are off. */
  pluginId?: string;
}

export class OrchestratorError extends Error {}

interface Deps {
  config: ForgeConfig;
  tmux: Tmux;
  plans: PlanStore;
  token: string;
  url: () => string;
  apiKeyHelper?: () => string | null;
  /**
   * The plugin a new session launches with. The backend passes the step service's, which prunes old
   * snapshots but never one a live step or orchestrator uses; without it nothing is pruned.
   */
  plugin?: () => Promise<SessionPlugin>;
  /** Projects that may have an orchestrator session, to find the snapshots live ones use. */
  projectIds?: () => string[];
  now?: () => number;
}

/**
 * One orchestrator Claude Code session per project, in the project's own
 * checkout. It can read the code and talk to the person, and it acts only
 * through the `factory` tools (no Bash, no writes). The person talks to it
 * through the panel terminal.
 */
export class OrchestratorService {
  private readonly now: () => number;

  constructor(private readonly deps: Deps) {
    this.now = deps.now ?? Date.now;
  }

  sessionName(project: ProjectRow): string {
    return `forge-orch-${project.id.slice(0, 8)}`;
  }

  async status(project: ProjectRow): Promise<OrchestratorSession | null> {
    const saved = this.deps.plans.getSetting<OrchestratorSession>(`orchestrator.${project.id}`);
    if (!saved) return null;
    return (await this.deps.tmux.hasSession(saved.tmuxSession)) ? saved : null;
  }

  /** Snapshot ids live orchestrator sessions (their tmux session still exists) run from. */
  async pluginsInUse(): Promise<Set<string>> {
    const ids = new Set<string>();
    for (const projectId of this.deps.projectIds?.() ?? []) {
      const saved = this.deps.plans.getSetting<OrchestratorSession>(`orchestrator.${projectId}`);
      if (saved?.pluginId && (await this.deps.tmux.hasSession(saved.tmuxSession))) ids.add(saved.pluginId);
    }
    return ids;
  }

  async start(project: ProjectRow, prompt?: string): Promise<OrchestratorSession> {
    const running = await this.status(project);
    if (running) return running;
    const path = project.repoPath;
    // The session keeps the snapshot of Forge's plugin current now, whatever updates come later.
    const plugin = await (this.deps.plugin?.() ?? sessionPlugin(this.deps.config));
    const pluginDir = plugin.dir;
    if (!existsSync(pluginAgentFile(pluginDir, ORCHESTRATOR_AGENT))) {
      throw new OrchestratorError(`Missing agents/${ORCHESTRATOR_AGENT}.md in the Forge plugin (${this.deps.config.pluginDir})`);
    }
    const template = forgeFile(path, pluginDir, SETTINGS_TEMPLATE, this.deps.config.pluginDir);
    if (!existsSync(template)) throw new OrchestratorError(`Missing ${SETTINGS_TEMPLATE} in ${join(path, ".factory")} and in the Forge plugin (${this.deps.config.pluginDir})`);
    if (this.deps.config.checkTrust && !isTrusted(this.deps.config.claudeConfigFile, path)) {
      throw new OrchestratorError(`Claude Code does not trust ${path} yet. Run \`claude\` in that folder once and accept the trust dialog.`);
    }

    // Rendered outside the project: both files carry the local token.
    const dir = join(this.deps.config.home, "orchestrator", project.id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const url = this.deps.url();
    const settings = readFileSync(template, "utf8")
      .replaceAll("{{FORGE_URL}}", url)
      .replaceAll("{{FORGE_TOKEN}}", this.deps.token)
      .replaceAll("{{FORGE_HOME}}", this.deps.config.home);
    const parsed = JSON.parse(settings) as Record<string, unknown>;
    const helper = this.deps.apiKeyHelper?.() ?? null;
    const rendered = JSON.stringify(helper ? { ...parsed, apiKeyHelper: helper } : parsed, null, 2);
    const files = { settings: join(dir, "settings.json"), mcp: join(dir, "mcp.json") };
    writeFileSync(files.settings, rendered, { mode: 0o600 });
    writeFileSync(
      files.mcp,
      JSON.stringify({ mcpServers: { factory: { type: "http", url: `${url}/mcp/orchestrator/${project.id}`, headers: { "x-forge-token": this.deps.token } } } }, null, 2),
      { mode: 0o600 },
    );

    const session: OrchestratorSession = {
      projectId: project.id,
      tmuxSession: this.sessionName(project),
      startedAt: this.now(),
      ...(plugin.version ? { pluginId: plugin.version.id } : {}),
    };
    // The prompt goes first: --mcp-config and --disallowedTools are variadic.
    const args = [
      this.deps.config.claudeBin,
      prompt?.trim() || DEFAULT_PROMPT,
      ...agentLaunchArgs(pluginDir, ORCHESTRATOR_AGENT),
      "--permission-mode", "default",
      "--setting-sources", "project",
      "--settings", files.settings,
      "--mcp-config", files.mcp,
      "--disallowedTools", ...ORCHESTRATOR_DISALLOWED_TOOLS,
    ];
    await this.deps.tmux.killSession(session.tmuxSession);
    await this.deps.tmux.newSession({
      name: session.tmuxSession,
      cwd: path,
      command: args.map(shellQuote).join(" "),
      env: { FORGE_ORCHESTRATOR_PROJECT: project.id, ...this.deps.config.extraEnv },
    });
    this.deps.plans.setSetting(`orchestrator.${project.id}`, session);
    this.deps.plans.recordEvent("plan", project.id, "orchestrator_started", { tmuxSession: session.tmuxSession, plugin: plugin.version });
    return session;
  }

  async stop(project: ProjectRow): Promise<boolean> {
    const saved = this.deps.plans.getSetting<OrchestratorSession>(`orchestrator.${project.id}`);
    if (!saved) return false;
    const killed = await this.deps.tmux.killSession(saved.tmuxSession);
    this.deps.plans.deleteSetting(`orchestrator.${project.id}`);
    this.deps.plans.recordEvent("plan", project.id, "orchestrator_stopped", { killed });
    return killed;
  }
}
