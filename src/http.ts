import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { createMcpHandler, type AuthInfo, type McpRequestContext } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { configuredOptions, createServer, SERVER_INFO, TOOLSETS, type ServerOptions } from "./server.js";
import { envValue } from "./env.js";
import { describeCredentialSource, runWithAuth } from "./google.js";
import { loadHosted } from "./hosted/index.js";
import { loadOAuth } from "./oauth.js";
import { startDigestSchedule } from "./digest.js";
import { privateAddressesBlocked, setNetworkTransport } from "./net.js";

const PORT = Number(envValue("MCP_PORT") ?? 8080);
const HOST = envValue("MCP_HOST") ?? "127.0.0.1";
const PATH = envValue("MCP_PATH") ?? "/mcp";

/** Apply a request's `?toolsets=` / `?readOnly=` narrowing. Intersects with what the instance already allows, so it can only ever remove access. */
export function narrowOptions(base: ServerOptions, url: URL): ServerOptions {
  const out: ServerOptions = { ...base };
  const raw = url.searchParams.get("toolsets");
  if (raw !== null) {
    const asked = raw.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
    const unknown = asked.filter((x) => !(TOOLSETS as readonly string[]).includes(x));
    if (unknown.length) throw new Error(`unknown toolset(s): ${unknown.join(", ")}. Valid: ${TOOLSETS.join(", ")}`);
    if (!asked.length) throw new Error(`toolsets must name at least one of: ${TOOLSETS.join(", ")}`);
    out.toolsets = base.toolsets ? base.toolsets.filter((t) => asked.includes(t)) : asked;
  }
  if (/^(1|true|yes)$/i.test(url.searchParams.get("readOnly") ?? "")) out.readOnly = true;
  return out;
}
const TOKEN = envValue("MCP_AUTH_TOKEN");
/** Tools only the operator's own token may see: they manage access to this server itself. */
const OPERATOR_ONLY_TOOLS = ["oauth_list_grants", "oauth_revoke_grant"];

function bearer(req: http.IncomingMessage): string {
  const header = req.headers.authorization ?? "";
  return header.startsWith("Bearer ") ? header.slice(7) : "";
}

/** Operator token (or no token configured at all). */
function authorized(req: http.IncomingMessage): boolean {
  if (!TOKEN) return true;
  const a = Buffer.from(bearer(req));
  const b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The options a request was authorized for, as the http layer handed them to the SDK in `authInfo.extra`.
 * Fails closed: without them the request errors instead of falling back to the operator's full toolset,
 * which an OAuth client or hosted user must never get. Pure, for tests.
 */
export function requestOptions(ctx: Pick<McpRequestContext, "authInfo">): ServerOptions {
  const options = ctx.authInfo?.extra?.options as ServerOptions | undefined;
  if (!options) throw new Error("request reached the MCP handler without its authorized options");
  return options;
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

export function startHttp() {
  // A shared instance must not fetch loopback/private/metadata addresses for its callers (SSRF).
  setNetworkTransport("http");
  const hosted = loadHosted();
  // Optional OAuth layer (SEO_MCP_OAUTH=1) for clients that cannot send a static bearer token.
  const oauth = loadOAuth();
  // Optional weekly Search Console digest (SEO_MCP_DIGEST_SITES), so a drop reports itself.
  const digest = startDigestSchedule();
  if (!privateAddressesBlocked()) {
    console.error(`WARNING: SEO_MCP_ALLOW_PRIVATE_URLS is set: tools will fetch loopback, private and cloud-metadata addresses for any caller${hosted || oauth ? ", including hosted users and OAuth clients" : ""}.`);
  }
  if (!TOKEN && HOST !== "127.0.0.1" && HOST !== "localhost" && HOST !== "::1") {
    console.error("WARNING: MCP_AUTH_TOKEN is not set while binding to a non-loopback host. Anyone reaching this port can query your Google data.");
  }

  // One handler for the process; it builds a fresh server from the factory for every request, so a crash
  // in one request never affects others and nothing accumulates over days of uptime. It speaks both
  // protocol eras: 2026-07-28 clients (server/discover, per-request envelope) and 2025 clients
  // (initialize), the latter served statelessly as before.
  const mcp = createMcpHandler((ctx) => createServer(requestOptions(ctx)), {
    onerror: (err) => console.error("mcp request failed:", err.message),
  });
  const serveMcp = toNodeHandler(mcp, { onerror: (err) => console.error("request failed:", err) });

  const httpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    if (url.pathname === "/healthz") {
      // Liveness for proxies and deploy scripts; version and credential source only for callers that hold the token.
      json(res, 200, authorized(req) ? { ok: true, version: SERVER_INFO.version, credentials: describeCredentialSource() } : { ok: true });
      return;
    }
    if (url.pathname !== PATH) {
      // These handlers read request bodies and talk to Google and GitHub; a throw here must not
      // become an unhandled rejection, which would take the whole process down.
      try {
        if (oauth && (await oauth.handle(req, res, url))) return;
        if (hosted && (await hosted.handle(req, res, url))) return;
      } catch (err) {
        console.error("web request failed:", err);
        if (!res.headersSent) json(res, 400, { error: "bad request" });
        return;
      }
      json(res, 404, { error: "not found" });
      return;
    }
    // Operator token → full server with the operator's credentials; an OAuth grant is the same
    // access (the browser form asked for that very token), narrowed to read-only for `mcp:read`;
    // a hosted user token → read-only server on that user's own Google grant.
    const operator = authorized(req);
    const grant = operator ? null : oauth?.resolve(bearer(req)) ?? null;
    const tenant = operator || grant ? null : hosted?.resolve(bearer(req)) ?? null;
    if (!operator && !grant && !tenant) {
      // RFC 9728: point unauthenticated clients at the metadata so they can start the OAuth flow.
      res.setHeader("WWW-Authenticate", oauth ? `Bearer resource_metadata="${oauth.metadataUrl(req)}"` : "Bearer");
      json(res, 401, { error: "unauthorized" });
      return;
    }
    // A request may ask for fewer tools than this instance offers. 96 tool definitions cost
    // ~35k tokens in every conversation, and a client that only reads analytics has no use for
    // the WordPress and GitHub write tools. Narrowing only: it can never add a toolset the
    // instance was not started with, nor turn a read-only tenant into a writing one.
    let options: ServerOptions;
    try {
      let base = tenant ? tenant.options : configuredOptions();
      // Managing who may connect belongs to the operator alone: a client that arrived through the
      // OAuth flow (or a hosted user) must not be able to list or revoke anyone's access.
      if (grant || tenant) base = { ...base, exclude: [...(base.exclude ?? []), ...OPERATOR_ONLY_TOOLS] };
      if (grant?.readOnly) base = { ...base, readOnly: true };
      options = narrowOptions(base, url);
    } catch (err) {
      json(res, 400, { error: (err as Error).message });
      return;
    }

    // The SDK forwards `req.auth` to the factory as authInfo; the options ride in its `extra`. GET and
    // DELETE (2025 session operations) are answered 405 by the SDK: there are no sessions to resume.
    const auth: AuthInfo = { token: "", clientId: grant ? "oauth" : tenant ? "hosted" : "operator", scopes: [], extra: { options } };
    (req as http.IncomingMessage & { auth?: AuthInfo }).auth = auth;
    try {
      if (tenant) await runWithAuth(tenant.auth, () => serveMcp(req, res));
      else await serveMcp(req, res);
    } catch (err) {
      console.error("request failed:", err);
      if (!res.headersSent) json(res, 500, { error: "internal error" });
    }
  });

  httpServer.keepAliveTimeout = 65_000;
  httpServer.listen(PORT, HOST, () => {
    console.error(`google-seo-mcp listening on http://${HOST}:${PORT}${PATH} (auth: ${TOKEN ? "bearer token" : "NONE"}, credentials: ${describeCredentialSource()}${oauth ? `, ${oauth.describe()}` : ""}${hosted ? `, ${hosted.describe()}` : ""}${digest ? `, ${digest}` : ""})`);
  });

  const shutdown = () => {
    console.error("shutting down");
    void mcp.close();
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
