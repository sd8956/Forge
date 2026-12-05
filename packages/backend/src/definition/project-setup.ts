import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { FOLDER_LISTING_CAP, type FolderEntry, type FolderListing, type FolderStatus, type GitHubVisibility } from "@forge/shared";
import { isTrusted } from "../runs/trust.js";

const run = promisify(execFile);

/** A request about a folder that Forge refuses, with a message for the person. */
export class SetupError extends Error {}

async function git(cwd: string, args: string[]): Promise<string> {
  return (await run("git", ["-C", cwd, ...args], { encoding: "utf8" })).stdout;
}

const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

function entry(path: string): FolderEntry {
  return { name: basename(path), path, git: existsSync(join(path, ".git")), defined: existsSync(join(path, ".factory", "project.yaml")) };
}

/**
 * The subdirectories of a folder, for the start form's folder browser: never files, dot-folders only when asked,
 * at most FOLDER_LISTING_CAP of them (sorted by name). A symbolic link to a directory counts as one.
 */
export function listFolders(path: string, opts: { hidden: boolean }): FolderListing {
  const dir = resolve(path);
  if (!isDirectory(dir)) throw new SetupError(`Not a directory: ${dir}`);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    throw new SetupError(`Forge cannot read ${dir}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`, { cause: error });
  }
  const folders = names
    .filter((name) => opts.hidden || !name.startsWith("."))
    .filter((name) => isDirectory(join(dir, name)))
    .sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }) || a.localeCompare(b));
  return {
    path: dir,
    parent: dirname(dir) === dir ? null : dirname(dir),
    entries: folders.slice(0, FOLDER_LISTING_CAP).map((name) => entry(join(dir, name))),
    truncated: folders.length > FOLDER_LISTING_CAP,
  };
}

/** Creates one child folder of an existing folder (the name is validated by `createFolderRequest`). */
export function createFolder(parent: string, name: string): FolderEntry {
  const dir = resolve(parent);
  if (!isDirectory(dir)) throw new SetupError(`Not a directory: ${dir}`);
  const path = join(dir, name);
  if (dirname(path) !== dir) throw new SetupError(`${name} is not a folder name`);
  try {
    mkdirSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new SetupError(code === "EEXIST" ? `${path} already exists` : `Forge cannot create ${path}: ${code ?? String(error)}`, { cause: error });
  }
  return entry(path);
}

export async function hasOrigin(path: string): Promise<boolean> {
  return git(path, ["remote", "get-url", "origin"]).then(() => true, () => false);
}

/** What is at a path now: the start form says from it what Forge will set up. */
export async function folderStatus(path: string, claudeConfigFile: string): Promise<FolderStatus> {
  const exists = isDirectory(path);
  const isGit = exists && existsSync(join(path, ".git"));
  const origin = isGit && (await hasOrigin(path));
  let empty: boolean;
  try {
    empty = exists && readdirSync(path).length === 0;
  } catch {
    empty = false;
  }
  return { exists, git: isGit, empty, origin, trusted: isTrusted(claudeConfigFile, path) };
}

/** Forge's commit identity when the person has none configured, so a first commit never fails. */
export async function gitIdentity(cwd: string): Promise<string[]> {
  const email = await git(cwd, ["config", "user.email"]).then((s) => s.trim(), () => "");
  return email ? [] : ["-c", "user.name=Forge", "-c", "user.email=forge@localhost"];
}

/**
 * Turns a folder into a new project's repository: `git init -b main`, a README.md with the project's name and the
 * idea's first line (unless the folder has one), and a first commit of only that README, "chore: start the project".
 */
export async function initRepository(path: string, idea: string): Promise<void> {
  await git(path, ["init", "-q", "-b", "main"]);
  const readme = join(path, "README.md");
  if (!existsSync(readme)) {
    const firstLine = idea.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
    writeFileSync(readme, `# ${basename(path)}\n\n${firstLine}\n`);
  }
  await git(path, ["add", "--", "README.md"]);
  await git(path, [...(await gitIdentity(path)), "commit", "-q", "-m", "chore: start the project"]);
}

/** The GitHub repository name for a folder: its name, when GitHub accepts it as is. */
export function githubRepoName(path: string): string {
  const name = basename(resolve(path));
  // No leading dash: the name is a positional argument to gh, which would read it as an option.
  if (!/^[A-Za-z0-9._][A-Za-z0-9._-]{0,99}$/.test(name) || name === "." || name === "..") {
    throw new SetupError(`The folder name "${name}" cannot be a GitHub repository name; use letters, digits, ".", "-" or "_".`);
  }
  return name;
}

/**
 * `gh repo create <folder name> --private|--public --source <path> --remote origin --push`. On failure the error is
 * gh's own, and Forge removes an `origin` gh may have added, so the local repository stays as it was.
 */
export async function createGitHubRepository(ghBin: string, path: string, visibility: Exclude<GitHubVisibility, "none">): Promise<string> {
  const name = githubRepoName(path);
  // Never replace (or, on failure, remove) a remote the person set up.
  if (await hasOrigin(path)) throw new SetupError(`${path} already has an origin remote; Forge does not replace it. Choose "None" for the GitHub repository.`);
  try {
    const { stdout } = await run(ghBin, ["repo", "create", name, `--${visibility}`, "--source", path, "--remote", "origin", "--push"], { cwd: path, encoding: "utf8" });
    return /https:\/\/\S+/.exec(stdout)?.[0] ?? stdout.trim();
  } catch (error) {
    await git(path, ["remote", "remove", "origin"]).catch(() => undefined);
    const stderr = (error as { stderr?: string }).stderr?.trim();
    throw new SetupError(`GitHub repository not created: ${stderr || (error as Error).message}`, { cause: error });
  }
}
