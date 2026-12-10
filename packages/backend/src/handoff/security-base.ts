import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { posix, relative, sep } from "node:path";
import { z } from "zod";
import { SEVERITIES, type PreexistingFinding, type SeverityCounts } from "./contracts.js";
import { insideDir } from "./paths.js";

/**
 * Checks the security step's `preexisting_findings` against the base commit, so an agent cannot move a finding
 * the task introduced into the non-blocking pre-existing list (ADR 0004).
 */

export interface GitResult {
  ok: boolean;
  stdout: string;
}
/** Runs git with an argument list (never a shell: package names and paths come from the agent). */
export type GitRunner = (args: string[], cwd: string) => Promise<GitResult>;

const execGit: GitRunner = (args, cwd) =>
  new Promise((resolve) => {
    execFile("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: 30_000 }, (error, stdout) => resolve({ ok: !error, stdout }));
  });

/** `preexisting` counts must equal the listed findings grouped by severity; a missing `preexisting` counts as zeros. */
export function preexistingCountIssues(counts: SeverityCounts | undefined, findings: PreexistingFinding[]): string[] {
  return [...SEVERITIES].reverse().flatMap((severity) => {
    const declared = counts?.[severity] ?? 0;
    const listed = findings.filter((f) => f.severity === severity).length;
    return declared === listed
      ? []
      : [`preexisting.${severity} is ${declared}, but preexisting_findings lists ${listed} ${severity} findings; list every pre-existing finding with its evidence`];
  });
}

export interface BaseCheckContext {
  worktreePath: string;
  /** The run's base: `git merge-base HEAD <base branch>` in the worktree. */
  baseCommit?: string | undefined;
  git?: GitRunner;
}

/**
 * Every pre-existing finding was already on the base commit:
 * - `dependency`: `package@version` is an entry of `lockfile` at the base commit, and still is in the worktree
 *   (a finding is about the code under review). A version the task added or bumped is not on the base.
 * - `code`: the file exists at the base commit and `git diff <base>` of the worktree does not touch the line, whose
 *   content is the same at its base position. Lines that only moved because the task edited lines above still pass.
 */
export async function verifyPreexistingOnBase(findings: PreexistingFinding[], ctx: BaseCheckContext): Promise<string[]> {
  if (findings.length === 0) return [];
  const { baseCommit, worktreePath } = ctx;
  if (!baseCommit) return ["The backend could not find the base commit to verify preexisting_findings; count them in findings or report blocked"];
  const git = ctx.git ?? execGit;
  const baseFiles = new Map<string, Promise<string | null>>();
  const atBase = (rel: string) => {
    let content = baseFiles.get(rel);
    if (!content) {
      // `<rev>:./<path>` is relative to the working directory, which is the worktree root.
      content = git(["show", `${baseCommit}:./${rel}`], worktreePath).then((r) => (r.ok ? r.stdout : null));
      baseFiles.set(rel, content);
    }
    return content;
  };

  const issues: string[] = [];
  for (const f of findings) {
    if (f.kind === "dependency") {
      const absolute = insideDir(worktreePath, f.lockfile);
      if (!absolute) {
        issues.push(`preexisting_findings: lockfile ${f.lockfile} must be a path relative to the worktree root`);
        continue;
      }
      const base = await atBase(toPosix(relative(worktreePath, absolute)));
      if (base === null || !lockfileHasPackage(f.lockfile, base, f.package, f.version)) {
        issues.push(`${f.package}@${f.version} is not in ${f.lockfile} at the base commit; it was introduced by this task: count it in findings`);
      } else if (!existsSync(absolute) || !lockfileHasPackage(f.lockfile, readFileSync(absolute, "utf8"), f.package, f.version)) {
        issues.push(`${f.package}@${f.version} is not in ${f.lockfile} in the worktree; list only findings on the code under review`);
      }
      continue;
    }
    const match = /^(.+):(\d+)$/.exec(f.location);
    const absolute = match?.[1] ? insideDir(worktreePath, match[1]) : null;
    const line = Number(match?.[2] ?? 0);
    if (!absolute || line < 1) {
      issues.push(`preexisting_findings: location ${f.location} must be path:line, relative to the worktree root`);
      continue;
    }
    if (!(await lineUnchanged(git, worktreePath, baseCommit, toPosix(relative(worktreePath, absolute)), absolute, line, atBase))) {
      issues.push(`${f.location} is not unchanged from the base; count it in findings`);
    }
  }
  return issues;
}

const toPosix = (path: string) => path.split(sep).join("/");
const linesOf = (text: string) => text.split("\n").map((l) => l.replace(/\r$/, ""));

async function lineUnchanged(
  git: GitRunner,
  worktreePath: string,
  baseCommit: string,
  rel: string,
  absolute: string,
  line: number,
  atBase: (rel: string) => Promise<string | null>,
): Promise<boolean> {
  const base = await atBase(rel);
  // A folder is not a finding's location: `git show <base>:<dir>` would print a tree listing, not fail.
  if (base === null || !existsSync(absolute) || !statSync(absolute).isFile()) return false;
  const diff = await git(["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=0", baseCommit, "--", `./${rel}`], worktreePath);
  if (!diff.ok) return false;
  const baseLine = baseLineOf(diff.stdout, line);
  if (baseLine === null) return false;
  const current = linesOf(readFileSync(absolute, "utf8"));
  const original = linesOf(base);
  // Belt and braces: the line must exist on both sides with the same content.
  return line <= current.length && baseLine >= 1 && baseLine <= original.length && current[line - 1] === original[baseLine - 1];
}

const HUNK = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm;

/** The base line number of worktree line `line`, or null when a hunk of the `--unified=0` diff adds or changes it. */
function baseLineOf(diff: string, line: number): number | null {
  let delta = 0;
  for (const hunk of diff.matchAll(HUNK)) {
    const oldCount = hunk[1] === undefined ? 1 : Number(hunk[1]);
    const newStart = Number(hunk[2]);
    const newCount = hunk[3] === undefined ? 1 : Number(hunk[3]);
    if (newCount > 0 && line >= newStart && line < newStart + newCount) return null;
    // A pure deletion (`+n,0`) sits after new line n.
    const before = newCount > 0 ? newStart + newCount <= line : newStart < line;
    if (!before) break;
    delta += oldCount - newCount;
  }
  return line + delta;
}

type NpmV1Dependencies = Record<string, { version?: string | undefined; dependencies?: NpmV1Dependencies | undefined }>;
const npmV1Dependencies: z.ZodType<NpmV1Dependencies> = z.lazy(() =>
  z.record(z.string(), z.object({ version: z.string().optional(), dependencies: npmV1Dependencies.optional() })),
);
const npmLockfile = z.object({
  packages: z.record(z.string(), z.object({ version: z.string().optional() })).optional(),
  dependencies: npmV1Dependencies.optional(),
});

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** `token` appears in `text` with none of `chars` right before or after it. */
const hasToken = (text: string, token: string, chars: string) => new RegExp(`(?<![${chars}])${escape(token)}(?![${chars}])`).test(text);
const NAME_CHARS = "A-Za-z0-9._\\-/@";
const VERSION_CHARS = "A-Za-z0-9.+\\-";

/**
 * Whether a lockfile pins `name` at exactly `version`. A simple heuristic per format, matching name and version of
 * the same entry rather than anywhere in the file:
 * - `pnpm-lock.yaml`: a package key `name@version`, `/name@version` (v6) or `/name/version` (v5), optionally
 *   followed by a peer suffix (`(peer@x)` or `_peer@x`). Dependency lines (`name: version`) do not count.
 * - `package-lock.json` / `npm-shrinkwrap.json`: a `packages` key ending in `node_modules/name` with that
 *   `version` (v2, v3), or a `dependencies` entry `name` with that `version`, at any depth (v1).
 * - `yarn.lock`: a block whose header names `name@<range>` and whose `version` is `version` (classic and berry).
 * - Any other lockfile (Cargo.lock, poetry.lock, go.sum, requirements.txt...): `name` as a whole token, with
 *   `version` as a whole token on the same or the next line.
 */
export function lockfileHasPackage(lockfile: string, content: string, name: string, version: string): boolean {
  const file = posix.basename(toPosix(lockfile)).toLowerCase();
  if (file === "pnpm-lock.yaml") {
    const keys = [`${name}@${version}`, `${name}/${version}`];
    return content.split("\n").some((line) => {
      const key = /^\s+(['"]?)\/?(.+?)\1:\s*$/.exec(line)?.[2];
      return key !== undefined && keys.some((k) => key === k || key.startsWith(`${k}(`) || key.startsWith(`${k}_`));
    });
  }
  if (file === "package-lock.json" || file === "npm-shrinkwrap.json") {
    let json: unknown;
    try {
      json = JSON.parse(content);
    } catch {
      return false;
    }
    const lock = npmLockfile.safeParse(json);
    if (!lock.success) return false;
    const inPackages = Object.entries(lock.data.packages ?? {}).some(([key, entry]) => (key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`)) && entry.version === version);
    const inDependencies = (deps: NpmV1Dependencies | undefined): boolean =>
      Object.entries(deps ?? {}).some(([key, entry]) => (key === name && entry.version === version) || inDependencies(entry.dependencies));
    return inPackages || inDependencies(lock.data.dependencies);
  }
  if (file === "yarn.lock") {
    return content.split(/\n\s*\n/).some((block) => {
      const lines = block.split("\n").filter((l) => l.trim() && !l.startsWith("#"));
      const header = lines[0];
      if (!header || /^\s/.test(header)) return false;
      const names = header
        .replace(/:\s*$/, "")
        .split(",")
        .map((spec) => spec.trim().replace(/^"|"$/g, ""))
        .map((spec) => spec.slice(0, spec.indexOf("@", 1)));
      const pinned = lines.slice(1).some((l) => /^\s+version:?\s+"?([^"\s]+)"?\s*$/.exec(l)?.[1] === version);
      return names.includes(name) && pinned;
    });
  }
  const lines = content.split("\n");
  return lines.some((line, i) => hasToken(line, name, NAME_CHARS) && (hasToken(line, version, VERSION_CHARS) || hasToken(lines[i + 1] ?? "", version, VERSION_CHARS)));
}
