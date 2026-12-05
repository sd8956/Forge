import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/**
 * Claude Code skips the agent's MCP servers and stops at a trust dialog in
 * folders the user never trusted (ADR 0001). Worktrees inherit the project's
 * trust, so it is enough to check the project root or one of its parents.
 */
export function isTrusted(claudeConfigFile: string, projectPath: string): boolean {
  if (!existsSync(claudeConfigFile)) return false;
  let projects: Record<string, { hasTrustDialogAccepted?: boolean }>;
  try {
    projects = (JSON.parse(readFileSync(claudeConfigFile, "utf8")) as { projects?: typeof projects }).projects ?? {};
  } catch {
    return false;
  }
  for (let dir = projectPath; ; dir = dirname(dir)) {
    const entry = projects[dir];
    if (entry?.hasTrustDialogAccepted === true) return true;
    if (entry?.hasTrustDialogAccepted === false) return false;
    if (dirname(dir) === dir) return false;
  }
}

/**
 * Marks a folder trusted in Claude Code's config, the way Claude Code stores it
 * (`projects[path].hasTrustDialogAccepted`), keeping every other key. Forge calls it
 * only for a folder it created for a new project, when the person asked for it.
 * Written atomically (a temporary file next to it, then a rename) with the file's permissions.
 */
/** Claude Code's config as an object ({} when missing); throws when it exists but Forge cannot read it. */
export function readClaudeConfig(claudeConfigFile: string): Record<string, unknown> {
  if (!existsSync(claudeConfigFile)) return {};
  try {
    const parsed = JSON.parse(readFileSync(claudeConfigFile, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw new Error(`Forge cannot read ${claudeConfigFile} (${String(error)}); it was left as it is.`, { cause: error });
  }
}

/** The file a write must replace: where a symlink points, even a dangling one (a dotfiles link not created yet). */
function writeTarget(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    // Missing, or a link whose target does not exist yet.
  }
  try {
    if (lstatSync(file).isSymbolicLink()) return resolve(dirname(file), readlinkSync(file));
  } catch {
    // Nothing at that path.
  }
  return file;
}

export function trustFolder(claudeConfigFile: string, projectPath: string): void {
  const config = readClaudeConfig(claudeConfigFile);
  const projects = typeof config.projects === "object" && config.projects !== null ? (config.projects as Record<string, unknown>) : {};
  const entry = typeof projects[projectPath] === "object" && projects[projectPath] !== null ? (projects[projectPath] as Record<string, unknown>) : {};
  const next = { ...config, projects: { ...projects, [projectPath]: { ...entry, hasTrustDialogAccepted: true } } };
  // Write where a symlinked config points (dotfiles setups): renaming over the link would replace it with a file.
  const target = writeTarget(claudeConfigFile);
  const mode = existsSync(target) ? statSync(target).mode & 0o777 : 0o600;
  const tmp = join(dirname(target), `.${basename(target)}.forge-${randomBytes(4).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode });
    chmodSync(tmp, mode);
    renameSync(tmp, target);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}
