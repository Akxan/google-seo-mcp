/**
 * GEO (generative engine optimization) and advanced SEO checks:
 * ai_crawler_access, llms_txt_check, llms_txt_generate, structured_data_audit,
 * geo_page_score, eeat_audit, indexnow_submit, ai_citation_check.
 */
import { z } from "zod";
import { envValue } from "../env.js";
import { findIn, loadHtml, removeAll } from "../html.js";
import type * as cheerio from "cheerio";
import type { McpServer } from "@modelcontextprotocol/server";
import { round, tool, heartbeat, resolveDate } from "../util.js";
import { contentWords, countWords, firstWords, isQuestion, QUESTION_TERMS, splitSentences } from "../text.js";
import { cacheInfo, collectSitemapUrls, fetchMaybeFresh, fetchWithTimeout, hiddenAiText, parseRobots, robotsAllows } from "./web.js";
import { query as gscQuery } from "./gsc.js";

/* ---------- shared helpers ---------- */

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx]); } }));
  return out;
}

async function loadPage(url: string, fresh = false) {
  const res = fresh ? await fetchMaybeFresh(url, true) : await fetchWithTimeout(url);
  const html = await res.text();
  return { res, html, $: loadHtml(html) };
}

export function extractJsonLd($: cheerio.CheerioAPI): { blocks: unknown[]; invalid: number } {
  const blocks: unknown[] = [];
  let invalid = 0;
  $('script[type="application/ld+json"]').each((_, el) => {
    try { blocks.push(JSON.parse($(el).text())); } catch { invalid++; }
  });
  return { blocks, invalid };
}

/** Flatten JSON-LD (incl. @graph and arrays) into a list of typed nodes. */
export function flattenNodes(blocks: unknown[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const walk = (n: unknown) => {
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (!n || typeof n !== "object") return;
    const o = n as Record<string, unknown>;
    if (o["@type"]) out.push(o);
    if (o["@graph"]) walk(o["@graph"]);
  };
  blocks.forEach(walk);
  return out;
}

function typesOf(node: Record<string, unknown>): string[] {
  const t = node["@type"];
  return (Array.isArray(t) ? t : [t]).map(String);
}

export { isQuestion };

export { contentWords };

// Hebrew and Arabic glue prepositions/articles to the next word (ה+, ב+, ו+…; ال, وال, بال…), so "ברובע" must
// still match "הרובע". The extra forms are only used for matching, never shown.
function wordForms(w: string): string[] {
  const forms = [w];
  if (/^[֐-׿]/.test(w)) {
    let cur = w;
    for (let i = 0; i < 2 && cur.length > 3 && /^[הולבמשכ]/.test(cur); i++) { cur = cur.slice(1); forms.push(cur); }
  } else if (/^[؀-ۿ]/.test(w)) {
    const m = w.match(/^(وال|بال|كال|فال|لل|ال)(.{3,})$/);
    if (m) forms.push(m[2]);
  }
  return forms;
}

/** Share of the heading's content words that also appear in the paragraph (0–1). */
export function keywordOverlap(heading: string, paragraph: string): number {
  const h = contentWords(heading);
  if (!h.length) return 0;
  const p = new Set(contentWords(paragraph).flatMap(wordForms));
  return round(h.filter((w) => wordForms(w).some((f) => p.has(f))).length / h.length, 2) ?? 0;
}

// Labels that introduce a summary / key-points block, in every language the managed sites use.
const SUMMARY_LABELS = new Set([
  "summary", "tl;dr", "tldr", "key takeaways", "key takeaway", "in short", "at a glance", "key points", "short answer", "quick answer", "the short answer", "bottom line", "in a nutshell",
  "resumen", "en resumen", "puntos clave", "idea clave", "ideas clave", "en pocas palabras", "respuesta corta", "respuesta rápida", "lo esencial",
  "en resum", "idea clau", "idees clau", "punts clau", "resposta curta",
  "en bref", "résumé", "en résumé", "l'essentiel", "l’essentiel", "points clés", "à retenir", "idée clé",
  "kurz gesagt", "zusammenfassung", "das wichtigste", "auf einen blick", "kernaussage", "fazit", "in kürze",
  "in sintesi", "in breve", "riepilogo", "punti chiave", "idea chiave", "in poche parole",
  "em resumo", "resumo", "em poucas palavras", "pontos-chave", "pontos chave", "ideia-chave", "ideia principal",
  "кратко", "вкратце", "коротко", "главное", "основное", "итог", "итоги", "резюме", "главная мысль",
  "стисло", "головне", "підсумок", "підсумки", "коротко кажучи",
  "باختصار", "الخلاصة", "ملخص", "النقاط الرئيسية", "الفكرة الأساسية", "الفكرة الرئيسية",
  "בקצרה", "בשורה התחתונה", "השורה התחתונה", "סיכום", "תקציר",
  "摘要", "要点", "要點", "重点", "重點", "总结", "總結", "简而言之", "簡而言之", "核心要点", "核心要點",
  "要約", "まとめ", "ポイント", "この記事のポイント", "結論",
  "요약", "핵심", "핵심 요약", "한눈에 보기", "결론",
]);

/** True when a short text is (or starts with) a summary label such as "Key takeaways", "Kurz gesagt:" or "重點". */
export function isSummaryLabel(text: string): boolean {
  const t = text.replace(/\s+/g, " ").trim().toLowerCase();
  if (!t) return false;
  const bare = t.replace(/[\s:：.。!！—–-]+$/u, "");
  if (SUMMARY_LABELS.has(bare)) return true;
  const lead = t.match(/^(.{2,40}?)\s*[:：—–]/u);
  return Boolean(lead && SUMMARY_LABELS.has(lead[1]));
}

const FAQ_HEADING = /faq|q&a|preguntas frecuentes|frequently asked|questions fréquentes|questions fréquemment|foire aux questions|häufige fragen|häufig gestellte fragen|domande frequenti|perguntas frequentes|preguntes freqüents|часто задаваемые вопросы|вопросы и ответы|часті питання|поширені запитання|питання та відповіді|الأسئلة الشائعة|أسئلة شائعة|الأسئلة المتكررة|שאלות נפוצות|שאלות ותשובות|常见问题|常見問題|よくある質問|자주 묻는 질문/i;
export function isFaqHeading(text: string): boolean { return FAQ_HEADING.test(text); }

const UPDATED_LABEL = /last updated|updated on|\bupdated\b|última actualización|actualizado|actualitzat|darrera actualització|mis à jour|mise à jour|aktualisiert|\bstand:|aggiornato|ultimo aggiornamento|atualizado|última atualização|обновлено|оновлено|آخر تحديث|تم التحديث|עודכן|עדכון אחרון|更新于|更新於|最后更新|最後更新|最終更新|更新日|업데이트/i;
/** True when the text shows a visible "last updated" note in any of the supported languages. */
export function hasUpdatedLabel(text: string): boolean { return UPDATED_LABEL.test(text); }

/* ---------- AI crawler list ---------- */

/** ignoresRobots: user-triggered fetchers that Google documents as not following robots.txt; only a server/WAF block stops them. */
interface Bot { name: string; robotsToken: string; ua?: string; owner: string; purpose: string; ignoresRobots?: boolean }
const BOTS: Bot[] = [
  { name: "GPTBot", robotsToken: "gptbot", ua: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.2; +https://openai.com/gptbot", owner: "OpenAI", purpose: "training" },
  { name: "OAI-SearchBot", robotsToken: "oai-searchbot", ua: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot", owner: "OpenAI", purpose: "ChatGPT search index" },
  { name: "ChatGPT-User", robotsToken: "chatgpt-user", ua: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot", owner: "OpenAI", purpose: "live fetch on user request" },
  { name: "ClaudeBot", robotsToken: "claudebot", ua: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)", owner: "Anthropic", purpose: "training" },
  { name: "Claude-SearchBot", robotsToken: "claude-searchbot", ua: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-SearchBot/1.0; +https://www.anthropic.com/claude-searchbot)", owner: "Anthropic", purpose: "search index" },
  { name: "Claude-User", robotsToken: "claude-user", ua: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +https://www.anthropic.com/claude-user)", owner: "Anthropic", purpose: "live fetch on user request" },
  { name: "PerplexityBot", robotsToken: "perplexitybot", ua: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)", owner: "Perplexity", purpose: "search index" },
  { name: "Perplexity-User", robotsToken: "perplexity-user", ua: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)", owner: "Perplexity", purpose: "live fetch on user request" },
  { name: "Google-Extended", robotsToken: "google-extended", owner: "Google", purpose: "Gemini training (robots-only token; AI Overviews use Googlebot)" },
  { name: "Google-Agent", robotsToken: "google-agent", ua: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko; compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent) Chrome/143.0.0.0 Safari/537.36", owner: "Google", purpose: "AI agents acting for a user (browse, fill forms, book)", ignoresRobots: true },
  { name: "Google-GeminiNotebook", robotsToken: "google-gemininotebook", ua: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko; compatible; Google-GeminiNotebook; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-gemininotebook) Chrome/143.0.0.0 Safari/537.36", owner: "Google", purpose: "fetches a URL a user adds as a NotebookLM/Gemini source", ignoresRobots: true },
  { name: "GoogleOther", robotsToken: "googleother", ua: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GoogleOther) Chrome/143.0.0.0 Safari/537.36", owner: "Google", purpose: "research and product crawls outside Search" },
  { name: "Google-CloudVertexBot", robotsToken: "google-cloudvertexbot", owner: "Google", purpose: "Vertex AI agents crawling a site at its owner's request (robots-only here)" },
  { name: "Googlebot", robotsToken: "googlebot", ua: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", owner: "Google", purpose: "Search + AI Overviews" },
  { name: "Bingbot", robotsToken: "bingbot", ua: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/116.0.1938.76 Safari/537.36", owner: "Microsoft", purpose: "Bing + Copilot + ChatGPT search" },
  { name: "Applebot", robotsToken: "applebot", ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)", owner: "Apple", purpose: "Siri/Spotlight" },
  { name: "Applebot-Extended", robotsToken: "applebot-extended", owner: "Apple", purpose: "Apple Intelligence training (robots-only)" },
  { name: "Amazonbot", robotsToken: "amazonbot", ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_10_1) AppleWebKit/600.2.5 (KHTML, like Gecko) Version/8.0.2 Safari/600.2.5 (Amazonbot/0.1; +https://developer.amazon.com/support/amazonbot)", owner: "Amazon", purpose: "Alexa" },
  { name: "meta-externalagent", robotsToken: "meta-externalagent", ua: "meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)", owner: "Meta", purpose: "Meta AI training" },
  { name: "DuckAssistBot", robotsToken: "duckassistbot", ua: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; DuckAssistBot/1.0; +http://duckduckgo.com/duckassistbot.html)", owner: "DuckDuckGo", purpose: "DuckAssist answers" },
  { name: "CCBot", robotsToken: "ccbot", ua: "CCBot/2.0 (https://commoncrawl.org/faq/)", owner: "Common Crawl", purpose: "open dataset used by many LLMs" },
  { name: "Bytespider", robotsToken: "bytespider", ua: "Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider; spider-feedback@bytedance.com)", owner: "ByteDance", purpose: "training" },
];

/* ---------- schema rules ---------- */

const SCHEMA_RULES: Record<string, { required: string[]; recommended: string[] }> = {
  Organization: { required: ["name", "url"], recommended: ["logo", "sameAs", "address", "telephone", "contactPoint"] },
  LocalBusiness: { required: ["name", "address"], recommended: ["telephone", "url", "openingHoursSpecification", "geo", "image", "priceRange", "sameAs", "aggregateRating"] },
  TravelAgency: { required: ["name", "address"], recommended: ["telephone", "url", "image", "sameAs", "aggregateRating", "areaServed"] },
  TouristAttraction: { required: ["name"], recommended: ["description", "image", "address", "geo", "url", "touristType"] },
  TouristTrip: { required: ["name"], recommended: ["description", "itinerary", "offers", "provider", "image", "touristType"] },
  Product: { required: ["name"], recommended: ["image", "description", "offers", "aggregateRating", "brand", "sku"] },
  Offer: { required: ["price", "priceCurrency"], recommended: ["availability", "url", "validFrom"] },
  Event: { required: ["name", "startDate", "location"], recommended: ["endDate", "image", "description", "offers", "organizer", "eventStatus"] },
  Article: { required: ["headline", "datePublished", "author"], recommended: ["image", "dateModified", "publisher", "mainEntityOfPage", "description"] },
  BlogPosting: { required: ["headline", "datePublished", "author"], recommended: ["image", "dateModified", "publisher", "mainEntityOfPage", "description"] },
  NewsArticle: { required: ["headline", "datePublished", "author"], recommended: ["image", "dateModified", "publisher"] },
  FAQPage: { required: ["mainEntity"], recommended: [] },
  Question: { required: ["name", "acceptedAnswer"], recommended: [] },
  BreadcrumbList: { required: ["itemListElement"], recommended: [] },
  WebSite: { required: ["name", "url"], recommended: ["potentialAction", "inLanguage"] },
  WebPage: { required: ["name"], recommended: ["description", "url", "inLanguage", "isPartOf"] },
  Person: { required: ["name"], recommended: ["url", "jobTitle", "sameAs", "image"] },
  Review: { required: ["author", "reviewRating", "itemReviewed"], recommended: ["datePublished", "reviewBody"] },
  AggregateRating: { required: ["ratingValue"], recommended: ["reviewCount", "ratingCount", "bestRating"] },
  ImageObject: { required: ["url"], recommended: ["width", "height", "caption"] },
  VideoObject: { required: ["name", "thumbnailUrl", "uploadDate"], recommended: ["description", "duration", "contentUrl", "embedUrl"] },
  HowTo: { required: ["name", "step"], recommended: ["totalTime", "image", "supply", "tool"] },
};

/** Perplexity Agent API (POST /v1/agent) response: one typed item per step the model took. */
export type PerplexityAgentResponse = {
  error?: { message?: string };
  output?: (
    | { type: "message"; content?: { type?: string; text?: string; annotations?: { type?: string; url?: string; title?: string }[] }[] }
    | { type: "search_results"; results?: { url?: string; title?: string }[] }
    | { type: string }
  )[];
};

/** Answer text and cited URLs out of an Agent API response. In-text citations come first (that is what the answer actually used); the search_results step is the fallback. */
export function parseAgentOutput(data: PerplexityAgentResponse): { answer: string; citations: string[] } {
  let answer = "";
  const cited: string[] = [];
  const found: string[] = [];
  for (const item of data.output ?? []) {
    if (item.type === "message") {
      for (const part of ("content" in item ? item.content : undefined) ?? []) {
        if (typeof part.text === "string") answer += part.text;
        for (const ann of part.annotations ?? []) if (ann.url) cited.push(ann.url);
      }
    } else if (item.type === "search_results") {
      for (const r of ("results" in item ? item.results : undefined) ?? []) if (r.url) found.push(r.url);
    }
  }
  const ordered = [...cited, ...found];
  return { answer, citations: [...new Set(ordered)] };
}

/** Perplexity Search API (POST /search): a flat ranked list, or one list per query when several queries were sent. */
export type PerplexitySearchResponse = { error?: { message?: string }; detail?: unknown; results?: unknown };
export interface SearchSource { query: string | null; rank: number; title: string; url: string; snippet?: string; date?: string }

export function parseSearchResults(data: PerplexitySearchResponse, queries: string[]): SearchSource[] {
  const raw: unknown[] = Array.isArray(data.results) ? data.results : [];
  const perQuery = raw.length > 0 && raw.every((x) => Array.isArray(x));
  const groups = perQuery
    ? (raw as unknown[][]).map((list, i) => ({ query: queries[i] ?? null, items: list }))
    : [{ query: queries.length === 1 ? queries[0] : null, items: raw }];
  const out: SearchSource[] = [];
  for (const g of groups) {
    (g.items as Record<string, unknown>[]).forEach((r, i) => {
      if (!r || typeof r !== "object" || typeof r.url !== "string") return;
      const date = typeof r.date === "string" ? r.date : typeof r.last_updated === "string" ? r.last_updated : undefined;
      out.push({ query: g.query, rank: i + 1, title: typeof r.title === "string" ? r.title : "", url: r.url, snippet: typeof r.snippet === "string" ? r.snippet.slice(0, 400) : undefined, date });
    });
  }
  return out;
}

/** Which domains a ranked source list surfaces, and where your own domain sits in it. */
export function rankSources(sources: SearchSource[], domain?: string) {
  const host = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, "").toLowerCase(); } catch { return ""; } };
  const dom = domain?.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "").toLowerCase();
  const agg = new Map<string, { domain: string; results: number; bestRank: number; queries: Set<string> }>();
  for (const s of sources) {
    const h = host(s.url);
    if (!h) continue;
    const cur = agg.get(h) ?? { domain: h, results: 0, bestRank: s.rank, queries: new Set<string>() };
    cur.results++;
    cur.bestRank = Math.min(cur.bestRank, s.rank);
    if (s.query) cur.queries.add(s.query);
    agg.set(h, cur);
  }
  const domains = [...agg.values()].sort((x, y) => y.results - x.results || x.bestRank - y.bestRank).map((d) => ({ domain: d.domain, results: d.results, bestRank: d.bestRank, queries: [...d.queries] }));
  const yours = dom ? sources.filter((s) => host(s.url) === dom || host(s.url).endsWith(`.${dom}`)) : [];
  const missedQueries = dom ? [...new Set(sources.map((s) => s.query).filter((q): q is string => Boolean(q)))].filter((q) => !yours.some((y) => y.query === q)) : [];
  return { domains, yours, bestRank: yours.length ? Math.min(...yours.map((y) => y.rank)) : null, missedQueries };
}

export function auditNode(node: Record<string, unknown>) {
  const types = typesOf(node);
  const missing: string[] = [];
  const recommendedMissing: string[] = [];
  for (const t of types) {
    const rule = SCHEMA_RULES[t];
    if (!rule) continue;
    for (const f of rule.required) if (node[f] == null || node[f] === "") missing.push(f);
    for (const f of rule.recommended) if (node[f] == null || node[f] === "") recommendedMissing.push(f);
  }
  const problems: string[] = [];
  if (types.includes("FAQPage")) {
    const qs = Array.isArray(node.mainEntity) ? (node.mainEntity as Record<string, unknown>[]) : [];
    if (!qs.length) problems.push("FAQPage has no questions");
    qs.forEach((q, i) => { const a = q.acceptedAnswer as Record<string, unknown> | undefined; if (!q.name) problems.push(`question ${i + 1} missing name`); if (!a || !a.text) problems.push(`question ${i + 1} missing acceptedAnswer.text`); });
  }
  if (types.includes("BreadcrumbList")) {
    const items = Array.isArray(node.itemListElement) ? (node.itemListElement as Record<string, unknown>[]) : [];
    items.forEach((it, i) => { if (it.position == null) problems.push(`breadcrumb ${i + 1} missing position`); if (!it.name) problems.push(`breadcrumb ${i + 1} missing name`); if (i < items.length - 1 && !it.item) problems.push(`breadcrumb ${i + 1} missing item URL`); });
  }
  for (const k of ["datePublished", "dateModified", "startDate", "uploadDate"]) {
    const v = node[k];
    if (typeof v === "string" && Number.isNaN(Date.parse(v))) problems.push(`${k} is not a valid ISO date: ${v}`);
  }
  const known = types.some((t) => SCHEMA_RULES[t]);
  return { types, known, missingRequired: [...new Set(missing)], missingRecommended: [...new Set(recommendedMissing)], problems };
}

/* ---------- GEO page analysis (shared by geo_page_score and eeat_audit) ---------- */

function analyzePage(url: string, $: cheerio.CheerioAPI, html: string) {
  const nodes = flattenNodes(extractJsonLd($).blocks);
  const has = (t: string) => nodes.some((n) => typesOf(n).includes(t));
  const $main = $("main, article, [role=main]").first().length ? $("main, article, [role=main]").first() : $("body");
  const h1 = $("h1").first().text().replace(/\s+/g, " ").trim();
  const headings = findIn($, $main, "h2, h3").toArray().map((el) => $(el).text().replace(/\s+/g, " ").trim()).filter(Boolean);
  const questionHeadings = headings.filter(isQuestion);
  const paragraphs = findIn($, $main, "p").toArray().map((el) => $(el).text().replace(/\s+/g, " ").trim()).filter((t) => t.length > 40);
  const firstParagraph = paragraphs[0] ?? "";
  const h1Overlap = keywordOverlap(h1, firstParagraph);
  const lists = findIn($, $main, "ul, ol").length;
  const tables = findIn($, $main, "table").length;
  const faqHeading = headings.some(isFaqHeading);
  const faqSchema = has("FAQPage");
  const authorSchema = nodes.some((n) => n.author);
  const authorMeta = Boolean($('meta[name="author"]').attr("content") || $('[rel="author"]').length || $(".author, .byline, [class*=author]").first().text().trim());
  const datePublished = nodes.map((n) => n.datePublished).find(Boolean) ?? $('meta[property="article:published_time"]').attr("content") ?? $("time[datetime]").first().attr("datetime") ?? null;
  const dateModified = nodes.map((n) => n.dateModified).find(Boolean) ?? $('meta[property="article:modified_time"]').attr("content") ?? null;
  const base = new URL(url);
  const externalDomains = new Set<string>();
  let externalDofollow = 0;
  findIn($, $main, "a[href]").each((_, el) => {
    try { const u = new URL($(el).attr("href")!, url); if (u.hostname !== base.hostname && /^https?:$/.test(u.protocol)) { externalDomains.add(u.hostname); if (!/nofollow/i.test($(el).attr("rel") ?? "")) externalDofollow++; } } catch { /* ignore */ }
  });
  const text = $main.text().replace(/\s+/g, " ").trim();
  const sentences = splitSentences(text);
  const statSentences = sentences.filter((s) => /\d/.test(s) && /(%|€|\$|km|min|hour|hora|year|año|people|personas|\d{4})/i.test(s)).length;
  // A summary block is usually introduced by a short label (a heading, a bold lead-in or a small caption),
  // so look at short elements as well as headings, in every supported language.
  const summarySection = headings.some((h) => /summary|tl;dr|key takeaways|in short|resumen|en resumen|puntos clave|conclusi/i.test(h) || isSummaryLabel(h))
    || /\b(tl;dr|key takeaways|in short)\b/i.test(text.slice(0, 3000))
    || findIn($, $main, "strong, b, dt, summary, h4, h5, h6, p, span, figcaption").toArray().some((el) => {
      const t = $(el).text().replace(/\s+/g, " ").trim();
      return t.length > 0 && t.length <= 60 ? isSummaryLabel(t) : /^.{2,40}?\s*[:：]/u.test(t) && isSummaryLabel(t.slice(0, 45));
    });
  const wordCount = countWords(text);
  const avgParagraphWords = paragraphs.length ? Math.round(paragraphs.reduce((a, p) => a + countWords(p), 0) / paragraphs.length) : 0;
  const lastUpdatedVisible = hasUpdatedLabel(text.slice(0, 5000));
  return { h1, headings, questionHeadings, firstParagraph, h1Overlap, lists, tables, faqHeading, faqSchema, authorSchema, authorMeta, datePublished, dateModified, lastUpdatedVisible, externalDomains: [...externalDomains], externalDofollow, statSentences, summarySection, wordCount, avgParagraphWords, paragraphs: paragraphs.length, schemaTypes: [...new Set(nodes.flatMap(typesOf))], htmlBytes: Buffer.byteLength(html) };
}



/* ---------- entity corroboration ---------- */

/** Last nine digits: enough to match a number written +34 954 22 33 44 against 954223344. */
export function phoneKey(value: unknown): string | null {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length >= 7 ? digits.slice(-9) : null;
}

/** A profile that refuses robots is not a dead profile: never call it broken. */
export function classifyLink(status: number | null, error?: string): "ok" | "missing" | "blocked" | "unreachable" {
  if (status === null) return "unreachable";
  if (status === 404 || status === 410) return "missing";
  if (status === 401 || status === 403 || status === 429) return "blocked";
  return status < 400 ? "ok" : "unreachable";
}

/** Whether the organization is one node other nodes point at, or retyped on every page.
    A retriever merges entities by @id; repeating the object leaves it guessing. */
export function idWiring(nodes: Record<string, unknown>[]): { organizationId: string | null; referencedById: number; inlineRepeats: number } {
  const orgs = nodes.filter((n) => typesOf(n).some((t) => ["Organization", "LocalBusiness", "TravelAgency", "TourOperator", "Corporation"].includes(t)));
  const organizationId = (orgs.find((o) => typeof o["@id"] === "string")?.["@id"] as string) ?? null;
  let referencedById = 0;
  let inlineRepeats = 0;
  for (const n of nodes) {
    for (const key of ["publisher", "author", "provider", "brand", "parentOrganization"]) {
      const v = n[key];
      if (!v || typeof v !== "object") continue;
      const ref = v as Record<string, unknown>;
      if (typeof ref["@id"] === "string" && Object.keys(ref).length <= 2) referencedById++;
      else if (ref.name) inlineRepeats++;
    }
  }
  return { organizationId, referencedById, inlineRepeats };
}

/**
 * Sentences about how well a set of pages says who is behind them. The checks on an organization (one @id,
 * the same details everywhere) only mean something when the pages declare one: a personal or project site
 * has a Person or a product instead, and used to be told that "this organization" had no sameAs while its
 * own nodes carried several.
 */
export function entityGraphNotes(g: { organizations: number; pages: number; sameAs: number; deadSameAs: boolean; phoneClaims: number; pagesWithEntityId: number; byReference: number; retyped: number }): string[] {
  const notes: string[] = [];
  const org = g.organizations > 0;
  if (!org) notes.push("No Organization or LocalBusiness node on these pages, so the checks on one (the same name, phone and address everywhere, one @id) were skipped. That is expected for a personal or project site; a business should declare one. sameAs was read from the other nodes (Person, the product) instead.");
  if (!g.sameAs) notes.push(org
    ? "No sameAs anywhere: nothing corroborates that this organization is the one already known elsewhere. Link the profiles that exist (Google Business, Wikipedia/Wikidata, social, directories)."
    : "No sameAs on any node: nothing links the person or product described here to its profiles elsewhere. Link the ones that exist (code host, social, directories, Wikidata).");
  if (g.deadSameAs) notes.push("A sameAs profile returns 404/410: a dead link weakens the identity claim rather than supporting it.");
  if (g.phoneClaims) notes.push(`${g.phoneClaims} page(s) declare a telephone in schema that does not appear in the visible text; the two should agree.`);
  if (org && !g.pagesWithEntityId && g.pages > 1) notes.push("No Organization node carries an @id, so each page declares a separate entity instead of one that merges across the site.");
  if (g.retyped > g.byReference) notes.push(`publisher/author is retyped inline more often than referenced by @id; give the ${org ? "organization" : "author or publisher"} one @id and point at it.`);
  return notes;
}

/* ---------- answer blocks: what an AI can lift off the page ----------
   AI answers are assembled from passages, not whole pages, so coverage is judged
   per heading-delimited block: does one exist for the question, and is the answer
   in its opening sentences rather than buried five paragraphs down. */

export interface AnswerBlock { heading: string; level: number; text: string; words: number; hasList: boolean; hasTable: boolean; hasNumber: boolean }

const BLOCK_TEXT_CAP = 2000;
/** Words of preamble an answer can sit behind before extraction stops finding it. */
const LEAD_LIMIT = 60;

export function splitBlocks($: cheerio.CheerioAPI, maxBlocks = 80): AnswerBlock[] {
  const root = $("main").first().length ? $("main").first() : $("body");
  removeAll(findIn($, root, "script, style, nav, header, footer, aside, noscript, form, template"));
  const blocks: AnswerBlock[] = [];
  let cur: AnswerBlock = { heading: "", level: 0, text: "", words: 0, hasList: false, hasTable: false, hasNumber: false };
  const push = () => {
    cur.text = cur.text.replace(/\s+/g, " ").trim().slice(0, BLOCK_TEXT_CAP);
    cur.words = countWords(cur.text);
    cur.hasNumber = /\d/.test(cur.text);
    if (cur.heading || cur.words) blocks.push(cur);
  };
  findIn($, root, "h1, h2, h3, h4, p, li, blockquote, td, dd").each((_, el) => {
    if (blocks.length >= maxBlocks) return false;
    const tag = String((el as { tagName?: string }).tagName ?? "").toLowerCase();
    const text = $(el).text().replace(/\s+/g, " ").trim();
    if (/^h[1-4]$/.test(tag)) {
      push();
      cur = { heading: text, level: Number(tag[1]), text: "", words: 0, hasList: false, hasTable: false, hasNumber: false };
      return;
    }
    if (!text) return;
    // a <p> inside a list item or cell is already carried by that ancestor
    if (tag === "p" && $(el).closest("li, td, blockquote").length) return;
    if (tag === "li") cur.hasList = true;
    if (tag === "td") cur.hasTable = true;
    cur.text += (cur.text ? " " : "") + text;
    return;
  });
  push();
  return blocks.slice(0, maxBlocks);
}

export function sentences(text: string): string[] {
  return splitSentences(text);
}

const ASK = QUESTION_TERMS;

/** The terms an answer must actually contain: content words minus the interrogative itself. */
export function questionTerms(question: string): string[] {
  const words = contentWords(question);
  const terms = words.filter((w) => !ASK.has(w));
  return terms.length ? terms : words;
}

/** Crude stem: Spanish and English inflect at the tail ("aparcar"/"aparcamientos",
    "tour"/"tours"), and six characters is enough to survive that without merging
    unrelated words. Good enough here; this is word overlap, not language understanding. */
export function stem(word: string): string { return word.slice(0, 6); }
export function stems(text: string): Set<string> { return new Set(contentWords(text).map(stem)); }

/** How much a term tells us about WHICH passage answers: a word on every passage of the page
    (usually the site's own subject - "seville" on a Seville site) is no evidence at all.
    Keyed by stem. */
export function termWeights(terms: string[], blocks: AnswerBlock[]): Map<string, number> {
  const n = blocks.length || 1;
  const blockStems = blocks.map((b) => stems(`${b.heading} ${b.text}`));
  const w = new Map<string, number>();
  for (const key of terms.map(stem)) {
    const df = blockStems.filter((set) => set.has(key)).length;
    w.set(key, Math.log((n + 1) / (df + 1)) + 0.05);
  }
  return w;
}

/** Share of the question's terms present in a passage, by weight. */
function coverage(terms: string[], have: Set<string>, weights?: Map<string, number>): number {
  if (!terms.length) return 0;
  const keys = terms.map(stem);
  const total = keys.reduce((sum, k) => sum + (weights?.get(k) ?? 1), 0);
  if (!total) return 0;
  return keys.filter((k) => have.has(k)).reduce((sum, k) => sum + (weights?.get(k) ?? 1), 0) / total;
}

export type AnswerVerdict = "ok" | "weak" | "buried" | "thin" | "missing";

export interface AnswerCheck { score: number; verdict: AnswerVerdict; headingMatch: number; leadWords: number; answer: string; issues: string[] }

/** What the question shape demands of the passage: a figure, steps, or a list. */
export function expectationsOf(question: string): string[] {
  const q = question.toLowerCase();
  const want: string[] = [];
  if (/\b(cuánto|cuanto|precio|coste|cost|price|how much|how many|how far|how long|cuántos|cuantos|distancia|distance|duración|tiempo)\b/.test(q)) want.push("number");
  if (/\b(cómo|como|how to|how do|pasos|steps)\b/.test(q)) want.push("steps");
  if (/\b(mejor|mejores|best|top|cuál|cual|which|vs)\b/.test(q)) want.push("list");
  return want;
}

export function evaluateAnswer(question: string, block: AnswerBlock, weights?: Map<string, number>): AnswerCheck {
  const q = questionTerms(question);
  const headHit = coverage(q, stems(block.heading), weights);
  const bodyHit = coverage(q, stems(block.text), weights);
  const score = round(headHit * 0.5 + bodyHit * 0.5, 2) ?? 0;
  const sents = sentences(block.text);
  // where the answer actually starts: first sentence carrying most of the question
  let hitIndex = sents.findIndex((s) => coverage(q, stems(s), weights) >= 0.6);
  if (hitIndex < 0) hitIndex = bodyHit >= 0.6 ? 0 : -1;
  const leadWords = hitIndex > 0 ? countWords(sents.slice(0, hitIndex).join(" ")) : 0;
  const answer = firstWords((hitIndex < 0 ? sents : sents.slice(hitIndex)).slice(0, 2).join(" "), 70);
  const issues: string[] = [];
  for (const want of expectationsOf(question)) {
    if (want === "number" && !block.hasNumber) issues.push("the question asks for a figure, the passage has no number");
    if (want === "steps" && !block.hasList) issues.push("a how-to question answers better as an ordered list");
    if (want === "list" && !block.hasList && !block.hasTable) issues.push("a best/which question answers better as a list or table");
  }
  const thin = block.words < 6 || (block.words < 15 && !block.hasNumber && !block.hasList);
  // A passage that merely mentions the terms is not an answer: without a heading aimed at the
  // question there is nothing for a retriever to pick out, however often the words appear.
  const verdict: AnswerVerdict = thin ? "thin" : headHit < 0.5 ? "weak" : leadWords > LEAD_LIMIT ? "buried" : "ok";
  return { score, verdict, headingMatch: round(headHit, 2) ?? 0, leadWords, answer, issues };
}

/** Best block for a question; null when nothing on the page is close enough. */
export function bestBlockFor(question: string, blocks: AnswerBlock[], minScore = 0.4): { block: AnswerBlock; check: AnswerCheck } | null {
  const weights = termWeights(questionTerms(question), blocks);
  let best: { block: AnswerBlock; check: AnswerCheck } | null = null;
  for (const block of blocks) {
    const check = evaluateAnswer(question, block, weights);
    if (!best || check.score > best.check.score) best = { block, check };
  }
  return best && best.check.score >= minScore ? best : null;
}

/* ---------- registration ---------- */

type IndexNowEntry = { key: string; keyLocation?: string };

/** Hosts compare without scheme, path, case or a leading www. */
const bareHost = (h: string) => h.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");

/**
 * INDEXNOW_KEYS: a JSON object of host → key, or host → { key, keyLocation }, for sites that publish
 * a key of their own instead of the shared INDEXNOW_KEY.
 */
export function parseIndexNowKeys(raw: string | undefined): Record<string, IndexNowEntry> {
  if (!raw) return {};
  const shape = 'Expected JSON like {"example.com":"<key>","shop.example.com":{"key":"<key>","keyLocation":"https://shop.example.com/<key>.txt"}}.';
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error(`INDEXNOW_KEYS is not valid JSON. ${shape}`); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`INDEXNOW_KEYS must be a JSON object. ${shape}`);
  const out: Record<string, IndexNowEntry> = {};
  for (const [host, v] of Object.entries(parsed)) {
    const entry = typeof v === "string" ? { key: v } : v && typeof v === "object" ? (v as Partial<IndexNowEntry>) : {};
    if (typeof entry.key !== "string" || !entry.key.trim()) throw new Error(`INDEXNOW_KEYS has no key for one of its hosts. ${shape}`);
    out[bareHost(host)] = { key: entry.key.trim(), ...(typeof entry.keyLocation === "string" && entry.keyLocation.trim() ? { keyLocation: entry.keyLocation.trim() } : {}) };
  }
  return out;
}

/**
 * Which IndexNow key covers a host, and where its key file is. Key: the call's own key, then the
 * host's entry in INDEXNOW_KEYS, then INDEXNOW_KEY. Location: the call's own, then the one configured
 * with the key in use, then https://<host>/<key>.txt. INDEXNOW_KEY_LOCATION only applies to its own
 * host: the protocol wants the key file on the host being submitted, so one fixed URL cannot serve two.
 */
export function resolveIndexNowKey(
  host: string,
  args: { key?: string; keyLocation?: string },
  env: { keys?: string; key?: string; keyLocation?: string },
): { key: string; keyLocation: string; source: "key argument" | "INDEXNOW_KEYS" | "INDEXNOW_KEY" } | null {
  const entry = parseIndexNowKeys(env.keys)[bareHost(host)];
  const source = args.key ? "key argument" : entry ? "INDEXNOW_KEYS" : env.key ? "INDEXNOW_KEY" : null;
  if (!source) return null;
  const key = args.key || entry?.key || env.key!;
  const onHost = (u: string) => { try { return bareHost(new URL(u).host) === bareHost(host); } catch { return false; } };
  const keyLocation = args.keyLocation
    ?? (entry?.key === key ? entry.keyLocation : undefined)
    ?? (env.key === key && env.keyLocation && onHost(env.keyLocation) ? env.keyLocation : undefined)
    ?? `https://${host}/${key}.txt`;
  return { key, keyLocation, source };
}

export function registerGeoTools(server: McpServer) {
  server.registerTool(
    "ai_crawler_access",
    {
      title: "AI crawler access check",
      description:
        "Check whether AI and search crawlers (GPTBot, OAI-SearchBot, ChatGPT-User, ClaudeBot, Claude-SearchBot, PerplexityBot, Google-Extended, Google-Agent, Googlebot, Bingbot, Applebot, Amazonbot, Meta, CCBot, Bytespider...) can reach a page: robots.txt rules for the site root and for the URL, plus a live request with each bot's User-Agent to detect UA-based blocks (e.g. Cloudflare 'block AI bots', WAF rules). Being blocked from OAI-SearchBot, PerplexityBot or Claude-SearchBot means the site cannot be cited by those assistants.",
      inputSchema: {
        url: z.string().url().describe("A representative page, e.g. the homepage or an important article."),
        liveFetch: z.boolean().default(true).describe("Also request the page with each bot UA (one request per bot)."),
      },
    },
    tool(async (a, extra) => {
      const stop = heartbeat(extra, "probing crawler access");
      try {
      const origin = new URL(a.url).origin;
      const robotsRes = await fetchWithTimeout(`${origin}/robots.txt`);
      const robotsText = robotsRes.ok ? await robotsRes.text() : "";
      const parsed = parseRobots(robotsText);
      const rows = await mapLimit(BOTS, 4, async (bot) => {
        // Fetchers that ignore robots.txt are reported as null there: a Disallow does not stop them, so it must not read as "blocked".
        const root = bot.ignoresRobots ? null : robotsAllows(parsed, `${origin}/`, bot.robotsToken);
        const page = bot.ignoresRobots ? null : robotsAllows(parsed, a.url, bot.robotsToken);
        let live: { status: number; server?: string | null; blocked: boolean } | null = null;
        if (a.liveFetch && bot.ua) {
          try {
            const r = await fetchWithTimeout(a.url, { headers: { "User-Agent": bot.ua }, redirect: "manual" }, 15_000);
            live = { status: r.status, server: r.headers.get("server"), blocked: r.status === 403 || r.status === 401 || r.status === 429 || r.status === 503 };
          } catch (e) { live = { status: 0, blocked: true, server: (e as Error).message }; }
        }
        return { bot: bot.name, owner: bot.owner, purpose: bot.purpose, robotsAllowsRoot: root?.allowed ?? null, robotsAllowsPage: page?.allowed ?? null, robotsRule: page?.matchedRule?.path ?? null, robotsGroup: page?.group ?? null, ignoresRobots: bot.ignoresRobots || undefined, live };
      });
      const blockedBy = { robots: rows.filter((r) => r.robotsAllowsPage === false).map((r) => r.bot), live: rows.filter((r) => r.live?.blocked).map((r) => r.bot) };
      const citationBots = ["OAI-SearchBot", "ChatGPT-User", "Claude-SearchBot", "Claude-User", "PerplexityBot", "Perplexity-User", "Googlebot", "Bingbot"];
      const citationBlocked = citationBots.filter((b) => blockedBy.robots.includes(b) || blockedBy.live.includes(b));
      const agentBlocked = blockedBy.live.includes("Google-Agent");
      // The live probe sends the bot's user agent from this server's IP. Hosts that verify crawler IPs (Googlebot and Bingbot publish
      // theirs) refuse exactly that while letting the real crawler in, so a refusal here is not proof the real bot is blocked.
      const ipVerified = blockedBy.live.filter((b) => b === "Googlebot" || b === "Bingbot");
      const liveNote = ipVerified.length ? `${ipVerified.join(" and ")} refused a request that carried only their user agent: many hosts and firewalls do this to fake crawlers while admitting the real ones by IP. Confirm with gsc_inspect_url (crawl allowed, last crawl) or the host's bot settings before treating it as a block.` : undefined;
      return { url: a.url, robotsTxtFound: robotsRes.ok, robotsGroups: parsed.groups.map((g) => g.agents.join(",")), results: rows, blockedBy, citationBlocked, liveNote, verdict: (citationBlocked.length ? `Blocked for citation-relevant bots: ${citationBlocked.join(", ")}` : "All citation-relevant bots can access the page") + (agentBlocked ? ". Google-Agent (AI agents browsing or booking for a user) is refused by the server or firewall; robots.txt cannot allow it, only the firewall rule can." : "") };
      } finally { stop(); }
    }),
  );

  server.registerTool(
    "llms_txt_check",
    {
      title: "llms.txt check",
      description: "Check /llms.txt and /llms-full.txt: existence, size, structure (H1 title, blockquote summary, H2 sections with markdown links), robots access, and whether the linked URLs respond 200.",
      inputSchema: { siteUrl: z.string().url().describe("Site root, e.g. https://example.com/"), checkLinks: z.number().int().min(0).max(200).default(50) },
    },
    tool(async (a) => {
      const origin = new URL(a.siteUrl).origin;
      const check = async (path: string) => {
        const res = await fetchWithTimeout(`${origin}${path}`, { redirect: "follow" });
        if (!res.ok) return { path, exists: false, status: res.status };
        const text = await res.text();
        const looksHtml = /^\s*<!doctype html|<html/i.test(text);
        const lines = text.split(/\r?\n/);
        const h1 = lines.find((l) => /^#\s+/.test(l))?.replace(/^#\s+/, "") ?? null;
        const blockquote = lines.find((l) => /^>\s*/.test(l))?.replace(/^>\s*/, "") ?? null;
        const sections = lines.filter((l) => /^##\s+/.test(l)).map((l) => l.replace(/^##\s+/, ""));
        const links = [...text.matchAll(/\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g)].map((m) => ({ title: m[1], url: m[2] }));
        const problems: string[] = [];
        if (looksHtml) problems.push("Returned HTML instead of plain markdown (probably a soft 404 / SPA fallback)");
        if (!h1) problems.push("Missing H1 title line ('# Site name')");
        if (!blockquote) problems.push("Missing blockquote summary ('> one-paragraph description')");
        if (!links.length && !looksHtml) problems.push("No markdown links found");
        if (!/text\/(plain|markdown)/.test(res.headers.get("content-type") ?? "")) problems.push(`Content-Type is ${res.headers.get("content-type")} (should be text/plain or text/markdown)`);
        return { path, exists: true, status: res.status, bytes: Buffer.byteLength(text), contentType: res.headers.get("content-type"), h1, summary: blockquote, sections, linkCount: links.length, links, problems };
      };
      const [llms, full] = await Promise.all([check("/llms.txt"), check("/llms-full.txt")]);
      let linkChecks: { url: string; status: number }[] = [];
      if (llms.exists && a.checkLinks && llms.links) {
        linkChecks = await mapLimit(llms.links.slice(0, a.checkLinks), 5, async (l) => { try { const r = await fetchWithTimeout(l.url, { method: "HEAD" }, 15_000); return { url: l.url, status: r.status }; } catch { return { url: l.url, status: 0 }; } });
      }
      const robotsRes = await fetchWithTimeout(`${origin}/robots.txt`);
      const robots = robotsRes.ok ? parseRobots(await robotsRes.text()) : { groups: [], sitemaps: [] };
      const strip = (o: typeof llms) => o.exists ? { ...o, links: undefined } : o;
      return {
        site: origin,
        llmsTxt: strip(llms),
        llmsFullTxt: strip(full),
        brokenLinks: linkChecks.filter((l) => l.status !== 200),
        checkedLinks: linkChecks.length,
        robotsAllowsLlmsTxt: robotsAllows(robots, `${origin}/llms.txt`, "gptbot").allowed,
        recommendation: !llms.exists ? "No llms.txt. Use llms_txt_generate to draft one from the sitemap." : llms.problems?.length ? "Fix the listed problems." : "llms.txt looks well-formed.",
      };
    }),
  );

  server.registerTool(
    "llms_txt_generate",
    {
      title: "Draft an llms.txt from the sitemap",
      description: "Crawl the sitemap (up to maxPages), read each page's title and meta description, and produce a draft llms.txt in the standard format (H1, blockquote summary, H2 sections grouped by first path segment, '- [title](url): description' lines). Review and edit the draft before publishing it at /llms.txt.",
      inputSchema: {
        siteUrl: z.string().url(),
        siteName: z.string().optional().describe("Override the H1; defaults to the homepage <title>."),
        summary: z.string().optional().describe("Blockquote summary; defaults to the homepage meta description."),
        maxPages: z.number().int().min(1).max(300).default(80),
        excludePatterns: z.array(z.string()).default(["/tag/", "/category/", "/author/", "/page/", "/wp-", "/feed", "?"]).describe("Skip URLs containing any of these substrings."),
      },
    },
    tool(async (a, extra) => {
      const stop = heartbeat(extra, "reading pages for llms.txt");
      try {
      const origin = new URL(a.siteUrl).origin;
      let sitemapUrl = `${origin}/sitemap.xml`;
      try { const r = await fetchWithTimeout(`${origin}/robots.txt`); if (r.ok) sitemapUrl = parseRobots(await r.text()).sitemaps[0] ?? sitemapUrl; } catch { /* ignore */ }
      const { urls } = await collectSitemapUrls(sitemapUrl, { maxUrls: 5000 });
      const filtered = urls.map((u) => u.loc).filter((u) => !a.excludePatterns.some((p) => u.includes(p))).slice(0, a.maxPages);
      const home = await loadPage(`${origin}/`);
      const siteName = a.siteName || home.$("title").first().text().trim() || origin; // `??` kept an empty <title> as the site name
      const summary = a.summary ?? home.$('meta[name="description"]').attr("content")?.trim() ?? "";
      const pages = await mapLimit(filtered, 5, async (url) => {
        try {
          const { $ } = await loadPage(url);
          const title = ($("h1").first().text().trim() || $("title").first().text().trim()).replace(/\s+/g, " ");
          const desc = ($('meta[name="description"]').attr("content") ?? "").trim().replace(/\s+/g, " ");
          return { url, title, desc };
        } catch { return null; }
      });
      const groups = new Map<string, { url: string; title: string; desc: string }[]>();
      for (const p of pages) {
        if (!p || !p.title) continue;
        const seg = new URL(p.url).pathname.split("/").filter(Boolean)[0] ?? "";
        const key = seg ? seg.replace(/[-_]/g, " ") : "Main pages";
        groups.set(key, [...(groups.get(key) ?? []), p]);
      }
      const lines = [`# ${siteName}`, "", summary ? `> ${summary}` : "> (add a one-paragraph description of the site here)", ""];
      for (const [name, list] of [...groups.entries()].sort((x, y) => y[1].length - x[1].length)) {
        lines.push(`## ${name.charAt(0).toUpperCase() + name.slice(1)}`, "");
        for (const p of list) lines.push(`- [${p.title}](${p.url})${p.desc ? `: ${p.desc}` : ""}`);
        lines.push("");
      }
      return { site: origin, pagesIncluded: pages.filter(Boolean).length, sections: groups.size, llmsTxt: lines.join("\n") };
      } finally { stop(); }
    }),
  );

  server.registerTool(
    "structured_data_audit",
    {
      title: "Structured data (JSON-LD) audit",
      description:
        "Extract JSON-LD from one or more pages, validate required/recommended properties per schema type (Organization, LocalBusiness, TravelAgency, TouristTrip, Product/Offer, Event, Article/BlogPosting, FAQPage, BreadcrumbList, WebSite, Person, Review...), flag invalid JSON and bad dates, and check entity consistency across pages (organization name, telephone, address, sameAs must match everywhere). Also checks what makes an entity resolvable rather than merely declared: whether each sameAs profile still exists, whether the schema's phone appears in the visible text of the pages that claim it, and whether one Organization node carries an @id that publisher/author reference instead of being retyped on every page. Pass explicit urls or a sitemap to sample.",
      inputSchema: {
        urls: z.array(z.string().url()).max(40).optional(),
        sitemapUrl: z.string().url().optional().describe("Sample pages from this sitemap instead of explicit urls."),
        sampleSize: z.number().int().min(1).max(40).default(15),
        checkSameAs: z.boolean().default(true).describe("Fetch each sameAs profile to see whether it still exists. A profile that refuses bots is reported as blocked, never as broken."),
      },
    },
    tool(async (a, extra) => {
      const stop = heartbeat(extra, "fetching pages for structured data audit");
      try {
      let urls = a.urls ?? [];
      if (!urls.length && a.sitemapUrl) {
        const all = (await collectSitemapUrls(a.sitemapUrl, { maxUrls: 5000 })).urls.map((u) => u.loc);
        const step = Math.max(1, Math.floor(all.length / a.sampleSize));
        urls = all.filter((_, i) => i % step === 0).slice(0, a.sampleSize);
      }
      if (!urls.length) throw new Error("Provide urls[] or sitemapUrl.");
      const entities: { page: string; type: string; name?: unknown; telephone?: unknown; address?: unknown; sameAs?: unknown; url?: unknown; phoneVisible?: boolean | null }[] = [];
      const sameAsOf = (v: unknown) => (Array.isArray(v) ? v : v ? [v] : []).filter((u): u is string => typeof u === "string");
      const otherSameAs: string[] = []; // on Person, product and other nodes: used when no page declares an organization
      const pages = await mapLimit(urls, 4, async (url) => {
        try {
          const { $ } = await loadPage(url);
          const { blocks, invalid } = extractJsonLd($);
          const nodes = flattenNodes(blocks);
          const audits = nodes.map(auditNode);
          const visibleDigits = $("body").text().replace(/\D/g, "");
          const wiring = idWiring(nodes);
          for (const n of nodes) {
            const t = typesOf(n).find((x) => ["Organization", "LocalBusiness", "TravelAgency", "TourOperator", "Corporation"].includes(x));
            if (t) entities.push({ page: url, type: t, name: n.name, telephone: n.telephone, address: n.address, sameAs: n.sameAs, url: n.url, phoneVisible: n.telephone == null ? null : (() => { const k = phoneKey(n.telephone); return k ? visibleDigits.includes(k) : null; })() });
            else otherSameAs.push(...sameAsOf(n.sameAs));
          }
          const microdata = $("[itemscope]").length;
          return { url, jsonLdBlocks: blocks.length, entityId: wiring.organizationId, publisherByReference: wiring.referencedById, publisherRetyped: wiring.inlineRepeats, invalidJsonLd: invalid, microdataItems: microdata, types: [...new Set(nodes.flatMap(typesOf))], issues: audits.filter((x) => x.missingRequired.length || x.problems.length).map((x) => ({ types: x.types, missingRequired: x.missingRequired, problems: x.problems })), recommendations: audits.filter((x) => x.missingRecommended.length).map((x) => ({ types: x.types, missingRecommended: x.missingRecommended })), unknownTypes: audits.filter((x) => !x.known).flatMap((x) => x.types) };
        } catch (e) { return { url, error: (e as Error).message }; }
      });
      const variants = (k: "name" | "telephone" | "address" | "sameAs" | "url") => { const m = new Map<string, string[]>(); for (const e of entities) { if (e[k] == null) continue; const v = JSON.stringify(e[k]); m.set(v, [...(m.get(v) ?? []), e.page]); } return [...m.entries()].map(([value, pagesFound]) => ({ value: JSON.parse(value), pages: pagesFound.length })); };
      const consistency = { organizationsFound: entities.length, name: variants("name"), telephone: variants("telephone"), address: variants("address"), sameAs: variants("sameAs"), url: variants("url") };
      const inconsistent = (["name", "telephone", "address", "sameAs", "url"] as const).filter((k) => consistency[k].length > 1);
      const sameAsUrls = [...new Set(entities.length ? entities.flatMap((e) => sameAsOf(e.sameAs)) : otherSameAs)].slice(0, 20);
      const sameAsChecked = a.checkSameAs && sameAsUrls.length
        ? await mapLimit(sameAsUrls, 4, async (url) => {
            try {
              const res = await fetchWithTimeout(url, { redirect: "follow" }, 12_000);
              return { url, status: res.status, state: classifyLink(res.status) };
            } catch (e) { return { url, status: null, state: classifyLink(null), error: (e as Error).message }; }
          })
        : undefined;
      const phoneClaims = entities.filter((e) => e.phoneVisible === false).map((e) => e.page);
      const wiringTotals = pages.reduce((acc, p) => {
        const q = p as { entityId?: string | null; publisherByReference?: number; publisherRetyped?: number };
        if (q.entityId) acc.pagesWithEntityId++;
        acc.publisherByReference += q.publisherByReference ?? 0;
        acc.publisherRetyped += q.publisherRetyped ?? 0;
        return acc;
      }, { pagesWithEntityId: 0, publisherByReference: 0, publisherRetyped: 0 });
      const typeCounts: Record<string, number> = {};
      for (const p of pages) for (const t of (p as { types?: string[] }).types ?? []) typeCounts[t] = (typeCounts[t] ?? 0) + 1;
      const entityNotes = entityGraphNotes({ organizations: entities.length, pages: pages.length, sameAs: sameAsUrls.length, deadSameAs: Boolean(sameAsChecked?.some((x) => x.state === "missing")), phoneClaims: phoneClaims.length, pagesWithEntityId: wiringTotals.pagesWithEntityId, byReference: wiringTotals.publisherByReference, retyped: wiringTotals.publisherRetyped });
      return { pagesAudited: pages.length, typeCounts, entityGraph: { ...wiringTotals, sameAsProfiles: sameAsChecked, phoneNotVisibleOn: phoneClaims.length ? phoneClaims : undefined, notes: entityNotes.length ? entityNotes : undefined }, pagesWithoutSchema: pages.filter((p) => (p as { jsonLdBlocks?: number }).jsonLdBlocks === 0).map((p) => p.url), pagesWithIssues: pages.filter((p) => ((p as { issues?: unknown[] }).issues?.length ?? 0) > 0).length, entityConsistency: { ...consistency, inconsistentFields: inconsistent }, pages };
      } finally { stop(); }
    }),
  );

  server.registerTool(
    "geo_page_score",
    {
      title: "GEO readiness score of a page",
      description:
        "Score how easily AI answer engines (ChatGPT, Perplexity, Google AI Overviews) can extract and cite a page: direct answer in the first paragraph, question-style headings, FAQ section and FAQPage schema, lists/tables, quotable statistics, summary section, author and dates (E-E-A-T), outbound citations, structured data. Returns a 0-100 score, the signals found and concrete fixes.",
      inputSchema: { url: z.string().url(), fresh: z.boolean().default(false).describe("Bypass CDN and page caches (right after publishing a change).") },
    },
    tool(async (a) => {
      const { res, html, $ } = await loadPage(a.url, a.fresh);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const p = analyzePage(a.url, $, html);
      const checks: { signal: string; points: number; max: number; detail: string; fix?: string }[] = [];
      const add = (signal: string, ok: number, max: number, detail: string, fix?: string) => checks.push({ signal, points: ok, max, detail, fix: ok < max ? fix : undefined });
      add("Direct answer in first paragraph", p.firstParagraph.length >= 80 && p.firstParagraph.length <= 600 && p.h1Overlap >= 0.4 ? 15 : p.firstParagraph ? 6 : 0, 15, `first paragraph ${p.firstParagraph.length} chars, overlap with H1 keywords ${Math.round(p.h1Overlap * 100)}%`, "Open with a 2-3 sentence answer that restates the H1 topic and gives the conclusion before the details.");
      add("Question-style headings", Math.min(10, p.questionHeadings.length * 4), 10, `${p.questionHeadings.length} of ${p.headings.length} H2/H3 phrased as questions`, "Rephrase key H2s as the questions people ask (How much..., Is it worth..., Cuánto cuesta...).");
      add("FAQ section", (p.faqHeading ? 5 : 0) + (p.faqSchema ? 7 : 0), 12, `FAQ heading: ${p.faqHeading}, FAQPage schema: ${p.faqSchema}`, "Add a FAQ section with 4-6 real questions and mark it up with FAQPage JSON-LD.");
      add("Lists and tables", Math.min(10, p.lists * 3 + p.tables * 4), 10, `${p.lists} lists, ${p.tables} tables`, "Turn comparisons, steps and prices into lists or tables; AI engines lift these verbatim.");
      add("Quotable facts and numbers", Math.min(10, p.statSentences * 2), 10, `${p.statSentences} sentences with concrete numbers/units`, "Add specific figures (prices, durations, distances, dates, counts) in full sentences.");
      add("Summary / key takeaways", p.summarySection ? 6 : 0, 6, `summary section: ${p.summarySection}`, "Add a short 'Key takeaways' or 'In short' block near the top or bottom.");
      add("Author attribution", (p.authorSchema ? 5 : 0) + (p.authorMeta ? 3 : 0), 8, `schema author: ${p.authorSchema}, visible byline/meta: ${p.authorMeta}`, "Show a named author with a short bio and add author to Article schema.");
      add("Publish and update dates", (p.datePublished ? 4 : 0) + (p.dateModified ? 3 : 0) + (p.lastUpdatedVisible ? 1 : 0), 8, `published: ${p.datePublished ?? "none"}, modified: ${p.dateModified ?? "none"}, visible 'updated' text: ${p.lastUpdatedVisible}`, "Expose datePublished/dateModified in schema and show 'Last updated' on the page.");
      add("Outbound citations", Math.min(6, p.externalDofollow * 2), 6, `${p.externalDofollow} dofollow external links to ${p.externalDomains.length} domains`, "Cite 2-3 authoritative sources (official tourism sites, museums, statistics) with normal links.");
      add("Structured data present", p.schemaTypes.length ? (p.schemaTypes.some((t) => /Article|BlogPosting|FAQPage|TouristTrip|Product|Event|LocalBusiness/.test(t)) ? 8 : 4) : 0, 8, `types: ${p.schemaTypes.join(", ") || "none"}`, "Add Article/BlogPosting (or the matching type) JSON-LD with headline, author, dates, image.");
      add("Depth and readability", (p.wordCount >= 600 ? 4 : p.wordCount >= 300 ? 2 : 0) + (p.avgParagraphWords > 0 && p.avgParagraphWords <= 90 ? 3 : 1), 7, `${p.wordCount} words, ${p.paragraphs} paragraphs, avg ${p.avgParagraphWords} words/paragraph`, "Aim for 600+ words with short paragraphs (under 90 words).");
      const score = checks.reduce((s, c) => s + c.points, 0);
      // Not scored: a risk that can get the page demoted, so it leads the fixes instead of costing points.
      const hiddenForAi = hiddenAiText($);
      const riskFixes = hiddenForAi.length ? [`Remove the hidden text addressed to AI systems ("${hiddenForAi[0].slice(0, 80)}..."): Google treats it as hidden-text spam, including for AI Overviews and AI Mode (policy clarified 2026-05-15).`] : [];
      return { url: a.url, score, grade: score >= 80 ? "A" : score >= 65 ? "B" : score >= 50 ? "C" : "D", h1: p.h1, risks: hiddenForAi.length ? { hiddenTextForAi: hiddenForAi } : undefined, checks, fixes: [...riskFixes, ...checks.filter((c) => c.fix).sort((x, y) => (y.max - y.points) - (x.max - x.points)).map((c) => c.fix)], firstParagraph: p.firstParagraph.slice(0, 400), questionHeadings: p.questionHeadings, schemaTypes: p.schemaTypes, cache: cacheInfo(res.headers, a.fresh) };
    }),
  );

  server.registerTool(
    "eeat_audit",
    {
      title: "E-E-A-T site audit",
      description:
        "Site-level trust signals that search and AI engines weigh: About and Contact pages, privacy/terms, visible address and phone, Organization/LocalBusiness schema on the homepage, review/rating schema, social profiles (sameAs), author pages, HTTPS, plus a sample of articles checked for bylines and dates. Returns a pass/fail checklist with what to add.",
      inputSchema: { siteUrl: z.string().url(), sampleArticles: z.number().int().min(0).max(20).default(5) },
    },
    tool(async (a, extra) => {
      const stop = heartbeat(extra, "running E-E-A-T checks");
      try {
      const origin = new URL(a.siteUrl).origin;
      const home = await loadPage(`${origin}/`);
      const $ = home.$;
      const nodes = flattenNodes(extractJsonLd($).blocks);
      const links = $("a[href]").toArray().map((el) => ({ href: $(el).attr("href")!, text: $(el).text().replace(/\s+/g, " ").trim().toLowerCase() }));
      const findLink = (re: RegExp) => links.find((l) => re.test(l.href.toLowerCase()) || re.test(l.text));
      const resolve = (href?: string) => { try { return href ? new URL(href, origin).toString() : null; } catch { return null; } };
      const about = resolve(findLink(/about|sobre|nosotros|quienes|qui[eé]nes somos|chi siamo|über uns/)?.href);
      const contact = resolve(findLink(/contact|contacto|kontakt/)?.href);
      const privacy = resolve(findLink(/privacy|privacidad|datenschutz|legal|aviso/)?.href);
      const terms = resolve(findLink(/terms|condiciones|términos|agb/)?.href);
      const status = async (u: string | null) => { if (!u) return null; try { return (await fetchWithTimeout(u, { method: "HEAD" }, 15_000)).status; } catch { return 0; } };
      const [aboutStatus, contactStatus, privacyStatus, termsStatus] = await Promise.all([status(about), status(contact), status(privacy), status(terms)]);
      const bodyText = $("body").text().replace(/\s+/g, " ");
      const phone = /(\+\d{1,3}[\s.-]?)?(\(?\d{2,4}\)?[\s.-]?){2,4}\d{2,4}/.exec(bodyText)?.[0] ?? null;
      const email = /[\w.+-]+@[\w-]+\.[\w.]+/.exec(bodyText)?.[0] ?? null;
      const addressText = /\b\d{5}\b/.test(bodyText) || /(calle|c\/|avenida|plaza|street|st\.|road|rd\.|strasse|rue)\b/i.test(bodyText);
      const org = nodes.find((n) => typesOf(n).some((t) => /Organization|LocalBusiness|TravelAgency|TourOperator/.test(t)));
      const sameAs = org?.sameAs ? (Array.isArray(org.sameAs) ? org.sameAs : [org.sameAs]) : [];
      const socialLinks = links.filter((l) => /facebook|instagram|tiktok|youtube|linkedin|x\.com|twitter|tripadvisor|google\.com\/maps|pinterest/.test(l.href)).map((l) => l.href);
      const reviewsSchema = nodes.some((n) => typesOf(n).some((t) => /AggregateRating|Review/.test(t)) || n.aggregateRating);
      let sitemapUrls: string[] = [];
      try { const r = await fetchWithTimeout(`${origin}/robots.txt`); const sm = r.ok ? parseRobots(await r.text()).sitemaps[0] : undefined; sitemapUrls = (await collectSitemapUrls(sm ?? `${origin}/sitemap.xml`, { maxUrls: 3000 })).urls.map((u) => u.loc); } catch { /* ignore */ }
      const authorPages = sitemapUrls.filter((u) => /\/author\/|\/autor\/|\/team\/|\/equipo\//.test(u));
      const articleCandidates = sitemapUrls.filter((u) => /\/blog\/|\/news\/|\/noticias\/|\/\d{4}\/|\/guide|\/guia/.test(u) || (new URL(u).pathname.split("/").filter(Boolean).length === 1 && !/^\/(about|contact|es|en|de|fr|it)\/?$/.test(new URL(u).pathname))).slice(0, a.sampleArticles);
      const articles = await mapLimit(articleCandidates, 4, async (url) => { try { const p = await loadPage(url); const an = analyzePage(url, p.$, p.html); return { url, author: an.authorSchema || an.authorMeta, datePublished: Boolean(an.datePublished), dateModified: Boolean(an.dateModified), schema: an.schemaTypes }; } catch { return { url, error: true }; } });
      const checklist = [
        { item: "HTTPS", pass: origin.startsWith("https://"), detail: origin },
        { item: "About page linked and reachable", pass: aboutStatus === 200, detail: about ? `${about} -> ${aboutStatus}` : "no about link found on homepage" },
        { item: "Contact page linked and reachable", pass: contactStatus === 200, detail: contact ? `${contact} -> ${contactStatus}` : "no contact link found" },
        { item: "Privacy policy", pass: privacyStatus === 200, detail: privacy ? `${privacy} -> ${privacyStatus}` : "no privacy link found" },
        { item: "Terms / legal notice", pass: termsStatus === 200, detail: terms ? `${terms} -> ${termsStatus}` : "no terms link found" },
        { item: "Visible phone number", pass: Boolean(phone), detail: phone ?? "none detected on homepage" },
        { item: "Visible email", pass: Boolean(email), detail: email ?? "none detected" },
        { item: "Visible postal address", pass: addressText, detail: addressText ? "address-like text found" : "no street/postal code text found" },
        { item: "Organization/LocalBusiness schema on homepage", pass: Boolean(org), detail: org ? `${typesOf(org).join(",")}: ${String(org.name ?? "")}` : "none" },
        { item: "Schema has address + telephone", pass: Boolean(org?.address && org?.telephone), detail: org ? `address: ${Boolean(org.address)}, telephone: ${Boolean(org.telephone)}` : "n/a" },
        { item: "sameAs social/profile links in schema", pass: sameAs.length >= 2, detail: `${sameAs.length} sameAs entries; ${socialLinks.length} social links on page` },
        { item: "Review / rating schema", pass: reviewsSchema, detail: reviewsSchema ? "found" : "none (add AggregateRating from real reviews if you display them)" },
        { item: "Author pages in sitemap", pass: authorPages.length > 0, detail: `${authorPages.length} author/team URLs` },
        { item: "Articles carry author + dates", pass: articles.length > 0 && articles.every((x) => "author" in x && x.author && x.datePublished), detail: `${articles.filter((x) => "author" in x && x.author).length}/${articles.length} sampled articles have an author, ${articles.filter((x) => "datePublished" in x && x.datePublished).length}/${articles.length} have datePublished` },
      ];
      return { site: origin, score: Math.round((checklist.filter((c) => c.pass).length / checklist.length) * 100), checklist, sampledArticles: articles, socialLinks: [...new Set(socialLinks)].slice(0, 15) };
      } finally { stop(); }
    }),
  );

  server.registerTool(
    "indexnow_submit",
    {
      title: "IndexNow: notify Bing/Yandex of changed URLs",
      description:
        "Submit up to 10000 changed URLs to IndexNow in one call; one submission is shared by every participant (Bing, Yandex, Seznam, Naver, Yep, Internet Archive and Amazonbot). Bing's index feeds ChatGPT search and Copilot. The key comes from INDEXNOW_KEYS (per host) or INDEXNOW_KEY, and its file must be published at https://<host>/<key>.txt (or the configured keyLocation); the tool verifies that file before submitting. dryRun does the same checks without submitting. Google does not support IndexNow.",
      inputSchema: {
        urls: z.array(z.string().url()).min(1).max(10000).describe("URLs on one single host, max 10000 per call (the protocol's limit)."),
        key: z.string().optional().describe("Overrides the configured key for this call."),
        keyLocation: z.string().url().optional().describe("Where that key's file is published, when not at https://<host>/<key>.txt."),
        dryRun: z.boolean().default(false).describe("Check the URLs and the key file and report what would be sent, without submitting."),
      },
    },
    tool(async (a) => {
      const host = new URL(a.urls[0]).host;
      if (a.urls.some((u) => new URL(u).host !== host)) throw new Error("All URLs must belong to the same host.");
      const resolved = resolveIndexNowKey(host, a, { keys: envValue("INDEXNOW_KEYS"), key: envValue("INDEXNOW_KEY"), keyLocation: envValue("INDEXNOW_KEY_LOCATION") });
      if (!resolved) throw new Error("IndexNow key is not configured. Generate one (32 hex chars, e.g. `openssl rand -hex 16`), publish it as https://<host>/<key>.txt containing the key, and set INDEXNOW_KEY (or add the host to INDEXNOW_KEYS).");
      const { key, keyLocation, source } = resolved;
      const kf = await fetchWithTimeout(keyLocation, {}, 15_000);
      const kfText = kf.ok ? (await kf.text()).trim() : "";
      if (!kf.ok || kfText !== key) {
        // The shared key failing on a host usually means that host publishes a key of its own.
        const hint = source === "INDEXNOW_KEY" ? ` If ${host} publishes a different key, pass key (and keyLocation) or add the host to INDEXNOW_KEYS.` : "";
        throw new Error(`Key file check failed: ${keyLocation} returned HTTP ${kf.status}${kf.ok ? " with non-matching content" : ""} (key from ${source}). Publish a text file containing exactly the key.${hint}`);
      }
      if (a.dryRun) return { dryRun: true, host, wouldSubmit: a.urls.length, keySource: source, keyLocation, keyFile: "published and matches", sample: a.urls.slice(0, 5) };
      const res = await fetchWithTimeout("https://api.indexnow.org/indexnow", { method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify({ host, key, keyLocation, urlList: a.urls }) }, 30_000);
      const meaning: Record<number, string> = { 200: "OK, URLs submitted", 202: "Accepted, key validation pending", 400: "Bad request", 403: "Forbidden: key not valid for this host", 422: "URLs do not belong to the host or key mismatch", 429: "Too many requests" };
      return { host, submitted: a.urls.length, status: res.status, meaning: meaning[res.status] ?? "unexpected status", keySource: source, keyLocation };
    }),
  );

  server.registerTool(
    "ai_citation_check",
    {
      title: "Check AI answer citations (Perplexity)",
      description:
        "Ask Perplexity's Agent API a question a customer might ask and report which sources it cites, whether your domain is among them, and the answer text. Useful to see if the site is being cited by AI search for target queries. Requires PERPLEXITY_API_KEY (paid, cents per call). ChatGPT and Google AI Overviews have no such API.",
      inputSchema: {
        question: z.string().describe("A natural question, e.g. 'What is the best guided walking tour in Seville?'"),
        domain: z.string().describe("Your domain to look for in the citations, e.g. 'example.com'."),
        effort: z.enum(["fast", "low", "medium"]).default("fast").describe("Search effort: fast is the cheapest and closest to a plain AI answer; medium researches over several steps."),
        country: z.string().optional().describe("Optional 2-letter country code for localized search, e.g. 'ES', 'US'."),
      },
    },
    tool(async (a) => {
      const key = envValue("PERPLEXITY_API_KEY");
      if (!key) throw new Error("PERPLEXITY_API_KEY is not set. Create a key at https://www.perplexity.ai/settings/api and add it to the MCP env.");
      const webSearch: Record<string, unknown> = { type: "web_search", search_context_size: "medium" };
      if (a.country) webSearch.user_location = { country: a.country };
      const body = { preset: a.effort, input: a.question, tools: [webSearch], instructions: "Answer as a search engine would: ground every claim in the web sources you find and cite them." };
      const res = await fetchWithTimeout("https://api.perplexity.ai/v1/agent", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }, 120_000);
      const data = (await res.json()) as PerplexityAgentResponse;
      if (!res.ok) throw new Error(`Perplexity API: ${data.error?.message ?? `HTTP ${res.status}`}`);
      const { answer, citations } = parseAgentOutput(data);
      const dom = a.domain.replace(/^www\./, "").toLowerCase();
      const cited = citations.filter((c) => { try { return new URL(c).hostname.replace(/^www\./, "").toLowerCase().endsWith(dom); } catch { return false; } });
      return { question: a.question, effort: a.effort, cited: cited.length > 0, yourCitations: cited, citationRank: cited.length ? citations.indexOf(cited[0]) + 1 : null, allCitations: citations, competitorDomains: [...new Set(citations.map((c) => { try { return new URL(c).hostname.replace(/^www\./, ""); } catch { return c; } }))].filter((d) => !d.endsWith(dom)), answer: answer.slice(0, 3000), mentionsDomainInText: answer.toLowerCase().includes(dom) };
    }),
  );
  server.registerTool(
    "ai_search_sources",
    {
      title: "Ranked sources AI search returns (Perplexity Search API)",
      description:
        "Ask Perplexity's Search API which pages it retrieves as sources for up to 10 questions in one call, and whether your domain is among them. Unlike ai_citation_check it only returns ranked results (title, URL, snippet, date) with no answer generation, so it is cheaper and repeatable: track share of sources over time and see which competitors AI search keeps pulling from. Requires PERPLEXITY_API_KEY (paid; https://www.perplexity.ai/settings/api).",
      inputSchema: {
        queries: z.array(z.string().min(3)).min(1).max(10).describe("Questions a customer would type, e.g. ['best guided tour of the Alcazar', 'mejores tours en Sevilla']."),
        domain: z.string().optional().describe("Your domain to locate in the rankings, e.g. 'example.com'."),
        maxResults: z.number().int().min(1).max(20).default(10).describe("Results per query."),
        country: z.string().optional().describe("2-letter country code for localized results, e.g. 'ES', 'US'."),
        searchDomains: z.array(z.string()).max(20).optional().describe("Restrict to these domains, or exclude one by prefixing '-', e.g. ['-pinterest.com']. Max 20."),
        recency: z.enum(["hour", "day", "week", "month", "year"]).optional().describe("Only pages published within this window."),
        language: z.string().optional().describe("Restrict results to this language code, e.g. 'es'."),
        contextSize: z.enum(["low", "medium", "high"]).default("low").describe("How much page text Perplexity retrieves per result; 'low' is enough for a source list and costs least."),
      },
    },
    tool(async (a, extra) => {
      const stop = heartbeat(extra, "querying Perplexity search");
      try {
        const key = envValue("PERPLEXITY_API_KEY");
        if (!key) throw new Error("PERPLEXITY_API_KEY is not set. Create a key at https://www.perplexity.ai/settings/api and add it to the MCP env.");
        const body: Record<string, unknown> = { query: a.queries.length === 1 ? a.queries[0] : a.queries, max_results: a.maxResults, search_context_size: a.contextSize };
        if (a.country) body.country = a.country;
        if (a.searchDomains?.length) body.search_domain_filter = a.searchDomains;
        if (a.recency) body.search_recency_filter = a.recency;
        if (a.language) body.search_language_filter = a.language;
        const res = await fetchWithTimeout("https://api.perplexity.ai/search", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }, 60_000);
        const data = (await res.json()) as PerplexitySearchResponse;
        if (!res.ok) throw new Error(`Perplexity Search API: ${data.error?.message ?? (data.detail ? JSON.stringify(data.detail).slice(0, 300) : `HTTP ${res.status}`)}`);
        const sources = parseSearchResults(data, a.queries);
        const { domains, yours, bestRank, missedQueries } = rankSources(sources, a.domain);
        return { queries: a.queries, results: sources.length, cited: a.domain ? yours.length > 0 : undefined, bestRank, yourResults: yours, missedQueries: a.domain ? missedQueries : undefined, topDomains: domains.slice(0, 20), sources };
      } finally { stop(); }
    }),
  );

  server.registerTool(
    "schema_validate",
    {
      title: "Validate JSON-LD",
      description: "Validate one or more JSON-LD objects before publishing: required/recommended properties per type (same rules as structured_data_audit), FAQ/Breadcrumb structure, ISO dates, @context presence. Returns the normalized, compact JSON ready to inject.",
      inputSchema: { jsonld: z.union([z.string(), z.record(z.string(), z.unknown()), z.array(z.record(z.string(), z.unknown()))]).describe("JSON-LD as an object, array of objects, or JSON string.") },
    },
    tool(async (a) => {
      const parsed = typeof a.jsonld === "string" ? JSON.parse(a.jsonld) : a.jsonld;
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const problems: string[] = [];
      for (const [i, obj] of list.entries()) { if (!obj["@context"]) problems.push(`object ${i + 1}: missing @context (use "https://schema.org")`); if (!obj["@type"]) problems.push(`object ${i + 1}: missing @type`); }
      const nodes = flattenNodes(list);
      const audits = nodes.map(auditNode);
      return { objects: list.length, nodes: nodes.length, valid: problems.length === 0 && audits.every((x) => !x.missingRequired.length && !x.problems.length), problems, nodeAudits: audits.filter((x) => x.missingRequired.length || x.problems.length || x.missingRecommended.length), compactJson: JSON.stringify(list.length === 1 ? list[0] : list) };
    }),
  );

  server.registerTool(
    "schema_generate",
    {
      title: "Draft JSON-LD from a page",
      description:
        "Generate draft JSON-LD from an existing page: 'faq' extracts question-style headings and the paragraph(s) that follow them into FAQPage; 'article' builds Article/BlogPosting from title, meta description, dates, author and og:image; 'breadcrumb' from the URL path; 'all' returns every applicable block. Review the text (answers are trimmed to ~600 chars) then publish with wp_set_schema or by editing the site code.",
      inputSchema: { url: z.string().url(), kind: z.enum(["faq", "article", "breadcrumb", "all"]).default("all"), organizationName: z.string().optional().describe("Publisher name for Article; defaults to og:site_name."), maxQuestions: z.number().int().min(1).max(30).default(10) },
    },
    tool(async (a) => {
      const { html, $ } = await loadPage(a.url);
      const meta = (sel: string) => $(sel).first().attr("content")?.trim();
      const out: Record<string, unknown>[] = [];
      const p = analyzePage(a.url, $, html);
      if (a.kind === "faq" || a.kind === "all") {
        const $main = $("main, article, [role=main]").first().length ? $("main, article, [role=main]").first() : $("body");
        const qa: { q: string; a: string }[] = [];
        findIn($, $main, "h2, h3, h4").each((_, el) => {
          const q = $(el).text().replace(/\s+/g, " ").trim();
          if (!isQuestion(q) || q.length < 8) return;
          let ans = "";
          let node = $(el).next();
          while (node.length && ans.length < 600 && !/^h[1-4]$/i.test(node.prop("tagName") ?? "")) { const t = node.text().replace(/\s+/g, " ").trim(); if (t) ans += (ans ? " " : "") + t; node = node.next(); }
          if (ans.length >= 30) qa.push({ q, a: ans.slice(0, 600) });
        });
        // BeTheme/other builders often place the answer in a sibling column; fall back to "Q?A" runs inside one block
        if (!qa.length) { const text = $main.text().replace(/\s+/g, " "); for (const m of text.matchAll(/([A-ZÁÉÍÓÚÑ¿][^.?!]{10,140}\?)\s*([^?]{40,600}?)(?=\s[A-ZÁÉÍÓÚÑ¿][^.?!]{10,140}\?|$)/g)) { if (qa.length >= a.maxQuestions) break; qa.push({ q: m[1].trim(), a: m[2].trim() }); } }
        if (qa.length) out.push({ "@context": "https://schema.org", "@type": "FAQPage", mainEntity: qa.slice(0, a.maxQuestions).map((x) => ({ "@type": "Question", name: x.q, acceptedAnswer: { "@type": "Answer", text: x.a } })) });
      }
      if (a.kind === "article" || a.kind === "all") {
        const headline = p.h1 || $("title").first().text().trim();
        const author = meta('meta[name="author"]') ?? $('[rel="author"]').first().text().trim() ?? undefined;
        const art: Record<string, unknown> = { "@context": "https://schema.org", "@type": "BlogPosting", headline, description: meta('meta[name="description"]') ?? undefined, image: meta('meta[property="og:image"]') ? [meta('meta[property="og:image"]')] : undefined, datePublished: p.datePublished ?? undefined, dateModified: p.dateModified ?? p.datePublished ?? undefined, author: author ? { "@type": "Person", name: author } : undefined, publisher: { "@type": "Organization", name: a.organizationName ?? meta('meta[property="og:site_name"]') ?? new URL(a.url).hostname }, mainEntityOfPage: { "@type": "WebPage", "@id": a.url }, inLanguage: $("html").attr("lang") ?? undefined };
        out.push(Object.fromEntries(Object.entries(art).filter(([, v]) => v !== undefined)));
      }
      if (a.kind === "breadcrumb" || a.kind === "all") {
        const u = new URL(a.url);
        const segs = u.pathname.split("/").filter(Boolean);
        const items = [{ "@type": "ListItem", position: 1, name: "Home", item: u.origin + "/" }, ...segs.map((seg, i) => ({ "@type": "ListItem", position: i + 2, name: i === segs.length - 1 ? (p.h1 || seg) : seg.replace(/[-_]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()), item: i === segs.length - 1 ? undefined : `${u.origin}/${segs.slice(0, i + 1).join("/")}/` }))];
        if (segs.length) out.push({ "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: items.map((it) => Object.fromEntries(Object.entries(it).filter(([, v]) => v !== undefined))) });
      }
      const audits = flattenNodes(out).map(auditNode).filter((x) => x.missingRequired.length || x.problems.length);
      return { url: a.url, existingTypes: p.schemaTypes, generated: out, warnings: audits, note: out.some((o) => o["@type"] === "FAQPage") ? "Only publish FAQPage markup for questions that are visibly answered on the page." : undefined };
    }),
  );


  server.registerTool(
    "geo_answer_coverage",
    {
      title: "Answer coverage: can an AI lift an answer off the page",
      description:
        "Per question, what to write. Reads the page body (not just its headings, which is all gsc_question_queries checks) and for each question users actually search, finds the passage meant to answer it and judges whether an AI could extract it: missing (nothing covers it), weak (the terms appear in prose but no heading is aimed at the question), buried (the answer starts more than 60 words into the passage), thin (nothing concrete to lift), ok (returns the extracted answer, so you can judge relevance yourself - the match is lexical, not semantic). Also flags when the question shape demands something the passage lacks - a figure for 'how much', steps for 'how to', a list for 'best/which'. Questions come from Search Console unless you pass your own with pages.",
      inputSchema: {
        siteUrl: z.string().optional().describe("Search Console property, e.g. 'sc-domain:example.com'. Only omit it when you pass both questions and pages."),
        questions: z.array(z.string()).max(50).optional().describe("Check these questions instead of pulling them from Search Console. Requires pages."),
        pages: z.array(z.string().url()).max(20).optional().describe("Pages to read. Default: the page Search Console shows for each question."),
        startDate: z.string().default("90daysAgo").describe("Start of the Search Console window."),
        endDate: z.string().default("3daysAgo").describe("End of the window; Search Console lags 2-3 days."),
        minImpressions: z.number().int().min(1).default(5).describe("Ignore questions below this many impressions."),
        maxQuestions: z.number().int().min(1).max(50).default(25).describe("How many questions to check, most impressions first."),
        maxPages: z.number().int().min(1).max(20).default(10).describe("How many distinct pages to fetch."),
        faqDraft: z.boolean().default(true).describe("Include a FAQPage JSON-LD draft built from the passages that pass. Publish it only for answers visible on the page."),
      },
    },
    tool(async (args, extra) => {
      const stop = heartbeat(extra, "reading pages");
      try {
        let asked: { query: string; page: string | null; impressions?: number; clicks?: number; position?: number | null }[];
        let period: { start: string; end: string } | undefined;
        if (args.questions?.length) {
          if (!args.pages?.length) throw new Error("pages is required when you pass questions yourself.");
          asked = args.questions.map((q) => ({ query: q, page: null }));
        } else {
          if (!args.siteUrl) throw new Error("Pass siteUrl, or pass questions together with pages.");
          period = { start: resolveDate(args.startDate), end: resolveDate(args.endDate) };
          const rows = await gscQuery({ siteUrl: args.siteUrl, startDate: args.startDate, endDate: args.endDate, dimensions: ["query", "page"], rowLimit: 5000 });
          asked = rows
            .filter((r) => r.impressions >= args.minImpressions && isQuestion(r.keys.query))
            .sort((a, b) => b.impressions - a.impressions)
            .map((r) => ({ query: r.keys.query, page: r.keys.page, impressions: r.impressions, clicks: r.clicks, position: r.position }));
        }
        if (!asked.length) return { siteUrl: args.siteUrl, period, questions: 0, note: "No question-style queries above minImpressions in this window." };

        // Fetch at most maxPages distinct pages, keeping the questions that land on them.
        const wanted = args.pages?.length ? args.pages.slice(0, args.maxPages) : [...new Set(asked.map((a) => a.page!))].slice(0, args.maxPages);
        const checked = asked.filter((a) => !a.page || wanted.includes(a.page)).slice(0, args.maxQuestions);
        const fetched = await mapLimit(wanted, 4, async (url) => {
          try {
            const { res, $ } = await loadPage(url);
            // A 404 or 500 page has passages too; judging the questions against it would report "missing" answers that are a broken URL.
            if (!res.ok) return { url, blocks: [] as AnswerBlock[], error: `HTTP ${res.status}` };
            return { url, blocks: splitBlocks($), error: undefined as string | undefined };
          } catch (e) { return { url, blocks: [] as AnswerBlock[], error: (e as Error).message }; }
        });
        const byUrl = new Map(fetched.map((f) => [f.url, f]));

        const results = checked.map((a) => {
          const sources = a.page ? [byUrl.get(a.page)] : fetched;
          let best: { url: string; block: AnswerBlock; check: AnswerCheck } | null = null;
          for (const src of sources) {
            if (!src || src.error) continue;
            const hit = bestBlockFor(a.query, src.blocks);
            if (hit && (!best || hit.check.score > best.check.score)) best = { url: src.url, ...hit };
          }
          const page = a.page ?? best?.url ?? null;
          const err = page ? byUrl.get(page)?.error : undefined;
          if (err) return { query: a.query, page, impressions: a.impressions, verdict: "error" as const, error: err };
          if (!best) {
            return { query: a.query, page, impressions: a.impressions, clicks: a.clicks, position: round(a.position ?? null, 1), verdict: "missing" as const, fix: `Add an H2 phrased like the question and answer it in the first 40-60 words${expectationsOf(a.query).length ? ` (include ${expectationsOf(a.query).join(" and ")})` : ""}.` };
          }
          const { block, check } = best;
          return {
            query: a.query, page: best.url, impressions: a.impressions, clicks: a.clicks, position: round(a.position ?? null, 1),
            verdict: check.verdict, score: check.score, headingMatch: check.headingMatch, heading: block.heading || null, blockWords: block.words,
            leadWords: check.verdict === "buried" ? check.leadWords : undefined,
            answer: check.answer || undefined,
            issues: check.issues.length ? check.issues : undefined,
            fix: check.verdict === "weak" ? "Nothing is headed for this question. Add an H2/H3 phrased like it, with the answer in the first 40-60 words."
              : check.verdict === "buried" ? "Move the answer into the first sentence under that heading; keep the background below it."
              : check.verdict === "thin" ? "Expand this passage into a self-contained 40-60 word answer; as it stands it carries no fact to lift."
              : check.issues.length ? check.issues.join("; ") : undefined,
          };
        });

        const counts = results.reduce((acc, r) => { acc[r.verdict] = (acc[r.verdict] ?? 0) + 1; return acc; }, {} as Record<string, number>);
        const answered = results.filter((r) => r.verdict === "ok" && r.answer);
        const faq = args.faqDraft && answered.length
          ? { "@context": "https://schema.org", "@type": "FAQPage", mainEntity: answered.slice(0, 10).map((r) => ({ "@type": "Question", name: r.query, acceptedAnswer: { "@type": "Answer", text: r.answer } })) }
          : undefined;
        return {
          siteUrl: args.siteUrl, period, pagesRead: fetched.filter((f) => !f.error).length, questionsChecked: results.length, counts,
          questions: results,
          faqDraft: faq,
          note: faq ? "Publish the FAQPage draft only for answers that stay visible on the page; validate it with schema_validate first." : undefined,
          suggestion: "Fix 'missing' and 'weak' first (no section exists for the question), then 'buried' (the answer is there but unreachable). Check each returned answer against its question before trusting the 'ok' - the match is by word overlap. Re-run after editing.",
        };
      } finally { stop(); }
    }),
  );

}
