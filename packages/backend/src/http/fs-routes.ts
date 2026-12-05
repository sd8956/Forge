import { homedir } from "node:os";
import { createFolderRequest, folderListQuery } from "@forge/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { z } from "zod";
import { createFolder, listFolders, SetupError } from "../definition/project-setup.js";

const bad = (reply: FastifyReply, error: z.ZodError) => reply.code(400).send({ error: "invalid_request", issues: error.issues });

/**
 * The start form's folder browser: a browser cannot give real paths, so the backend lists folders (never files)
 * and creates a new one. Behind the token like every route but /health.
 */
export function registerFsRoutes(app: FastifyInstance): void {
  app.get("/fs/dirs", (request, reply) => {
    const query = folderListQuery.safeParse(request.query);
    if (!query.success) return bad(reply, query.error);
    try {
      return listFolders(query.data.path ?? homedir(), { hidden: query.data.hidden });
    } catch (error) {
      if (error instanceof SetupError) return reply.code(404).send({ error: "not_a_directory", message: error.message });
      throw error;
    }
  });

  app.post("/fs/dirs", (request, reply) => {
    const body = createFolderRequest.safeParse(request.body);
    if (!body.success) return bad(reply, body.error);
    try {
      return reply.code(201).send(createFolder(body.data.parent, body.data.name));
    } catch (error) {
      if (error instanceof SetupError) return reply.code(409).send({ error: "folder_refused", message: error.message });
      throw error;
    }
  });
}
