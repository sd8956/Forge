import { isAbsolute, relative, resolve, sep } from "node:path";

/**
 * The absolute path of `path` when it is a relative path that stays inside `dir`, else null. Outside means the
 * relative path climbs out ("..", "../x") or is absolute, not a name that merely starts with two dots.
 */
export function insideDir(dir: string, path: string): string | null {
  const absolute = resolve(dir, path);
  const rel = relative(dir, absolute);
  const climbsOut = rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  return !isAbsolute(path) && !climbsOut ? absolute : null;
}
