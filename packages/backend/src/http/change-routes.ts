import { approveScreenRequest, CHANGE_STAGES, requestChangesRequest, startChangeRequest } from "@forge/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { ProjectStore } from "../db/project-store.js";
import { ChangeRequestError, type ChangeRequestService } from "../definition/change-request-service.js";
import { sendFactoryFile } from "./definition-routes.js";

const projectParams = z.object({ projectId: z.uuid() });
const changeParams = projectParams.extend({ number: z.coerce.number().int().min(1).max(999_999) });
const stageParams = changeParams.extend({ stage: z.enum(CHANGE_STAGES) });
const bad = (reply: FastifyReply, error: z.ZodError) => reply.code(400).send({ error: "invalid_request", issues: error.issues });

/**
 * Change requests of a project (`/projects/:projectId/changes/:number`, number 1 for CR-001). Every route needs the
 * local token, as everything but /health.
 */
export function registerChangeRoutes(app: FastifyInstance, deps: { changes: ChangeRequestService; projects: ProjectStore }): void {
  const { changes } = deps;
  const fail = (reply: FastifyReply, error: unknown) => {
    if (error instanceof ChangeRequestError) return reply.code(409).send({ error: "change_refused", message: error.message });
    throw error;
  };
  /** The request named by the URL, or the reply that says why there is none. */
  const resolveRequest = (request: { params: unknown }, reply: FastifyReply) => {
    const params = changeParams.safeParse(request.params);
    if (!params.success) return { reply: bad(reply, params.error) };
    const cr = changes.byNumber(params.data.projectId, params.data.number);
    if (!cr) return { reply: reply.code(404).send({ error: "no_change_request" }) };
    return { id: cr.id };
  };

  app.get("/projects/:projectId/changes", (request, reply) => {
    const params = projectParams.safeParse(request.params);
    if (!params.success) return bad(reply, params.error);
    if (!deps.projects.get(params.data.projectId)) return reply.code(404).send({ error: "unknown_project" });
    return changes.list(params.data.projectId);
  });

  app.post("/projects/:projectId/changes", async (request, reply) => {
    const params = projectParams.safeParse(request.params);
    const body = startChangeRequest.safeParse(request.body);
    if (!params.success) return bad(reply, params.error);
    if (!body.success) return bad(reply, body.error);
    if (!deps.projects.get(params.data.projectId)) return reply.code(404).send({ error: "unknown_project" });
    try {
      return await reply.code(201).send(await changes.begin(params.data.projectId, body.data));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get("/projects/:projectId/changes/:number", (request, reply) => {
    const found = resolveRequest(request, reply);
    return "id" in found ? changes.view(found.id) : found.reply;
  });

  const stageAction = (action: "approve" | "retry") =>
    app.post(`/projects/:projectId/changes/:number/stages/:stage/${action}`, async (request, reply) => {
      const params = stageParams.safeParse(request.params);
      if (!params.success) return bad(reply, params.error);
      const found = resolveRequest(request, reply);
      if (!("id" in found)) return found.reply;
      try {
        return await (action === "approve" ? changes.approve(found.id, params.data.stage) : changes.retry(found.id, params.data.stage));
      } catch (error) {
        return fail(reply, error);
      }
    });
  stageAction("approve");
  stageAction("retry");

  app.post("/projects/:projectId/changes/:number/stages/:stage/changes", async (request, reply) => {
    const params = stageParams.safeParse(request.params);
    const body = requestChangesRequest.safeParse(request.body);
    if (!params.success) return bad(reply, params.error);
    if (!body.success) return bad(reply, body.error);
    const found = resolveRequest(request, reply);
    if (!("id" in found)) return found.reply;
    try {
      return await changes.requestChanges(found.id, params.data.stage, body.data.feedback);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post("/projects/:projectId/changes/:number/screens/approve", (request, reply) => {
    const body = approveScreenRequest.safeParse(request.body);
    const found = resolveRequest(request, reply);
    if (!("id" in found)) return found.reply;
    if (!body.success) return bad(reply, body.error);
    try {
      return changes.approveScreen(found.id, body.data.screen);
    } catch (error) {
      return fail(reply, error);
    }
  });

  const requestAction = (path: string, run: (id: string) => Promise<unknown>) =>
    app.post(`/projects/:projectId/changes/:number/${path}`, async (request, reply) => {
      const found = resolveRequest(request, reply);
      if (!("id" in found)) return found.reply;
      try {
        return await run(found.id);
      } catch (error) {
        return fail(reply, error);
      }
    });
  requestAction("escalation/accept", (id) => changes.acceptEscalation(id));
  requestAction("escalation/decline", (id) => changes.declineEscalation(id));
  requestAction("pr", (id) => changes.retryPullRequest(id));
  requestAction("merge", (id) => changes.retryMerge(id));
  requestAction("discard", (id) => changes.discard(id));

  /** A file under .factory/ of the request's worktree, or of the clone once merged. */
  app.get("/projects/:projectId/changes/:number/files/*", (request, reply) => {
    const path = z.object({ "*": z.string().min(1) }).safeParse(request.params);
    const found = resolveRequest(request, reply);
    if (!("id" in found)) return found.reply;
    if (!path.success) return bad(reply, path.error);
    const file = changes.filePath(found.id, `.factory/${path.data["*"]}`);
    if (!file) return reply.code(404).send({ error: "not_found" });
    return sendFactoryFile(reply, file);
  });
}
