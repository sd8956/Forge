import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { SelfUpdateService } from "../update/self-update-service.js";

/**
 * Forge's own updates: the running version, the last check, and "Check now". They sit behind the local token or the
 * panel's session cookie like every route but `/health`: the server's `onRequest` hook guards them.
 */
export function registerUpdateRoutes(app: FastifyInstance, deps: { updates: SelfUpdateService }): void {
  app.get("/forge/update", () => deps.updates.status());

  /** Runs a check now (joining one already running) and answers with the status, whose `lastCheck` is its outcome. */
  app.post("/forge/update/check", async (request, reply) => {
    const body = z.object({}).strict().safeParse(request.body ?? {});
    if (!body.success) return reply.code(400).send({ error: "invalid_request", issues: body.error.issues });
    // A manual check: it retries an update that failed, which automatic checks leave until origin/main moves.
    await deps.updates.check("manual");
    return deps.updates.status();
  });
}
