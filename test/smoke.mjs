/**
 * Smoke test: starts the server over stdio, lists tools, checks annotations and instructions,
 * and compares the tool name list against test/tools.snap.json.
 *   node test/smoke.mjs            # verify
 *   UPDATE_SNAPSHOT=1 node test/smoke.mjs   # refresh snapshot after intentionally adding/removing tools
 * No network calls to Google/WordPress are made (WP_SITES is set to a dummy so wp_* tools register).
 */
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const SNAP = new URL("./tools.snap.json", import.meta.url);
const env = { ...process.env, WP_SITES: JSON.stringify([{ name: "dummy", host: "127.0.0.1", user: "x", path: "/tmp" }]) };
const failures = [];

// Every client today speaks one of two protocol eras: the 2025 initialize handshake (most clients) or
// 2026-07-28 (server/discover first). The server must answer both with the same catalogue.
async function connect(versionNegotiation) {
  const c = new Client({ name: "smoke", version: "0" }, { versionNegotiation });
  await c.connect(new StdioClientTransport({ command: "node", args: ["dist/index.js"], env, stderr: "pipe" }));
  return c;
}
const modern = await connect({ mode: { pin: "2026-07-28" } });
const modernVersion = modern.getNegotiatedProtocolVersion();
if (modernVersion !== "2026-07-28") failures.push(`2026-07-28 client negotiated ${modernVersion}`);
const modernTools = (await modern.listTools()).tools;
await modern.close();

const client = await connect({ mode: "legacy" });
const legacyVersion = client.getNegotiatedProtocolVersion();
if (!/^2025-/.test(legacyVersion ?? "")) failures.push(`2025 client negotiated ${legacyVersion}`);
const { tools } = await client.listTools();
if (JSON.stringify(modernTools) !== JSON.stringify(tools)) failures.push("tools/list differs between the 2025 and 2026-07-28 protocol eras");
const names = tools.map((t) => t.name).sort();
for (const t of tools) {
  if (!t.description || t.description.length < 40) failures.push(`${t.name}: description too short`);
  if (!t.annotations || typeof t.annotations.readOnlyHint !== "boolean") failures.push(`${t.name}: missing annotations`);
  if (!/^[a-z0-9_]+$/.test(t.name)) failures.push(`${t.name}: bad name`);
}
if (!client.getInstructions()) failures.push("server instructions missing");
const bytes = JSON.stringify(tools).length;
if (process.env.UPDATE_SNAPSHOT) { fs.writeFileSync(SNAP, JSON.stringify(names, null, 2) + "\n"); console.log(`snapshot updated: ${names.length} tools`); }
else if (fs.existsSync(SNAP)) {
  const prev = JSON.parse(fs.readFileSync(SNAP, "utf8"));
  const added = names.filter((n) => !prev.includes(n)), removed = prev.filter((n) => !names.includes(n));
  if (added.length || removed.length) failures.push(`tool list changed: +${added.join(",") || "-"} / -${removed.join(",") || "-"} (run UPDATE_SNAPSHOT=1 to accept)`);
} else failures.push("no snapshot; run with UPDATE_SNAPSHOT=1");
// a no-network tool call must work end to end
const r = await client.callTool({ name: "schema_validate", arguments: { jsonld: { "@context": "https://schema.org", "@type": "WebSite", name: "x", url: "https://x.test" } } });
if (r.isError) failures.push("schema_validate call failed");
await client.close();
const size = { tools: names.length, kb: Math.round(bytes / 1024), tokens: Math.round(bytes / 4) };
// Written for scripts/sync-readme.mjs, so the token figures quoted in the READMEs cannot drift from reality.
fs.writeFileSync(new URL("./tools.size.json", import.meta.url), JSON.stringify(size) + "\n");
console.log(`${size.tools} tools, ${size.kb} KB of definitions (~${size.tokens} tokens); protocol ${legacyVersion} and ${modernVersion}`);
if (failures.length) { console.error("FAILURES:\n- " + failures.join("\n- ")); process.exit(1); }
console.log("smoke test passed");
