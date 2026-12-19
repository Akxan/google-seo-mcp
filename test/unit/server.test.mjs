import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { toolsetOf, isWriteTool, inferAnnotations, compactSchema, asObjectSchema } from "../../dist/server.js";
import { narrowOptions, requestOptions } from "../../dist/http.js";
import { registerPrompts, PROMPT_NAMES } from "../../dist/prompts.js";
import { shq } from "../../dist/tools/wp.js";

test("toolsetOf maps prefixes to toolsets", () => {
  assert.equal(toolsetOf("gsc_list_sites"), "gsc");
  assert.equal(toolsetOf("ga_run_report"), "ga4");
  assert.equal(toolsetOf("wp_update_seo"), "wordpress");
  assert.equal(toolsetOf("github_get_file"), "github");
  assert.equal(toolsetOf("site_crawl"), "web");
  assert.equal(toolsetOf("local_rank_check"), "analysis");
  assert.equal(toolsetOf("reviews_snapshot"), "analysis");
  assert.equal(toolsetOf("knowledge_graph_check"), "geo");
  assert.equal(toolsetOf("migration_check"), "analysis");
  assert.equal(toolsetOf("google_auth_status"), "core");
});

test("write and destructive classification", () => {
  assert.equal(isWriteTool("gsc_search_analytics"), false);
  assert.equal(isWriteTool("wp_bulk_update_seo"), true);
  assert.equal(isWriteTool("gsc_delete_sitemap"), true);
  assert.equal(isWriteTool("github_commit_image"), true);
  assert.equal(isWriteTool("ga_create_custom_dimension"), true);
  assert.equal(inferAnnotations("ga_create_custom_dimension").destructiveHint, false);
  assert.equal(inferAnnotations("ga_create_custom_dimension").idempotentHint, true);
  assert.equal(isWriteTool("ga_create_key_event"), true);
  assert.equal(inferAnnotations("ga_create_key_event").idempotentHint, true);
  assert.equal(inferAnnotations("github_commit_files").destructiveHint, true);
  assert.equal(isWriteTool("github_get_file"), false);
  assert.equal(inferAnnotations("wp_delete_redirect").destructiveHint, true);
  assert.equal(inferAnnotations("wp_update_seo").destructiveHint, false);
  assert.equal(inferAnnotations("page_audit").readOnlyHint, true);
});

test("shq produces POSIX-safe single-quoted strings", () => {
  assert.equal(shq("plain"), "'plain'");
  assert.equal(shq("it's"), `'it'\\''s'`);
  assert.equal(shq(""), "''");
});

test("narrowOptions only ever removes access", () => {
  const u = (q) => new URL(`http://x/mcp${q}`);
  // No parameter: untouched.
  assert.deepEqual(narrowOptions({ toolsets: ["gsc", "ga4"] }, u("")), { toolsets: ["gsc", "ga4"] });
  // Narrowing an unrestricted instance.
  assert.deepEqual(narrowOptions({}, u("?toolsets=gsc,web")).toolsets, ["gsc", "web"]);
  // Cannot widen past what the instance allows: wordpress is not in the base set, so it is dropped.
  assert.deepEqual(narrowOptions({ toolsets: ["gsc", "ga4"] }, u("?toolsets=gsc,wordpress")).toolsets, ["gsc"]);
  // Cannot turn read-only off, and can turn it on.
  assert.equal(narrowOptions({ readOnly: true }, u("?readOnly=0")).readOnly, true);
  assert.equal(narrowOptions({ readOnly: false }, u("?readOnly=1")).readOnly, true);
  // Other restrictions survive.
  assert.deepEqual(narrowOptions({ exclude: ["brand_mentions"] }, u("?toolsets=gsc")).exclude, ["brand_mentions"]);
  // Typos are rejected rather than silently yielding an empty server.
  assert.throws(() => narrowOptions({}, u("?toolsets=gsc,wordpres")), /unknown toolset/);
  assert.throws(() => narrowOptions({}, u("?toolsets=")), /at least one/);
});

test("prompts are only offered when their toolsets are enabled", async () => {
  const { McpServer } = await import("@modelcontextprotocol/server");
  const make = (enabled) => {
    const s = new McpServer({ name: "t", version: "0" });
    return registerPrompts(s, (ts) => enabled === null || enabled.includes(ts));
  };
  const all = make(null);
  assert.equal(all, PROMPT_NAMES.length, "an unrestricted instance offers every prompt");
  // publish_check and site_health need web + geo, so a data-only instance must not advertise them.
  assert.ok(make(["gsc", "ga4"]) < all);
  // An instance with no Search Console cannot run the four that start from it.
  assert.ok(make(["web", "geo"]) < all);
  assert.equal(make([]), 0, "a server with no toolsets offers no workflow it cannot run");
});

test("every prompt body names only tools that exist", async () => {
  const { McpServer } = await import("@modelcontextprotocol/server");
  const names = JSON.parse(await (await import("node:fs/promises")).readFile(new URL("../tools.snap.json", import.meta.url), "utf8"));
  const captured = [];
  const s = new McpServer({ name: "t", version: "0" });
  s.registerPrompt = (name, cfg, cb) => { captured.push([name, cb]); return {}; };
  registerPrompts(s, () => true);
  for (const [name, cb] of captured) {
    const text = cb({}).messages[0].content.text;
    // Any snake_case token that looks like one of our tool prefixes must be a real tool.
    for (const m of text.match(/\b(gsc|ga|wp|github|gmail)_[a-z_]+\b/g) ?? []) {
      assert.ok(names.includes(m), `prompt ${name} refers to unknown tool ${m}`);
    }
    for (const m of text.match(/\b(page_audit|site_crawl|sitemap_check|robots_check|canonical_host_check|hreflang_check|social_preview_check|structured_data_audit|geo_page_score|eeat_audit|llms_txt_check|ai_crawler_access|crux_snapshot|crux_history|content_refresh_candidates|migration_check)\b/g) ?? []) {
      assert.ok(names.includes(m), `prompt ${name} refers to unknown tool ${m}`);
    }
  }
});

test("a prompt never fails just because the client did not ask for its arguments", async () => {
  // Claude Code's VS Code extension does not surface MCP prompts at all, and the CLI lists them
  // without eliciting arguments, so an empty call is a real path, not a theoretical one.
  const { McpServer } = await import("@modelcontextprotocol/server");
  const captured = [];
  const s = new McpServer({ name: "t", version: "0" });
  s.registerPrompt = (name, cfg, cb) => { captured.push([name, cfg, cb]); return {}; };
  registerPrompts(s, () => true);
  for (const [name, cfg, cb] of captured) {
    for (const [arg, schema] of Object.entries(cfg.argsSchema?.shape ?? {})) {
      assert.ok(schema.safeParse(undefined).success, `${name}.${arg} must be optional`);
    }
    const text = cb({}).messages[0].content.text;
    assert.ok(!text.includes("undefined"), `${name} interpolates "undefined" when called without arguments`);
    assert.ok(text.length > 100, `${name} produced no usable body without arguments`);
  }
});

// /privacy promises access logs go after 30 days; audit.log used to grow forever.
test("keepRecentAuditLines drops lines past the retention window and keeps the rest", async () => {
  const { keepRecentAuditLines, AUDIT_RETENTION_DAYS } = await import("../../dist/server.js");
  assert.equal(AUDIT_RETENTION_DAYS, 30, "the number the privacy page states");
  const now = Date.parse("2026-10-20T12:00:00Z");
  const line = (at, tool) => JSON.stringify({ audit: "write", at, tool, ok: true });
  const text = [
    line("2026-09-14T20:46:38.313Z", "github_commit_files"), // 36 days old
    line("2026-09-20T12:00:00.000Z", "wp_update_seo"),        // exactly 30 days: kept
    line("2026-10-19T08:00:00.000Z", "indexnow_submit"),
  ].join("\n") + "\n";
  const kept = keepRecentAuditLines(text, now);
  assert.ok(!kept.includes("github_commit_files"), "36 days old is gone");
  assert.ok(kept.includes("wp_update_seo"), "the boundary day stays");
  assert.ok(kept.includes("indexnow_submit"));
  assert.ok(kept.endsWith("\n"), "still one line per entry, so the next append starts clean");
});

test("keepRecentAuditLines never drops a line it cannot date", async () => {
  const { keepRecentAuditLines } = await import("../../dist/server.js");
  const now = Date.parse("2026-10-20T12:00:00Z");
  assert.match(keepRecentAuditLines("not json at all\n", now), /not json at all/, "unreadable evidence is kept, not silently lost");
  assert.match(keepRecentAuditLines('{"at":"garbage"}\n', now), /garbage/);
  assert.equal(keepRecentAuditLines("", now), "");
  assert.equal(keepRecentAuditLines("\n\n", now), "", "blank lines are not kept");
  const old = JSON.stringify({ at: "2020-01-01T00:00:00Z" }) + "\n";
  assert.equal(keepRecentAuditLines(old, now), "", "everything expired leaves an empty file, not a stray newline");
});

test("requestOptions hands the factory the options a request was authorized for, and fails closed without them", () => {
  const opts = { readOnly: true, toolsets: ["gsc"], exclude: ["oauth_list_grants"] };
  assert.deepEqual(requestOptions({ authInfo: { token: "", clientId: "oauth", scopes: [], extra: { options: opts } } }), opts);
  // Never fall back to the operator's full toolset: an OAuth client or hosted user would get write tools.
  assert.throws(() => requestOptions({}), /authorized options/);
  assert.throws(() => requestOptions({ authInfo: { token: "", clientId: "oauth", scopes: [] } }), /authorized options/);
});

test("compactSchema trims the advertised JSON Schema but keeps zod's validation and defaults", async () => {
  const s = compactSchema(asObjectSchema({ n: z.number().int().min(0).describe("count"), flag: z.boolean().default(false) }));
  const json = s["~standard"].jsonSchema.input({ target: "draft-2020-12" });
  assert.equal(json.$schema, undefined, "no $schema URL on every tool");
  assert.equal(json.properties.n.minimum, 0, "explicit bounds stay");
  assert.equal(json.properties.n.maximum, undefined, "zod's implicit 2^53-1 bound goes");
  assert.equal(json.properties.n.description, "count");
  assert.deepEqual((await s["~standard"].validate({ n: 3 })).value, { n: 3, flag: false }, "defaults are still applied");
  assert.ok((await s["~standard"].validate({ n: -1 })).issues?.length, "invalid arguments are still rejected");
  // A schema that is already a zod object is used as is, not wrapped twice.
  const obj = z.object({ a: z.string() });
  assert.equal(asObjectSchema(obj), obj);
});

// Read failures used to leave no trace (the proxy logs HTTP 200), so a broken integration went unnoticed for weeks.
test("errorKind names the class of a failure", async () => {
  const { errorKind } = await import("../../dist/server.js");
  assert.equal(errorKind("invalid_grant | Token has been expired or revoked\nHint: re-run npm run auth"), "auth_expired");
  assert.equal(errorKind("Bing is throttling requests (ErrorCode 4); wait a minute and try again."), "rate_limited");
  assert.equal(errorKind("HTTP 429 | RESOURCE_EXHAUSTED | Quota exceeded"), "rate_limited");
  assert.equal(errorKind("Bing Webmaster API key missing. Set BING_WEBMASTER_API_KEY"), "not_configured");
  assert.equal(errorKind('src/a.md: edit #1 not applied, find string not found: "x"'), "edit_mismatch");
  assert.equal(errorKind("HTTP 403 | PERMISSION_DENIED | User does not have sufficient permission\nHint: quota is fine"), "forbidden", "the hint is not part of the error");
  assert.equal(errorKind("This Bing account has no access to that site (NotAuthorized)."), "forbidden");
  assert.equal(errorKind("src/x.astro not found on 'main'"), "not_found");
  assert.equal(errorKind("HTTP 503 | backend error"), "upstream_error");
  assert.equal(errorKind("fetch failed for https://example.com/: getaddrinfo ENOTFOUND example.com"), "network");
  assert.equal(errorKind("The operation timed out after 20000 ms"), "timeout");
  assert.equal(errorKind("HTTP 400 | INVALID_ARGUMENT | bad dimension"), "bad_request");
  assert.equal(errorKind("something nobody expected"), "other");
});

test("redactError keeps the shape of an error and drops what it quotes", async () => {
  const { redactError } = await import("../../dist/server.js");
  assert.equal(redactError('src/a.md: edit #2 not applied, find string not found: "<p>SECRET \\"quoted\\" body</p>"'), 'src/a.md: edit #2 not applied, find string not found: "…"');
  assert.equal(redactError("HTTP 403 | User does not have permission for site 'https://example.com/'.\nHint: add the account"), "HTTP 403 | User does not have permission for site '…'.");
  assert.equal(redactError("it doesn't match and can't be read"), "it doesn't match and can't be read", "apostrophes are not quotes");
  assert.equal(redactError("fetch failed for https://example.com/p?token=abc&x=1: reset"), "fetch failed for https://example.com/p?… reset");
  assert.equal(redactError('value was "cut off before the closing quote'), "value was …", "an open quote takes the rest of the line with it");
  assert.equal(redactError("\n\nfirst real line\nsecond line with DETAILS"), "first real line");
  const long = redactError("x".repeat(500));
  assert.equal(long.length, 160);
  assert.ok(long.endsWith("…"));
  assert.equal(redactError(""), "");
});

test("auditEntry: writes always, failures with their class, hosted users without message or arguments", async () => {
  const { auditEntry } = await import("../../dist/server.js");
  const at = "2026-12-16T10:00:00.000Z";
  const base = { ms: 12, client: "claude-code/2", at };
  // A successful write: unchanged from before.
  assert.deepEqual(auditEntry({ ...base, tool: "wp_update_seo", write: true, ok: true, args: { site: "blog", id: 5, title: "SECRET" } }),
    { audit: "write", at, tool: "wp_update_seo", ok: true, ms: 12, client: "claude-code/2", args: { site: "blog", id: 5 } });
  // A failed write now says why.
  const w = auditEntry({ ...base, tool: "github_commit_files", write: true, ok: false, args: { repo: "octocat/my-site", files: [{ path: "a.md", content: "BODY" }] }, errorText: 'a.md: edit #1 not applied, find string not found: "BODY"' });
  assert.equal(w.kind, "edit_mismatch");
  assert.equal(w.error, 'a.md: edit #1 not applied, find string not found: "…"');
  assert.deepEqual(w.args, { repo: "octocat/my-site", files: ["a.md"] });
  assert.ok(!JSON.stringify(w).includes("BODY"));
  // A failed read by the operator: class, redacted message, identifiers.
  const r = auditEntry({ ...base, tool: "bing_url_info", write: false, ok: false, args: { siteUrl: "example.com", urls: ["https://example.com/a"] }, errorText: "Bing is throttling requests (ErrorCode 5); wait a minute and try again." });
  assert.deepEqual(r, { audit: "error", at, tool: "bing_url_info", ok: false, ms: 12, client: "claude-code/2", kind: "rate_limited", error: "Bing is throttling requests (ErrorCode 5); wait a minute and try again.", args: { siteUrl: "example.com", urls: ["https://example.com/a"] } });
  // A hosted user's failed read: what /privacy states and nothing more.
  const h = auditEntry({ ...base, tool: "gsc_search_analytics", write: false, ok: false, who: "user-1", args: { siteUrl: "sc-domain:example.org" }, errorText: "HTTP 403 | PERMISSION_DENIED | no access to 'sc-domain:example.org'" });
  assert.deepEqual(h, { audit: "error", at, tool: "gsc_search_analytics", ok: false, ms: 12, client: "claude-code/2", who: "user-1", kind: "forbidden" });
});

test("bing_submit_sitemap is a write tool that can be repeated safely", () => {
  assert.equal(isWriteTool("bing_submit_sitemap"), true);
  assert.equal(isWriteTool("bing_url_info"), false);
  const a = inferAnnotations("bing_submit_sitemap");
  assert.deepEqual([a.readOnlyHint, a.destructiveHint, a.idempotentHint], [false, false, true]);
});
