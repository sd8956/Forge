import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { scratch } from "../../test/helpers.js";
import { ChangeRequestStore } from "./change-request-store.js";
import { openDatabase } from "./client.js";
import { PlanStore } from "./plan-store.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const fields = { repoPath: "/r", baseBranch: "main", baseCommit: "abc1234", request: "Add a CSV export.", title: "Add a CSV export" };

describe("ChangeRequestStore", () => {
  it("numbers requests per project and creates the stages of their path", () => {
    const { db, close } = openDatabase(":memory:");
    const store = new ChangeRequestStore(db, () => 1000);
    const first = store.create({ projectId: "p1", path: "quick", ...fields });
    const second = store.create({ projectId: "p1", path: "staged", ...fields });
    const other = store.create({ projectId: "p2", path: "quick", ...fields });
    expect([first.number, second.number, other.number]).toEqual([1, 2, 1]);
    expect([first.branch, first.worktreePath]).toEqual(["forge/change-001", "/r/.worktrees/change-001"]);
    expect(second.status).toBe("in_progress");
    expect(store.stages(first.id).map((s) => `${s.stage}:${s.status}`)).toEqual(["change:pending"]);
    expect(store.stages(second.id).map((s) => s.stage)).toEqual(["requirements", "design", "backlog"]);
    expect(store.list("p1").map((c) => c.number)).toEqual([1, 2]);
    expect(store.byNumber("p2", 1)?.id).toBe(other.id);
    close();
  });

  it("moves stages and requests only through their transition tables", () => {
    const { db, close } = openDatabase(":memory:");
    const store = new ChangeRequestStore(db);
    const cr = store.create({ projectId: "p1", path: "quick", ...fields });
    expect(store.transition(cr.id, "change", "approve")).toBe(false);
    expect(store.transition(cr.id, "change", "start", { stepId: "s1" })).toBe(true);
    expect(store.byStep("s1")?.stage).toBe("change");
    expect(store.transition(cr.id, "change", "escalate")).toBe(true);
    expect(store.requestTransition(cr.id, "merge")).toBe(false);
    expect(store.requestTransition(cr.id, "escalate", { escalationReason: "Two new screens" })).toBe(true);
    expect(store.get(cr.id)).toMatchObject({ status: "escalation_proposed", escalationReason: "Two new screens" });

    // Accepting keeps the request and replaces its stages with Staged's.
    expect(store.switchToStaged(cr.id)).toBe(true);
    expect(store.get(cr.id)).toMatchObject({ status: "in_progress", path: "staged", escalationReason: null });
    expect(store.stages(cr.id).map((s) => `${s.stage}:${s.status}`)).toEqual(["requirements:pending", "design:pending", "backlog:pending"]);
    expect(store.switchToStaged(cr.id)).toBe(false);
    expect(store.events(cr.id).map((e) => e.type)).toEqual(["stage_transition", "stage_transition", "request_transition", "request_transition"]);
    close();
  });

  it("applies on a database created at the previous migration, keeping its rows", () => {
    const root = scratch();
    roots.push(root);
    // The migrations up to 0008 only: what a Forge before change requests created.
    const previous = join(root, "drizzle");
    cpSync(join(import.meta.dirname, "..", "..", "drizzle"), previous, { recursive: true });
    const journalPath = join(previous, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
    writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.tag < "0009") }));
    const file = join(root, "forge.db");
    const old = new Database(file);
    migrate(drizzle(old), { migrationsFolder: previous });
    old.prepare("INSERT INTO definition (project_id, repo_path, worktree_path, branch, idea, created_at, mode, merged_at) VALUES ('p1', '/r', '/r/.worktrees/definition', 'forge/definition', 'An idea', 1, 'existing', 2)").run();
    old.prepare("INSERT INTO definition_stage (id, project_id, stage, status, approved_screens, updated_at) VALUES ('s1', 'p1', 'backlog', 'approved', '[]', 1)").run();
    expect(old.prepare("SELECT name FROM sqlite_master WHERE name = 'change_request'").get()).toBeUndefined();
    old.close();

    const { db, close } = openDatabase(file);
    expect(db.all(sql`SELECT project_id, mode, merged_at FROM definition`)).toEqual([{ project_id: "p1", mode: "existing", merged_at: 2 }]);
    expect(db.all(sql`SELECT id, status FROM definition_stage`)).toEqual([{ id: "s1", status: "approved" }]);
    expect(new ChangeRequestStore(db).create({ projectId: "p1", path: "quick", ...fields }).number).toBe(1);
    close();
  });

  it("adds the merge columns to a database created at 0009, leaving its requests as they were", () => {
    const root = scratch();
    roots.push(root);
    const previous = join(root, "drizzle");
    cpSync(join(import.meta.dirname, "..", "..", "drizzle"), previous, { recursive: true });
    const journalPath = join(previous, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
    expect(journal.entries.at(-1)?.tag).toBe("0010_change_request_merge");
    writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.tag < "0010") }));
    const file = join(root, "forge.db");
    const old = new Database(file);
    migrate(drizzle(old), { migrationsFolder: previous });
    const insert = old.prepare(
      "INSERT INTO change_request (id, project_id, number, title, request, path, status, repo_path, worktree_path, branch, base_branch, base_commit, pr_url, merged_at, created_at, updated_at) VALUES (?, 'p1', ?, 'T', 'R', 'quick', ?, '/r', '/w', 'b', 'main', 'abc1234', 'https://github.com/o/r/pull/1', ?, 1, 1)",
    );
    insert.run("c1", 1, "merged", 5);
    insert.run("c2", 2, "pr_open", null);
    old.close();

    const { db, close } = openDatabase(file);
    expect(new ChangeRequestStore(db).list("p1")).toMatchObject([
      { id: "c1", status: "merged", mergedAt: 5, approvedCommit: null, mergeBlocked: null, mergeAttempt: null },
      { id: "c2", status: "pr_open", mergedAt: null, approvedCommit: null, mergeBlocked: null, mergeAttempt: null },
    ]);
    close();
  });

  it("merges a request and queues its tasks together, or not at all", () => {
    const { db, close } = openDatabase(":memory:");
    const store = new ChangeRequestStore(db);
    const plans = new PlanStore(db);
    const cr = store.create({ projectId: "p1", path: "quick", ...fields });
    store.requestTransition(cr.id, "open_pr", { prUrl: "https://github.com/o/r/pull/1" });
    const tasks = [{ taskId: "TASK-004", wave: 0, modules: [], priority: 0, dependsOn: [] }];
    // The backend stops between the merge and the queue: neither happened, so the next poll does both.
    expect(() =>
      store.requestTransition(cr.id, "merge", { mergedAt: 1 }, {}, () => {
        plans.enqueue("/r", "CR-001", tasks, "CR-001");
        throw new Error("stopped");
      }),
    ).toThrow("stopped");
    expect(store.get(cr.id)?.status).toBe("pr_open");
    expect(plans.queued()).toEqual([]);
    const queue = () => void plans.enqueue("/r", "CR-001", tasks, "CR-001");
    expect(store.requestTransition(cr.id, "merge", { mergedAt: 1 }, {}, queue)).toBe(true);
    // Merged already: the second one neither applies nor queues.
    plans.cancelTask(plans.queued()[0]!.id);
    expect(store.requestTransition(cr.id, "merge", { mergedAt: 2 }, {}, queue)).toBe(false);
    expect(plans.queued()).toEqual([]);
    close();
  });

  it("records why a merge is blocked once per reason", () => {
    const { db, close } = openDatabase(":memory:");
    const store = new ChangeRequestStore(db);
    const cr = store.create({ projectId: "p1", path: "quick", ...fields });
    store.setMergeBlocked(cr.id, null);
    store.setMergeBlocked(cr.id, "It conflicts with main.");
    store.setMergeBlocked(cr.id, "It conflicts with main.");
    store.setMergeBlocked(cr.id, null);
    expect(store.get(cr.id)?.mergeBlocked).toBeNull();
    expect(store.events(cr.id).map((e) => [e.type, e.payload])).toEqual([
      ["change_merge_blocked", { reason: "It conflicts with main." }],
      ["change_merge_unblocked", {}],
    ]);
    close();
  });
});
