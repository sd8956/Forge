import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { and, asc, eq, max } from "drizzle-orm";
import type { ChangePath, ChangeStage } from "@forge/shared";
import { changeBranch, changeStages, changeWorktreeName, nextChangeRequestStatus, type ChangeRequestEvent } from "../domain/change-request.js";
import type { MergeAttempt } from "../domain/change-merge.js";
import { nextStageStatus, type DefinitionEvent } from "../domain/definition.js";
import type { Db } from "./client.js";
import { changeRequests, changeRequestStages, events, type ChangeRequestRow, type ChangeRequestStageRow, type EventRow } from "./schema.js";

type StagePatch = Partial<Omit<ChangeRequestStageRow, "id" | "changeRequestId" | "stage" | "status">>;
type RequestPatch = Partial<Pick<ChangeRequestRow, "escalationReason" | "prUrl" | "lastError" | "mergedAt" | "approvedCommit" | "mergeBlocked" | "mergeAttempt">>;

export interface NewChangeRequest {
  projectId: string;
  repoPath: string;
  path: ChangePath;
  title: string;
  request: string;
  baseBranch: string;
  baseCommit: string;
}

/**
 * Reads and writes of change requests. A request's number is the next one of its project; stage and request status
 * change only through `transition` and `requestTransition`, which apply the domain tables.
 */
export class ChangeRequestStore {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
    private readonly onEvent: (event: EventRow) => void = () => undefined,
  ) {}

  /** The number the project's next request gets. */
  nextNumber(projectId: string): number {
    const row = this.db.select({ last: max(changeRequests.number) }).from(changeRequests).where(eq(changeRequests.projectId, projectId)).get();
    return (row?.last ?? 0) + 1;
  }

  create(input: NewChangeRequest): ChangeRequestRow {
    return this.db.transaction((tx) => {
      const last = tx.select({ last: max(changeRequests.number) }).from(changeRequests).where(eq(changeRequests.projectId, input.projectId)).get();
      const number = (last?.last ?? 0) + 1;
      const created = tx
        .insert(changeRequests)
        .values({
          ...input,
          id: randomUUID(),
          number,
          status: "in_progress",
          branch: changeBranch(number),
          worktreePath: join(input.repoPath, ".worktrees", changeWorktreeName(number)),
          createdAt: this.now(),
          updatedAt: this.now(),
        })
        .returning()
        .get();
      this.insertStages(tx, created.id, input.path);
      return created;
    });
  }

  get(id: string): ChangeRequestRow | undefined {
    return this.db.select().from(changeRequests).where(eq(changeRequests.id, id)).get();
  }

  byNumber(projectId: string, number: number): ChangeRequestRow | undefined {
    return this.db.select().from(changeRequests).where(and(eq(changeRequests.projectId, projectId), eq(changeRequests.number, number))).get();
  }

  /** A project's requests in number order, or every request. */
  list(projectId?: string): ChangeRequestRow[] {
    const query = this.db.select().from(changeRequests);
    return (projectId ? query.where(eq(changeRequests.projectId, projectId)) : query).orderBy(asc(changeRequests.projectId), asc(changeRequests.number)).all();
  }

  /** The request's stages in the order of its path. */
  stages(id: string): ChangeRequestStageRow[] {
    const request = this.get(id);
    if (!request) return [];
    const rows = this.db.select().from(changeRequestStages).where(eq(changeRequestStages.changeRequestId, id)).all();
    return changeStages(request.path)
      .map((s) => rows.find((r) => r.stage === s))
      .filter((r): r is ChangeRequestStageRow => Boolean(r));
  }

  stage(id: string, stage: ChangeStage): ChangeRequestStageRow | undefined {
    return this.db.select().from(changeRequestStages).where(and(eq(changeRequestStages.changeRequestId, id), eq(changeRequestStages.stage, stage))).get();
  }

  byStep(stepId: string): ChangeRequestStageRow | undefined {
    return this.db.select().from(changeRequestStages).where(eq(changeRequestStages.stepId, stepId)).get();
  }

  /** Applies a stage event from the transition table; returns false when it does not apply. */
  transition(id: string, stage: ChangeStage, event: DefinitionEvent, patch: StagePatch = {}, payload: Record<string, unknown> = {}): boolean {
    const moved = this.db.transaction((tx) => {
      const row = tx.select().from(changeRequestStages).where(and(eq(changeRequestStages.changeRequestId, id), eq(changeRequestStages.stage, stage))).get();
      const to = row ? nextStageStatus(row.status, event) : null;
      if (!row || !to) return null;
      tx.update(changeRequestStages).set({ ...patch, status: to, updatedAt: this.now() }).where(eq(changeRequestStages.id, row.id)).run();
      return { from: row.status, to };
    });
    if (moved) this.recordEvent(id, "stage_transition", { stage, event, ...moved, ...payload });
    return moved !== null;
  }

  /**
   * Applies a request event from the transition table; returns false when it does not apply. `along` runs in the same
   * transaction, only when the event applies: what it writes to the database is kept or lost with the status.
   */
  requestTransition(id: string, event: ChangeRequestEvent, patch: RequestPatch = {}, payload: Record<string, unknown> = {}, along?: () => void): boolean {
    const moved = this.db.transaction((tx) => {
      const row = tx.select().from(changeRequests).where(eq(changeRequests.id, id)).get();
      const to = row ? nextChangeRequestStatus(row.status, event) : null;
      if (!row || !to) return null;
      tx.update(changeRequests).set({ ...patch, status: to, updatedAt: this.now() }).where(eq(changeRequests.id, id)).run();
      along?.();
      return { from: row.status, to };
    });
    if (moved) this.recordEvent(id, "request_transition", { event, ...moved, ...payload });
    return moved !== null;
  }

  /**
   * The person accepted the escalation: the request becomes Staged and its stages are replaced by Staged's, all
   * pending; the request itself (number, branch, worktree) is kept. False when no escalation waits.
   */
  switchToStaged(id: string): boolean {
    const moved = this.db.transaction((tx) => {
      const row = tx.select().from(changeRequests).where(eq(changeRequests.id, id)).get();
      const to = row && row.path === "quick" ? nextChangeRequestStatus(row.status, "accept_escalation") : null;
      if (!row || !to) return null;
      tx.delete(changeRequestStages).where(eq(changeRequestStages.changeRequestId, id)).run();
      this.insertStages(tx, id, "staged");
      tx.update(changeRequests).set({ status: to, path: "staged", escalationReason: null, updatedAt: this.now() }).where(eq(changeRequests.id, id)).run();
      return { from: row.status, to };
    });
    if (moved) this.recordEvent(id, "request_transition", { event: "accept_escalation", ...moved, path: "staged" });
    return moved !== null;
  }

  update(id: string, stage: ChangeStage, patch: StagePatch): void {
    this.db
      .update(changeRequestStages)
      .set({ ...patch, updatedAt: this.now() })
      .where(and(eq(changeRequestStages.changeRequestId, id), eq(changeRequestStages.stage, stage)))
      .run();
  }

  /** Fields that are not the status: the last PR error. */
  setLastError(id: string, lastError: string | null): void {
    this.db.update(changeRequests).set({ lastError, updatedAt: this.now() }).where(eq(changeRequests.id, id)).run();
  }

  /** The commit the person's latest approval produced. */
  setApprovedCommit(id: string, approvedCommit: string): void {
    this.db.update(changeRequests).set({ approvedCommit, updatedAt: this.now() }).where(eq(changeRequests.id, id)).run();
  }

  setMergeAttempt(id: string, mergeAttempt: MergeAttempt | null): void {
    this.db.update(changeRequests).set({ mergeAttempt }).where(eq(changeRequests.id, id)).run();
  }

  /** Why the merge waits for the person, or null when it does not; recorded (and announced) only when it changes. */
  setMergeBlocked(id: string, reason: string | null): void {
    if ((this.get(id)?.mergeBlocked ?? null) === reason) return;
    this.db.update(changeRequests).set({ mergeBlocked: reason, updatedAt: this.now() }).where(eq(changeRequests.id, id)).run();
    this.recordEvent(id, reason ? "change_merge_blocked" : "change_merge_unblocked", reason ? { reason } : {});
  }

  events(id: string): EventRow[] {
    return this.db
      .select()
      .from(events)
      .where(and(eq(events.entity, "change_request"), eq(events.entityId, id)))
      .orderBy(asc(events.id))
      .all();
  }

  recordEvent(id: string, type: string, payload: Record<string, unknown>): void {
    this.onEvent(this.db.insert(events).values({ entity: "change_request", entityId: id, type, payload, ts: this.now() }).returning().get());
  }

  private insertStages(tx: Pick<Db, "insert">, id: string, path: ChangePath): void {
    for (const stage of changeStages(path)) {
      tx.insert(changeRequestStages).values({ id: randomUUID(), changeRequestId: id, stage, status: "pending", approvedScreens: [], updatedAt: this.now() }).run();
    }
  }
}
