import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { analyticsdata_v1beta } from "googleapis";
import { analyticsAdmin, analyticsData, getAuth } from "../google.js";
import { google } from "googleapis";
import { resolveDate, round, toNumber, tool } from "../util.js";
import { AI_SCOPE_FROM, normalizePath, query as gscQuery } from "./gsc.js";

const propertyId = z
  .string()
  .describe("GA4 property ID, e.g. '123456789' (see ga_list_properties).");

function propertyName(id: string) {
  return id.startsWith("properties/") ? id : `properties/${id}`;
}

const MATCH_TYPES = ["EXACT", "BEGINS_WITH", "ENDS_WITH", "CONTAINS", "FULL_REGEXP", "PARTIAL_REGEXP"] as const;

const simpleDimensionFilter = z.object({
  field: z.string().describe("Dimension API name, e.g. pagePath, country."),
  value: z.string().optional().describe("Single value, matched with matchType."),
  values: z.array(z.string()).min(1).optional().describe("Match any value in this list (inListFilter), e.g. 20 page paths. Use instead of value."),
  matchType: z.enum(MATCH_TYPES).default("EXACT"),
  caseSensitive: z.boolean().default(false),
  not: z.boolean().default(false).describe("Negate this filter."),
});

const filterLogic = z.enum(["and", "or"]).default("and").describe("How to join several dimensionFilters.");

const simpleMetricFilter = z.object({
  field: z.string().describe("Metric API name, e.g. 'sessions'."),
  operation: z.enum(["EQUAL", "LESS_THAN", "LESS_THAN_OR_EQUAL", "GREATER_THAN", "GREATER_THAN_OR_EQUAL"]).default("GREATER_THAN"),
  value: z.number(),
});

const orderBySpec = z
  .array(z.object({ metric: z.string().optional(), dimension: z.string().optional(), desc: z.boolean().default(true) }))
  .optional()
  .describe("Sort order. Defaults to first metric descending.");

/** Shape of one entry of the tools' simplified dimension filter list. */
export interface SimpleDimensionFilter {
  field: string;
  value?: string;
  values?: string[];
  matchType?: string;
  caseSensitive?: boolean;
  not?: boolean;
}

/** Build a FilterExpression: stringFilter, or inListFilter when `values` is given; joined with AND (default) or OR. */
export function buildDimensionFilter(filters: SimpleDimensionFilter[] | undefined, logic: "and" | "or" = "and"): analyticsdata_v1beta.Schema$FilterExpression | undefined {
  if (!filters?.length) return undefined;
  const exprs = filters.map((f) => {
    const hasList = !!f.values?.length;
    if (hasList && f.value !== undefined) throw new Error(`Filter on "${f.field}": use either value or values, not both.`);
    if (!hasList && f.value === undefined) throw new Error(`Filter on "${f.field}": one of value or values is required.`);
    const filter: analyticsdata_v1beta.Schema$Filter = hasList
      ? { fieldName: f.field, inListFilter: { values: f.values, caseSensitive: f.caseSensitive ?? false } }
      : { fieldName: f.field, stringFilter: { matchType: f.matchType ?? "EXACT", value: f.value, caseSensitive: f.caseSensitive ?? false } };
    const expr: analyticsdata_v1beta.Schema$FilterExpression = { filter };
    return f.not ? { notExpression: expr } : expr;
  });
  if (exprs.length === 1) return exprs[0];
  return logic === "or" ? { orGroup: { expressions: exprs } } : { andGroup: { expressions: exprs } };
}

function buildMetricFilter(filters: z.infer<typeof simpleMetricFilter>[] | undefined): analyticsdata_v1beta.Schema$FilterExpression | undefined {
  if (!filters?.length) return undefined;
  const exprs = filters.map((f) => ({
    filter: { fieldName: f.field, numericFilter: { operation: f.operation, value: { doubleValue: f.value } } },
  }));
  return exprs.length === 1 ? exprs[0] : { andGroup: { expressions: exprs } };
}

/** Expand the simplified sort spec, falling back to "first metric, descending" so results are never arbitrary. */
export function buildOrderBys(spec: { metric?: string; dimension?: string; desc?: boolean }[] | undefined, defaultMetric: string): analyticsdata_v1beta.Schema$OrderBy[] {
  if (!spec?.length) return [{ metric: { metricName: defaultMetric }, desc: true }];
  return spec.map((o) =>
    o.dimension ? { dimension: { dimensionName: o.dimension }, desc: o.desc ?? true } : { metric: { metricName: o.metric ?? defaultMetric }, desc: o.desc ?? true },
  );
}

/** The parts of ResponseMetaData that say whether a report is complete. */
export interface ReportMetadata {
  currencyCode?: string | null;
  timeZone?: string | null;
  dataLossFromOtherRow?: boolean | null;
  subjectToThresholding?: boolean | null;
  emptyReason?: string | null;
  samplingMetadatas?: { samplesReadCount?: string | null; samplingSpaceSize?: string | null }[] | null;
}

export interface DataQuality {
  thresholded?: boolean;
  otherRowDataLoss?: boolean;
  sampling?: { samplesRead: number; samplingSpace: number; percent: number | null }[];
  emptyReason?: string;
  note: string;
}

/** Turn ResponseMetaData into a short warning, or undefined when nothing was hidden, collapsed or sampled. */
export function dataQuality(meta: ReportMetadata | null | undefined): DataQuality | undefined {
  if (!meta) return undefined;
  const out: DataQuality = { note: "" };
  const notes: string[] = [];
  if (meta.subjectToThresholding) {
    out.thresholded = true;
    notes.push("rows below GA4's privacy threshold are hidden (this happens when Google Signals is on), so rows can be missing and totals larger than the sum of the rows");
  }
  if (meta.dataLossFromOtherRow) {
    out.otherRowDataLoss = true;
    notes.push("high-cardinality values were rolled into an '(other)' row, so some rows are absent; use a filter or fewer dimensions");
  }
  const sampling = (meta.samplingMetadatas ?? []).map((s) => {
    const read = Number(s?.samplesReadCount);
    const space = Number(s?.samplingSpaceSize);
    const usable = Number.isFinite(read) && Number.isFinite(space) && space > 0;
    return { samplesRead: Number.isFinite(read) ? read : 0, samplingSpace: Number.isFinite(space) ? space : 0, percent: usable ? round((read / space) * 100, 1) : null };
  });
  if (sampling.length) {
    out.sampling = sampling;
    notes.push(`sampled: ${sampling.map((s) => (s.percent == null ? "?" : `${s.percent}%`)).join(", ")} of events per date range were read, so the figures are estimates`);
  }
  if (meta.emptyReason) {
    out.emptyReason = meta.emptyReason;
    notes.push(`empty report: ${meta.emptyReason}`);
  }
  if (!notes.length) return undefined;
  out.note = notes.join("; ");
  return out;
}

export interface QuotaStatusLike { consumed?: number | null; remaining?: number | null }
export interface PropertyQuotaLike {
  tokensPerDay?: QuotaStatusLike | null;
  tokensPerHour?: QuotaStatusLike | null;
  concurrentRequests?: QuotaStatusLike | null;
  serverErrorsPerProjectPerHour?: QuotaStatusLike | null;
  potentiallyThresholdedRequestsPerHour?: QuotaStatusLike | null;
  tokensPerProjectPerHour?: QuotaStatusLike | null;
}

/** Every quota bucket the response carried, as consumed/remaining pairs. */
export function quotaOf(quota: PropertyQuotaLike | null | undefined): Record<string, { consumed: number | null; remaining: number | null }> | undefined {
  if (!quota) return undefined;
  const out: Record<string, { consumed: number | null; remaining: number | null }> = {};
  for (const [key, status] of Object.entries(quota) as [string, QuotaStatusLike | null | undefined][]) {
    if (status && (status.consumed != null || status.remaining != null)) out[key] = { consumed: status.consumed ?? null, remaining: status.remaining ?? null };
  }
  return Object.keys(out).length ? out : undefined;
}

function tabulate(res: analyticsdata_v1beta.Schema$RunReportResponse | analyticsdata_v1beta.Schema$RunRealtimeReportResponse) {
  const dimNames = (res.dimensionHeaders ?? []).map((h) => h.name ?? "");
  const metNames = (res.metricHeaders ?? []).map((h) => h.name ?? "");
  const rows = (res.rows ?? []).map((r) => {
    const o: Record<string, unknown> = {};
    dimNames.forEach((n, i) => (o[n] = r.dimensionValues?.[i]?.value ?? null));
    metNames.forEach((n, i) => (o[n] = toNumber(r.metricValues?.[i]?.value)));
    return o;
  });
  const totals = (res.totals ?? []).map((r) => {
    const o: Record<string, unknown> = {};
    metNames.forEach((n, i) => (o[n] = toNumber(r.metricValues?.[i]?.value)));
    return o;
  });
  // Realtime responses carry no metadata; report responses do.
  const meta = (res as analyticsdata_v1beta.Schema$RunReportResponse).metadata;
  return {
    dimensions: dimNames,
    metrics: metNames,
    rowCount: res.rowCount ?? rows.length,
    returnedRows: rows.length,
    currencyCode: meta?.currencyCode ?? undefined,
    timeZone: meta?.timeZone ?? undefined,
    dataQuality: dataQuality(meta),
    totals,
    rows,
  };
}

/** Ratios and averages cannot be summed across dimension rows; only counts can. */
export function isAdditive(metric: string): boolean {
  return !/rate$|^average|^bounce|perUser$|perSession$|percent/i.test(metric);
}

/** Totals the API itself computed, split by date-range name, for a report with named dateRanges. */
export function periodTotals(data: { dimensionHeaders?: { name?: string | null }[] | null; metricHeaders?: { name?: string | null }[] | null; totals?: { dimensionValues?: { value?: string | null }[] | null; metricValues?: { value?: string | null }[] | null }[] | null }): Record<string, Record<string, number>> {
  const dimNames = (data.dimensionHeaders ?? []).map((d) => d?.name ?? "");
  const metNames = (data.metricHeaders ?? []).map((m) => m?.name ?? "");
  const rangeIdx = dimNames.indexOf("dateRange");
  const out: Record<string, Record<string, number>> = {};
  for (const row of data.totals ?? []) {
    const period = rangeIdx >= 0 ? row.dimensionValues?.[rangeIdx]?.value ?? "" : "";
    if (!period) continue;
    const bucket: Record<string, number> = {};
    metNames.forEach((n, i) => { const v = Number(row.metricValues?.[i]?.value); if (Number.isFinite(v)) bucket[n] = v; });
    out[period] = bucket;
  }
  return out;
}

/** Minimal shape of an Admin API audience filter expression (only the fields we render). */
export interface AudienceFilterExpr {
  andGroup?: { filterExpressions?: AudienceFilterExpr[] } | null;
  orGroup?: { filterExpressions?: AudienceFilterExpr[] } | null;
  notExpression?: AudienceFilterExpr | null;
  eventFilter?: { eventName?: string | null; eventParameterFilterExpression?: AudienceFilterExpr | null } | null;
  dimensionOrMetricFilter?: {
    fieldName?: string | null;
    stringFilter?: { matchType?: string | null; value?: string | null } | null;
    inListFilter?: { values?: string[] | null } | null;
    numericFilter?: { operation?: string | null; value?: { doubleValue?: number | null; int64Value?: string | null } | null } | null;
    betweenFilter?: { fromValue?: { doubleValue?: number | null; int64Value?: string | null } | null; toValue?: { doubleValue?: number | null; int64Value?: string | null } | null } | null;
  } | null;
}

export interface AudienceFilterClauseLike {
  clauseType?: string | null;
  simpleFilter?: { scope?: string | null; filterExpression?: AudienceFilterExpr | null } | null;
  sequenceFilter?: { scope?: string | null; sequenceMaximumDuration?: string | null; sequenceSteps?: { filterExpression?: AudienceFilterExpr | null }[] | null } | null;
}

const numText = (v: { doubleValue?: number | null; int64Value?: string | null } | null | undefined) => v?.doubleValue ?? v?.int64Value ?? "?";

/** Render an audience filter expression as one readable line, e.g. `pagePath CONTAINS "/tours/" AND event purchase`. */
export function audienceFilterText(expr: AudienceFilterExpr | null | undefined): string {
  if (!expr) return "";
  if (expr.andGroup?.filterExpressions?.length) return expr.andGroup.filterExpressions.map(audienceFilterText).filter(Boolean).join(" AND ");
  if (expr.orGroup?.filterExpressions?.length) return `(${expr.orGroup.filterExpressions.map(audienceFilterText).filter(Boolean).join(" OR ")})`;
  if (expr.notExpression) return `NOT ${audienceFilterText(expr.notExpression)}`;
  const e = expr.eventFilter;
  if (e) {
    const inner = audienceFilterText(e.eventParameterFilterExpression);
    return `event ${e.eventName ?? "?"}${inner ? ` [${inner}]` : ""}`;
  }
  const d = expr.dimensionOrMetricFilter;
  if (d) {
    const field = d.fieldName ?? "?";
    if (d.stringFilter) return `${field} ${d.stringFilter.matchType ?? "EXACT"} "${d.stringFilter.value ?? ""}"`;
    if (d.inListFilter) return `${field} IN [${(d.inListFilter.values ?? []).join(", ")}]`;
    if (d.numericFilter) return `${field} ${d.numericFilter.operation ?? "EQUAL"} ${numText(d.numericFilter.value)}`;
    if (d.betweenFilter) return `${field} BETWEEN ${numText(d.betweenFilter.fromValue)}..${numText(d.betweenFilter.toValue)}`;
    return field;
  }
  return "";
}

/** The clauses that actually define an audience, compacted to one line each. */
export function compactAudienceClauses(clauses: AudienceFilterClauseLike[] | null | undefined): { type: string; scope?: string; filter?: string; sequence?: string[]; maxDuration?: string }[] {
  const scopeOf = (s: string | null | undefined) => (s ? s.replace(/^AUDIENCE_FILTER_SCOPE_/, "") : undefined);
  return (clauses ?? []).map((c) =>
    c.sequenceFilter
      ? {
          type: c.clauseType ?? "INCLUDE",
          scope: scopeOf(c.sequenceFilter.scope),
          maxDuration: c.sequenceFilter.sequenceMaximumDuration ?? undefined,
          sequence: (c.sequenceFilter.sequenceSteps ?? []).map((s) => audienceFilterText(s?.filterExpression)),
        }
      : { type: c.clauseType ?? "INCLUDE", scope: scopeOf(c.simpleFilter?.scope), filter: audienceFilterText(c.simpleFilter?.filterExpression) },
  );
}

/** True when a GA4 landing page (path + query string) carries googsrc=ai-uk, Google's tag on UK clicks from its AI features. Pure: exported for tests. */
export function isAiUkLanding(landing: string): boolean {
  return /[?&]googsrc=ai-uk(?:[&#]|$)/i.test(landing);
}

/** Search Console counts every click from Google; GA4 only sees sessions whose tag fired and,
    under consent mode, whose visitor granted analytics_storage (in the EEA/UK that is only those
    who accept the cookie banner). The two never match exactly - ad blockers, bots and non-Google
    engines move them by tens of percent - but GA4 recording under half of the clicks points at
    tracking, not traffic. Below 20 clicks there is too little to judge. */
export function trackingGap(gscClicks: number, gaOrganicSessions: number): { ratio: number | null; severity: "none" | "warning" | "severe"; note?: string } {
  const ratio = gscClicks > 0 ? round(gaOrganicSessions / gscClicks, 2) : null;
  if (gscClicks < 20 || ratio === null || ratio >= 0.5) return { ratio, severity: "none" };
  return {
    ratio,
    severity: ratio < 0.2 ? "severe" : "warning",
    note: `Search Console reports ${gscClicks} clicks from Google but GA4 recorded ${gaOrganicSessions} organic sessions (${Math.round(ratio * 100)}%). GA4 is under-recording search traffic, not losing it. Usual causes: consent mode leaving analytics_storage denied for visitors who never accept the cookie banner (EEA/UK by default), the tag missing from some templates, or the GA4 property not belonging to this site. Use Search Console for search volume until tracking is fixed; the GA4 engagement and key-event figures here describe only the visitors GA4 could see.`,
  };
}

export function registerAnalyticsTools(server: McpServer) {
  server.registerTool(
    "ga_list_properties",
    {
      title: "List GA4 properties",
      description: "List all Google Analytics accounts and GA4 properties the authorized account can access. Requires the Analytics Admin API to be enabled.",
      inputSchema: {},
    },
    tool(async () => {
      const out: { account: string; accountName: string; property: string; propertyName: string }[] = [];
      let pageToken: string | undefined;
      do {
        const res = await analyticsAdmin().accountSummaries.list({ pageSize: 200, pageToken });
        for (const a of res.data.accountSummaries ?? []) {
          for (const p of a.propertySummaries ?? []) {
            out.push({
              account: a.account ?? "",
              accountName: a.displayName ?? "",
              property: p.property ?? "",
              propertyName: p.displayName ?? "",
            });
          }
        }
        pageToken = res.data.nextPageToken ?? undefined;
      } while (pageToken);
      return out;
    }),
  );

  server.registerTool(
    "ga_run_report",
    {
      title: "GA4 report",
      description:
        "GA4 Data API report. Common dimensions: date, pagePath, landingPage, sessionDefaultChannelGroup, sessionSource, country, deviceCategory, eventName. Common metrics: sessions, activeUsers, newUsers, screenPageViews, engagementRate, bounceRate, keyEvents, eventCount (more via ga_get_metadata). Optional comparison range, or up to 4 explicit dateRanges. Returns dataQuality when rows were thresholded, sampled or rolled into '(other)'.",
      inputSchema: {
        propertyId,
        startDate: z.string().default("28daysAgo").describe("YYYY-MM-DD, today, yesterday or NdaysAgo."),
        endDate: z.string().default("yesterday"),
        compareStartDate: z.string().optional().describe("Second range start; adds a dateRange dimension."),
        compareEndDate: z.string().optional(),
        dateRanges: z
          .array(z.object({ startDate: z.string(), endDate: z.string(), name: z.string().optional().describe("Label shown in the dateRange column; defaults to range_0, range_1…") }))
          .min(1)
          .max(4)
          .optional()
          .describe("Up to 4 date ranges; overrides startDate/endDate/compare*."),
        dimensions: z.array(z.string()).default([]),
        metrics: z.array(z.string()).min(1).default(["sessions", "activeUsers", "screenPageViews"]),
        dimensionFilters: z.array(simpleDimensionFilter).optional().describe("Dimension filters, AND-ed unless filterLogic says otherwise."),
        filterLogic,
        metricFilters: z.array(simpleMetricFilter).optional().describe("AND-ed metric filters (post-aggregation)."),
        dimensionFilter: z.any().optional().describe("Raw FilterExpression; overrides dimensionFilters."),
        metricFilter: z.any().optional().describe("Raw FilterExpression; overrides metricFilters."),
        orderBy: orderBySpec,
        limit: z.number().int().min(1).max(100000).default(100),
        offset: z.number().int().min(0).default(0),
        currencyCode: z.string().optional().describe("ISO 4217 code for revenue metrics, e.g. 'EUR'. Defaults to the property's currency."),
        keepEmptyRows: z.boolean().default(false),
      },
    },
    tool(async (args) => {
      const ranges = args.dateRanges?.length
        ? args.dateRanges.map((r, i) => ({ startDate: r.startDate, endDate: r.endDate, name: r.name ?? `range_${i}` }))
        : [
            { startDate: args.startDate, endDate: args.endDate, name: "current" },
            ...(args.compareStartDate && args.compareEndDate ? [{ startDate: args.compareStartDate, endDate: args.compareEndDate, name: "previous" }] : []),
          ];
      const res = await analyticsData().properties.runReport({
        property: propertyName(args.propertyId),
        requestBody: {
          dateRanges: ranges,
          dimensions: args.dimensions.map((name) => ({ name })),
          metrics: args.metrics.map((name) => ({ name })),
          dimensionFilter: args.dimensionFilter ?? buildDimensionFilter(args.dimensionFilters, args.filterLogic),
          metricFilter: args.metricFilter ?? buildMetricFilter(args.metricFilters),
          orderBys: buildOrderBys(args.orderBy, args.metrics[0]),
          limit: String(args.limit),
          offset: String(args.offset),
          currencyCode: args.currencyCode,
          keepEmptyRows: args.keepEmptyRows,
          metricAggregations: ["TOTAL"],
          returnPropertyQuota: true,
        },
      });
      return { property: propertyName(args.propertyId), dateRanges: ranges, ...tabulate(res.data), quota: quotaOf(res.data.propertyQuota) };
    }),
  );

  server.registerTool(
    "ga_run_realtime_report",
    {
      title: "GA4 realtime report",
      description:
        "Real-time (last 30 minutes) GA4 data. Dimensions: country, city, deviceCategory, unifiedScreenName, eventName, minutesAgo. Metrics: activeUsers, screenPageViews, eventCount, keyEvents. Rows are sorted by the first metric unless orderBy says otherwise.",
      inputSchema: {
        propertyId,
        dimensions: z.array(z.string()).default([]),
        metrics: z.array(z.string()).min(1).default(["activeUsers"]),
        dimensionFilters: z.array(simpleDimensionFilter).optional().describe("Dimension filters, e.g. unifiedScreenName CONTAINS '/tours/'."),
        filterLogic,
        minuteRanges: z
          .array(z.object({
            startMinutesAgo: z.number().int().min(0).max(29).default(29).describe("Window start, minutes ago (0 = current minute)."),
            endMinutesAgo: z.number().int().min(0).max(29).default(0).describe("Window end, minutes ago."),
            name: z.string().optional().describe("Label shown in the dateRange column."),
          }))
          .min(1)
          .max(4)
          .optional()
          .describe("Windows inside the last 30 minutes; default is the whole 30 minutes."),
        orderBy: orderBySpec,
        limit: z.number().int().min(1).max(100000).default(50),
      },
    },
    tool(async (args) => {
      const res = await analyticsData().properties.runRealtimeReport({
        property: propertyName(args.propertyId),
        requestBody: {
          dimensions: args.dimensions.map((name) => ({ name })),
          metrics: args.metrics.map((name) => ({ name })),
          dimensionFilter: buildDimensionFilter(args.dimensionFilters, args.filterLogic),
          minuteRanges: args.minuteRanges?.map((m, i) => ({ startMinutesAgo: m.startMinutesAgo, endMinutesAgo: m.endMinutesAgo, name: m.name ?? `minutes_${i}` })),
          orderBys: buildOrderBys(args.orderBy, args.metrics[0]),
          limit: String(args.limit),
          metricAggregations: ["TOTAL"],
          returnPropertyQuota: true,
        },
      });
      return { property: propertyName(args.propertyId), ...tabulate(res.data), quota: quotaOf(res.data.propertyQuota) };
    }),
  );

  server.registerTool(
    "ga_get_metadata",
    {
      title: "GA4 dimensions & metrics metadata",
      description:
        "List the dimensions and metrics available for a GA4 property (including custom ones), with each metric's type (TYPE_SECONDS, TYPE_CURRENCY, TYPE_STANDARD…) and any deprecated API names. Filter by a search string to keep the output small.",
      inputSchema: {
        propertyId,
        search: z.string().optional().describe("Case-insensitive substring matched against API name, UI name and category, e.g. 'page', 'conversion'."),
        kind: z.enum(["all", "dimensions", "metrics"]).default("all"),
      },
    },
    tool(async (args) => {
      const res = await analyticsData().properties.getMetadata({ name: `${propertyName(args.propertyId)}/metadata` });
      const q = args.search?.toLowerCase();
      const pick = <T extends { apiName?: string | null; uiName?: string | null; category?: string | null; description?: string | null; customDefinition?: boolean | null; type?: string | null; deprecatedApiNames?: string[] | null }>(items: T[] | undefined) =>
        (items ?? [])
          .filter((i) => !q || [i.apiName, i.uiName, i.category].some((s) => s?.toLowerCase().includes(q)))
          .map((i) => ({
            apiName: i.apiName,
            uiName: i.uiName,
            category: i.category,
            description: i.description,
            custom: i.customDefinition ?? false,
            type: i.type ?? undefined,
            deprecatedApiNames: i.deprecatedApiNames?.length ? i.deprecatedApiNames : undefined,
          }));
      return {
        dimensions: args.kind === "metrics" ? undefined : pick(res.data.dimensions),
        metrics: args.kind === "dimensions" ? undefined : pick(res.data.metrics),
      };
    }),
  );
  server.registerTool(
    "ga_compare_periods",
    {
      title: "GA4 period comparison",
      description:
        "Compare GA4 metrics between a current and a previous period, broken down by dimensions (default: channel group). Returns per-row current/previous/delta/percent change plus period totals. Use it for 'how did organic traffic change vs last month'.",
      inputSchema: {
        propertyId,
        dimensions: z.array(z.string()).default(["sessionDefaultChannelGroup"]),
        metrics: z.array(z.string()).min(1).default(["sessions", "activeUsers", "keyEvents"]),
        currentStart: z.string().default("28daysAgo"),
        currentEnd: z.string().default("yesterday"),
        previousStart: z.string().default("56daysAgo"),
        previousEnd: z.string().default("29daysAgo"),
        dimensionFilters: z.array(simpleDimensionFilter).optional(),
        filterLogic,
        dimensionFilter: z.any().optional().describe("Raw FilterExpression; overrides dimensionFilters."),
        metricFilters: z.array(simpleMetricFilter).optional().describe("AND-ed metric filters (post-aggregation)."),
        limit: z.number().int().min(1).max(1000).default(50).describe("Rows returned (sorted by absolute change of the first metric)."),
      },
    },
    tool(async (args) => {
      const res = await analyticsData().properties.runReport({
        property: propertyName(args.propertyId),
        requestBody: {
          dateRanges: [
            { startDate: args.currentStart, endDate: args.currentEnd, name: "current" },
            { startDate: args.previousStart, endDate: args.previousEnd, name: "previous" },
          ],
          dimensions: args.dimensions.map((name) => ({ name })),
          metrics: args.metrics.map((name) => ({ name })),
          dimensionFilter: args.dimensionFilter ?? buildDimensionFilter(args.dimensionFilters, args.filterLogic),
          metricFilter: buildMetricFilter(args.metricFilters),
          limit: "100000",
          metricAggregations: ["TOTAL"],
        },
      });
      const t = tabulate(res.data);
      const apiTotals = periodTotals(res.data);
      const keyOf = (row: Record<string, unknown>) => args.dimensions.map((d) => String(row[d])).join(" | ");
      const merged = new Map<string, Record<string, unknown>>();
      const totals = { current: {} as Record<string, number>, previous: {} as Record<string, number> };
      for (const row of t.rows) {
        const period = String(row.dateRange) as "current" | "previous";
        const k = keyOf(row);
        const entry = merged.get(k) ?? Object.fromEntries(args.dimensions.map((d) => [d, row[d]]));
        for (const m of args.metrics) {
          const v = typeof row[m] === "number" ? (row[m] as number) : 0;
          entry[`${m}_${period}`] = v;
          if (isAdditive(m)) totals[period][m] = (totals[period][m] ?? 0) + v;
        }
        merged.set(k, entry);
      }
      const rows = [...merged.values()].map((e) => {
        for (const m of args.metrics) {
          const c = (e[`${m}_current`] as number) ?? 0;
          const p = (e[`${m}_previous`] as number) ?? 0;
          e[`${m}_current`] = c;
          e[`${m}_previous`] = p;
          e[`${m}_delta`] = round(c - p, 4);
          e[`${m}_pct`] = p === 0 ? null : round(((c - p) / p) * 100, 1);
        }
        return e;
      });
      const first = args.metrics[0];
      rows.sort((a, b) => Math.abs(b[`${first}_delta`] as number) - Math.abs(a[`${first}_delta`] as number));
      // Prefer the API's own aggregation: summing rows is only valid for additive metrics
      // (summing engagementRate or bounceRate across dimension values is meaningless).
      const totalRows = Object.fromEntries(args.metrics.map((m) => {
        const c = apiTotals.current?.[m] ?? (isAdditive(m) ? totals.current[m] ?? 0 : null);
        const p = apiTotals.previous?.[m] ?? (isAdditive(m) ? totals.previous[m] ?? 0 : null);
        if (c === null || p === null) return [m, { current: null, previous: null, delta: null, pct: null, note: "not aggregatable: the API returned no total and this metric cannot be summed across rows" }];
        return [m, { current: round(c, 4), previous: round(p, 4), delta: round(c - p, 4), pct: p === 0 ? null : round(((c - p) / p) * 100, 1) }];
      }));
      return {
        property: propertyName(args.propertyId),
        current: { start: args.currentStart, end: args.currentEnd },
        previous: { start: args.previousStart, end: args.previousEnd },
        currencyCode: t.currencyCode,
        timeZone: t.timeZone,
        dataQuality: t.dataQuality,
        totals: totalRows,
        rows: rows.slice(0, args.limit),
      };
    }),
  );

  server.registerTool(
    "ga_landing_page_seo",
    {
      title: "Organic landing pages: GA4 + Search Console merged",
      description:
        "One table per landing page combining GA4 organic-search behaviour (sessions, engagement rate, bounce rate, avg. session duration, key events) with Search Console performance (clicks, impressions, CTR, position) for the same period. Requires both the GA4 property and the Search Console property of the same site. Per page it adds clicks from AI Overviews and AI Mode (Search Console) and GA4 sessions tagged googsrc=ai-uk (UK clicks from Google's AI features). Also flags a tracking gap when GA4 records far fewer organic sessions than Search Console clicks (consent mode, a missing tag), so use it to check GA4 figures before trusting them.",
      inputSchema: {
        propertyId,
        siteUrl: z.string().describe("Search Console property for the same site, e.g. 'sc-domain:example.com'."),
        startDate: z.string().default("28daysAgo"),
        endDate: z.string().default("3daysAgo"),
        limit: z.number().int().min(1).max(1000).default(100),
        sortBy: z.enum(["clicks", "sessions", "impressions", "bounceRate"]).default("clicks"),
      },
    },
    tool(async (args) => {
      const start = resolveDate(args.startDate);
      const end = resolveDate(args.endDate);
      const [gaRes, gscRows, aiRows] = await Promise.all([
        analyticsData().properties.runReport({
          property: propertyName(args.propertyId),
          requestBody: {
            dateRanges: [{ startDate: start, endDate: end }],
            dimensions: [{ name: "landingPagePlusQueryString" }],
            metrics: ["sessions", "activeUsers", "engagementRate", "bounceRate", "averageSessionDuration", "keyEvents"].map((name) => ({ name })),
            dimensionFilter: { filter: { fieldName: "sessionDefaultChannelGroup", stringFilter: { matchType: "EXACT", value: "Organic Search" } } },
            limit: "10000",
          },
        }),
        gscQuery({ siteUrl: args.siteUrl, startDate: start, endDate: end, dimensions: ["page"], rowLimit: 5000 }),
        // AI Overviews/AI Mode clicks per page; data starts 2026-05-18 and the scope can be refused, so it never fails the tool.
        gscQuery({ siteUrl: args.siteUrl, startDate: start, endDate: end, dimensions: ["page"], rowLimit: 5000, scope: "generativeAi" }).catch((e: Error) => e),
      ]);
      const ga = tabulate(gaRes.data).rows;
      type Merged = { path: string; sessions: number; activeUsers: number; engagementRate: number | null; bounceRate: number | null; avgSessionDurationSec: number | null; keyEvents: number; clicks: number; impressions: number; ctr: number | null; position: number | null; aiClicks: number; aiUkSessions: number; url: string | null };
      const merged = new Map<string, Merged>();
      const blank = (path: string): Merged => ({ path, sessions: 0, activeUsers: 0, engagementRate: null, bounceRate: null, avgSessionDurationSec: null, keyEvents: 0, clicks: 0, impressions: 0, ctr: null, position: null, aiClicks: 0, aiUkSessions: 0, url: null });
      for (const r of ga) {
        const landing = String(r.landingPagePlusQueryString ?? "/");
        const path = normalizePath("https://x" + landing.replace(/\?.*$/, ""));
        const e = merged.get(path) ?? blank(path);
        const n = (k: string) => (typeof r[k] === "number" ? (r[k] as number) : 0);
        const wSess = e.sessions + n("sessions");
        e.engagementRate = wSess ? round(((e.engagementRate ?? 0) * e.sessions + n("engagementRate") * n("sessions")) / wSess, 4) : null;
        e.bounceRate = wSess ? round(((e.bounceRate ?? 0) * e.sessions + n("bounceRate") * n("sessions")) / wSess, 4) : null;
        e.avgSessionDurationSec = wSess ? round(((e.avgSessionDurationSec ?? 0) * e.sessions + n("averageSessionDuration") * n("sessions")) / wSess, 1) : null;
        e.sessions = wSess;
        e.activeUsers += n("activeUsers");
        e.keyEvents += n("keyEvents");
        // Since 2026-12-01 Google appends googsrc=ai-uk to organic links clicked in AI features by UK users.
        if (isAiUkLanding(landing)) e.aiUkSessions += n("sessions");
        merged.set(path, e);
      }
      for (const r of aiRows instanceof Error ? [] : aiRows) {
        const path = normalizePath(r.keys.page);
        const e = merged.get(path) ?? blank(path);
        e.aiClicks += r.clicks;
        merged.set(path, e);
      }
      for (const r of gscRows) {
        const path = normalizePath(r.keys.page);
        const e = merged.get(path) ?? blank(path);
        e.clicks += r.clicks;
        e.impressions += r.impressions;
        e.position = r.position;
        e.ctr = e.impressions ? round(e.clicks / e.impressions, 4) : null;
        e.url = r.keys.page;
        merged.set(path, e);
      }
      const rows = [...merged.values()];
      const totals = { sessions: rows.reduce((a, r) => a + r.sessions, 0), clicks: rows.reduce((a, r) => a + r.clicks, 0), impressions: rows.reduce((a, r) => a + r.impressions, 0), aiClicks: aiRows instanceof Error ? null : rows.reduce((a, r) => a + r.aiClicks, 0), aiUkSessions: rows.reduce((a, r) => a + r.aiUkSessions, 0) };
      const gap = trackingGap(totals.clicks, totals.sessions);
      const key = args.sortBy as keyof Merged;
      rows.sort((a, b) => ((b[key] as number) ?? 0) - ((a[key] as number) ?? 0));
      return {
        property: propertyName(args.propertyId),
        siteUrl: args.siteUrl,
        period: { start, end },
        pages: rows.length,
        dataQuality: dataQuality(gaRes.data.metadata),
        totals,
        trackingGap: gap.severity === "none" ? undefined : gap,
        aiNote: `aiClicks: Search Console clicks on links in AI Overviews and AI Mode (all countries, from ${AI_SCOPE_FROM}; already part of clicks)${aiRows instanceof Error ? ` - unavailable: ${aiRows.message}` : ""}. aiUkSessions: GA4 organic sessions whose landing URL carries googsrc=ai-uk, which Google adds only for UK users since 2026-12-01; shared links can carry it too.`,
        rows: rows.slice(0, args.limit),
      };
    }),
  );

  server.registerTool(
    "ga_run_pivot_report",
    {
      title: "GA4 pivot report",
      description:
        "Cross-tab one dimension against another, e.g. landing pages (rows) by device category (columns) with sessions. Simpler than the raw API: give rowDimension, columnDimension and metrics; the tool builds the two pivots and returns a matrix plus row totals.",
      inputSchema: {
        propertyId,
        rowDimension: z.string().default("landingPage"),
        columnDimension: z.string().default("deviceCategory"),
        metrics: z.array(z.string()).min(1).default(["sessions"]),
        startDate: z.string().default("28daysAgo"),
        endDate: z.string().default("yesterday"),
        dimensionFilters: z.array(simpleDimensionFilter).optional(),
        filterLogic,
        rowLimit: z.number().int().min(1).max(500).default(50),
        rowOffset: z.number().int().min(0).default(0).describe("Skip this many values of the row dimension (pagination)."),
        columnLimit: z.number().int().min(1).max(50).default(10),
      },
    },
    tool(async (args) => {
      const res = await analyticsData().properties.runPivotReport({
        property: propertyName(args.propertyId),
        requestBody: {
          dateRanges: [{ startDate: args.startDate, endDate: args.endDate }],
          dimensions: [{ name: args.rowDimension }, { name: args.columnDimension }],
          metrics: args.metrics.map((name) => ({ name })),
          dimensionFilter: buildDimensionFilter(args.dimensionFilters, args.filterLogic),
          pivots: [
            { fieldNames: [args.rowDimension], limit: String(args.rowLimit), offset: String(args.rowOffset), orderBys: [{ metric: { metricName: args.metrics[0] }, desc: true }] },
            { fieldNames: [args.columnDimension], limit: String(args.columnLimit), orderBys: [{ metric: { metricName: args.metrics[0] }, desc: true }] },
          ],
        },
      });
      const d = res.data;
      const dimNames = (d.dimensionHeaders ?? []).map((h) => h.name ?? "");
      const metNames = (d.metricHeaders ?? []).map((h) => h.name ?? "");
      const rowIdx = dimNames.indexOf(args.rowDimension), colIdx = dimNames.indexOf(args.columnDimension);
      const matrix = new Map<string, Record<string, unknown>>();
      const columns = new Set<string>();
      for (const r of d.rows ?? []) {
        const rowKey = r.dimensionValues?.[rowIdx]?.value ?? "";
        const colKey = r.dimensionValues?.[colIdx]?.value ?? "";
        columns.add(colKey);
        const entry = matrix.get(rowKey) ?? { [args.rowDimension]: rowKey };
        for (const [i, m] of metNames.entries()) entry[`${colKey}.${m}`] = toNumber(r.metricValues?.[i]?.value);
        matrix.set(rowKey, entry);
      }
      const rows = [...matrix.values()].map((e) => { for (const m of metNames) e[`total.${m}`] = [...columns].reduce((s, c) => s + (typeof e[`${c}.${m}`] === "number" ? (e[`${c}.${m}`] as number) : 0), 0); return e; });
      rows.sort((a, b) => ((b[`total.${metNames[0]}`] as number) ?? 0) - ((a[`total.${metNames[0]}`] as number) ?? 0));
      return { property: propertyName(args.propertyId), period: { start: args.startDate, end: args.endDate }, rowDimension: args.rowDimension, columnDimension: args.columnDimension, columns: [...columns], metrics: metNames, currencyCode: d.metadata?.currencyCode ?? undefined, timeZone: d.metadata?.timeZone ?? undefined, dataQuality: dataQuality(d.metadata), rows };
    }),
  );

  server.registerTool(
    "ga_batch_run_reports",
    {
      title: "GA4 batch reports",
      description: "Run up to 5 standard reports in one API call (same property). Each item takes the same fields as ga_run_report's core: dimensions, metrics, startDate, endDate, dimensionFilters, metricFilters, limit, offset. Returns one tabulated result per report, in order.",
      inputSchema: {
        propertyId,
        reports: z.array(z.object({
          name: z.string().optional().describe("Label echoed back in the result."),
          dimensions: z.array(z.string()).default([]),
          metrics: z.array(z.string()).min(1),
          startDate: z.string().default("28daysAgo"),
          endDate: z.string().default("yesterday"),
          dimensionFilters: z.array(simpleDimensionFilter).optional(),
          filterLogic: z.enum(["and", "or"]).default("and").describe("How to join this report's dimensionFilters."),
          metricFilters: z.array(simpleMetricFilter).optional().describe("AND-ed metric filters (post-aggregation)."),
          limit: z.number().int().min(1).max(10000).default(50),
          offset: z.number().int().min(0).default(0).describe("Skip this many rows (pagination)."),
        })).min(1).max(5),
      },
    },
    tool(async (args) => {
      const res = await analyticsData().properties.batchRunReports({
        property: propertyName(args.propertyId),
        requestBody: { requests: args.reports.map((r) => ({ dateRanges: [{ startDate: r.startDate, endDate: r.endDate }], dimensions: r.dimensions.map((name) => ({ name })), metrics: r.metrics.map((name) => ({ name })), dimensionFilter: buildDimensionFilter(r.dimensionFilters, r.filterLogic), metricFilter: buildMetricFilter(r.metricFilters), limit: String(r.limit), offset: String(r.offset), orderBys: [{ metric: { metricName: r.metrics[0] }, desc: true }], metricAggregations: ["TOTAL"] })) },
      });
      return { property: propertyName(args.propertyId), reports: (res.data.reports ?? []).map((rep, i) => ({ name: args.reports[i].name ?? `report ${i + 1}`, period: { start: args.reports[i].startDate, end: args.reports[i].endDate }, ...tabulate(rep) })) };
    }),
  );

  server.registerTool(
    "ga_run_funnel_report",
    {
      title: "GA4 funnel report",
      description:
        "Funnel (v1alpha): users reaching each step and drop-off between steps. Steps are event names with an optional page-path filter, e.g. [{name:'Tour page', event:'page_view', pagePathContains:'/tours/'}, {name:'Book', event:'click_book'}]. Open by default; closed=true requires entering at step 1. Optional breakdown dimension, nextAction (what abandoners did next) and TRENDED_FUNNEL (per-date) visualization.",
      inputSchema: {
        propertyId,
        steps: z.array(z.object({ name: z.string(), event: z.string().describe("Event name, e.g. page_view, view_item, purchase."), pagePathContains: z.string().optional().describe("Only count the event on pages whose path contains this.") })).min(2).max(10),
        startDate: z.string().default("28daysAgo"),
        endDate: z.string().default("yesterday"),
        closed: z.boolean().default(false),
        breakdown: z.string().optional().describe("Dimension to break the funnel down by, e.g. 'deviceCategory' or 'sessionDefaultChannelGroup'."),
        breakdownLimit: z.number().int().min(1).max(15).default(5).describe("Values kept for the breakdown dimension."),
        nextAction: z.string().optional().describe("Dimension showing what users did after each step, e.g. 'eventName' or 'unifiedPagePathScreen'; comes back in the visualization block."),
        nextActionLimit: z.number().int().min(1).max(15).default(5).describe("Next-action values kept per step."),
        visualization: z.enum(["STANDARD_FUNNEL", "TRENDED_FUNNEL"]).default("STANDARD_FUNNEL").describe("TRENDED_FUNNEL adds a date column so the funnel can be read per day."),
        dimensionFilters: z.array(simpleDimensionFilter).optional().describe("Restrict the funnel to a segment, e.g. sessionDefaultChannelGroup EXACT 'Organic Search'."),
        filterLogic,
        limit: z.number().int().min(1).max(10000).default(250).describe("Rows returned per sub-report."),
      },
    },
    tool(async (args) => {
      const auth = getAuth();
      const client = await auth.getClient();
      const stepFilter = (s: { event: string; pagePathContains?: string }) => {
        const eventFilter = { funnelFieldFilter: { fieldName: "eventName", stringFilter: { matchType: "EXACT", value: s.event } } };
        if (!s.pagePathContains) return { funnelFilterExpression: eventFilter };
        return { funnelFilterExpression: { andGroup: { expressions: [eventFilter, { funnelFieldFilter: { fieldName: "unifiedPagePathScreen", stringFilter: { matchType: "CONTAINS", value: s.pagePathContains, caseSensitive: false } } }] } } };
      };
      const body: Record<string, unknown> = {
        dateRanges: [{ startDate: args.startDate, endDate: args.endDate }],
        funnel: { isOpenFunnel: !args.closed, steps: args.steps.map((s) => ({ name: s.name, filterExpression: stepFilter(s).funnelFilterExpression })) },
        funnelVisualizationType: args.visualization,
        limit: String(args.limit),
        returnPropertyQuota: true,
      };
      if (args.breakdown) body.funnelBreakdown = { breakdownDimension: { name: args.breakdown }, limit: String(args.breakdownLimit) };
      if (args.nextAction) body.funnelNextAction = { nextActionDimension: { name: args.nextAction }, limit: String(args.nextActionLimit) };
      const dimensionFilter = buildDimensionFilter(args.dimensionFilters, args.filterLogic);
      if (dimensionFilter) body.dimensionFilter = dimensionFilter;
      type FunnelSub = {
        dimensionHeaders?: { name: string }[];
        metricHeaders?: { name: string }[];
        rows?: { dimensionValues?: { value: string }[]; metricValues?: { value: string }[] }[];
        metadata?: { samplingMetadatas?: { samplesReadCount?: string; samplingSpaceSize?: string }[] };
      };
      const res = await client.request<{ funnelTable?: FunnelSub; funnelVisualization?: FunnelSub; propertyQuota?: PropertyQuotaLike }>({ url: `https://analyticsdata.googleapis.com/v1alpha/${propertyName(args.propertyId)}:runFunnelReport`, method: "POST", data: body });
      const flatten = (t: FunnelSub | undefined) => {
        if (!t) return undefined;
        const dims = (t.dimensionHeaders ?? []).map((h) => h.name);
        // The alpha API repeats the metric headers; keep the first occurrence of each name.
        const mets = [...new Set((t.metricHeaders ?? []).map((h) => h.name))];
        const rows = (t.rows ?? []).map((r) => { const o: Record<string, unknown> = {}; dims.forEach((n, i) => (o[n] = r.dimensionValues?.[i]?.value)); mets.forEach((n, i) => { if (i < (r.metricValues?.length ?? 0)) o[n] = toNumber(r.metricValues?.[i]?.value); }); return o; });
        return { dimensions: dims, metrics: mets, rows };
      };
      const table = flatten(res.data.funnelTable) ?? { dimensions: [], metrics: [], rows: [] };
      // The visualization sub-report only adds something when a date or next-action column was asked for.
      const wantsVisualization = !!args.nextAction || args.visualization === "TRENDED_FUNNEL";
      return {
        property: propertyName(args.propertyId),
        period: { start: args.startDate, end: args.endDate },
        openFunnel: !args.closed,
        steps: args.steps.map((x) => x.name),
        ...table,
        visualization: wantsVisualization ? flatten(res.data.funnelVisualization) : undefined,
        dataQuality: dataQuality(res.data.funnelTable?.metadata),
        quota: quotaOf(res.data.propertyQuota),
        note: "activeUsers per step; completion rate and abandonments are relative to the previous step. visualization holds the per-date (TRENDED_FUNNEL) and next-action rows when they were requested.",
      };
    }),
  );

  server.registerTool(
    "ga_check_compatibility",
    {
      title: "Check dimension/metric compatibility",
      description: "Ask GA4 whether a set of dimensions and metrics can be queried together (some combinations are incompatible) and which additional fields are still compatible. Use before building an unusual ga_run_report.",
      inputSchema: { propertyId, dimensions: z.array(z.string()).default([]), metrics: z.array(z.string()).default([]), onlyIncompatible: z.boolean().default(true).describe("Return only fields flagged incompatible (default) instead of the full compatible lists.") },
    },
    tool(async (args) => {
      let d: analyticsdata_v1beta.Schema$CheckCompatibilityResponse;
      try {
        d = (await analyticsData().properties.checkCompatibility({ property: propertyName(args.propertyId), requestBody: { dimensions: args.dimensions.map((name) => ({ name })), metrics: args.metrics.map((name) => ({ name })), compatibilityFilter: args.onlyIncompatible ? "INCOMPATIBLE" : "COMPATIBILITY_UNSPECIFIED" } })).data;
      } catch (e) {
        const msg = (e as Error).message ?? "";
        if (/incompatible/i.test(msg)) return { property: propertyName(args.propertyId), requested: { dimensions: args.dimensions, metrics: args.metrics }, compatible: false, reason: "GA4 rejects this exact combination: " + msg.slice(0, 200), hint: "Remove one field at a time and re-check; source/medium dimensions cannot be combined with organicGoogleSearch* metrics, item* dimensions need item-scoped metrics." };
        throw e;
      }
      const pick = (list: { dimensionMetadata?: { apiName?: string | null } | null; metricMetadata?: { apiName?: string | null } | null; compatibility?: string | null }[] | undefined) => (list ?? []).map((x) => ({ name: x.dimensionMetadata?.apiName ?? x.metricMetadata?.apiName, compatibility: x.compatibility }));
      const all = [...pick(d.dimensionCompatibilities), ...pick(d.metricCompatibilities)];
      const requested = new Set([...args.dimensions, ...args.metrics]);
      const requestedIncompatible = all.filter((x) => x.compatibility === "INCOMPATIBLE" && requested.has(String(x.name))).map((x) => x.name);
      const othersIncompatible = all.filter((x) => x.compatibility === "INCOMPATIBLE" && !requested.has(String(x.name))).map((x) => x.name);
      return { property: propertyName(args.propertyId), requested: { dimensions: args.dimensions, metrics: args.metrics }, compatible: requestedIncompatible.length === 0, requestedIncompatible, otherFieldsNowIncompatible: othersIncompatible.length, otherFieldsNowIncompatibleSample: othersIncompatible.slice(0, 15), dimensions: args.onlyIncompatible ? undefined : pick(d.dimensionCompatibilities), metrics: args.onlyIncompatible ? undefined : pick(d.metricCompatibilities) };
    }),
  );

  server.registerTool(
    "ga_property_config",
    {
      title: "GA4 property configuration (read-only)",
      description: "Read a property's setup: details (time zone, currency, industry, created), data retention, data streams (with measurement IDs and enhanced-measurement settings for web streams), custom dimensions and metrics, key events (conversions), Google Ads links, audiences with the filters that define them, attribution model and lookback windows (why key events disagree with Search Console or Ads) and Google Signals state (what makes reports subject to thresholding). Optional sections: accessBindings (who has access), bigQueryLinks. Choose sections to keep the output small.",
      inputSchema: { propertyId, sections: z.array(z.enum(["details", "streams", "customDimensions", "customMetrics", "keyEvents", "adsLinks", "audiences", "retention", "attribution", "googleSignals", "accessBindings", "bigQueryLinks"])).default(["details", "streams", "customDimensions", "customMetrics", "keyEvents", "adsLinks", "audiences", "retention", "attribution", "googleSignals"]) },
    },
    tool(async (args) => {
      const name = propertyName(args.propertyId);
      const admin = analyticsAdmin();
      const alpha = google.analyticsadmin({ version: "v1alpha", auth: getAuth() });
      const want = new Set(args.sections);
      const out: Record<string, unknown> = { property: name };
      const tasks: Promise<void>[] = [];
      const failed = (key: string) => (e: unknown) => { out[key] = { error: (e as Error).message.slice(0, 200) }; };
      if (want.has("details")) tasks.push(admin.properties.get({ name }).then((r) => { out.details = { displayName: r.data.displayName, timeZone: r.data.timeZone, currencyCode: r.data.currencyCode, industryCategory: r.data.industryCategory, serviceLevel: r.data.serviceLevel, createTime: r.data.createTime, parent: r.data.parent }; }));
      if (want.has("retention")) tasks.push(admin.properties.getDataRetentionSettings({ name: `${name}/dataRetentionSettings` }).then((r) => { out.dataRetention = { eventDataRetention: r.data.eventDataRetention, resetUserDataOnNewActivity: r.data.resetUserDataOnNewActivity }; }));
      if (want.has("streams")) tasks.push(admin.properties.dataStreams.list({ parent: name }).then(async (r) => {
        const streams = await Promise.all((r.data.dataStreams ?? []).map(async (s) => {
          const base = { name: s.name, displayName: s.displayName, type: s.type, createTime: s.createTime, web: s.webStreamData ? { measurementId: s.webStreamData.measurementId, defaultUri: s.webStreamData.defaultUri } : undefined };
          if (s.type === "WEB_DATA_STREAM" && s.name) { try { const em = await alpha.properties.dataStreams.getEnhancedMeasurementSettings({ name: `${s.name}/enhancedMeasurementSettings` }); return { ...base, enhancedMeasurement: { enabled: em.data.streamEnabled, scrolls: em.data.scrollsEnabled, outboundClicks: em.data.outboundClicksEnabled, siteSearch: em.data.siteSearchEnabled, videoEngagement: em.data.videoEngagementEnabled, fileDownloads: em.data.fileDownloadsEnabled, pageChanges: em.data.pageChangesEnabled, formInteractions: em.data.formInteractionsEnabled } }; } catch { return base; } }
          return base;
        }));
        out.dataStreams = streams;
      }));
      if (want.has("customDimensions")) tasks.push(admin.properties.customDimensions.list({ parent: name, pageSize: 200 }).then((r) => { out.customDimensions = (r.data.customDimensions ?? []).map((d) => ({ parameterName: d.parameterName, displayName: d.displayName, scope: d.scope, description: d.description })); }));
      if (want.has("customMetrics")) tasks.push(admin.properties.customMetrics.list({ parent: name, pageSize: 200 }).then((r) => { out.customMetrics = (r.data.customMetrics ?? []).map((m) => ({ parameterName: m.parameterName, displayName: m.displayName, scope: m.scope, unit: m.measurementUnit })); }));
      if (want.has("keyEvents")) tasks.push(admin.properties.keyEvents.list({ parent: name, pageSize: 200 }).then((r) => { out.keyEvents = (r.data.keyEvents ?? []).map((k) => ({ eventName: k.eventName, countingMethod: k.countingMethod, custom: k.custom, createTime: k.createTime })); }));
      if (want.has("adsLinks")) tasks.push(admin.properties.googleAdsLinks.list({ parent: name }).then((r) => { out.googleAdsLinks = (r.data.googleAdsLinks ?? []).map((l) => ({ customerId: l.customerId, canManageClients: l.canManageClients, adsPersonalizationEnabled: l.adsPersonalizationEnabled, createTime: l.createTime })); }));
      if (want.has("audiences")) tasks.push(alpha.properties.audiences.list({ parent: name, pageSize: 200 }).then((r) => { out.audiences = (r.data.audiences ?? []).map((a) => ({ displayName: a.displayName, description: a.description, membershipDurationDays: a.membershipDurationDays, adsPersonalizationEnabled: a.adsPersonalizationEnabled, filterClauses: compactAudienceClauses(a.filterClauses) })); }).catch(failed("audiences")));
      if (want.has("attribution")) tasks.push(alpha.properties.getAttributionSettings({ name: `${name}/attributionSettings` }).then((r) => {
        out.attribution = {
          reportingAttributionModel: r.data.reportingAttributionModel,
          acquisitionConversionEventLookbackWindow: r.data.acquisitionConversionEventLookbackWindow,
          otherConversionEventLookbackWindow: r.data.otherConversionEventLookbackWindow,
          adsWebConversionDataExportScope: r.data.adsWebConversionDataExportScope,
          note: "GA4 credits key events with this model and lookback window; Search Console and Ads count with their own rules, which is the usual reason the numbers disagree.",
        };
      }).catch(failed("attribution")));
      if (want.has("googleSignals")) tasks.push(alpha.properties.getGoogleSignalsSettings({ name: `${name}/googleSignalsSettings` }).then((r) => {
        out.googleSignals = {
          state: r.data.state,
          consent: r.data.consent,
          note: r.data.state === "GOOGLE_SIGNALS_ENABLED" ? "Signals is on, so reports are subject to data thresholding: small rows are hidden (watch dataQuality on report results)." : undefined,
        };
      }).catch(failed("googleSignals")));
      if (want.has("accessBindings")) tasks.push(alpha.properties.accessBindings.list({ parent: name, pageSize: 200 }).then((r) => { out.accessBindings = (r.data.accessBindings ?? []).map((b) => ({ user: b.user, roles: b.roles })); }).catch(failed("accessBindings")));
      if (want.has("bigQueryLinks")) tasks.push(alpha.properties.bigQueryLinks.list({ parent: name, pageSize: 200 }).then((r) => { out.bigQueryLinks = (r.data.bigqueryLinks ?? []).map((l) => ({ project: l.project, datasetLocation: l.datasetLocation, dailyExportEnabled: l.dailyExportEnabled, streamingExportEnabled: l.streamingExportEnabled, freshDailyExportEnabled: l.freshDailyExportEnabled, includeAdvertisingId: l.includeAdvertisingId, excludedEvents: l.excludedEvents?.length ? l.excludedEvents : undefined, createTime: l.createTime })); }).catch(failed("bigQueryLinks")));
      await Promise.all(tasks);
      return out;
    }),
  );
  server.registerTool(
    "ga_create_custom_dimension",
    {
      title: "Register GA4 custom dimensions",
      description:
        "Register event parameters (or user properties) as custom dimensions so GA4 keeps their values and reports can use them (customEvent:<parameter>, customUser:<property>). GA4 discards the values of unregistered parameters and never backfills, so register them as soon as the site starts sending them. Check ga_property_config customDimensions first: a dimension cannot be deleted through the API, only archived in the GA4 UI, and a standard property allows 50 event-scoped and 25 user-scoped. Parameters already registered with the same scope are skipped, not duplicated. dryRun shows what exists and what would be created.",
      inputSchema: {
        propertyId,
        dimensions: z
          .array(
            z.object({
              parameterName: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/).max(40).describe("Parameter name exactly as sent to gtag, e.g. 'link_location' (letters, digits, underscores; starts with a letter; at most 40 characters, 24 for USER scope)."),
              displayName: z.string().min(1).max(82).optional().describe("Name shown in reports; defaults to the parameter name."),
              scope: z.enum(["EVENT", "USER", "ITEM"]).default("EVENT").describe("EVENT for event parameters, USER for user properties, ITEM for e-commerce item parameters."),
              description: z.string().max(150).optional().describe("Shown in the GA4 admin list; say which site code sends the parameter."),
            }),
          )
          .min(1)
          .max(20)
          .describe("Dimensions to register in this property."),
        dryRun: z.boolean().default(false).describe("List existing dimensions and the ones that would be created, without creating anything."),
      },
    },
    tool(async (args) => {
      const parent = propertyName(args.propertyId);
      const admin = analyticsAdmin();
      const existing = (await admin.properties.customDimensions.list({ parent, pageSize: 200 })).data.customDimensions ?? [];
      const key = (p: string | null | undefined, s: string | null | undefined) => `${s ?? "EVENT"}:${p}`;
      const have = new Map(existing.map((d) => [key(d.parameterName, d.scope), d]));
      const results: Record<string, unknown>[] = [];
      for (const d of args.dimensions) {
        if (d.scope === "USER" && d.parameterName.length > 24) {
          results.push({ parameterName: d.parameterName, scope: d.scope, status: "rejected", reason: "user-scoped parameter names are limited to 24 characters" });
          continue;
        }
        const dup = have.get(key(d.parameterName, d.scope));
        if (dup) {
          results.push({ parameterName: d.parameterName, scope: d.scope, status: "exists", displayName: dup.displayName, name: dup.name });
          continue;
        }
        const body = { parameterName: d.parameterName, displayName: d.displayName ?? d.parameterName, scope: d.scope, description: d.description };
        if (args.dryRun) {
          results.push({ ...body, status: "would create" });
          continue;
        }
        const r = await admin.properties.customDimensions.create({ parent, requestBody: body });
        have.set(key(d.parameterName, d.scope), r.data);
        results.push({ ...body, status: "created", name: r.data.name });
      }
      const registered: Record<string, number> = { EVENT: 0, USER: 0, ITEM: 0 };
      for (const d of have.values()) registered[d.scope ?? "EVENT"] = (registered[d.scope ?? "EVENT"] ?? 0) + 1;
      return {
        property: parent,
        dryRun: args.dryRun || undefined,
        results,
        registered,
        limits: { EVENT: 50, USER: 25, ITEM: 10 },
        note: args.dryRun ? undefined : "Values are kept from now on; a new dimension can take up to 48 hours to show in reports, and ga_get_metadata lists it sooner.",
      };
    }),
  );
  server.registerTool(
    "ga_create_key_event",
    {
      title: "Mark GA4 events as key events",
      description:
        "Mark events as key events (conversions) in a GA4 property, so they count in keyEvents metrics, conversion reports and Google Ads imports. The GA4 UI only offers a star next to events that have already appeared in the last days, so a freshly instrumented event has to wait for traffic; the API registers it at once, with the counting method chosen here. Events already marked are skipped. A standard property allows 30 key events; check ga_property_config keyEvents first. dryRun shows what exists and what would be created.",
      inputSchema: {
        propertyId,
        events: z
          .array(
            z.object({
              eventName: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/).max(40).describe("Event name exactly as sent to gtag, e.g. 'whatsapp_click'."),
              countingMethod: z.enum(["ONCE_PER_EVENT", "ONCE_PER_SESSION"]).default("ONCE_PER_EVENT").describe("ONCE_PER_EVENT counts every occurrence (purchases, leads); ONCE_PER_SESSION counts at most one per session (sign-ups, contact clicks)."),
            }),
          )
          .min(1)
          .max(20)
          .describe("Events to mark as key events in this property."),
        dryRun: z.boolean().default(false).describe("List existing key events and the ones that would be created, without creating anything."),
      },
    },
    tool(async (args) => {
      const parent = propertyName(args.propertyId);
      const admin = analyticsAdmin();
      const existing = (await admin.properties.keyEvents.list({ parent, pageSize: 200 })).data.keyEvents ?? [];
      const have = new Map(existing.map((k) => [k.eventName ?? "", k]));
      const results: Record<string, unknown>[] = [];
      for (const e of args.events) {
        const dup = have.get(e.eventName);
        if (dup) {
          results.push({ eventName: e.eventName, status: "exists", countingMethod: dup.countingMethod, name: dup.name });
          continue;
        }
        if (args.dryRun) {
          results.push({ eventName: e.eventName, countingMethod: e.countingMethod, status: "would create" });
          continue;
        }
        const r = await admin.properties.keyEvents.create({ parent, requestBody: { eventName: e.eventName, countingMethod: e.countingMethod } });
        have.set(e.eventName, r.data);
        results.push({ eventName: e.eventName, countingMethod: e.countingMethod, status: "created", name: r.data.name });
      }
      return {
        property: parent,
        dryRun: args.dryRun || undefined,
        results,
        keyEvents: have.size,
        limit: 30,
        note: args.dryRun ? undefined : "Counts from now on; past occurrences are not re-counted. Google Ads conversions import separately.",
      };
    }),
  );
}
