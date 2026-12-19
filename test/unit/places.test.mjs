import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parsePlaceIds, resolvePlace, placesError, reviewTrend, parseReviewHistory, recordReviewPoint, localRank, rankSummary, placeCentre, normalizeRankQuery, rankSeriesKey, rankMove, rankTrend, parseRankHistory, recordRankPoints } from "../../dist/tools/analysis.js";
import { errorKind } from "../../dist/server.js";

// Google's own documentation example (the Google office in Sydney), not anybody's business here.
const ID = "ChIJN1t_tDeuEmsRUsoyG83frY4";
const OTHER = "ChIJrTLr-GyuEmsRBfy61i59si0";

test("parsePlaceIds normalises site names the way the other tools write them", () => {
  const m = parsePlaceIds(JSON.stringify({ "https://www.Example.com/tours/": ID, "sc-domain:example.org": OTHER, "empty.example": "", "bad.example": 5 }));
  assert.deepEqual([...m.entries()], [["example.com", ID], ["example.org", OTHER]]);
  assert.equal(parsePlaceIds(undefined).size, 0);
  assert.equal(parsePlaceIds("   ").size, 0);
});

test("parsePlaceIds rejects anything that is not a JSON object", () => {
  for (const raw of ["not json", "[]", '"x"', "null"]) assert.throws(() => parsePlaceIds(raw), /GOOGLE_PLACE_IDS is not valid/);
});

test("resolvePlace: own placeId wins, then the site's entry, then the only entry", () => {
  const raw = JSON.stringify({ "example.com": ID, "example.org": OTHER });
  assert.deepEqual(resolvePlace({ placeId: OTHER, site: "example.com" }, raw), { placeId: OTHER, source: "placeId argument" });
  assert.equal(resolvePlace({ site: "sc-domain:example.com" }, raw).placeId, ID);
  assert.equal(resolvePlace({ site: "https://www.example.org/" }, raw).placeId, OTHER);
  assert.equal(resolvePlace({}, raw), null, "two registered businesses: do not guess");
  const one = resolvePlace({}, JSON.stringify({ "example.com": ID }));
  assert.equal(one.placeId, ID);
  assert.match(one.source, /only entry/);
  assert.equal(resolvePlace({}, undefined), null);
});

test("resolvePlace: an unregistered site is an error that lists what is registered, never another business", () => {
  const raw = JSON.stringify({ "example.com": ID });
  assert.throws(() => resolvePlace({ site: "example.net" }, raw), /No Place ID is registered for example\.net.*registered: example\.com/);
  assert.throws(() => resolvePlace({ site: "example.net" }, undefined), /GOOGLE_PLACE_IDS is not set/);
});

test("resolvePlace refuses IDs that could change the request path", () => {
  for (const bad of ["../v1/places", `${ID}/photos/x`, `${ID}?fields=*`, "short", "has space in it"]) {
    assert.throws(() => resolvePlace({ placeId: bad }, undefined), /does not look like a Google Place ID/, bad);
  }
  assert.throws(() => resolvePlace({ site: "example.com" }, JSON.stringify({ "example.com": "../oops/here" })), /does not look like/);
});

test("placesError says what to do, drops the project number, and classifies for the failure log", () => {
  const quota = placesError(429, "Quota exceeded for quota metric 'SearchTextRequest' and limit 'SearchTextRequest per day' of service 'places.googleapis.com' for consumer 'project_number:123456789012'.");
  assert.match(quota, /HTTP 429, quota reached/);
  assert.match(quota, /per-day quotas/);
  assert.doesNotMatch(quota, /123456789012/);
  assert.equal(errorKind(quota), "rate_limited");
  const denied = placesError(403, "Requests to this API places.googleapis.com method google.maps.places.v1.Places.SearchText are blocked.");
  assert.match(denied, /must allow Places API \(New\)/);
  assert.equal(errorKind(denied), "forbidden");
  assert.match(placesError(404, "Place ID is no longer valid"), /look it up again/);
  assert.equal(placesError(500), "Places API: HTTP 500");
  assert.equal(placesError(400, "first line\nsecond line"), "Places API: HTTP 400 (first line)");
});

test("reviewTrend compares with the latest earlier day and with the first snapshot", () => {
  const at = (d) => `${d}T10:00:00.000Z`;
  const history = [
    { at: at("2026-01-01"), placeId: ID, rating: 4.8, reviewCount: 20 },
    { at: at("2026-01-10"), placeId: OTHER, rating: 3, reviewCount: 999 },
    { at: at("2026-02-01"), placeId: ID, rating: 4.9, reviewCount: 27 },
    { at: at("2026-03-01"), placeId: ID, rating: 4.9, reviewCount: 30 },
  ];
  const t = reviewTrend(history, { at: "2026-03-01T18:00:00.000Z", placeId: ID, rating: 5, reviewCount: 33 });
  assert.deepEqual(t.previous, { date: "2026-02-01", daysAgo: 28, rating: 4.9, reviewCount: 27, newReviews: 6, ratingChange: 0.1 });
  assert.deepEqual(t.first, { date: "2026-01-01", daysAgo: 59, rating: 4.8, reviewCount: 20, newReviews: 13, ratingChange: 0.2 });
  assert.equal(t.snapshots, 2, "same-day and other businesses' lines do not count");
});

test("reviewTrend: nothing to compare until an earlier day exists; one earlier day has no separate first", () => {
  const now = { at: "2026-03-01T18:00:00.000Z", placeId: ID, rating: 5, reviewCount: 33 };
  assert.equal(reviewTrend([], now), null);
  assert.equal(reviewTrend([{ at: "2026-03-01T09:00:00.000Z", placeId: ID, rating: 5, reviewCount: 33 }], now), null);
  const t = reviewTrend([{ at: "2026-02-28T09:00:00.000Z", placeId: ID, rating: null, reviewCount: 31 }], now);
  assert.equal(t.first, undefined);
  assert.equal(t.previous.daysAgo, 1);
  assert.equal(t.previous.newReviews, 2);
  assert.equal(t.previous.ratingChange, null, "a missing rating is not a change of 5");
});

test("parseReviewHistory skips blank and half-written lines", () => {
  const text = `{"at":"2026-01-01T00:00:00.000Z","placeId":"${ID}","rating":4.8,"reviewCount":20}\n\n{"at":"2026-01-02T00:0\nnot json\n{"placeId":"x"}\n{"at":"2026-01-03T00:00:00.000Z","placeId":"${ID}","rating":"n/a"}\n`;
  assert.deepEqual(parseReviewHistory(text), [
    { at: "2026-01-01T00:00:00.000Z", placeId: ID, rating: 4.8, reviewCount: 20 },
    { at: "2026-01-03T00:00:00.000Z", placeId: ID, rating: null, reviewCount: null },
  ]);
});

test("recordReviewPoint keeps one line per business per day unless a number moved, and stores no text", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "places-test-"));
  try {
    const file = path.join(dir, "reviews-history.jsonl");
    const lines = () => fs.readFileSync(file, "utf8").trim().split("\n");
    assert.equal(recordReviewPoint(dir, { at: "2026-03-01T08:00:00.000Z", placeId: ID, rating: 4.9, reviewCount: 30 }), null);
    assert.equal(recordReviewPoint(dir, { at: "2026-03-01T09:00:00.000Z", placeId: ID, rating: 4.9, reviewCount: 30 }), null);
    assert.equal(lines().length, 1, "same day, same numbers: no second line");
    recordReviewPoint(dir, { at: "2026-03-01T10:00:00.000Z", placeId: ID, rating: 4.9, reviewCount: 31 });
    assert.equal(lines().length, 2, "same day but a new review: recorded");
    recordReviewPoint(dir, { at: "2026-03-01T11:00:00.000Z", placeId: OTHER, rating: 4, reviewCount: 5 });
    const t = recordReviewPoint(dir, { at: "2026-03-08T08:00:00.000Z", placeId: ID, rating: 5, reviewCount: 33 });
    assert.equal(t.previous.date, "2026-03-01");
    assert.equal(t.previous.newReviews, 2, "compared with the last line of that day, and not with the other business");
    assert.equal(lines().length, 4);
    for (const l of lines()) assert.deepEqual(Object.keys(JSON.parse(l)).sort(), ["at", "placeId", "rating", "reviewCount"]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("recordReviewPoint never throws when the directory cannot be written", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "places-test-"));
  try {
    const blocker = path.join(dir, "a-file");
    fs.writeFileSync(blocker, "x");
    assert.equal(recordReviewPoint(path.join(blocker, "sub"), { at: "2026-03-01T08:00:00.000Z", placeId: ID, rating: 5, reviewCount: 1 }), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("placeCentre: the address when there is one, else the middle of the service area, else nothing", () => {
  assert.deepEqual(placeCentre({ location: { latitude: 10, longitude: 20 }, viewport: { low: { latitude: 0, longitude: 0 }, high: { latitude: 2, longitude: 2 } } }), { latitude: 10, longitude: 20, from: "the business's own location" });
  const area = placeCentre({ viewport: { low: { latitude: 40, longitude: -4 }, high: { latitude: 41, longitude: -3 } } });
  assert.equal(area.latitude, 40.5);
  assert.equal(area.longitude, -3.5);
  assert.match(area.from, /service area/);
  assert.equal(placeCentre({}), null);
  assert.equal(placeCentre({ viewport: { low: { latitude: 1, longitude: 1 } } }), null);
  assert.equal(placeCentre({ location: { latitude: Number.NaN, longitude: 1 } }), null);
});

test("placeCentre: a service area across the antimeridian is centred on the right side of the globe", () => {
  assert.equal(placeCentre({ viewport: { low: { latitude: -18, longitude: 177 }, high: { latitude: -16, longitude: -179 } } }).longitude, 179);
  assert.equal(placeCentre({ viewport: { low: { latitude: -18, longitude: 179 }, high: { latitude: -16, longitude: -175 } } }).longitude, -178);
});

const place = (i, extra = {}) => ({ id: `place-${i}`, name: `Place ${i}`, rating: 4.5, reviews: 100 * i, ...extra });

test("localRank: position, what the places ahead look like, and the business marked in the list", () => {
  const places = [place(1, { rating: 4.9 }), place(2, { rating: 4.7 }), place(3, { rating: 4.1 }), { id: "me", name: "Me", rating: 5, reviews: 33 }, place(5)];
  const r = localRank(places, "me");
  assert.equal(r.rank, 4);
  assert.equal(r.of, 5);
  assert.deepEqual(r.ahead, { count: 3, medianReviews: 200, medianRating: 4.7 });
  assert.equal(r.top.length, 5);
  assert.deepEqual(r.top[3], { rank: 4, name: "Me", rating: 5, reviews: 33, type: undefined, you: true });
  assert.equal(r.top[0].you, undefined);
});

test("localRank: first place has nobody ahead; a business below the cut is still shown; absent is null", () => {
  const first = localRank([{ id: "me", name: "Me" }, place(2)], "me");
  assert.equal(first.rank, 1);
  assert.equal(first.ahead, undefined);

  const many = Array.from({ length: 14 }, (_, i) => place(i + 1));
  many.push({ id: "me", name: "Me", rating: 4.2, reviews: 7 });
  const low = localRank(many, "me", 10);
  assert.equal(low.rank, 15);
  assert.equal(low.top.length, 11);
  assert.deepEqual(low.top[10], { rank: 15, name: "Me", rating: 4.2, reviews: 7, type: undefined, you: true });
  assert.equal(low.ahead.count, 14);
  assert.equal(low.ahead.medianReviews, 750);

  const gone = localRank(many.slice(0, 14), "me");
  assert.equal(gone.rank, null);
  assert.equal(gone.ahead.count, 14, "absent: everything returned is ahead");
  assert.equal(gone.top.length, 10);
  assert.deepEqual(localRank([], "me"), { rank: null, of: 0, ahead: undefined, top: [] });
});

test("localRank counts a place once when two result pages repeat it, and tolerates missing numbers", () => {
  const r = localRank([place(1), place(1), { id: "x" }, { id: "me" }], "me");
  assert.equal(r.rank, 3);
  assert.equal(r.of, 3);
  assert.deepEqual(r.ahead, { count: 2, medianReviews: 50, medianRating: 4.5 });
  assert.deepEqual(localRank([{ id: "x" }, { id: "me" }], "me").ahead, { count: 1, medianReviews: 0, medianRating: null });
});

test("rankSummary: counts, the queries where the business is missing, and failures kept apart", () => {
  const s = rankSummary([
    { query: "a", rank: 2 }, { query: "b", rank: 11 }, { query: "c", rank: null }, { query: "d", rank: 7 }, { query: "e", error: "Places API: HTTP 429" },
  ]);
  assert.deepEqual(s, { queries: 5, inTop3: 1, inTop10: 2, notFound: ["c"], failed: 1, best: { query: "a", rank: 2 }, worst: { query: "b", rank: 11 }, sinceLastRun: undefined });
  const one = rankSummary([{ query: "a", rank: 1 }]);
  assert.equal(one.worst, undefined);
  assert.equal(one.failed, undefined);
  assert.deepEqual(rankSummary([{ query: "a", rank: null }]).notFound, ["a"]);
});

const run = (over = {}) => ({ at: "2026-03-08T08:00:00.000Z", placeId: ID, query: "walking tour", language: "en", region: undefined, near: [40.41678, -3.70379], radiusKm: 10, rank: 12, lookedAt: 20, complete: false, ...over });

test("normalizeRankQuery: one spelling per search, because Google orders results by the exact string", () => {
  assert.equal(normalizeRankQuery("  Jewish   Quarter\tTour "), "jewish quarter tour");
  assert.equal(normalizeRankQuery("GUÍA Turístico"), "guía turístico");
  assert.equal(normalizeRankQuery("   "), "");
});

test("rankSeriesKey: same search from the same place is one series, whatever the spacing, case or a few metres of drift", () => {
  const base = rankSeriesKey(run());
  assert.equal(rankSeriesKey(run({ query: "  Walking   TOUR " })), base);
  assert.equal(rankSeriesKey(run({ near: [40.4171, -3.7041] })), base, "the centre of a service area moves by metres");
  assert.equal(rankSeriesKey(run({ language: "EN" })), base);
  for (const other of [{ query: "walking tours" }, { language: "es" }, { region: "es" }, { radiusKm: 5 }, { near: [40.45, -3.70379] }, { placeId: OTHER }]) {
    assert.notEqual(rankSeriesKey(run(other)), base, JSON.stringify(other));
  }
});

test("rankMove: positions gained and lost", () => {
  assert.deepEqual(rankMove(run({ rank: 12 }), run({ rank: 7 })), { move: "up", change: 5 });
  assert.deepEqual(rankMove(run({ rank: 3 }), run({ rank: 9 })), { move: "down", change: -6 });
  assert.deepEqual(rankMove(run({ rank: 4 }), run({ rank: 4 })), { move: "same", change: 0 });
  assert.deepEqual(rankMove(run({ rank: null }), run({ rank: null })), { move: "absent", change: null });
});

test("rankMove: a run only vouches for the places it looked at", () => {
  // Was 12th, now missing from the first 20: that is a drop.
  assert.equal(rankMove(run({ rank: 12 }), run({ rank: null, lookedAt: 20 })).move, "dropped");
  // Was 35th (three pages), now one page of 20 without it: nothing is known.
  assert.equal(rankMove(run({ rank: 35, lookedAt: 60 }), run({ rank: null, lookedAt: 20 })).move, "not comparable");
  // ...unless today's list ended by itself after 20: then it is nowhere.
  assert.equal(rankMove(run({ rank: 35, lookedAt: 60 }), run({ rank: null, lookedAt: 20, complete: true })).move, "dropped");
  // Missing from 20 before, 15th now: it entered.
  assert.equal(rankMove(run({ rank: null, lookedAt: 20 }), run({ rank: 15 })).move, "entered");
  // Missing from 20 before, 35th now with more pages: it may have been 35th all along.
  assert.equal(rankMove(run({ rank: null, lookedAt: 20 }), run({ rank: 35, lookedAt: 60 })).move, "not comparable");
  // The earlier list ended after 3 places without it: wherever it is now, it is new.
  assert.equal(rankMove(run({ rank: null, lookedAt: 3, complete: true }), run({ rank: 35, lookedAt: 60 })).move, "entered");
});

test("rankTrend: against the latest earlier day and the first run; same-day and other series ignored", () => {
  const history = [
    run({ at: "2026-01-01T08:00:00.000Z", rank: null }),
    run({ at: "2026-02-01T08:00:00.000Z", rank: 18 }),
    run({ at: "2026-02-01T08:00:00.000Z", rank: 2, query: "private guide" }),
    run({ at: "2026-03-01T08:00:00.000Z", rank: 12 }),
    run({ at: "2026-03-08T07:00:00.000Z", rank: 1 }),
  ];
  const t = rankTrend(history, run({ rank: 9 }));
  assert.deepEqual(t.previous, { date: "2026-03-01", daysAgo: 7, rank: 12, move: "up", change: 3 });
  assert.deepEqual(t.first, { date: "2026-01-01", daysAgo: 66, rank: null, move: "entered", change: null });
  assert.equal(t.runs, 3);
  assert.equal(rankTrend(history, run({ query: "never asked before" })), null);
  assert.equal(rankTrend([run({ at: "2026-03-08T01:00:00.000Z" })], run()), null, "only a same-day run: nothing to compare yet");
  assert.equal(rankTrend([run({ at: "2026-03-07T01:00:00.000Z" })], run()).first, undefined);
});

test("parseRankHistory keeps well-formed lines only", () => {
  const good = JSON.stringify(run());
  const text = [good, "", "{broken", JSON.stringify({ ...run(), near: [1] }), JSON.stringify({ ...run(), query: 5 }), JSON.stringify({ at: "x", placeId: ID, query: "q", language: "en", near: [1, 2], radiusKm: 10 })].join("\n");
  const rows = parseRankHistory(text);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], run());
  assert.deepEqual(rows[1], { at: "x", placeId: ID, query: "q", language: "en", region: undefined, near: [1, 2], radiusKm: 10, rank: null, lookedAt: 0, complete: false });
});

test("recordRankPoints: one line per search per day unless the position moved; trends come back in order", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rank-test-"));
  try {
    const file = path.join(dir, "local-rank-history.jsonl");
    const lines = () => fs.readFileSync(file, "utf8").trim().split("\n");
    const day1 = "2026-03-01T08:00:00.000Z";
    assert.deepEqual(recordRankPoints(dir, [run({ at: day1, rank: 12 }), run({ at: day1, rank: null, query: "private guide" })]), [null, null]);
    assert.equal(lines().length, 2);
    recordRankPoints(dir, [run({ at: "2026-03-01T09:00:00.000Z", rank: 12 })]);
    assert.equal(lines().length, 2, "same day, same position: nothing added");
    recordRankPoints(dir, [run({ at: "2026-03-01T10:00:00.000Z", rank: 11 })]);
    assert.equal(lines().length, 3, "same day, moved: recorded");
    const [guide, walking, fresh] = recordRankPoints(dir, [run({ at: "2026-03-08T08:00:00.000Z", rank: 6, query: "private guide" }), run({ at: "2026-03-08T08:00:00.000Z", rank: 14 }), run({ at: "2026-03-08T08:00:00.000Z", rank: 1, query: "brand name" })]);
    assert.equal(guide.previous.move, "entered");
    assert.deepEqual([walking.previous.rank, walking.previous.move, walking.previous.change], [11, "down", -3], "compared with the last line of the earlier day");
    assert.equal(fresh, null);
    assert.equal(lines().length, 6);
    for (const l of lines()) assert.deepEqual(Object.keys(JSON.parse(l)).sort(), ["at", "complete", "language", "lookedAt", "near", "placeId", "query", "radiusKm", "rank"], "no names of other businesses are kept");
    // The same query twice in one call is one line.
    recordRankPoints(dir, [run({ at: "2026-03-09T08:00:00.000Z", rank: 3 }), run({ at: "2026-03-09T08:00:00.000Z", rank: 3 })]);
    assert.equal(lines().length, 7);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("recordRankPoints never throws when the directory cannot be written", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rank-test-"));
  try {
    const blocker = path.join(dir, "a-file");
    fs.writeFileSync(blocker, "x");
    assert.deepEqual(recordRankPoints(path.join(blocker, "sub"), [run(), run({ query: "b" })]), [null, null]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("rankSummary counts movement only when earlier runs exist", () => {
  const t = (move) => ({ previous: { move } });
  const s = rankSummary([
    { query: "a", rank: 2, trend: t("up") }, { query: "b", rank: 11, trend: t("down") }, { query: "c", rank: null, trend: t("absent") },
    { query: "d", rank: 7, trend: t("entered") }, { query: "e", rank: 5, trend: t("same") }, { query: "f", rank: null, trend: t("dropped") },
    { query: "g", rank: 9 }, { query: "h", rank: 30, trend: t("not comparable") }, { query: "i", error: "Places API: HTTP 429" },
  ]);
  assert.deepEqual(s.sinceLastRun, { up: 1, down: 1, entered: 1, dropped: 1, unchanged: 2 });
  assert.equal(rankSummary([{ query: "a", rank: 2 }, { query: "b", rank: null, trend: null }]).sinceLastRun, undefined);
});
