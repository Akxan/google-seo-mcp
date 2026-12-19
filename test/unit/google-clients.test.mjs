import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { GoogleAuth, OAuth2Client } from "google-auth-library";
import { analyticsAdmin, analyticsAdminAlpha, analyticsData, runWithAuth, searchConsole } from "../../dist/google.js";

// The clients come from one small package per API. Those share no global to hang the timeout and the
// retry rule on, so each factory has to pass them: these tests send real requests through the clients
// to a local server and count what arrives.
function fakeGoogle(statuses) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url.split("?")[0]} ${req.headers.authorization ?? "-"}`);
    const status = statuses[Math.min(seen.length - 1, statuses.length - 1)];
    res.writeHead(status, { "content-type": "application/json" });
    res.end(status === 200 ? "{}" : JSON.stringify({ error: { code: status, message: "unavailable" } }));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ seen, rootUrl: `http://127.0.0.1:${server.address().port}/`, close: () => server.close() })));
}

// A credential that already holds an access token: no token request leaves the process.
function signedIn(run) {
  const client = new OAuth2Client();
  client.setCredentials({ access_token: "test-token", expiry_date: Date.now() + 3_600_000 });
  return runWithAuth({ auth: new GoogleAuth({ authClient: client }), label: "test" }, run);
}

test("a read that gets 503 twice is retried and succeeds, with the request's own credentials", async () => {
  const g = await fakeGoogle([503, 503, 200]);
  try {
    await signedIn(() => searchConsole().sites.list({}, { rootUrl: g.rootUrl }));
    assert.equal(g.seen.length, 3);
    assert.ok(g.seen.every((line) => line === "GET /webmasters/v3/sites Bearer test-token"), g.seen.join(" | "));
  } finally { g.close(); }
});

test("a read-only POST query is retried, a write is sent once", async () => {
  const report = await fakeGoogle([503, 200]);
  try {
    await signedIn(() => analyticsData().properties.runReport({ property: "properties/1", requestBody: {} }, { rootUrl: report.rootUrl }));
    assert.equal(report.seen.length, 2, "runReport is a query: safe to send again");
  } finally { report.close(); }

  const write = await fakeGoogle([503, 200]);
  try {
    await assert.rejects(signedIn(() => analyticsAdmin().properties.keyEvents.create({ parent: "properties/1", requestBody: { eventName: "x" } }, { rootUrl: write.rootUrl })));
    assert.equal(write.seen.length, 1, "creating something is never replayed: the first try may have gone through");
  } finally { write.close(); }
});

test("the alpha Admin client carries the same retry rule", async () => {
  const g = await fakeGoogle([503, 200]);
  try {
    await signedIn(() => analyticsAdminAlpha().properties.audiences.list({ parent: "properties/1" }, { rootUrl: g.rootUrl }));
    assert.equal(g.seen.length, 2);
    assert.match(g.seen[0], /^GET \/v1alpha\/properties\/1\/audiences /);
  } finally { g.close(); }
});
