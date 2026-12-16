import { isAbsolute, relative, resolve } from "node:path";

/**
 * Decides, before a tool runs, whether a step's tool call is one that would
 * stop the pipeline on a permission prompt (or leave the worktree). Denying it
 * with a corrective reason lets the agent fix its own call instead of waiting
 * for a person. Pure: the PreToolUse hook endpoint applies it.
 */
export type GuardRule =
  | "heredoc"
  | "inline_script"
  | "variable"
  | "expansion"
  | "cd"
  | "redirect"
  | "in_place_edit"
  | "unquoted_glob"
  | "env_prefix"
  | "outside_factory"
  | "outside_stage"
  | "outside_worktree";

export type GuardResult = { allow: true } | { allow: false; rule: GuardRule; reason: string };

const WRITE_WITH_TOOLS =
  "Forge steps write files only with the Write and Edit tools. Use Write or Edit instead of heredocs, redirects, inline scripts or in-place edits; those Bash forms stop the pipeline on a permission prompt.";
const LITERAL_VALUES =
  "Use literal values instead of shell variables, $(...) or backticks: type the path, commit or value from input.md directly. Expansions stop the pipeline on a permission prompt.";
const QUOTE_GLOBS =
  "Quote glob patterns (find . -name '*.js'), or use the Glob tool to list files and Grep to search them. An unquoted glob in find, git, sed or sort stops the pipeline on a permission prompt, because it could expand to a flag.";
/** Commands with write- or exec-capable flags: Claude Code asks about any unquoted glob in them. */
const GLOB_SENSITIVE = new Set(["find", "git", "sed", "sort"]);
const NO_ENV_PREFIX =
  "Do not put NAME=value in front of a command; that form stops the pipeline on a permission prompt. Pass it as an argument instead, for example make e2e EVIDENCE_DIR=.factory/runs/<TASK>/e2e/<attempt>/evidence.";
const NO_CD = "Do not cd. Run every command from the worktree root with relative paths (git and the tools already run there).";

const deny = (rule: GuardRule, reason: string): GuardResult => ({ allow: false, rule, reason });

function insideWorktree(path: string, worktree: string): boolean {
  if (path === "/dev/null") return true;
  const rel = relative(worktree, resolve(worktree, path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function outside(path: string, worktree: string): GuardResult {
  return deny("outside_worktree", `Stay inside the task worktree (${worktree}). Do not read, list or write ${path}.`);
}

export function guardBash(command: string, worktree: string): GuardResult {
  if (/<<-?\s*['"]?[A-Za-z_]+/.test(command)) {
    return /\b(python3?|node|perl|ruby)\b[^\n|;&]*<</.test(command) ? deny("inline_script", WRITE_WITH_TOOLS) : deny("heredoc", WRITE_WITH_TOOLS);
  }

  // Single-quoted text is literal for the shell; double-quoted text still expands.
  const noSingle = command.replace(/'[^']*'/g, "''");
  if (/^\s*[A-Za-z_][A-Za-z0-9_]*=\S*\s*($|[;\n]|&&)/m.test(noSingle) || /[;\n&]\s*[A-Za-z_][A-Za-z0-9_]*=\S*\s*($|[;\n]|&&)/.test(noSingle)) {
    return deny("variable", LITERAL_VALUES);
  }
  if (/\$\(|`|\$[A-Za-z_{]/.test(noSingle)) return deny("expansion", LITERAL_VALUES);
  if (/(^|[;&|\n]\s*)[A-Za-z_][A-Za-z0-9_]*=\S*\s+[^\s;&|]/.test(noSingle.replace(/"(?:[^"\\]|\\.)*"/g, '""'))) return deny("env_prefix", NO_ENV_PREFIX);

  const code = noSingle.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  if (/(^|[;&|\n]\s*)cd\s/.test(code)) return deny("cd", NO_CD);
  if (/\b(python3?|node|perl|ruby|deno|bun)(\s+-[A-Za-z]+)*?\s+(-c|-e|-p|--eval|--print|-)(\s|$)/.test(code)) return deny("inline_script", WRITE_WITH_TOOLS);
  if (/\bsed\s+(-[a-zA-Z]*i|--in-place)\b/.test(code) || /(^|[|;&\n]\s*)tee\b/.test(code)) return deny("in_place_edit", WRITE_WITH_TOOLS);

  for (const part of code.split(/[;&|\n]+/)) {
    const [program, ...args] = part.trim().split(/\s+/);
    if (program && GLOB_SENSITIVE.has(program) && args.some((a) => /[*?[]/.test(a))) return deny("unquoted_glob", QUOTE_GLOBS);
  }

  for (const match of code.matchAll(/(^|[^0-9&<>])>>?\s*([^\s;&|]+)/g)) {
    const target = match[2] ?? "";
    if (!target.startsWith("&") && target !== "/dev/null") return deny("redirect", WRITE_WITH_TOOLS);
  }

  for (const token of code.split(/[\s;&|()<>]+/)) {
    // NAME=/path and --flag=/path name a path too.
    for (const path of [token, token.slice(token.indexOf("=") + 1)]) {
      if (path.startsWith("~")) return outside(path, worktree);
      if (path.startsWith("/") && !insideWorktree(path, worktree)) return outside(path, worktree);
    }
  }
  return { allow: true };
}

/** Tools whose path argument must stay inside the worktree. */
const PATH_FIELDS: Record<string, string> = { Read: "file_path", Write: "file_path", Edit: "file_path", MultiEdit: "file_path", NotebookEdit: "notebook_path", Glob: "path", Grep: "path" };

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/**
 * `writeRoot` narrows where write tools may write (a definition stage writes
 * only `.factory/`, and never the step settings Forge copied there).
 * `writeOnly` narrows it more, to some files and folders ("/" at the end) of
 * the worktree: a change request stage writes only its own documents.
 */
export function guardTool(toolName: string, toolInput: Record<string, unknown>, worktree: string, writeRoot?: string, writeOnly?: readonly string[]): GuardResult {
  if (toolName === "Bash") {
    const command = toolInput.command;
    return typeof command === "string" ? guardBash(command, worktree) : { allow: true };
  }
  const field = PATH_FIELDS[toolName];
  const path = field ? toolInput[field] : undefined;
  if (typeof path === "string" && isAbsolute(path) && !insideWorktree(path, worktree)) return outside(path, worktree);
  if (writeRoot && WRITE_TOOLS.has(toolName) && typeof path === "string") {
    const full = resolve(worktree, path);
    const steps = resolve(writeRoot, "steps");
    if (!insideWorktree(full, writeRoot) || insideWorktree(full, steps)) {
      return deny("outside_factory", `A definition stage writes only inside ${writeRoot} (and never .factory/steps/). Forge owns the rest of the repository; do not write ${path}.`);
    }
    if (writeOnly && !writeOnly.some((own) => (own.endsWith("/") ? insideWorktree(full, resolve(worktree, own)) : full === resolve(worktree, own)))) {
      return deny("outside_stage", `This stage writes only ${writeOnly.join(", ")}. The person approves the other documents at their own stage; do not write ${path}.`);
    }
  }
  return { allow: true };
}
