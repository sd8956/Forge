#!/usr/bin/env node
// Fake `gh` for integration tests. State lives in the JSON file FAKE_GH_STATE, which tests edit:
// { login, prs: { "<n>": { state, headRefOid, statusCheckRollup, comments, issueComments, reviews, body } },
//   logs: { "<actions run id>": "log" },
//   newPr: { ... } }  fields for the next PRs created (a conflict, pending checks, mergeError: "why gh refuses")
// A created PR describes its real branch (head commit, changed files), and `pr merge` merges it into its real origin.
// Only commands that change something write the state back, so a test editing the file while the
// watcher reads it never loses its edit. Every call is appended to FAKE_GH_STATE.calls (JSONL).
// It implements exactly the gh commands Forge and the fake claude use.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const file = process.env.FAKE_GH_STATE;
if (!file) {
  process.stderr.write("FAKE_GH_STATE is not set\n");
  process.exit(2);
}
const state = JSON.parse(readFileSync(file, "utf8"));
const args = process.argv.slice(2);
appendFileSync(`${file}.calls`, `${JSON.stringify(args)}\n`);

let changed = false;
const save = () => {
  if (!changed) return;
  writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 2));
  renameSync(`${file}.tmp`, file);
};
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const field = (name) => {
  const raw = args.find((a, i) => args[i - 1] === "-f" && a.startsWith(`${name}=`))?.slice(name.length + 1);
  if (raw !== undefined) return raw;
  // -F name=@file reads the value from a file, like gh does.
  const typed = args.find((a, i) => args[i - 1] === "-F" && a.startsWith(`${name}=`))?.slice(name.length + 1);
  return typed?.startsWith("@") ? readFileSync(typed.slice(1), "utf8") : typed;
};
const pr = (n) => {
  const found = state.prs?.[String(n)];
  if (!found) {
    process.stderr.write(`no pull request found for ${n}\n`);
    save();
    process.exit(1);
  }
  return found;
};
const git = (...argv) => execFileSync("git", argv, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
/** Writes nothing, says why and exits as gh does when it refuses. */
const refuse = (why) => {
  process.stderr.write(`${why}\n`);
  save();
  process.exit(1);
};
const nextId = () => (state.nextId = (state.nextId ?? 1000) + 1);
const lines = (items) => process.stdout.write(items.map((i) => JSON.stringify(i)).join("\n") + (items.length ? "\n" : ""));

const [cmd, sub] = args;
if (cmd === "pr" && sub === "view") {
  const p = pr(args[2]);
  const out = {};
  for (const key of (flag("--json") ?? "").split(",")) out[key] = p[key];
  process.stdout.write(JSON.stringify(out));
} else if (cmd === "pr" && sub === "list") {
  // Only what Forge asks: the URL of the open PR for a head branch, or nothing.
  const head = flag("--head");
  const found = Object.entries(state.prs ?? {}).find(([, p]) => p.headRefName === head && p.state === "OPEN");
  process.stdout.write(found ? `https://github.com/example/repo/pull/${found[0]}\n` : "\n");
} else if (cmd === "pr" && sub === "create") {
  if (Object.values(state.prs ?? {}).some((p) => p.headRefName === flag("--head") && p.state === "OPEN")) refuse(`a pull request for branch "${flag("--head")}" already exists`);
  const number = Object.keys(state.prs ?? {}).length + 100;
  const [head, base] = [flag("--head"), flag("--base")];
  const files = git("diff", "--name-status", "--no-renames", `origin/${base}...${head}`).split("\n").filter(Boolean).map((line) => ({ filename: line.split("\t")[1], status: { A: "added", D: "removed" }[line[0]] ?? "modified" }));
  state.prs = {
    ...state.prs,
    [number]: {
      state: "OPEN",
      isDraft: false,
      headRefOid: git("rev-parse", head),
      headRefName: head,
      baseRefName: base,
      baseRefOid: git("rev-parse", `origin/${base}`),
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      mergeCommit: null,
      origin: git("ls-remote", "--get-url", "origin"),
      title: flag("--title"),
      body: flag("--body"),
      statusCheckRollup: [],
      files,
      changedFiles: files.length,
      comments: [],
      issueComments: [],
      reviews: [],
      ...state.newPr,
    },
  };
  changed = true;
  // GitHub created it and the answer never arrived.
  if (state.createLost) refuse("gh: the connection was lost");
  process.stdout.write(`https://github.com/example/repo/pull/${number}\n`);
} else if (cmd === "pr" && sub === "merge") {
  const p = pr(args[2]);
  if (args.includes("--admin") || args.includes("--auto") || !args.includes("--merge")) refuse("fake gh: only a plain --merge is allowed");
  if (flag("--match-head-commit") !== p.headRefOid) refuse("GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)");
  if (p.mergeError) refuse(p.mergeError);
  // A merge commit in the bare origin, as GitHub makes it.
  const main = git("-C", p.origin, "rev-parse", `refs/heads/${p.baseRefName}`);
  const tree = git("-C", p.origin, "merge-tree", "--write-tree", main, p.headRefOid);
  const oid = git("-C", p.origin, "-c", "user.name=gh", "-c", "user.email=gh@example.invalid", "commit-tree", tree, "-p", main, "-p", p.headRefOid, "-m", `Merge pull request #${args[2]} from ${p.headRefName}`);
  git("-C", p.origin, "update-ref", `refs/heads/${p.baseRefName}`, oid);
  Object.assign(p, { state: "MERGED", mergeCommit: { oid } });
  changed = true;
} else if (cmd === "pr" && sub === "close") {
  const p = pr(args[2]);
  if (p.closeError) refuse(p.closeError);
  if (p.state !== "OPEN") refuse(`Pull request #${args[2]} can't be closed because it was already ${p.state.toLowerCase()}`);
  p.state = "CLOSED";
  changed = true;
} else if (cmd === "pr" && sub === "edit") {
  pr(args[2]).body = readFileSync(flag("--body-file"), "utf8");
  changed = true;
} else if (cmd === "run" && sub === "view") {
  process.stdout.write(state.logs?.[args[2]] ?? "");
} else if (cmd === "api") {
  const path = args.find((a, i) => i > 0 && a.startsWith("repos/"));
  const post = flag("-X") === "POST";
  let m;
  if (post && (m = /pulls\/(\d+)\/comments\/(\d+)\/replies$/.exec(path))) {
    const p = pr(m[1]);
    const parent = p.comments.find((c) => c.id === Number(m[2]));
    const reply = { id: nextId(), login: state.login, body: field("body"), path: parent?.path ?? null, line: parent?.line ?? null, url: `https://github.com/r/pull/${m[1]}#discussion_r${state.nextId}` };
    p.comments.push(reply);
    changed = true;
    process.stdout.write(JSON.stringify({ id: reply.id }));
  } else if (post && (m = /issues\/(\d+)\/comments$/.exec(path))) {
    const p = pr(m[1]);
    const comment = { id: nextId(), login: state.login, body: field("body"), url: `https://github.com/r/pull/${m[1]}#issuecomment-${state.nextId}` };
    p.issueComments.push(comment);
    changed = true;
    process.stdout.write(JSON.stringify({ id: comment.id }));
  } else if ((m = /pulls\/(\d+)\/comments$/.exec(path))) {
    lines(pr(m[1]).comments.map(({ id, login, body, path: p, line, url }) => ({ id, login, body, path: p, line, url })));
  } else if ((m = /pulls\/(\d+)\/files$/.exec(path))) {
    lines(pr(m[1]).files.map((f) => ({ path: f.filename, previousPath: f.previous_filename ?? null, status: f.status ?? "modified" })));
  } else if ((m = /issues\/(\d+)\/comments$/.exec(path))) {
    lines(pr(m[1]).issueComments.map(({ id, login, body, url }) => ({ id, login, body, url })));
  } else if (/\/collaborators$/.test(path)) {
    lines((state.collaborators ?? []).map(({ login, push }) => ({ login, push })));
  } else if ((m = /pulls\/(\d+)\/reviews$/.exec(path))) {
    lines(pr(m[1]).reviews.map(({ id, login, body, state: s, url }) => ({ id, login, body, state: s, url })));
  } else {
    process.stderr.write(`fake gh: unsupported api call ${args.join(" ")}\n`);
    save();
    process.exit(1);
  }
} else {
  process.stderr.write(`fake gh: unsupported command ${args.join(" ")}\n`);
  save();
  process.exit(1);
}
save();
