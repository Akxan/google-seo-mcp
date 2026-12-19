import fs from "node:fs";
import { envValue } from "./env.js";
import os from "node:os";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { GoogleAuth, JWT, OAuth2Client, UserRefreshClient } from "google-auth-library";
// One small package per API, not the `googleapis` bundle of every Google API: that one was 240 MB on disk
// (three quarters of the image's node_modules) and took 0.48 s of a 0.5 s start to load, for four APIs.
import { analyticsadmin } from "@googleapis/analyticsadmin";
import { analyticsdata } from "@googleapis/analyticsdata";
import { searchconsole } from "@googleapis/searchconsole";

// Read-only queries that Google sends as POST: safe to retry. Writes (creating a key event, a custom
// dimension) are not on the list, so a timeout after the server already applied one is never replayed.
const READ_ONLY_POST = /searchAnalytics\/query|:runReport|:batchRunReports|:runPivotReport|:batchRunPivotReports|:runFunnelReport|:runRealtimeReport|:checkCompatibility|urlInspection\/index:inspect/i;
const TRANSIENT_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "ECONNABORTED", "EAI_AGAIN", "EPIPE", "UND_ERR_SOCKET"]);

/** Whether a failed Google API call should be retried: transient errors only, and POST only for read-only queries. Pure, for tests. */
export function shouldRetryGoogle(err: { code?: string; response?: { status?: number }; config?: { method?: string; url?: unknown; retryConfig?: { currentRetryAttempt?: number; retry?: number } } }): boolean {
  const cfg = err.config?.retryConfig;
  if (!cfg || (cfg.currentRetryAttempt ?? 0) >= (cfg.retry ?? 0)) return false;
  const status = err.response?.status;
  const transient = status ? status === 429 || status >= 500 : TRANSIENT_CODES.has(String(err.code));
  if (!transient) return false;
  const method = String(err.config?.method ?? "GET").toUpperCase();
  return method === "GET" || method === "HEAD" || (method === "POST" && READ_ONLY_POST.test(String(err.config?.url ?? "")));
}

// Every Google API call had no timeout (a stuck connection held a tool call until the client gave up)
// and a 429 or 503 from Search Console or GA4 failed the whole tool on the first try.
// Every client is built with these: the per-API packages share no global to set them on once.
export const GOOGLE_API_OPTIONS = { timeout: 90_000, retryConfig: { retry: 2, retryDelay: 1000, shouldRetry: shouldRetryGoogle as never } };

export const SCOPES = [
  "https://www.googleapis.com/auth/webmasters",
  "https://www.googleapis.com/auth/analytics.readonly",
  "https://www.googleapis.com/auth/analytics.edit",
];

export const DEFAULT_CREDENTIALS_PATH = path.join(
  os.homedir(),
  ".config",
  "google-seo-mcp",
  "credentials.json",
);

/**
 * Credential resolution order:
 * 1. GOOGLE_CREDENTIALS_JSON  - inline JSON (service account or authorized_user)
 * 2. GOOGLE_APPLICATION_CREDENTIALS - path to a JSON key file
 * 3. ~/.config/google-seo-mcp/credentials.json - written by `npm run auth`
 * 4. Application Default Credentials (gcloud auth application-default login)
 */
function resolveAuth(): GoogleAuth {
  const inline = envValue("GOOGLE_CREDENTIALS_JSON");
  if (inline) {
    const json = JSON.parse(inline);
    return authFromCredentials(json, SCOPES) ?? new GoogleAuth({ scopes: SCOPES, credentials: json });
  }
  const envPath = envValue("GOOGLE_APPLICATION_CREDENTIALS");
  if (envPath) {
    if (!fs.existsSync(envPath)) {
      throw new Error(`GOOGLE_APPLICATION_CREDENTIALS points to a missing file: ${envPath}`);
    }
    return authFromFile(envPath, SCOPES);
  }
  if (fs.existsSync(DEFAULT_CREDENTIALS_PATH)) {
    return authFromFile(DEFAULT_CREDENTIALS_PATH, SCOPES);
  }
  return new GoogleAuth({ scopes: SCOPES });
}

/** The fields of the two credential files this server documents: a service account key and the authorized_user file `npm run auth` writes. */
export interface CredentialJson {
  type?: string;
  client_email?: string;
  private_key?: string;
  private_key_id?: string;
  client_id?: string;
  client_secret?: string;
  refresh_token?: string;
  quota_project_id?: string;
}

/**
 * GoogleAuth for a credentials JSON, built with the client constructor for its type. google-auth-library
 * deprecates the `keyFile` and `credentials` options (a warning on every start) because they accept any
 * credential type, including external_account configs that make the library fetch URLs named inside the
 * file. Our two types get their constructors directly; any other type returns undefined and the caller
 * keeps the old option for it, so workload identity and similar setups still work.
 */
export function authFromCredentials(json: CredentialJson, scopes: string[]): GoogleAuth | undefined {
  const quotaProjectId = json.quota_project_id || undefined;
  if (json.type === "service_account") {
    if (!json.client_email || !json.private_key) throw new Error("The service account key is missing client_email or private_key: download a new JSON key from the Google Cloud console.");
    return new GoogleAuth({ authClient: new JWT({ email: json.client_email, key: json.private_key, keyId: json.private_key_id, scopes, quotaProjectId }) });
  }
  if (json.type === "authorized_user") {
    if (!json.client_id || !json.client_secret || !json.refresh_token) throw new Error("The authorized_user credentials are missing client_id, client_secret or refresh_token: run `npm run auth` again.");
    return new GoogleAuth({ authClient: new UserRefreshClient({ clientId: json.client_id, clientSecret: json.client_secret, refreshToken: json.refresh_token, quotaProjectId }) });
  }
  return undefined;
}

/** authFromCredentials() for a JSON file; other credential types go through the old `keyFile` option. */
export function authFromFile(file: string, scopes: string[]): GoogleAuth {
  let json: CredentialJson;
  try {
    json = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`Could not read Google credentials from ${file}: ${(e as Error).message}`);
  }
  return authFromCredentials(json, scopes) ?? new GoogleAuth({ scopes, keyFile: file });
}

let cachedAuth: GoogleAuth | undefined;

/**
 * Per-request credentials for hosted (multi-tenant) mode. The HTTP layer wraps each request in
 * `runWithAuth()` and every Google call inside it transparently uses that user's OAuth grant
 * instead of the operator's own credentials. Outside such a scope `getAuth()` behaves as before.
 */
export interface RequestAuth {
  auth: GoogleAuth;
  label: string;
  scopes?: string[];
  /** Hosted users' own GitHub credential (GitHub App installation token); absent = GitHub tools must refuse, never fall back to the operator's token. */
  githubToken?: () => Promise<string>;
}
const requestAuth = new AsyncLocalStorage<RequestAuth>();

/** The hosted request scope, if any. */
export function currentRequest(): RequestAuth | undefined {
  return requestAuth.getStore();
}

export function runWithAuth<T>(ctx: RequestAuth, fn: () => T): T {
  return requestAuth.run(ctx, fn);
}

/** Build a GoogleAuth backed by a user's OAuth refresh token (access tokens are refreshed automatically). */
export function userOAuth(clientId: string, clientSecret: string, refreshToken: string): GoogleAuth {
  const client = new OAuth2Client({ clientId, clientSecret });
  client.setCredentials({ refresh_token: refreshToken });
  return new GoogleAuth({ authClient: client });
}

/** Scopes in effect: the user's grant inside a hosted request, otherwise the operator's SCOPES. */
export function currentScopes(): string[] {
  return requestAuth.getStore()?.scopes ?? SCOPES;
}

export function getAuth(): GoogleAuth {
  const scoped = requestAuth.getStore();
  if (scoped) return scoped.auth;
  if (!cachedAuth) {
    cachedAuth = resolveAuth();
  }
  return cachedAuth;
}

export function searchConsole() {
  return searchconsole({ version: "v1", auth: getAuth(), ...GOOGLE_API_OPTIONS });
}

export function analyticsData() {
  return analyticsdata({ version: "v1beta", auth: getAuth(), ...GOOGLE_API_OPTIONS });
}

export function analyticsAdmin() {
  return analyticsadmin({ version: "v1beta", auth: getAuth(), ...GOOGLE_API_OPTIONS });
}

/** The alpha Admin API: audiences and enhanced-measurement settings exist only there. */
export function analyticsAdminAlpha() {
  return analyticsadmin({ version: "v1alpha", auth: getAuth(), ...GOOGLE_API_OPTIONS });
}

/** Describe which credential source is active, for diagnostics. */
export function describeCredentialSource(): string {
  const scoped = requestAuth.getStore();
  if (scoped) return scoped.label;
  if (envValue("GOOGLE_CREDENTIALS_JSON")) return "GOOGLE_CREDENTIALS_JSON (inline)";
  const envPath = envValue("GOOGLE_APPLICATION_CREDENTIALS");
  if (envPath) return `GOOGLE_APPLICATION_CREDENTIALS=${envPath}`;
  if (fs.existsSync(DEFAULT_CREDENTIALS_PATH)) return DEFAULT_CREDENTIALS_PATH;
  return "Application Default Credentials (gcloud)";
}
