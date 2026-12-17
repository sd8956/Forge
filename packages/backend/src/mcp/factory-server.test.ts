import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import type { StepService } from "../steps/step-service.js";
import { createFactoryMcpServer } from "./factory-server.js";

const REPORT = { status: "done", summary: "Done.", artifacts: ["a.md"] };

async function connect(report: StepService["report"]) {
  const server = createFactoryMcpServer("s1", { report }, "e2e", 10);
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

describe("factory MCP server", () => {
  it("shows progress while the backend checks a report, so a long check does not time out", async () => {
    let progress = 0;
    const client = await connect(() => new Promise((resolve) => setTimeout(() => resolve({ ok: true, message: "Reported." }), 120)));
    // Each progress message restarts the 60 ms limit, as Claude Code does with its own.
    const result = await client.callTool({ name: "report_step", arguments: REPORT }, undefined, { timeout: 60, resetTimeoutOnProgress: true, onprogress: () => progress++ });
    expect(result).toMatchObject({ isError: false, content: [{ text: "Reported." }] });
    expect(progress).toBeGreaterThan(2);
  });

  it("tells the report that its session went away", async () => {
    const aborted = new Promise<boolean>((resolve) => {
      void connect((_id, _input, signal) => new Promise(() => signal?.addEventListener("abort", () => resolve(true)))).then((client) => {
        client.callTool({ name: "report_step", arguments: REPORT }).catch(() => undefined);
        setTimeout(() => void client.close(), 30);
      });
    });
    expect(await aborted).toBe(true);
  });
});
