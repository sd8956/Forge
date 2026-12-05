import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { promisify } from "node:util";
import type { ForgeConfig } from "../config.js";

const run = promisify(execFile);

/**
 * Claude Code reads a plugin's skills and agents lazily, during the session. A self-update that
 * changes Forge's `plugin/` would hand a running step new skill text in the middle of its work, so
 * each session runs from an immutable snapshot of the plugin taken when it starts.
 */

/** Snapshots kept besides the ones live steps still use. */
export const SNAPSHOT_KEEP = 20;
/** Written inside each snapshot; not part of its content id. */
const METADATA_FILE = ".forge-snapshot.json";
/** A copy left by a crash in the middle of a snapshot is removed after this long. */
const STALE_TEMP_MS = 10 * 60_000;

/** Which template a session got: the snapshot id and the Forge commit it came from. */
export interface PluginVersion {
  /** Content hash of the plugin tree. */
  id: string;
  /** `HEAD` of the repository holding the plugin, or null outside git. */
  commit: string | null;
  /** The plugin had uncommitted changes, so the commit alone does not describe it. */
  dirty: boolean;
}

export interface PluginSnapshot extends PluginVersion {
  dir: string;
}

/** The plugin directory one session launches with, and its version when it is a snapshot. */
export interface SessionPlugin {
  dir: string;
  /** Null when snapshots are off and the session reads the plugin's source directory. */
  version: PluginVersion | null;
}

/** The snapshot ids live sessions (steps, orchestrators) run from: pruning never removes them. */
export type PluginsInUse = () => Iterable<string> | Promise<Iterable<string>>;

export function pluginSnapshotsRoot(home: string): string {
  return join(home, "plugins");
}

/** Every file, directory and link under `dir`, as sorted paths relative to it. */
function walk(dir: string): string[] {
  const out: string[] = [];
  const visit = (current: string) => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      out.push(relative(dir, path));
      if (lstatSync(path).isDirectory()) visit(path);
    }
  };
  visit(dir);
  return out.sort();
}

/**
 * Content id of a plugin tree: paths, file bytes, link targets and executable bits, in sorted
 * order, so identical content always gets the same id and any edit (committed or not) a new one.
 */
export function pluginTreeId(dir: string, ignore: readonly string[] = []): string {
  const hash = createHash("sha256");
  for (const rel of walk(dir)) {
    if (ignore.includes(rel)) continue;
    const path = join(dir, rel);
    const stat = lstatSync(path);
    const name = rel.split(sep).join("/");
    if (stat.isSymbolicLink()) hash.update(`l\0${name}\0${readlinkSync(path)}\0`);
    else if (stat.isDirectory()) hash.update(`d\0${name}\0`);
    else {
      const content = readFileSync(path);
      hash.update(`f\0${name}\0${stat.mode & 0o111 ? "x" : "-"}\0${content.length}\0`).update(content);
    }
  }
  return hash.digest("hex").slice(0, 16);
}

async function gitVersion(sourceDir: string): Promise<{ commit: string | null; dirty: boolean }> {
  try {
    const head = await run("git", ["-C", sourceDir, "rev-parse", "HEAD"], { encoding: "utf8" });
    const status = await run("git", ["-C", sourceDir, "status", "--porcelain", "--", "."], { encoding: "utf8" });
    return { commit: head.stdout.trim(), dirty: status.stdout.trim() !== "" };
  } catch {
    return { commit: null, dirty: false };
  }
}

/** Copies the source into a private temp directory and renames it into place, so a snapshot is never seen half-written. */
function createSnapshot(sourceDir: string, root: string, id: string, version: { commit: string | null; dirty: boolean }): boolean {
  const temp = mkdtempSync(join(root, ".tmp-"));
  try {
    cpSync(sourceDir, temp, { recursive: true, verbatimSymlinks: true });
    // The source may change while it is copied (a self-update pulling): only a copy matching the id counts.
    if (pluginTreeId(temp) !== id) return false;
    writeFileSync(join(temp, METADATA_FILE), `${JSON.stringify({ id, ...version, source: sourceDir, createdAt: new Date().toISOString() }, null, 2)}\n`);
    try {
      renameSync(temp, join(root, id));
    } catch (error) {
      // Another launch created the same snapshot first: identical content, keep theirs.
      if (!existsSync(join(root, id))) throw error;
    }
    return true;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/**
 * The snapshot of the plugin as it is now, taken if missing. It is computed on every call (the
 * plugin is a few dozen small files, so hashing costs about a millisecond): a cache keyed by
 * modification times could miss an edit and hand a session the wrong version. Using a snapshot
 * marks it as the most recent one. With `inUse` (the snapshot ids live sessions launched with),
 * taking a new snapshot prunes old ones; without it nothing is ever removed.
 */
export async function currentPluginSnapshot(
  sourceDir: string,
  home: string,
  opts: { keep?: number; inUse?: PluginsInUse } = {},
): Promise<PluginSnapshot> {
  if (!existsSync(sourceDir)) throw new Error(`Missing Forge plugin directory: ${sourceDir}`);
  const root = pluginSnapshotsRoot(home);
  mkdirSync(root, { recursive: true });
  const version = await gitVersion(sourceDir);
  for (let tries = 0; ; tries++) {
    const id = pluginTreeId(sourceDir);
    const dir = join(root, id);
    let created = false;
    if (!existsSync(dir)) {
      created = createSnapshot(sourceDir, root, id, version);
      if (!created) {
        if (tries >= 4) throw new Error(`The Forge plugin kept changing while it was copied (${sourceDir})`);
        continue;
      }
    }
    const now = new Date();
    utimesSync(dir, now, now);
    if (created && opts.inUse) prunePluginSnapshots(home, opts.keep ?? SNAPSHOT_KEEP, new Set([id, ...(await opts.inUse())]));
    return { id, dir, ...version };
  }
}

/**
 * Keeps the `keep` most recently used snapshots and every protected one (the current snapshot and
 * those live sessions launched with), and removes the rest. Returns the removed ids.
 */
export function prunePluginSnapshots(home: string, keep: number, protect: ReadonlySet<string>): string[] {
  const root = pluginSnapshotsRoot(home);
  if (!existsSync(root)) return [];
  const removed: string[] = [];
  const entries = readdirSync(root).map((name) => ({ name, mtime: statSync(join(root, name)).mtimeMs }));
  for (const temp of entries.filter((e) => e.name.startsWith(".tmp-") && Date.now() - e.mtime > STALE_TEMP_MS)) {
    rmSync(join(root, temp.name), { recursive: true, force: true });
  }
  const snapshots = entries.filter((e) => !e.name.startsWith(".")).sort((a, b) => b.mtime - a.mtime);
  for (const old of snapshots.slice(keep)) {
    if (protect.has(old.name)) continue;
    rmSync(join(root, old.name), { recursive: true, force: true });
    removed.push(old.name);
  }
  return removed;
}

/**
 * The plugin a new session launches with: the current snapshot, or the source directory itself
 * when snapshots are off (`FORGE_PLUGIN_SNAPSHOTS=0`).
 */
export async function sessionPlugin(
  config: Pick<ForgeConfig, "pluginDir" | "home" | "pluginSnapshots">,
  inUse?: PluginsInUse,
): Promise<SessionPlugin> {
  if (!config.pluginSnapshots) return { dir: config.pluginDir, version: null };
  const { dir, ...version } = await currentPluginSnapshot(config.pluginDir, config.home, inUse ? { inUse } : {});
  return { dir, version };
}
