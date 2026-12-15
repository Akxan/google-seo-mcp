import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { JWT, UserRefreshClient, GoogleAuth } from "google-auth-library";
import { authFromCredentials, authFromFile } from "../../dist/google.js";

/** Run fn and return what it printed with console.warn (the library's deprecation notices go there). */
async function warningsOf(fn) {
  const original = console.warn;
  const seen = [];
  console.warn = (...args) => seen.push(args.join(" "));
  try { await fn(); } finally { console.warn = original; }
  return seen;
}

test("authFromCredentials builds a JWT for a service account key, without the deprecated options", async () => {
  const warnings = await warningsOf(async () => {
    const auth = authFromCredentials({ type: "service_account", client_email: "bot@example.iam.gserviceaccount.com", private_key: "not-a-real-key", private_key_id: "k1" }, ["scope-a"]);
    const client = await auth.getClient();
    assert.ok(client instanceof JWT);
    assert.equal(client.email, "bot@example.iam.gserviceaccount.com");
    assert.equal(client.keyId, "k1");
    assert.deepEqual(client.scopes, ["scope-a"]);
  });
  assert.deepEqual(warnings, []);
});

test("authFromCredentials builds a refresh-token client for authorized_user, keeping the quota project", async () => {
  const warnings = await warningsOf(async () => {
    const auth = authFromCredentials({ type: "authorized_user", client_id: "id.apps.googleusercontent.com", client_secret: "placeholder", refresh_token: "placeholder", quota_project_id: "my-project" }, []);
    const client = await auth.getClient();
    assert.ok(client instanceof UserRefreshClient);
    assert.equal(client.quotaProjectId, "my-project");
  });
  assert.deepEqual(warnings, []);
});

test("authFromCredentials leaves other credential types to the caller and rejects incomplete files", () => {
  assert.equal(authFromCredentials({ type: "external_account" }, []), undefined);
  assert.equal(authFromCredentials({}, []), undefined);
  assert.throws(() => authFromCredentials({ type: "service_account", client_email: "bot@example.iam.gserviceaccount.com" }, []), /private_key/);
  assert.throws(() => authFromCredentials({ type: "authorized_user", client_id: "id" }, []), /npm run auth/);
});

test("authFromFile reads the JSON file, names it when unreadable, and falls back for other types", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seo-mcp-auth-"));
  try {
    const user = path.join(dir, "user.json");
    fs.writeFileSync(user, JSON.stringify({ type: "authorized_user", client_id: "id", client_secret: "placeholder", refresh_token: "placeholder" }));
    assert.ok((await authFromFile(user, []).getClient()) instanceof UserRefreshClient);

    const broken = path.join(dir, "broken.json");
    fs.writeFileSync(broken, "{not json");
    assert.throws(() => authFromFile(broken, []), (e) => e.message.includes(broken));

    const external = path.join(dir, "external.json");
    fs.writeFileSync(external, JSON.stringify({ type: "external_account" }));
    await warningsOf(() => assert.ok(authFromFile(external, []) instanceof GoogleAuth));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
