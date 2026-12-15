#!/usr/bin/env node
import { loadDotEnv } from "./env.js";
loadDotEnv();
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createServer } from "./server.js";
import { describeCredentialSource } from "./google.js";

const mode = process.argv.includes("--http") || process.env.MCP_TRANSPORT === "http" ? "http" : "stdio";

if (mode === "http") {
  const { startHttp } = await import("./http.js");
  startHttp();
} else {
  // serveStdio answers both the 2025 handshake (initialize) and 2026-07-28 clients (server/discover),
  // building a server from the factory per connection or probe.
  serveStdio(() => createServer());
  console.error(`google-seo-mcp ready on stdio (credentials: ${describeCredentialSource()})`);
}
