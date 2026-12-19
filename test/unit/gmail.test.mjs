import { test } from "node:test";
import assert from "node:assert/strict";
import { collectAttachments, collectBodyParts, htmlToText } from "../../dist/gmail.js";
import { auditSummary, auditCommand } from "../../dist/server.js";

test("collectAttachments walks nested multipart payloads and skips inline parts without attachmentId", () => {
  const payload = { mimeType: "multipart/mixed", parts: [
    { mimeType: "multipart/alternative", parts: [{ mimeType: "text/plain", filename: "", body: { size: 10 } }] },
    { mimeType: "image/jpeg", filename: "foto.jpg", body: { attachmentId: "A1", size: 12345 } },
    { mimeType: "application/pdf", filename: "doc.pdf", body: { attachmentId: "A2", size: 999 } },
    { mimeType: "image/png", filename: "inline.png", body: { size: 5 } },
  ] };
  assert.deepEqual(collectAttachments(payload), [
    { attachmentId: "A1", filename: "foto.jpg", mimeType: "image/jpeg", size: 12345 },
    { attachmentId: "A2", filename: "doc.pdf", mimeType: "application/pdf", size: 999 },
  ]);
  assert.deepEqual(collectAttachments(undefined), []);
});

test("collectBodyParts finds the text parts in a nested payload and ignores attachments", () => {
  const payload = { mimeType: "multipart/mixed", filename: "", parts: [
    { mimeType: "multipart/alternative", filename: "", parts: [
      { mimeType: "text/plain", filename: "", body: { size: 12, data: "aGVsbG8" } },
      { mimeType: "text/html", filename: "", body: { size: 30, attachmentId: "B1" } },
    ] },
    { mimeType: "text/plain", filename: "notes.txt", body: { attachmentId: "A1", size: 5 } },
    { mimeType: "image/png", filename: "x.png", body: { attachmentId: "A2", size: 5 } },
  ] };
  assert.deepEqual(collectBodyParts(payload), [
    { mimeType: "text/plain", size: 12, data: "aGVsbG8", attachmentId: undefined },
    { mimeType: "text/html", size: 30, data: undefined, attachmentId: "B1" },
  ]);
  // A plain, non-multipart message keeps its body on the payload itself.
  assert.deepEqual(collectBodyParts({ mimeType: "text/plain", filename: "", body: { size: 3, data: "eA" } }), [{ mimeType: "text/plain", size: 3, data: "eA", attachmentId: undefined }]);
  assert.deepEqual(collectBodyParts(undefined), []);
});

test("htmlToText keeps the text, turns block tags into newlines and decodes entities", () => {
  const html = "<html><head><style>p{color:red}</style></head><body><h1>T&iacute;tulo &Ntilde;</h1><p>Uno<br>Dos</p><ul><li>a</li><li>b</li></ul><p>caf&#233; &amp; m&#xe1;s&nbsp;&hellip; &unknownentity;</p></body></html>";
  assert.equal(htmlToText(html), "Título Ñ\nUno\nDos\n- a\n- b\ncafé & más … &unknownentity;");
  assert.equal(htmlToText("<p>a</p>\n\n\n\n<p>b</p>"), "a\n\nb");
});

test("htmlToText strips markup that only appears once an inner tag has been removed", () => {
  // One pass over this leaves a fresh <script> element behind, and its code would read as the mail's text.
  assert.equal(htmlToText("<p>before</p><scr<script>x</script>ipt>steal()</script><p>after</p>"), "before\nafter");
  assert.equal(htmlToText("a<!-<!-- x -->- hidden -->b"), "ab");
  // However the pieces are nested, nothing that still looks like a tag comes out.
  assert.doesNotMatch(htmlToText("<<b>b>bold<</b>/b> <i<i>>text<sc<style>a</style>ript>"), /<[^>]+>/);
  // Escaped markup is text the sender typed: it is decoded, not treated as a tag.
  assert.equal(htmlToText("<p>use &lt;b&gt; for bold</p>"), "use <b> for bold");
});

test("auditSummary keeps identifiers and counts, never content", () => {
  const s = auditSummary({ site: "blog", id: 515, title: "SECRET TITLE", content: "x".repeat(500), dryRun: true, files: [{ path: "a.js", content: "…" }, { path: "b.png" }], urls: ["https://a/", "https://b/"], edits: [{ find: "x", replace: "y" }], ids: [1, 2] });
  assert.deepEqual(s, { site: "blog", id: 515, dryRun: true, files: ["a.js", "b.png"], urls: ["https://a/", "https://b/"], edits: "[1]", ids: [1, 2] });
  assert.equal(JSON.stringify(s).includes("SECRET"), false);
  assert.deepEqual(auditSummary(null), {});
});

test("auditSummary keeps wp_run command tokens but not stdin", () => {
  const s = auditSummary({ site: "mysite", args: ["plugin", "list", "--status=active"], stdin: "secret content" });
  assert.deepEqual(s, { site: "mysite", args: ["plugin", "list", "--status=active"] });
});

test("auditSummary cuts every token of a raw command: the source of a wp eval does not go into the log", () => {
  const php = `foreach ([861, 867] as $id) { $raw = get_post_meta($id, 'mfn-page-items', true); ${"echo 'a sentence copied from the page'; ".repeat(20)} }`;
  const s = auditSummary({ site: "mysite", args: ["eval", php] });
  assert.equal(s.args[0], "eval");
  assert.equal(s.args[1].length, 120);
  assert.ok(s.args[1].startsWith("foreach ([861, 867] as $id)"));
  assert.ok(s.args[1].endsWith("…"));
  assert.ok(JSON.stringify(s).length < 220);
  // Short commands are kept as they are, and still at most 20 tokens.
  assert.deepEqual(auditSummary({ args: ["post", "delete", "969", "--force"] }).args, ["post", "delete", "969", "--force"]);
  assert.equal(auditSummary({ args: Array.from({ length: 30 }, (_, i) => `t${i}`) }).args.length, 20);
});

test("auditCommand drops the value of anything named like a credential", () => {
  assert.deepEqual(auditCommand(["user", "update", "1", "--user_pass=hunter2", "--display_name=Ana"]), ["user", "update", "1", "--user_pass=…", "--display_name=Ana"]);
  assert.deepEqual(auditCommand(["option", "update", "my_api_key", "sk_live_123"]), ["option", "update", "my_api_key", "…"]);
  assert.deepEqual(auditCommand(["config", "set", "AUTH_KEY", "abc def"]), ["config", "set", "AUTH_KEY", "…"]);
  assert.deepEqual(auditCommand(["user", "meta", "update", "1", "session_tokens", "x"]), ["user", "meta", "update", "1", "session_tokens", "…"]);
  assert.deepEqual(auditCommand(["some", "command", "--secret", "s3cr3t", "--yes"]), ["some", "command", "--secret", "…", "--yes"]);
  for (const line of [
    ["user", "update", "1", "--user_pass=hunter2"],
    ["option", "update", "my_api_key", "sk_live_123"],
    ["config", "set", "AUTH_KEY", "abc def"],
    ["some", "command", "--secret", "s3cr3t"],
  ]) assert.doesNotMatch(JSON.stringify(auditCommand(line)), /hunter2|sk_live|abc def|s3cr3t/);
});

test("auditCommand leaves alone what only looks like a credential", () => {
  // The command words themselves, a flag after a name, and the names of custom fields.
  assert.deepEqual(auditCommand(["user", "application-password", "list", "1"]), ["user", "application-password", "list", "1"]);
  assert.deepEqual(auditCommand(["option", "get", "my_api_key", "--format=json"]), ["option", "get", "my_api_key", "--format=json"]);
  assert.deepEqual(auditCommand(["post", "list", "--meta_key=_yoast_wpseo_title", "--format=ids"]), ["post", "list", "--meta_key=_yoast_wpseo_title", "--format=ids"]);
  assert.deepEqual(auditCommand(["post", "meta", "list", "5", "--keys=_thumbnail_id"]), ["post", "meta", "list", "5", "--keys=_thumbnail_id"]);
  assert.deepEqual(auditCommand(["search-replace", "keyword", "phrase", "--dry-run"]), ["search-replace", "keyword", "phrase", "--dry-run"]);
  // A sentence that mentions a key is not a name: it is one long token, cut like any other.
  assert.deepEqual(auditCommand(["db", "query", "SELECT meta_key FROM wp_postmeta LIMIT 1", "--skip-column-names"]), ["db", "query", "SELECT meta_key FROM wp_postmeta LIMIT 1", "--skip-column-names"]);
  assert.deepEqual(auditCommand(["plugin", "list", 3, true]), ["plugin", "list", 3, true]);
});

test("auditSummary: the credential rules are for raw commands only; other lists and URLs are cut and lose query-string secrets", () => {
  const s = auditSummary({ paths: ["README.md", "tokens.json", "package.json"], urls: ["https://example.com/" + "a".repeat(200)], url: "https://example.com/img.png?token=abc123&w=800" });
  assert.deepEqual(s.paths, ["README.md", "tokens.json", "package.json"]);
  assert.equal(s.urls[0].length, 120);
  assert.equal(s.url, "https://example.com/img.png?token=REDACTED&w=800");
});

test("auditSummary lists ids of bulk items", () => {
  const s = auditSummary({ site: "mysite", items: [{ id: 5, title: "secret" }, { id: 9, description: "x" }], edits: [{ find: "a", replace: "b" }] });
  assert.equal(s.items, "[2] ids=5,9");
  assert.equal(s.edits, "[1]");
});
