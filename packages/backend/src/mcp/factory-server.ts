import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { reportStepInputShape } from "@forge/shared";
import type { StepService } from "../steps/step-service.js";

/**
 * The `factory` MCP server as seen by one step session. The step id comes from
 * the URL of the per-step MCP config, so the agent never has to know it.
 *
 * Checking a report can take minutes (the exit command). Claude Code gives up on a tool that says nothing for 5 minutes,
 * so the server sends progress meanwhile, and the route answers as a stream: without one it gives up after 60 s.
 */
export function createFactoryMcpServer(stepId: string, service: Pick<StepService, "report">, kind = "", progressMs = 15_000): McpServer {
  const server = new McpServer({ name: "factory", version: "0.0.0" });
  // A definition stage reports with report_stage: the person reviews it before anything continues.
  const stage = kind.startsWith("def_");
  server.registerTool(
    stage ? "report_stage" : "report_step",
    {
      title: stage ? "Report the definition stage" : "Report step result",
      description: stage
        ? "Report the result of the current Forge definition stage. Call it exactly once, when the stage files are written " +
          "(done), you cannot continue without the person (blocked) or it could not be completed (failed). Forge checks the " +
          "files, closes the session and shows them to the person, who approves or asks for changes."
        : "Report the result of the current Forge pipeline step. Call it exactly once, when the step is finished " +
          "(done), cannot continue without outside input (blocked) or could not be completed (failed). " +
          "The session is closed right after a successful report.",
      inputSchema: reportStepInputShape,
    },
    async (input, { signal, sendNotification, _meta }) => {
      const progressToken = _meta?.progressToken;
      let progress = 0;
      const beat =
        progressToken === undefined
          ? undefined
          : setInterval(() => {
              // The session may be gone already; `signal` says so to the report.
              sendNotification({ method: "notifications/progress", params: { progressToken, progress: ++progress, message: "Forge is checking the report" } }).catch(() => undefined);
            }, progressMs);
      try {
        const result = await service.report(stepId, input, signal);
        return { content: [{ type: "text", text: result.message }], isError: !result.ok };
      } finally {
        clearInterval(beat);
      }
    },
  );
  return server;
}
