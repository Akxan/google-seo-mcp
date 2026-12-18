import { test } from "node:test";
import assert from "node:assert/strict";
import { flattenNodes, auditNode, isQuestion, parseAgentOutput, parseSearchResults, rankSources, contentWords, keywordOverlap, isSummaryLabel, isFaqHeading, hasUpdatedLabel, parseIndexNowKeys, resolveIndexNowKey, entityGraphNotes } from "../../dist/tools/geo.js";

test("flattenNodes walks arrays and @graph", () => {
  const nodes = flattenNodes([{ "@context": "https://schema.org", "@graph": [{ "@type": "WebSite", name: "x" }, { "@type": ["Organization", "LocalBusiness"], name: "y" }] }, { "@type": "FAQPage", mainEntity: [] }]);
  assert.equal(nodes.length, 3);
});

test("auditNode reports missing required fields and FAQ structure problems", () => {
  const a = auditNode({ "@type": "Article", headline: "h" });
  assert.deepEqual(a.missingRequired.sort(), ["author", "datePublished"]);
  const f = auditNode({ "@type": "FAQPage", mainEntity: [{ "@type": "Question", name: "Q?" }] });
  assert.ok(f.problems.some((p) => /acceptedAnswer/.test(p)));
  const bad = auditNode({ "@type": "BlogPosting", headline: "h", author: { "@type": "Person", name: "a" }, datePublished: "yesterday" });
  assert.ok(bad.problems.some((p) => /not a valid ISO date/.test(p)));
  assert.equal(auditNode({ "@type": "Thing" }).known, false);
});

test("isQuestion recognises English and Spanish question forms", () => {
  assert.equal(isQuestion("How far is Ronda from Seville?"), true);
  assert.equal(isQuestion("Cuánto cuesta un tour privado"), true);
  assert.equal(isQuestion("Tips for your trip"), false);
});

test("isQuestion accepts full-width and Arabic question marks", () => {
  assert.equal(isQuestion("LINE官方帳號AI客服怎麼做？"), true);
  assert.equal(isQuestion("كم تكلفة برمجة تطبيق؟"), true);
  assert.equal(isQuestion("מה זה כשר?"), true);
});

test("contentWords splits Chinese and Japanese into bigrams and keeps Latin words", () => {
  const w = contentWords("App開發費用怎麼算？2026外包報價");
  assert.ok(w.includes("開發") && w.includes("報價"));
  assert.ok(w.includes("app") && w.includes("2026"));
  assert.deepEqual(contentWords("the best tour"), ["best", "tour"]);
});

test("keywordOverlap matches Hebrew and Arabic words through attached prefixes", () => {
  assert.ok(keywordOverlap("הרובע היהודי בסביליה", "ברובע היהודי של סביליה נשארו שלושה בתי כנסת") >= 0.99);
  assert.ok(keywordOverlap("الخلاصة السريعة", "هذه خلاصة سريعة للموضوع") >= 0.99);
  assert.ok(keywordOverlap("App開發費用", "開發一個App的費用取決於功能") >= 0.7);
  assert.equal(keywordOverlap("", "anything"), 0);
});

test("isSummaryLabel recognises summary labels in every supported language", () => {
  for (const t of ["Key takeaways", "Kurz gesagt", "Das Wichtigste:", "In sintesi", "Idea clave", "Idea clave: Verifactu obliga…", "En bref", "Em resumo", "Кратко", "Головне", "باختصار", "בקצרה", "重點", "要点", "まとめ", "요약"]) {
    assert.equal(isSummaryLabel(t), true, t);
  }
  for (const t of ["Historia de la judería", "Where to eat", "", "Resumen de la historia completa de la ciudad y su barrio"]) {
    assert.equal(isSummaryLabel(t), false, t);
  }
});

test("isFaqHeading and hasUpdatedLabel cover the site languages", () => {
  for (const t of ["Domande frequenti", "שאלות נפוצות", "常見問題", "Häufig gestellte Fragen", "Часто задаваемые вопросы", "الأسئلة الشائعة", "よくある質問", "자주 묻는 질문", "Preguntes freqüents"]) {
    assert.equal(isFaqHeading(t), true, t);
  }
  assert.equal(isFaqHeading("La judería hoy"), false);
  for (const t of ["Updated 16 November 2026", "Stand: 16.11.2026", "עודכן ב-16 בנובמבר", "Actualizado el 16 de noviembre", "更新於 2026-11-16"]) {
    assert.equal(hasUpdatedLabel(t), true, t);
  }
  assert.equal(hasUpdatedLabel("Seville has three former synagogues."), false);
});

test("parseAgentOutput reads answer text and cites in-text sources first", () => {
  const { answer, citations } = parseAgentOutput({
    output: [
      { type: "search_results", results: [{ url: "https://c.example/" }, { url: "https://a.example/" }] },
      {
        type: "message",
        content: [
          { type: "output_text", text: "Seville has ", annotations: [{ type: "url_citation", url: "https://a.example/" }] },
          { type: "output_text", text: "many tours.", annotations: [{ type: "url_citation", url: "https://b.example/" }] },
        ],
      },
    ],
  });
  assert.equal(answer, "Seville has many tours.");
  // cited-in-answer URLs lead, search results follow, no duplicates
  assert.deepEqual(citations, ["https://a.example/", "https://b.example/", "https://c.example/"]);
});

test("parseAgentOutput tolerates an empty or unknown output array", () => {
  assert.deepEqual(parseAgentOutput({}), { answer: "", citations: [] });
  assert.deepEqual(parseAgentOutput({ output: [{ type: "reasoning" }] }), { answer: "", citations: [] });
});

test("parseSearchResults reads a flat result list and keeps the rank", () => {
  const out = parseSearchResults({ results: [
    { title: "A", url: "https://a.example/one", snippet: "s", date: "2026-01-02" },
    { title: "B", url: "https://b.example/two", last_updated: "2026-02-03" },
    { title: "no url" },
  ] }, ["best tour"]);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { query: "best tour", rank: 1, title: "A", url: "https://a.example/one", snippet: "s", date: "2026-01-02" });
  assert.equal(out[1].date, "2026-02-03");
  assert.equal(out[1].rank, 2);
  assert.deepEqual(parseSearchResults({}, ["q"]), []);
});

test("parseSearchResults attributes one list per query when several queries were batched", () => {
  const out = parseSearchResults({ results: [
    [{ title: "A", url: "https://a.example/" }],
    [{ title: "B", url: "https://b.example/" }, { title: "C", url: "https://a.example/deep" }],
  ] }, ["q1", "q2"]);
  assert.deepEqual(out.map((r) => [r.query, r.rank]), [["q1", 1], ["q2", 1], ["q2", 2]]);
});

test("rankSources counts domains and finds your own position, including subdomains", () => {
  const sources = parseSearchResults({ results: [
    [{ title: "A", url: "https://competitor.example/x" }, { title: "B", url: "https://www.mysite.com/es/tour" }],
    [{ title: "C", url: "https://competitor.example/y" }, { title: "D", url: "https://other.example/z" }],
  ] }, ["q1", "q2"]);
  const r = rankSources(sources, "https://www.mysite.com/");
  assert.equal(r.domains[0].domain, "competitor.example");
  assert.equal(r.domains[0].results, 2);
  assert.deepEqual(r.domains[0].queries, ["q1", "q2"]);
  assert.equal(r.yours.length, 1);
  assert.equal(r.bestRank, 2);
  assert.deepEqual(r.missedQueries, ["q2"]);
  // no domain given: no "yours" section, but the domain ranking still works
  assert.deepEqual(rankSources(sources).yours, []);
  assert.equal(rankSources(sources).bestRank, null);
});

test("isQuestion handles accented question words, ¿ and every supported language", () => {
  for (const q of ["qué ver en sevilla", "por qué se expulsó a los judíos", "où manger à paris", "¿Cuánto cuesta un tour?", "quin és el millor barri",
    "warum sind die preise gestiegen", "perché il cielo è blu", "o que fazer em lisboa", "как выучить китайский", "як дістатися до аеропорту",
    "كيف أتعلم الصينية", "איך להגיע לסביליה", "怎么学中文", "如何申请签证", "东京哪里好玩", "学中文难吗", "東京 どこ", "서울 어디", "何塞是谁"]) {
    assert.equal(isQuestion(q), true, q);
  }
  for (const s of ["Tips for your trip", "on page seo checklist", "seville jewish quarter map", "何塞", "Historia de la judería", "jüdisches viertel sevilla", "קבר"]) {
    assert.equal(isQuestion(s), false, s);
  }
});

test("INDEXNOW_KEYS: host to key or to { key, keyLocation }; hosts compare without www, scheme or case", () => {
  assert.deepEqual(parseIndexNowKeys(undefined), {});
  assert.deepEqual(parseIndexNowKeys('{"example.com":"aaa","https://WWW.Shop.example/":{"key":" bbb ","keyLocation":"https://shop.example/k/bbb.txt"}}'), {
    "example.com": { key: "aaa" },
    "shop.example": { key: "bbb", keyLocation: "https://shop.example/k/bbb.txt" },
  });
  assert.throws(() => parseIndexNowKeys("{not json"), /not valid JSON/);
  assert.throws(() => parseIndexNowKeys('["aaa"]'), /must be a JSON object/);
  assert.throws(() => parseIndexNowKeys('{"example.com":""}'), /no key for one of its hosts/);
  assert.throws(() => parseIndexNowKeys('{"example.com":{"keyLocation":"https://example.com/x.txt"}}'), /no key for one of its hosts/);
  // the error must not echo the configured value: it could hold other sites' keys
  try { parseIndexNowKeys('{"example.com":"SECRETKEY", broken'); assert.fail("should throw"); } catch (e) { assert.ok(!e.message.includes("SECRETKEY")); }
});

test("IndexNow key for a host: the call's key, then the host's own entry, then the shared key", () => {
  const env = { keys: '{"own.example":"ownkey","deep.example":{"key":"deepkey","keyLocation":"https://deep.example/keys/deepkey.txt"}}', key: "shared" };
  assert.deepEqual(resolveIndexNowKey("example.com", {}, env), { key: "shared", keyLocation: "https://example.com/shared.txt", source: "INDEXNOW_KEY" });
  assert.deepEqual(resolveIndexNowKey("own.example", {}, env), { key: "ownkey", keyLocation: "https://own.example/ownkey.txt", source: "INDEXNOW_KEYS" });
  assert.deepEqual(resolveIndexNowKey("www.own.example", {}, env), { key: "ownkey", keyLocation: "https://www.own.example/ownkey.txt", source: "INDEXNOW_KEYS" }, "www form of a listed host uses the same key, file looked up on the host being submitted");
  assert.deepEqual(resolveIndexNowKey("deep.example", {}, env), { key: "deepkey", keyLocation: "https://deep.example/keys/deepkey.txt", source: "INDEXNOW_KEYS" });
  assert.deepEqual(resolveIndexNowKey("own.example", { key: "other" }, env), { key: "other", keyLocation: "https://own.example/other.txt", source: "key argument" });
  assert.deepEqual(resolveIndexNowKey("deep.example", { key: "other" }, env).keyLocation, "https://deep.example/other.txt", "a different key does not inherit the listed key's file");
  assert.deepEqual(resolveIndexNowKey("deep.example", { keyLocation: "https://deep.example/alt.txt" }, env), { key: "deepkey", keyLocation: "https://deep.example/alt.txt", source: "INDEXNOW_KEYS" });
  assert.deepEqual(resolveIndexNowKey("example.com", { key: "" }, env), { key: "shared", keyLocation: "https://example.com/shared.txt", source: "INDEXNOW_KEY" }, "an empty key argument is no key argument");
  assert.equal(resolveIndexNowKey("example.com", {}, {}), null);
  assert.equal(resolveIndexNowKey("example.com", {}, { keys: '{"own.example":"ownkey"}' }), null, "another host's key is never borrowed");
});

test("IndexNow key location: INDEXNOW_KEY_LOCATION applies only to its own host and its own key", () => {
  const env = { key: "shared", keyLocation: "https://www.example.com/static/shared.txt" };
  assert.equal(resolveIndexNowKey("example.com", {}, env).keyLocation, "https://www.example.com/static/shared.txt");
  assert.equal(resolveIndexNowKey("second.example", {}, env).keyLocation, "https://second.example/shared.txt", "a file on another host cannot vouch for this one");
  assert.equal(resolveIndexNowKey("example.com", { key: "other" }, env).keyLocation, "https://example.com/other.txt");
  assert.equal(resolveIndexNowKey("example.com", { key: "shared" }, env).keyLocation, "https://www.example.com/static/shared.txt", "the same key passed explicitly keeps its configured file");
  assert.equal(resolveIndexNowKey("example.com", {}, { key: "shared", keyLocation: "not a url" }).keyLocation, "https://example.com/shared.txt");
});

test("entityGraphNotes only holds an organization to account when the pages declare one", () => {
  const base = { pages: 2, deadSameAs: false, phoneClaims: 0, pagesWithEntityId: 0, byReference: 0, retyped: 0 };
  // A project site: a Person and a product with sameAs, everything referenced by @id. Nothing to fix.
  const project = entityGraphNotes({ ...base, organizations: 0, sameAs: 3, byReference: 4 });
  assert.equal(project.length, 1);
  assert.match(project[0], /No Organization or LocalBusiness node/);
  assert.ok(!project.some((n) => /this organization|No Organization node carries an @id/.test(n)));
  // The same site with no sameAs at all is told so, without being called an organization.
  const bare = entityGraphNotes({ ...base, organizations: 0, sameAs: 0, retyped: 2 });
  assert.ok(bare.some((n) => /No sameAs on any node/.test(n)));
  assert.ok(bare.some((n) => /give the author or publisher one @id/.test(n)));
  assert.ok(!bare.some((n) => /this organization/.test(n)));
  // A business keeps every check it had.
  const business = entityGraphNotes({ ...base, organizations: 2, sameAs: 0, deadSameAs: true, phoneClaims: 1, retyped: 3, byReference: 1 });
  assert.equal(business.length, 5);
  assert.match(business[0], /nothing corroborates that this organization/);
  assert.ok(business.some((n) => /No Organization node carries an @id/.test(n)));
  assert.ok(business.some((n) => /1 page\(s\) declare a telephone/.test(n)));
  assert.ok(business.some((n) => /give the organization one @id/.test(n)));
  // One page cannot show whether the entity merges across pages, and a wired-up graph says nothing.
  assert.deepEqual(entityGraphNotes({ ...base, pages: 1, organizations: 1, sameAs: 2, byReference: 1 }), []);
  assert.deepEqual(entityGraphNotes({ ...base, organizations: 1, sameAs: 2, pagesWithEntityId: 2, byReference: 2 }), []);
});
