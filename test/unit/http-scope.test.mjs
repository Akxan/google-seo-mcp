import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { z } from "zod";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { currentRequest, runWithAuth } from "../../dist/google.js";
import { requestOptions } from "../../dist/http.js";

/**
 * http.ts serves every request through ONE createMcpHandler, wraps a hosted user's request in runWithAuth()
 * and hands the authorized options over in req.auth. Both must reach the tool handler of that same request,
 * also when requests overlap: otherwise a hosted user's call runs on the operator's Google credentials, or an
 * OAuth client gets the operator's toolset. Same wiring as http.ts, on loopback only.
 */
test("per-request auth scope and options reach tool handlers, in both protocol eras and under concurrency", async () => {
  const handler = createMcpHandler((ctx) => {
    const options = requestOptions(ctx);
    const server = new McpServer({ name: "scope-test", version: "0" });
    server.registerTool("whoami", { description: "Report the request scope", inputSchema: z.object({ delayMs: z.number().default(0) }) }, async ({ delayMs }) => {
      await new Promise((r) => setTimeout(r, delayMs));
      return { content: [{ type: "text", text: JSON.stringify({ label: currentRequest()?.label ?? null, options }) }] };
    });
    return server;
  });
  const serve = toNodeHandler(handler);
  const httpServer = http.createServer((req, res) => {
    const who = req.headers["x-who"];
    req.auth = { token: "", clientId: "test", scopes: [], extra: { options: { toolsets: [String(who)] } } };
    void (who === "operator" ? serve(req, res) : runWithAuth({ auth: {}, label: String(who) }, () => serve(req, res)));
  });
  await new Promise((r) => httpServer.listen(0, "127.0.0.1", r));
  const url = new URL(`http://127.0.0.1:${httpServer.address().port}/mcp`);

  const ask = async (who, mode, delayMs) => {
    const c = new Client({ name: "t", version: "0" }, { versionNegotiation: { mode } });
    await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { "x-who": who } } }));
    const r = await c.callTool({ name: "whoami", arguments: { delayMs } });
    await c.close();
    return JSON.parse(r.content[0].text);
  };
  try {
    // Overlapping calls: the slow ones finish after the fast ones started, so a scope leaking between
    // requests on the shared handler would show up as a wrong label.
    const results = await Promise.all([
      ask("tenant-a", "legacy", 150), ask("tenant-b", { pin: "2026-07-28" }, 0), ask("operator", "legacy", 50),
      ask("tenant-b", "legacy", 100), ask("tenant-a", { pin: "2026-07-28" }, 120), ask("operator", { pin: "2026-07-28" }, 0),
    ]);
    assert.deepEqual(results.map((r) => r.label), ["tenant-a", "tenant-b", null, "tenant-b", "tenant-a", null]);
    assert.deepEqual(results.map((r) => r.options.toolsets[0]), ["tenant-a", "tenant-b", "operator", "tenant-b", "tenant-a", "operator"]);
  } finally {
    await handler.close();
    await new Promise((r) => httpServer.close(r));
  }
});
