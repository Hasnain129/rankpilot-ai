import type {
  GscChartGranularity,
  GscDailyMetricPoint,
  GscHistoricalSnapshot,
  GscOpportunity,
  GscOpportunityThresholds,
  GscPagePerformanceRow,
  GscPerformanceAlert,
  GscPositionBuckets,
  GscQueryMonitorRow,
  GscQueryPagePair,
  GscSnapshot,
} from '../types';

export const GSC_DEFAULT_DELAY_NOTE =
  'Google Search Console telemetry typically lags 2–3 days behind real-time search activity and reflects aggregated Search Console telemetry rather than live SERP scraping.';

export const DEFAULT_GSC_OPPORTUNITY_THRESHOLDS: GscOpportunityThresholds = {
  minImpressionsCtr: 200,
  maxCtrPct: 2.5,
  pageOneMinPosition: 11,
  pageOneMaxPosition: 20,
  minImpressionsPageOne: 100,
  positionDropDelta: 3.0,
  minImpressionsDrop: 100,
  clickDropPct: 25,
  minPrevClicksForDrop: 20,
  growingClickGainPct: 30,
  minCurrentClicksGrowing: 15,
  cannibalizationMinImpressionsPerPage: 40,
};

export function normalizeGscThresholds(
  partial?: Partial<GscOpportunityThresholds> | null
): GscOpportunityThresholds {
  const num = (v: unknown, fallback: number, min: number, max: number) => {
    const n = typeof v === 'number' && Number.isFinite(v) ? v : fallback;
    return Math.max(min, Math.min(max, n));
  };
  return {
    minImpressionsCtr: Math.round(num(partial?.minImpressionsCtr, DEFAULT_GSC_OPPORTUNITY_THRESHOLDS.minImpressionsCtr, 10, 100000)),
    maxCtrPct: Number(num(partial?.maxCtrPct, DEFAULT_GSC_OPPORTUNITY_THRESHOLDS.maxCtrPct, 0.1, 25).toFixed(2)),
    pageOneMinPosition: Number(num(partial?.pageOneMinPosition, DEFAULT_GSC_OPPORTUNITY_THRESHOLDS.pageOneMinPosition, 4, 30).toFixed(1)),
    pageOneMaxPosition: Number(num(partial?.pageOneMaxPosition, DEFAULT_GSC_OPPORTUNITY_THRESHOLDS.pageOneMaxPosition, 10, 50).toFixed(1)),
    minImpressionsPageOne: Math.round(num(partial?.minImpressionsPageOne, DEFAULT_GSC_OPPORTUNITY_THRESHOLDS.minImpressionsPageOne, 10, 100000)),
    positionDropDelta: Number(num(partial?.positionDropDelta, DEFAULT_GSC_OPPORTUNITY_THRESHOLDS.positionDropDelta, 0.5, 50).toFixed(1)),
    minImpressionsDrop: Math.round(num(partial?.minImpressionsDrop, DEFAULT_GSC_OPPORTUNITY_THRESHOLDS.minImpressionsDrop, 10, 100000)),
    clickDropPct: Math.round(num(partial?.clickDropPct, DEFAULT_GSC_OPPORTUNITY_THRESHOLDS.clickDropPct, 5, 95)),
    minPrevClicksForDrop: Math.round(num(partial?.minPrevClicksForDrop, DEFAULT_GSC_OPPORTUNITY_THRESHOLDS.minPrevClicksForDrop, 1, 100000)),
    growingClickGainPct: Math.round(num(partial?.growingClickGainPct, DEFAULT_GSC_OPPORTUNITY_THRESHOLDS.growingClickGainPct, 5, 500)),
    minCurrentClicksGrowing: Math.round(num(partial?.minCurrentClicksGrowing, DEFAULT_GSC_OPPORTUNITY_THRESHOLDS.minCurrentClicksGrowing, 1, 100000)),
    cannibalizationMinImpressionsPerPage: Math.round(
      num(partial?.cannibalizationMinImpressionsPerPage, DEFAULT_GSC_OPPORTUNITY_THRESHOLDS.cannibalizationMinImpressionsPerPage, 10, 50000)
    ),
  };
}

export interface WeightedGscMetrics {
  totalClicks: number;
  totalImpressions: number;
  weightedCtr: number;
  weightedAvgPosition: number;
}

/**
 * Computes true weighted CTR (sum clicks / sum impressions * 100)
 * and impression-weighted average search position. Never averages pre-averaged rows.
 */
export function computeWeightedGscMetrics(
  rows: Array<{ clicks?: number; impressions?: number; position?: number }>
): WeightedGscMetrics {
  let totalClicks = 0;
  let totalImpressions = 0;
  let weightedPosNum = 0;
  let weightedPosDenom = 0;

  for (const row of rows) {
    const clicks = Math.max(0, Math.trunc(Number(row.clicks) || 0));
    const impressions = Math.max(0, Math.trunc(Number(row.impressions) || 0));
    const position = Number(row.position) || 0;
    totalClicks += clicks;
    totalImpressions += impressions;
    if (impressions > 0 && position > 0) {
      weightedPosNum += position * impressions;
      weightedPosDenom += impressions;
    }
  }

  const weightedCtr =
    totalImpressions > 0 ? Number(((totalClicks / totalImpressions) * 100).toFixed(2)) : 0;
  const weightedAvgPosition =
    weightedPosDenom > 0 ? Number((weightedPosNum / weightedPosDenom).toFixed(1)) : 0;

  return {
    totalClicks,
    totalImpressions,
    weightedCtr,
    weightedAvgPosition,
  };
}

function getIsoWeekKey(isoDate: string): string {
  const parsed = Date.parse(`${isoDate}T00:00:00Z`);
  if (!Number.isFinite(parsed)) return isoDate.slice(0, 7);
  const d = new Date(parsed);
  const day = d.getUTCDay() || 7; // Mon=1..Sun=7
  d.setUTCDate(d.getUTCDate() + 1 - day); // Monday of that week
  return d.toISOString().slice(0, 10);
}

/**
 * Rolls up daily series into daily, weekly (week starting Monday), or monthly buckets
 * while preserving exact weighted CTR & weighted average position per bucket.
 */
export function aggregateGscDailySeries(
  dailySeries: GscDailyMetricPoint[],
  granularity: GscChartGranularity
): Array<GscDailyMetricPoint & { label: string }> {
  const sorted = [...dailySeries].sort((a, b) => a.date.localeCompare(b.date));
  if (granularity === 'daily') {
    return sorted.map((d) => ({ ...d, label: d.date.slice(5) }));
  }

  const buckets = new Map<
    string,
    { clicks: number; impressions: number; posWeightedSum: number; posDenom: number }
  >();

  for (const pt of sorted) {
    const key = granularity === 'weekly' ? getIsoWeekKey(pt.date) : pt.date.slice(0, 7);
    const cur = buckets.get(key) || { clicks: 0, impressions: 0, posWeightedSum: 0, posDenom: 0 };
    const imp = Math.max(0, Math.trunc(pt.impressions || 0));
    const clk = Math.max(0, Math.trunc(pt.clicks || 0));
    cur.clicks += clk;
    cur.impressions += imp;
    if (imp > 0 && (pt.position || 0) > 0) {
      cur.posWeightedSum += pt.position * imp;
      cur.posDenom += imp;
    }
    buckets.set(key, cur);
  }

  return Array.from(buckets.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, agg]) => ({
      date: key,
      label: granularity === 'weekly' ? `Wk ${key.slice(5)}` : key,
      clicks: agg.clicks,
      impressions: agg.impressions,
      ctr: agg.impressions > 0 ? Number(((agg.clicks / agg.impressions) * 100).toFixed(2)) : 0,
      position: agg.posDenom > 0 ? Number((agg.posWeightedSum / agg.posDenom).toFixed(1)) : 0,
    }));
}

export function computeGscPositionBuckets(
  rows: Array<{ position?: number | null }>
): GscPositionBuckets {
  let top3 = 0;
  let top4to10 = 0;
  let top11to20 = 0;
  let top21to100 = 0;
  for (const row of rows) {
    const pos = Number(row.position) || 0;
    if (pos <= 0 || pos > 100) continue;
    if (pos <= 3.4) top3 += 1;
    else if (pos <= 10.4) top4to10 += 1;
    else if (pos <= 20.4) top11to20 += 1;
    else top21to100 += 1;
  }
  return {
    top3,
    top4to10,
    top11to20,
    top21to100,
    totalRanked: top3 + top4to10 + top11to20 + top21to100,
  };
}

export function computePeriodDelta(
  current: number | null | undefined,
  previous: number | null | undefined,
  options?: { lowerIsBetter?: boolean }
): {
  available: boolean;
  absoluteDelta: number | null;
  pctDelta: number | null;
  improved: boolean | null;
} {
  if (
    current === null ||
    current === undefined ||
    !Number.isFinite(current) ||
    previous === null ||
    previous === undefined ||
    !Number.isFinite(previous)
  ) {
    return { available: false, absoluteDelta: null, pctDelta: null, improved: null };
  }
  const lowerIsBetter = Boolean(options?.lowerIsBetter);
  const absoluteDelta = lowerIsBetter
    ? Number((previous - current).toFixed(2)) // positive = moved closer to #1
    : Number((current - previous).toFixed(2));
  const pctDelta =
    previous !== 0
      ? Number((((current - previous) / Math.abs(previous)) * 100).toFixed(1))
      : null;
  const improved = absoluteDelta === 0 ? null : absoluteDelta > 0;
  return { available: true, absoluteDelta, pctDelta, improved };
}

/**
 * Deterministic SEO Opportunity Detector on real Search Console telemetry.
 * Explicitly separates observations, thresholds, comparison windows, and limitations.
 */
export function detectGscOpportunities(
  snapshot: Pick<
    GscHistoricalSnapshot,
    'dateRangeStart' | 'dateRangeEnd' | 'prevRangeStart' | 'prevRangeEnd' | 'topQueries' | 'topPages' | 'queryPagePairs'
  >,
  rawThresholds?: Partial<GscOpportunityThresholds> | null
): GscOpportunity[] {
  const th = normalizeGscThresholds(rawThresholds);
  const periodLabel = `${snapshot.dateRangeStart}..${snapshot.dateRangeEnd}`;
  const comparisonLabel =
    snapshot.prevRangeStart && snapshot.prevRangeEnd
      ? `${periodLabel} vs ${snapshot.prevRangeStart}..${snapshot.prevRangeEnd}`
      : periodLabel;

  const opps: GscOpportunity[] = [];

  for (const q of snapshot.topQueries || []) {
    // 1. High impressions, low CTR
    if (q.impressions >= th.minImpressionsCtr && q.ctr < th.maxCtrPct && q.position > 0 && q.position <= 20) {
      opps.push({
        id: `opp_ctr_${q.query.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 48)}`,
        type: 'high_impressions_low_ctr',
        label: 'High Impressions, Low CTR',
        severity: q.impressions >= th.minImpressionsCtr * 3 ? 'High' : 'Medium',
        targetKind: 'query',
        query: q.query,
        page: q.primaryPage || undefined,
        impressions: q.impressions,
        clicks: q.clicks,
        ctr: q.ctr,
        position: q.position,
        deltaLabel: `${q.ctr.toFixed(2)}% CTR (< ${th.maxCtrPct}% threshold)`,
        comparisonPeriod: periodLabel,
        evidenceSummary: `${q.impressions.toLocaleString()} impressions, ${q.clicks.toLocaleString()} clicks, ${q.ctr.toFixed(2)}% CTR at avg pos #${q.position.toFixed(1)}.`,
        limitationNote: 'Aggregated GSC telemetry; SERP layout features (ads/AI Overviews/rich snippets) may affect CTR.',
        recommendedAction: 'Test a more compelling title tag and meta description aligned with query intent.',
        suggestedTargetModule: 'on-page-seo',
      });
    }

    // 2. Approaching Page 1 (e.g. pos 11-20)
    if (
      q.impressions >= th.minImpressionsPageOne &&
      q.position >= th.pageOneMinPosition &&
      q.position <= th.pageOneMaxPosition
    ) {
      opps.push({
        id: `opp_p1_${q.query.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 48)}`,
        type: 'approaching_page_1',
        label: 'Approaching Page 1',
        severity: q.impressions >= th.minImpressionsPageOne * 4 ? 'High' : 'Medium',
        targetKind: 'query',
        query: q.query,
        page: q.primaryPage || undefined,
        impressions: q.impressions,
        clicks: q.clicks,
        ctr: q.ctr,
        position: q.position,
        deltaLabel: `Avg Pos #${q.position.toFixed(1)}`,
        comparisonPeriod: periodLabel,
        evidenceSummary: `Ranks at #${q.position.toFixed(1)} with ${q.impressions.toLocaleString()} impressions and ${q.clicks.toLocaleString()} clicks.`,
        limitationNote: 'GSC average position reflects all impressions across queries/devices in the selected window.',
        recommendedAction: 'Strengthen on-page topical depth, headings, and internal links pointing to the ranking URL.',
        suggestedTargetModule: q.primaryPage ? 'on-page-seo' : 'article-writer',
      });
    }

    // 3. Significant position decline
    if (
      q.impressions >= th.minImpressionsDrop &&
      q.positionDelta !== null &&
      q.positionDelta <= -th.positionDropDelta &&
      q.prevPosition !== null
    ) {
      opps.push({
        id: `opp_posdrop_${q.query.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 48)}`,
        type: 'position_decline',
        label: 'Position Decline',
        severity: Math.abs(q.positionDelta) >= th.positionDropDelta * 2 ? 'High' : 'Medium',
        targetKind: 'query',
        query: q.query,
        page: q.primaryPage || undefined,
        impressions: q.impressions,
        clicks: q.clicks,
        ctr: q.ctr,
        position: q.position,
        deltaLabel: `${q.positionDelta.toFixed(1)} pos (#${q.prevPosition.toFixed(1)} → #${q.position.toFixed(1)})`,
        comparisonPeriod: comparisonLabel,
        evidenceSummary: `Dropped ${Math.abs(q.positionDelta).toFixed(1)} positions vs previous period with ${q.impressions.toLocaleString()} impressions.`,
        limitationNote: 'Verify whether ranking shifts reflect seasonality, indexing changes, or competitor updates.',
        recommendedAction: 'Audit page freshness, technical health, and internal anchor coverage.',
        suggestedTargetModule: q.primaryPage ? 'website-audit' : 'rank-tracker',
      });
    }

    // 4. Declining clicks
    if (
      q.prevClicks !== null &&
      q.prevClicks >= th.minPrevClicksForDrop &&
      q.clickDelta !== null &&
      q.clickDelta < 0
    ) {
      const dropPct = Math.abs((q.clickDelta / q.prevClicks) * 100);
      if (dropPct >= th.clickDropPct) {
        opps.push({
          id: `opp_clkdrop_${q.query.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 48)}`,
          type: 'click_decline',
          label: 'Declining Clicks',
          severity: dropPct >= 45 ? 'High' : 'Medium',
          targetKind: 'query',
          query: q.query,
          page: q.primaryPage || undefined,
          impressions: q.impressions,
          clicks: q.clicks,
          ctr: q.ctr,
          position: q.position,
          deltaLabel: `-${Math.round(dropPct)}% (${q.prevClicks} → ${q.clicks} clicks)`,
          comparisonPeriod: comparisonLabel,
          evidenceSummary: `Clicks fell from ${q.prevClicks.toLocaleString()} to ${q.clicks.toLocaleString()} (-${Math.round(dropPct)}%).`,
          limitationNote: 'Compares equal-length prior period; check seasonality before major rewrites.',
          recommendedAction: 'Review SERP snippet competitiveness and page engagement.',
          suggestedTargetModule: 'on-page-seo',
        });
      }
    }

    // 5. Growing keyword momentum
    if (
      q.prevClicks !== null &&
      q.prevClicks > 0 &&
      q.clicks >= th.minCurrentClicksGrowing &&
      q.clickDelta !== null &&
      q.clickDelta > 0
    ) {
      const gainPct = (q.clickDelta / q.prevClicks) * 100;
      if (gainPct >= th.growingClickGainPct) {
        opps.push({
          id: `opp_grow_${q.query.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 48)}`,
          type: 'growing_keyword',
          label: 'Growing Keyword Opportunity',
          severity: 'Low',
          targetKind: 'query',
          query: q.query,
          page: q.primaryPage || undefined,
          impressions: q.impressions,
          clicks: q.clicks,
          ctr: q.ctr,
          position: q.position,
          deltaLabel: `+${Math.round(gainPct)}% clicks (${q.prevClicks} → ${q.clicks})`,
          comparisonPeriod: comparisonLabel,
          evidenceSummary: `Clicks grew +${Math.round(gainPct)}% with ${q.impressions.toLocaleString()} impressions at pos #${q.position.toFixed(1)}.`,
          limitationNote: 'Rising clicks indicate demand momentum; track keyword consistently.',
          recommendedAction: 'Create supporting cluster content or optimize conversion CTAs on this landing page.',
          suggestedTargetModule: 'article-writer',
        });
      }
    }
  }

  // 6 & 7. Page-level opportunities (underperforming & high-impression low-click pages)
  for (const p of snapshot.topPages || []) {
    if (p.impressions >= th.minImpressionsCtr && p.ctr < th.maxCtrPct) {
      opps.push({
        id: `opp_page_ctr_${p.page.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(-48)}`,
        type: 'high_impression_low_click_page',
        label: 'High-Impression, Low-Click Page',
        severity: p.impressions >= th.minImpressionsCtr * 4 ? 'High' : 'Medium',
        targetKind: 'page',
        page: p.page,
        impressions: p.impressions,
        clicks: p.clicks,
        ctr: p.ctr,
        position: p.position,
        deltaLabel: `${p.ctr.toFixed(2)}% CTR (${p.clicks}/${p.impressions})`,
        comparisonPeriod: periodLabel,
        evidenceSummary: `Landing page earned ${p.impressions.toLocaleString()} impressions but only ${p.clicks.toLocaleString()} clicks (${p.ctr.toFixed(2)}% CTR).`,
        limitationNote: 'Aggregated across all queries driving impressions to this URL.',
        recommendedAction: 'Audit page title, meta description, schema rich results, and search intent match.',
        suggestedTargetModule: 'on-page-seo',
      });
    } else if (
      p.prevClicks !== null &&
      p.prevClicks >= th.minPrevClicksForDrop &&
      p.clickDelta !== null &&
      p.clickDelta < 0 &&
      Math.abs((p.clickDelta / p.prevClicks) * 100) >= th.clickDropPct
    ) {
      const dropPct = Math.round(Math.abs((p.clickDelta / p.prevClicks) * 100));
      opps.push({
        id: `opp_page_drop_${p.page.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(-48)}`,
        type: 'underperforming_page',
        label: 'Declining Landing Page',
        severity: dropPct >= 40 ? 'High' : 'Medium',
        targetKind: 'page',
        page: p.page,
        impressions: p.impressions,
        clicks: p.clicks,
        ctr: p.ctr,
        position: p.position,
        deltaLabel: `-${dropPct}% clicks (${p.prevClicks} → ${p.clicks})`,
        comparisonPeriod: comparisonLabel,
        evidenceSummary: `Page clicks dropped ${dropPct}% vs prior period; avg position is #${p.position.toFixed(1)}.`,
        limitationNote: 'Review technical status, indexing, and GA4 engagement before making structural edits.',
        recommendedAction: 'Run a Website Audit and review content freshness in Content Management.',
        suggestedTargetModule: 'website-audit',
      });
    }
  }

  // 8. Candidate keyword cannibalization (multi-page impressions for the same query)
  const pairsByQuery = new Map<string, GscQueryPagePair[]>();
  for (const pair of snapshot.queryPagePairs || []) {
    if (pair.impressions < th.cannibalizationMinImpressionsPerPage) continue;
    const key = pair.query.trim().toLowerCase();
    if (!key) continue;
    const list = pairsByQuery.get(key) || [];
    list.push(pair);
    pairsByQuery.set(key, list);
  }
  for (const [key, list] of pairsByQuery.entries()) {
    const distinctPages = new Map<string, GscQueryPagePair>();
    for (const item of list) {
      const normalizedUrl = item.page.replace(/\/$/, '');
      if (!distinctPages.has(normalizedUrl) || item.impressions > distinctPages.get(normalizedUrl)!.impressions) {
        distinctPages.set(normalizedUrl, item);
      }
    }
    if (distinctPages.size >= 2) {
      const sortedPages = Array.from(distinctPages.values()).sort((a, b) => b.impressions - a.impressions);
      const totalImpr = sortedPages.reduce((s, r) => s + r.impressions, 0);
      const totalClk = sortedPages.reduce((s, r) => s + r.clicks, 0);
      const weighted = computeWeightedGscMetrics(sortedPages);
      opps.push({
        id: `opp_cannibal_${key.replace(/[^a-z0-9]+/g, '_').slice(0, 48)}`,
        type: 'candidate_cannibalization',
        label: 'Candidate Cannibalization (Investigate)',
        severity: sortedPages.length >= 3 || totalImpr >= th.cannibalizationMinImpressionsPerPage * 5 ? 'High' : 'Medium',
        targetKind: 'query_group',
        query: sortedPages[0].query,
        page: sortedPages[0].page,
        competingPages: sortedPages.slice(0, 5).map((p) => ({
          page: p.page,
          clicks: p.clicks,
          impressions: p.impressions,
          ctr: p.ctr,
          position: p.position,
        })),
        impressions: totalImpr,
        clicks: totalClk,
        ctr: weighted.weightedCtr,
        position: weighted.weightedAvgPosition,
        deltaLabel: `${sortedPages.length} URLs sharing impressions`,
        comparisonPeriod: periodLabel,
        evidenceSummary: `Query "${sortedPages[0].query}" recorded significant impressions across ${sortedPages.length} URLs (${sortedPages
          .slice(0, 2)
          .map((p) => `${p.page.replace(/^https?:\/\/[^/]+/, '') || '/'} (#${p.position.toFixed(1)}, ${p.impressions} impr)`)
          .join(' vs ')}).`,
        limitationNote:
          'Candidate signal only — multiple ranking URLs can reflect valid sitelinks or varied intent. Inspect pages before consolidating.',
        recommendedAction: 'Compare intent and canonicals across competing URLs; consolidate or differentiate targeting.',
        suggestedTargetModule: 'content-management',
      });
    }
  }

  const severityRank: Record<GscOpportunity['severity'], number> = { High: 3, Medium: 2, Low: 1 };
  return opps
    .sort((a, b) => severityRank[b.severity] - severityRank[a.severity] || b.impressions - a.impressions)
    .slice(0, 60);
}

/**
 * Generates deterministic persisted alert candidates from a verified GSC snapshot.
 * Uses stable dedupKey values so repeated or concurrent syncs update rather than duplicate alerts.
 */
export function evaluateGscPerformanceAlerts(
  snapshot: Pick<
    GscHistoricalSnapshot,
    | 'id'
    | 'websiteId'
    | 'dateRangeStart'
    | 'dateRangeEnd'
    | 'prevRangeStart'
    | 'prevRangeEnd'
    | 'totalClicks'
    | 'totalImpressions'
    | 'weightedCtr'
    | 'weightedAvgPosition'
    | 'prevClicks'
    | 'prevImpressions'
    | 'prevWeightedCtr'
    | 'prevWeightedAvgPosition'
    | 'topQueries'
    | 'topPages'
    | 'dataFreshness'
    | 'syncedAt'
  >
): Array<Omit<GscPerformanceAlert, 'id' | 'ownerId' | 'createdAt' | 'updatedAt' | 'revision'>> {
  const candidates: Array<
    Omit<GscPerformanceAlert, 'id' | 'ownerId' | 'createdAt' | 'updatedAt' | 'revision'>
  > = [];
  const periodLabel =
    snapshot.prevRangeStart && snapshot.prevRangeEnd
      ? `${snapshot.dateRangeStart}..${snapshot.dateRangeEnd} vs ${snapshot.prevRangeStart}..${snapshot.prevRangeEnd}`
      : `${snapshot.dateRangeStart}..${snapshot.dateRangeEnd}`;

  // 1. Site-wide click / traffic decline
  if (
    snapshot.prevClicks !== null &&
    snapshot.prevClicks >= 25 &&
    snapshot.totalClicks < snapshot.prevClicks
  ) {
    const pctDrop = ((snapshot.prevClicks - snapshot.totalClicks) / snapshot.prevClicks) * 100;
    if (pctDrop >= 20) {
      candidates.push({
        websiteId: snapshot.websiteId,
        snapshotId: snapshot.id,
        alertType: 'traffic_decline',
        severity: pctDrop >= 40 ? 'Critical' : 'High',
        status: 'unread',
        dedupKey: `${snapshot.websiteId}:traffic_decline:site`,
        title: `Organic Search clicks dropped ${Math.round(pctDrop)}%`,
        summary: `Verified GSC clicks declined from ${snapshot.prevClicks.toLocaleString()} to ${snapshot.totalClicks.toLocaleString()} (-${Math.round(pctDrop)}%) across ${snapshot.dateRangeStart}..${snapshot.dateRangeEnd}.`,
        targetQuery: '',
        targetPage: '',
        comparisonPeriod: periodLabel,
        evidence: {
          currentValue: snapshot.totalClicks,
          previousValue: snapshot.prevClicks,
          deltaLabel: `-${Math.round(pctDrop)}%`,
          impressions: snapshot.totalImpressions,
          clicks: snapshot.totalClicks,
          position: snapshot.weightedAvgPosition,
          ctr: snapshot.weightedCtr,
        },
        recommendedAction: 'Inspect declining landing pages and queries in Search Console and check crawl/indexing health.',
        targetModule: 'search-console',
        detectedAt: snapshot.syncedAt,
        resolvedAt: null,
      });
    }
  }

  // 2. Site-wide CTR decline
  if (
    snapshot.prevWeightedCtr !== null &&
    snapshot.prevWeightedCtr >= 1.5 &&
    snapshot.totalImpressions >= 500
  ) {
    const ctrDrop = snapshot.prevWeightedCtr - snapshot.weightedCtr;
    if (ctrDrop >= 0.8 && ctrDrop / snapshot.prevWeightedCtr >= 0.2) {
      candidates.push({
        websiteId: snapshot.websiteId,
        snapshotId: snapshot.id,
        alertType: 'ctr_decline',
        severity: ctrDrop >= 1.5 ? 'High' : 'Medium',
        status: 'unread',
        dedupKey: `${snapshot.websiteId}:ctr_decline:site`,
        title: `Site weighted CTR dropped by ${ctrDrop.toFixed(2)} pts`,
        summary: `Weighted CTR moved from ${snapshot.prevWeightedCtr.toFixed(2)}% to ${snapshot.weightedCtr.toFixed(2)}% across ${snapshot.totalImpressions.toLocaleString()} impressions.`,
        targetQuery: '',
        targetPage: '',
        comparisonPeriod: periodLabel,
        evidence: {
          currentValue: snapshot.weightedCtr,
          previousValue: snapshot.prevWeightedCtr,
          deltaLabel: `-${ctrDrop.toFixed(2)}%`,
          impressions: snapshot.totalImpressions,
          clicks: snapshot.totalClicks,
          position: snapshot.weightedAvgPosition,
          ctr: snapshot.weightedCtr,
        },
        recommendedAction: 'Review top high-impression low-CTR queries and refresh title/meta snippets.',
        targetModule: 'on-page-seo',
        detectedAt: snapshot.syncedAt,
        resolvedAt: null,
      });
    }
  }

  // 3. Significant query position drops (top 3 worst high-impression drops)
  const droppedQueries = (snapshot.topQueries || [])
    .filter((q) => q.impressions >= 100 && q.positionDelta !== null && q.positionDelta <= -3.5)
    .sort((a, b) => (a.positionDelta || 0) - (b.positionDelta || 0))
    .slice(0, 3);
  for (const q of droppedQueries) {
    candidates.push({
      websiteId: snapshot.websiteId,
      snapshotId: snapshot.id,
      alertType: 'position_decline',
      severity: Math.abs(q.positionDelta || 0) >= 7 ? 'High' : 'Medium',
      status: 'unread',
      dedupKey: `${snapshot.websiteId}:position_decline:${q.query.toLowerCase().slice(0, 100)}`,
      title: `Ranking dropped for "${q.query}" (${q.positionDelta!.toFixed(1)} pos)`,
      summary: `Average position moved from #${q.prevPosition?.toFixed(1) ?? '—'} to #${q.position.toFixed(1)} with ${q.impressions.toLocaleString()} impressions.`,
      targetQuery: q.query,
      targetPage: q.primaryPage || '',
      comparisonPeriod: periodLabel,
      evidence: {
        currentValue: q.position,
        previousValue: q.prevPosition,
        deltaLabel: `${q.positionDelta!.toFixed(1)} pos`,
        impressions: q.impressions,
        clicks: q.clicks,
        position: q.position,
        ctr: q.ctr,
      },
      recommendedAction: 'Optimize the primary ranking page or inspect technical issues in Website Audit.',
      targetModule: q.primaryPage ? 'on-page-seo' : 'rank-tracker',
      detectedAt: snapshot.syncedAt,
      resolvedAt: null,
    });
  }

  // 4. Key landing page deterioration (top 3 worst high-impression/click page drops)
  const droppedPages = (snapshot.topPages || [])
    .filter(
      (p) =>
        p.prevClicks !== null &&
        p.prevClicks >= 20 &&
        p.clickDelta !== null &&
        p.clickDelta < 0 &&
        ((p.prevClicks - p.clicks) / p.prevClicks) * 100 >= 30
    )
    .sort((a, b) => (a.clickDelta || 0) - (b.clickDelta || 0))
    .slice(0, 3);
  for (const p of droppedPages) {
    const pct = Math.round(((p.prevClicks! - p.clicks) / p.prevClicks!) * 100);
    candidates.push({
      websiteId: snapshot.websiteId,
      snapshotId: snapshot.id,
      alertType: 'page_deterioration',
      severity: pct >= 50 ? 'High' : 'Medium',
      status: 'unread',
      dedupKey: `${snapshot.websiteId}:page_deterioration:${p.page.toLowerCase().slice(0, 110)}`,
      title: `Landing page clicks down ${pct}%`,
      summary: `${p.page} dropped from ${p.prevClicks!.toLocaleString()} to ${p.clicks.toLocaleString()} clicks (-${pct}%) at avg pos #${p.position.toFixed(1)}.`,
      targetQuery: p.topQueries?.[0]?.query || '',
      targetPage: p.page,
      comparisonPeriod: periodLabel,
      evidence: {
        currentValue: p.clicks,
        previousValue: p.prevClicks,
        deltaLabel: `-${pct}%`,
        impressions: p.impressions,
        clicks: p.clicks,
        position: p.position,
        ctr: p.ctr,
      },
      recommendedAction: 'Run Website Audit & On-Page SEO check on this landing page.',
      targetModule: 'website-audit',
      detectedAt: snapshot.syncedAt,
      resolvedAt: null,
    });
  }

  // 5. Growing keyword momentum alerts (top 2)
  const growingQueries = (snapshot.topQueries || [])
    .filter(
      (q) =>
        q.prevClicks !== null &&
        q.prevClicks >= 10 &&
        q.clicks >= 20 &&
        ((q.clicks - q.prevClicks) / q.prevClicks) * 100 >= 40
    )
    .sort((a, b) => (b.clickDelta || 0) - (a.clickDelta || 0))
    .slice(0, 2);
  for (const q of growingQueries) {
    const pct = Math.round(((q.clicks - q.prevClicks!) / q.prevClicks!) * 100);
    candidates.push({
      websiteId: snapshot.websiteId,
      snapshotId: snapshot.id,
      alertType: 'growing_opportunity',
      severity: 'Info',
      status: 'unread',
      dedupKey: `${snapshot.websiteId}:growing_opportunity:${q.query.toLowerCase().slice(0, 100)}`,
      title: `Growing keyword momentum: "${q.query}" (+${pct}%)`,
      summary: `Clicks increased from ${q.prevClicks!.toLocaleString()} to ${q.clicks.toLocaleString()} (+${pct}%) at avg position #${q.position.toFixed(1)}.`,
      targetQuery: q.query,
      targetPage: q.primaryPage || '',
      comparisonPeriod: periodLabel,
      evidence: {
        currentValue: q.clicks,
        previousValue: q.prevClicks,
        deltaLabel: `+${pct}%`,
        impressions: q.impressions,
        clicks: q.clicks,
        position: q.position,
        ctr: q.ctr,
      },
      recommendedAction: 'Expand topical cluster coverage or strengthen internal links for this winning query.',
      targetModule: 'article-writer',
      detectedAt: snapshot.syncedAt,
      resolvedAt: null,
    });
  }

  if (snapshot.dataFreshness === 'partial' || snapshot.dataFreshness === 'stale') {
    candidates.push({
      websiteId: snapshot.websiteId,
      snapshotId: snapshot.id,
      alertType: 'stale_data',
      severity: 'Low',
      status: 'unread',
      dedupKey: `${snapshot.websiteId}:stale_data:sync`,
      title: snapshot.dataFreshness === 'partial' ? 'Partial Search Console sync' : 'Search Console snapshot may be stale',
      summary:
        snapshot.dataFreshness === 'partial'
          ? 'One or more dimension requests returned partial results during the latest sync.'
          : 'Search Console snapshot data is older than expected; refresh when ready.',
      targetQuery: '',
      targetPage: '',
      comparisonPeriod: periodLabel,
      evidence: {
        currentValue: snapshot.totalClicks,
        previousValue: snapshot.prevClicks,
        deltaLabel: snapshot.dataFreshness,
        impressions: snapshot.totalImpressions,
        clicks: snapshot.totalClicks,
        position: snapshot.weightedAvgPosition,
        ctr: snapshot.weightedCtr,
      },
      recommendedAction: 'Trigger a manual Search Console refresh once Google Search Console OAuth is connected.',
      targetModule: 'search-console',
      detectedAt: snapshot.syncedAt,
      resolvedAt: null,
    });
  }

  return candidates;
}

/**
 * Normalizes a legacy `GscSnapshot` into the Phase 2.2 `GscHistoricalSnapshot` display shape
 * without fabricating any missing metrics.
 */
export function adaptLegacySnapshotToHistorical(snap: GscSnapshot): GscHistoricalSnapshot {
  const safeDaily = snap.dailySeries || [];
  const weighted = computeWeightedGscMetrics(
    safeDaily.length > 0
      ? safeDaily
      : [{ clicks: snap.totalClicks, impressions: snap.totalImpressions, position: snap.avgPosition }]
  );
  const topQueries: GscQueryMonitorRow[] = (snap.topQueries || []).map((q) => ({
    query: q.query,
    clicks: q.clicks,
    impressions: q.impressions,
    ctr: q.impressions > 0 ? Number(((q.clicks / q.impressions) * 100).toFixed(2)) : q.ctr,
    position: q.position,
    prevClicks: null,
    prevImpressions: null,
    prevCtr: null,
    prevPosition: null,
    positionDelta: null,
    clickDelta: null,
    primaryPage: '',
    statusTag: 'stable',
  }));
  const topPages: GscPagePerformanceRow[] = (snap.topPages || []).map((p) => ({
    page: p.page,
    clicks: p.clicks,
    impressions: p.impressions,
    ctr: p.impressions > 0 ? Number(((p.clicks / p.impressions) * 100).toFixed(2)) : p.ctr,
    position: p.position,
    prevClicks: null,
    prevImpressions: null,
    prevCtr: null,
    prevPosition: null,
    positionDelta: typeof p.positionDelta === 'number' && p.positionDelta !== 0 ? p.positionDelta : null,
    clickDelta: null,
    topQueries: [],
  }));
  return {
    id: snap.id,
    ownerId: snap.ownerId,
    websiteId: snap.websiteId,
    propertyUrl: snap.propertyUrl,
    searchType: 'web',
    datePreset: '28d',
    dateRangeStart: snap.dateRangeStart,
    dateRangeEnd: snap.dateRangeEnd,
    prevRangeStart: '',
    prevRangeEnd: '',
    yoyRangeStart: '',
    yoyRangeEnd: '',
    filters: { country: '', device: '', queryContains: '', pageContains: '' },
    totalClicks: snap.totalClicks,
    totalImpressions: snap.totalImpressions,
    weightedCtr: weighted.weightedCtr || snap.avgCtr,
    weightedAvgPosition: weighted.weightedAvgPosition || snap.avgPosition,
    prevClicks: typeof snap.prevClicks === 'number' ? snap.prevClicks : null,
    prevImpressions: typeof snap.prevImpressions === 'number' ? snap.prevImpressions : null,
    prevWeightedCtr: null,
    prevWeightedAvgPosition: null,
    yoyClicks: null,
    yoyImpressions: null,
    yoyWeightedCtr: null,
    yoyWeightedAvgPosition: null,
    dailySeries: snap.dailySeries || [],
    topQueries,
    topPages,
    topCountries: snap.topCountries || [],
    topDevices: snap.topDevices || [],
    queryPagePairs: [],
    positionBuckets: computeGscPositionBuckets(topQueries),
    dataFreshness: 'delayed_normal',
    reportingDelayNote: GSC_DEFAULT_DELAY_NOTE,
    partialWarnings: [],
    syncedAt: typeof snap.createdAt === 'string' ? snap.createdAt : `${snap.dateRangeEnd}T00:00:00Z`,
    createdAt: snap.createdAt,
  };
}

function escapeCsvCell(val: unknown): string {
  const s = val === null || val === undefined ? '' : String(val);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function buildGscPerformanceCsv(params: {
  scopeLabel: string;
  snapshot: GscHistoricalSnapshot;
  opportunities: GscOpportunity[];
  alerts: GscPerformanceAlert[];
}): string {
  const { scopeLabel, snapshot, opportunities, alerts } = params;
  const rows: string[][] = [
    ['Section', 'Item', 'Clicks', 'Impressions', 'CTR (%)', 'Avg Position', 'Comparison / Delta', 'Notes / Source'],
    [
      'Metadata',
      'Website / Scope',
      '',
      '',
      '',
      '',
      `${snapshot.dateRangeStart} to ${snapshot.dateRangeEnd}`,
      `${scopeLabel} · Property: ${snapshot.propertyUrl} · SearchType: ${snapshot.searchType}`,
    ],
    [
      'Metadata',
      'Freshness & Limitations',
      '',
      '',
      '',
      '',
      snapshot.dataFreshness,
      `${snapshot.reportingDelayNote} Synced at ${snapshot.syncedAt}.`,
    ],
    [
      'Summary',
      'Current Period Totals (Weighted)',
      String(snapshot.totalClicks),
      String(snapshot.totalImpressions),
      snapshot.weightedCtr.toFixed(2),
      snapshot.weightedAvgPosition > 0 ? snapshot.weightedAvgPosition.toFixed(1) : '—',
      `${snapshot.dateRangeStart}..${snapshot.dateRangeEnd}`,
      'Google Search Console Verified Telemetry',
    ],
  ];

  if (snapshot.prevClicks !== null || snapshot.prevImpressions !== null) {
    rows.push([
      'Summary',
      'Previous Period Totals (Weighted)',
      snapshot.prevClicks !== null ? String(snapshot.prevClicks) : '—',
      snapshot.prevImpressions !== null ? String(snapshot.prevImpressions) : '—',
      snapshot.prevWeightedCtr !== null ? snapshot.prevWeightedCtr.toFixed(2) : '—',
      snapshot.prevWeightedAvgPosition !== null ? snapshot.prevWeightedAvgPosition.toFixed(1) : '—',
      snapshot.prevRangeStart && snapshot.prevRangeEnd
        ? `${snapshot.prevRangeStart}..${snapshot.prevRangeEnd}`
        : 'Previous period',
      'Equal-length prior window',
    ]);
  }

  if (snapshot.yoyClicks !== null || snapshot.yoyImpressions !== null) {
    rows.push([
      'Summary',
      'Year-over-Year Period Totals',
      snapshot.yoyClicks !== null ? String(snapshot.yoyClicks) : '—',
      snapshot.yoyImpressions !== null ? String(snapshot.yoyImpressions) : '—',
      snapshot.yoyWeightedCtr !== null ? snapshot.yoyWeightedCtr.toFixed(2) : '—',
      snapshot.yoyWeightedAvgPosition !== null ? snapshot.yoyWeightedAvgPosition.toFixed(1) : '—',
      snapshot.yoyRangeStart && snapshot.yoyRangeEnd
        ? `${snapshot.yoyRangeStart}..${snapshot.yoyRangeEnd}`
        : 'YoY window',
      'Year-over-year comparison',
    ]);
  }

  for (const q of snapshot.topQueries) {
    rows.push([
      'Query',
      q.query,
      String(q.clicks),
      String(q.impressions),
      q.ctr.toFixed(2),
      q.position > 0 ? q.position.toFixed(1) : '—',
      q.positionDelta !== null ? `${q.positionDelta > 0 ? '+' : ''}${q.positionDelta.toFixed(1)} pos` : q.statusTag,
      q.primaryPage || '',
    ]);
  }

  for (const p of snapshot.topPages) {
    rows.push([
      'Landing Page',
      p.page,
      String(p.clicks),
      String(p.impressions),
      p.ctr.toFixed(2),
      p.position > 0 ? p.position.toFixed(1) : '—',
      p.positionDelta !== null ? `${p.positionDelta > 0 ? '+' : ''}${p.positionDelta.toFixed(1)} pos` : '—',
      p.topQueries.map((t) => t.query).join(' | '),
    ]);
  }

  for (const opp of opportunities) {
    rows.push([
      `Opportunity (${opp.label})`,
      opp.query || opp.page || opp.label,
      String(opp.clicks),
      String(opp.impressions),
      opp.ctr.toFixed(2),
      opp.position > 0 ? opp.position.toFixed(1) : '—',
      opp.deltaLabel,
      `${opp.evidenceSummary} ${opp.limitationNote}`,
    ]);
  }

  for (const al of alerts) {
    rows.push([
      `Alert (${al.severity} / ${al.status})`,
      al.title,
      String(al.evidence.clicks),
      String(al.evidence.impressions),
      al.evidence.ctr.toFixed(2),
      al.evidence.position > 0 ? al.evidence.position.toFixed(1) : '—',
      al.evidence.deltaLabel,
      `${al.summary} (${al.comparisonPeriod})`,
    ]);
  }

  return rows.map((r) => r.map(escapeCsvCell).join(',')).join('\n');
}
