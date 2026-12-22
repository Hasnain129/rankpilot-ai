import React, { useMemo, useState } from 'react';
import {
  Download,
  FileSpreadsheet,
  Printer,
} from 'lucide-react';
import { EmptyState, StatusText } from '../components/ui/DataState';
import {
  GSC_DEFAULT_DELAY_NOTE,
  adaptLegacySnapshotToHistorical,
  computePeriodDelta,
  detectGscOpportunities,
} from '../lib/searchConsole';
import {
  AiSeoRecommendation,
  AnalyticsSnapshot,
  ContentGapAnalysis,
  ContentGapRecommendation,
  ContentRefreshTask,
  GscHistoricalSnapshot,
  GscPerformanceAlert,
  GscSnapshot,
  InternalLinkGraphAnalysis,
  InternalLinkRecommendation,
  SeoAudit,
  SiteCrawl,
  TechnicalSnapshot,
  TopicCluster,
  TrackedKeyword,
  Website,
} from '../types';

interface SeoReportsViewProps {
  websites: Website[];
  seoAudits: SeoAudit[];
  siteCrawls: SiteCrawl[];
  gscSnapshots: GscSnapshot[];
  gscHistoricalSnapshots?: GscHistoricalSnapshot[];
  gscPerformanceAlerts?: GscPerformanceAlert[];
  analyticsSnapshots: AnalyticsSnapshot[];
  trackedKeywords: TrackedKeyword[];
  technicalSnapshots: TechnicalSnapshot[];
  seoRecommendations: AiSeoRecommendation[];
  refreshTasks?: ContentRefreshTask[];
  internalLinkGraphs?: InternalLinkGraphAnalysis[];
  internalLinkRecommendations?: InternalLinkRecommendation[];
  contentGapAnalyses?: ContentGapAnalysis[];
  topicClusters?: TopicCluster[];
  contentGapRecommendations?: ContentGapRecommendation[];
  selectedWebsiteId: string;
  onAddWebsitePrompt: () => void;
}

export function SeoReportsView({
  websites,
  seoAudits,
  siteCrawls,
  gscSnapshots,
  gscHistoricalSnapshots = [],
  gscPerformanceAlerts = [],
  analyticsSnapshots,
  trackedKeywords,
  technicalSnapshots,
  seoRecommendations,
  refreshTasks = [],
  internalLinkGraphs = [],
  internalLinkRecommendations = [],
  contentGapAnalyses = [],
  topicClusters = [],
  contentGapRecommendations = [],
  selectedWebsiteId,
  onAddWebsitePrompt,
}: SeoReportsViewProps) {
  const [reportSiteId, setReportSiteId] = useState<string>(
    selectedWebsiteId !== 'all' ? selectedWebsiteId : websites[0]?.id || 'all'
  );

  const scopedSites = useMemo(
    () => (reportSiteId === 'all' ? websites : websites.filter((w) => w.id === reportSiteId)),
    [websites, reportSiteId]
  );

  const bySite = <T extends { websiteId?: string }>(arr: T[]) =>
    reportSiteId === 'all' ? arr : arr.filter((x) => x.websiteId === reportSiteId);

  const latestCrawl = bySite(siteCrawls)[0] || null;
  const latestAudit = bySite(seoAudits)[0] || null;
  const latestGsc = bySite(gscSnapshots)[0] || null;
  const latestHistGsc =
    bySite(gscHistoricalSnapshots)[0] ||
    (latestGsc ? adaptLegacySnapshotToHistorical(latestGsc) : null);
  const scopedGscAlerts = bySite(gscPerformanceAlerts).filter(
    (a) => a.status !== 'dismissed' && a.status !== 'resolved'
  );
  const gscOpportunities = latestHistGsc ? detectGscOpportunities(latestHistGsc) : [];
  const gscTopMovers = latestHistGsc
    ? [...latestHistGsc.topQueries]
        .filter((q) => q.clickDelta !== null || q.positionDelta !== null)
        .sort((a, b) => Math.abs(b.clickDelta ?? 0) - Math.abs(a.clickDelta ?? 0))
        .slice(0, 10)
    : [];
  const latestGa4 = bySite(analyticsSnapshots)[0] || null;
  const scopedTechs = bySite(technicalSnapshots);
  const latestMobileTech = scopedTechs.find((t) => t.strategy === 'mobile') || null;
  const latestDesktopTech = scopedTechs.find((t) => t.strategy === 'desktop') || null;
  const latestTech = latestMobileTech || latestDesktopTech || scopedTechs[0] || null;
  const scopedKeywords = bySite(trackedKeywords);
  const scopedRecs = bySite(seoRecommendations);
  const scopedRefreshTasks = bySite(refreshTasks);
  const refreshApprovedOrCompleted = scopedRefreshTasks.filter(
    (t) => t.status === 'approved' || t.status === 'completed'
  );
  const refreshScored = scopedRefreshTasks.filter((t) => Boolean(t.proposedRefresh));
  const avgRefreshBefore =
    refreshScored.length > 0
      ? Math.round(refreshScored.reduce((s, t) => s + t.beforeSeoScore, 0) / refreshScored.length)
      : null;
  const avgRefreshAfter =
    refreshScored.length > 0
      ? Math.round(refreshScored.reduce((s, t) => s + t.afterSeoScore, 0) / refreshScored.length)
      : null;
  const measuredPostRefresh = scopedRefreshTasks.filter(
    (t) => t.postRefreshMetrics?.status === 'measured'
  );

  const scopedLinkGraphs = bySite(internalLinkGraphs);
  const latestLinkGraph = scopedLinkGraphs[0] || null;
  const scopedLinkRecs = bySite(internalLinkRecommendations);
  const approvedOrPreparedLinkRecs = scopedLinkRecs.filter(
    (r) => r.status === 'approved' || r.status === 'prepared'
  );
  const verifiedAppliedLinkRecs = scopedLinkRecs.filter((r) => r.isAppliedOnLiveSite);

  const scopedContentGapAnalyses = bySite(contentGapAnalyses);
  const latestContentGap = scopedContentGapAnalyses[0] || null;
  const scopedTopicClusters = bySite(topicClusters);
  const scopedGapRecs = bySite(contentGapRecommendations);

  if (websites.length === 0) {
    return (
      <EmptyState
        title="Add a website to generate SEO Reports"
        description="Once you add websites and run audits, Search Console syncs, or PageSpeed checks, export unified CSV, JSON, and PDF executive reports here."
        actionLabel="Add Website"
        onAction={onAddWebsitePrompt}
      />
    );
  }

  const reportPayload = {
    generatedAt: new Date().toISOString(),
    scope:
      reportSiteId === 'all'
        ? `All Websites (${scopedSites.length})`
        : scopedSites[0]?.domain || reportSiteId,
    seoHealth: {
      latestCrawlScore: latestCrawl ? latestCrawl.overallScore : null,
      latestSingleAuditScore: latestAudit ? latestAudit.score : null,
      pagesCrawled: latestCrawl ? latestCrawl.pagesCrawled : 0,
      brokenLinks: latestCrawl?.brokenLinksCount ?? latestAudit?.brokenLinksCount ?? 0,
      duplicateTitles: latestCrawl?.duplicateTitlesCount ?? null,
    },
    googleSearchConsole: latestHistGsc
      ? {
          status: 'Connected / Verified',
          propertyUrl: latestHistGsc.propertyUrl,
          searchType: latestHistGsc.searchType,
          dateRange: `${latestHistGsc.dateRangeStart} to ${latestHistGsc.dateRangeEnd}`,
          dataFreshness: latestHistGsc.dataFreshness,
          freshnessNote: GSC_DEFAULT_DELAY_NOTE,
          clicks: latestHistGsc.totalClicks,
          impressions: latestHistGsc.totalImpressions,
          weightedCtr: latestHistGsc.weightedCtr,
          weightedAvgPosition: latestHistGsc.weightedAvgPosition,
          previousPeriodComparison: {
            clicksDelta: computePeriodDelta(latestHistGsc.totalClicks, latestHistGsc.prevClicks).absoluteDelta,
            impressionsDelta: computePeriodDelta(
              latestHistGsc.totalImpressions,
              latestHistGsc.prevImpressions
            ).absoluteDelta,
            ctrDeltaPp: computePeriodDelta(latestHistGsc.weightedCtr, latestHistGsc.prevWeightedCtr).absoluteDelta,
            positionDelta:
              latestHistGsc.prevWeightedAvgPosition !== null && latestHistGsc.weightedAvgPosition > 0
                ? Number(
                    (latestHistGsc.prevWeightedAvgPosition - latestHistGsc.weightedAvgPosition).toFixed(2)
                  )
                : null,
          },
          yoyComparison: {
            clicksDelta: computePeriodDelta(latestHistGsc.totalClicks, latestHistGsc.yoyClicks).absoluteDelta,
            impressionsDelta: computePeriodDelta(
              latestHistGsc.totalImpressions,
              latestHistGsc.yoyImpressions
            ).absoluteDelta,
            ctrDeltaPp: computePeriodDelta(latestHistGsc.weightedCtr, latestHistGsc.yoyWeightedCtr).absoluteDelta,
            positionDelta:
              latestHistGsc.yoyWeightedAvgPosition !== null && latestHistGsc.weightedAvgPosition > 0
                ? Number(
                    (latestHistGsc.yoyWeightedAvgPosition - latestHistGsc.weightedAvgPosition).toFixed(2)
                  )
                : null,
          },
          positionBuckets: latestHistGsc.positionBuckets,
          topQueries: latestHistGsc.topQueries.slice(0, 10),
          topPages: latestHistGsc.topPages.slice(0, 10),
          topMovers: gscTopMovers,
          opportunities: gscOpportunities.slice(0, 10),
          activeAlerts: scopedGscAlerts.slice(0, 10).map((a) => ({
            type: a.alertType,
            severity: a.severity,
            status: a.status,
            title: a.title,
            summary: a.summary,
          })),
          limitations: [
            GSC_DEFAULT_DELAY_NOTE,
            'GSC metrics reflect Google Search clicks and impressions, separate from GA4 site sessions.',
            'Candidate cannibalization flags multiple pages appearing for the same query and requires manual inspection.',
          ],
        }
      : { status: 'Not Connected', clicks: null, impressions: null },
    googleAnalytics4: latestGa4
      ? {
          status: 'Connected / Verified',
          propertyId: latestGa4.propertyId,
          dateRange: `${latestGa4.dateRangeStart} to ${latestGa4.dateRangeEnd}`,
          totalUsers: latestGa4.totalUsers,
          sessions: latestGa4.sessions,
          organicSessions: latestGa4.organicSessions,
          conversions: latestGa4.conversions,
          purchaseRevenue: latestGa4.hasVerifiedRevenue ? latestGa4.purchaseRevenue : null,
        }
      : { status: 'Not Connected', sessions: null },
    rankTracking: {
      totalKeywords: scopedKeywords.length,
      keywords: scopedKeywords.map((k) => ({
        keyword: k.keyword,
        currentPosition: k.currentPosition || null,
        previousPosition: k.previousPosition || null,
        sourceType: k.sourceType,
      })),
    },
    technicalPerformance: latestTech
      ? {
          strategy: latestTech.strategy,
          performanceScore: latestTech.performanceScore,
          seoScore: latestTech.seoScore,
          lcpMs: latestTech.lcpMs > 0 ? latestTech.lcpMs : null,
          cls: latestTech.cls > 0 ? latestTech.cls : null,
          inpMs: latestTech.inpMs > 0 ? latestTech.inpMs : null,
        }
      : { status: 'Not Measured' },
    technicalPerformanceByDevice: {
      mobile: latestMobileTech
        ? {
            performanceScore: latestMobileTech.performanceScore,
            seoScore: latestMobileTech.seoScore,
            lcpMs: latestMobileTech.lcpMs > 0 ? latestMobileTech.lcpMs : null,
            cls: latestMobileTech.cls > 0 ? latestMobileTech.cls : null,
            inpMs: latestMobileTech.inpMs > 0 ? latestMobileTech.inpMs : null,
          }
        : null,
      desktop: latestDesktopTech
        ? {
            performanceScore: latestDesktopTech.performanceScore,
            seoScore: latestDesktopTech.seoScore,
            lcpMs: latestDesktopTech.lcpMs > 0 ? latestDesktopTech.lcpMs : null,
            cls: latestDesktopTech.cls > 0 ? latestDesktopTech.cls : null,
            inpMs: latestDesktopTech.inpMs > 0 ? latestDesktopTech.inpMs : null,
          }
        : null,
    },
    openRecommendationsCount: scopedRecs.filter((r) => r.status === 'open').length,
    recommendations: scopedRecs.slice(0, 15).map((r) => ({
      priority: r.priority,
      category: r.category,
      status: r.status,
      affectedPage: r.affectedPage,
      whatIsWrong: r.whatIsWrong,
      howToFix: r.howToFix,
    })),
    contentRefreshAutomation: {
      totalTasks: scopedRefreshTasks.length,
      approvedOrCompletedCount: refreshApprovedOrCompleted.length,
      avgBeforeSeoScore: avgRefreshBefore,
      avgAfterSeoScore: avgRefreshAfter,
      measuredPostRefreshCount: measuredPostRefresh.length,
      tasks: scopedRefreshTasks.slice(0, 15).map((t) => ({
        title: t.title,
        targetUrl: t.targetUrl,
        status: t.status,
        priorityScore: t.priority.totalScore,
        priorityTier: t.priority.priorityTier,
        beforeSeoScore: t.beforeSeoScore,
        afterSeoScore: t.afterSeoScore,
        humanApproved: t.humanApproved,
        postRefreshClicksDelta: t.postRefreshMetrics?.clicksDelta ?? null,
      })),
    },
    internalLinkingAutomation: {
      analyzedGraphsCount: scopedLinkGraphs.length,
      latestGraph: latestLinkGraph
        ? {
            analyzedAt: latestLinkGraph.analyzedAt,
            coverageStatus: latestLinkGraph.coverageStatus,
            totalPages: latestLinkGraph.summary.totalPages,
            crawledPagesCount: latestLinkGraph.summary.crawledPagesCount,
            totalInternalEdges: latestLinkGraph.summary.totalInternalEdges,
            orphanCandidatesCount: latestLinkGraph.summary.orphanCandidatesCount,
            lowInboundCount: latestLinkGraph.summary.lowInboundCount,
            brokenLinksCount: latestLinkGraph.summary.brokenLinksCount,
            redirectingLinksCount: latestLinkGraph.summary.redirectingLinksCount,
            averageClickDepth: latestLinkGraph.summary.averageClickDepth,
          }
        : null,
      totalRecommendations: scopedLinkRecs.length,
      approvedOrPreparedCount: approvedOrPreparedLinkRecs.length,
      verifiedLiveAppliedCount: verifiedAppliedLinkRecs.length,
      recommendations: scopedLinkRecs.slice(0, 15).map((r) => ({
        sourceUrl: r.sourceUrl,
        destinationUrl: r.destinationUrl,
        anchorText: r.anchorText,
        status: r.status,
        priorityScore: r.opportunityScore,
        priorityTier: r.priorityTier,
        humanApproved: r.humanApproved,
        isAppliedOnLiveSite: r.isAppliedOnLiveSite,
      })),
    },
    contentGapAndTopicalAuthority: {
      latestAnalysis: latestContentGap
        ? {
            analyzedAt: latestContentGap.analyzedAt,
            coverageStatus: latestContentGap.coverageStatus,
            internalCoverageIndicatorScore: latestContentGap.coverageScore.overallScore,
            indicatorDisclaimer: latestContentGap.coverageScore.disclaimer,
            totalVerifiedPages: latestContentGap.summary.totalVerifiedPages,
            totalGaps: latestContentGap.summary.totalGaps,
            missingTopicsCount: latestContentGap.summary.missingTopicsCount,
          }
        : null,
      totalClusters: scopedTopicClusters.length,
      approvedClusters: scopedTopicClusters.filter((c) => c.humanApproved).length,
      totalStrategyRecommendations: scopedGapRecs.length,
      scheduledOrDraftedCount: scopedGapRecs.filter(
        (r) => r.status === 'scheduled' || r.status === 'drafted'
      ).length,
      recommendations: scopedGapRecs.slice(0, 15).map((r) => ({
        horizon: r.horizon,
        title: r.recommendedTitle,
        primaryKeyword: r.primaryKeyword,
        status: r.status,
        priorityTier: r.priorityTier,
        suggestedDeadline: r.suggestedDeadline,
      })),
    },
  };

  const handleDownloadJson = () => {
    const blob = new Blob([JSON.stringify(reportPayload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rankpilot-seo-report-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleDownloadCsv = () => {
    const rows: string[][] = [
      ['Section', 'Metric / Item', 'Value', 'Source / Status'],
      [
        'SEO Health',
        'Crawl Score',
        latestCrawl ? `${latestCrawl.overallScore}/100` : 'No Data',
        latestCrawl ? 'Verified Live Crawl' : 'Unavailable',
      ],
      [
        'SEO Health',
        'Latest Page Audit Score',
        latestAudit ? `${latestAudit.score}/100` : 'No Data',
        latestAudit ? 'Verified Live Audit' : 'Unavailable',
      ],
      [
        'Google Search Console',
        'Clicks / Impressions',
        latestHistGsc
          ? `${latestHistGsc.totalClicks} / ${latestHistGsc.totalImpressions}`
          : 'Not Connected',
        latestHistGsc ? latestHistGsc.propertyUrl : 'Connect GSC OAuth',
      ],
      [
        'Google Search Console',
        'Weighted CTR / Weighted Avg Position',
        latestHistGsc
          ? `${latestHistGsc.weightedCtr.toFixed(2)}% / #${latestHistGsc.weightedAvgPosition.toFixed(1)}`
          : 'Not Connected',
        latestHistGsc ? `${latestHistGsc.dataFreshness} · ${GSC_DEFAULT_DELAY_NOTE}` : 'Unavailable',
      ],
      [
        'Google Search Console',
        'Previous Period Clicks / Impressions',
        latestHistGsc && latestHistGsc.prevClicks !== null && latestHistGsc.prevImpressions !== null
          ? `${latestHistGsc.prevClicks} / ${latestHistGsc.prevImpressions}`
          : 'Unavailable',
        latestHistGsc ? 'Comparison Window' : 'Unavailable',
      ],
      [
        'Google Analytics 4',
        'Users / Organic Sessions / Conversions',
        latestGa4
          ? `${latestGa4.totalUsers} / ${latestGa4.organicSessions} / ${latestGa4.conversions}`
          : 'Not Connected',
        latestGa4 ? latestGa4.propertyId : 'Connect GA4 OAuth',
      ],
      [
        'Technical SEO (Mobile)',
        'PageSpeed / LCP / CLS',
        latestMobileTech
          ? `${latestMobileTech.performanceScore}/100 | ${
              latestMobileTech.lcpMs > 0 ? `${(latestMobileTech.lcpMs / 1000).toFixed(2)}s` : 'N/A'
            } | ${latestMobileTech.cls > 0 ? latestMobileTech.cls : 'N/A'}`
          : 'Not Checked',
        latestMobileTech ? 'mobile' : 'Run Mobile PageSpeed Audit',
      ],
      [
        'Technical SEO (Desktop)',
        'PageSpeed / LCP / CLS',
        latestDesktopTech
          ? `${latestDesktopTech.performanceScore}/100 | ${
              latestDesktopTech.lcpMs > 0 ? `${(latestDesktopTech.lcpMs / 1000).toFixed(2)}s` : 'N/A'
            } | ${latestDesktopTech.cls > 0 ? latestDesktopTech.cls : 'N/A'}`
          : 'Not Checked',
        latestDesktopTech ? 'desktop' : 'Run Desktop PageSpeed Audit',
      ],
    ];
    gscTopMovers.forEach((m) => {
      rows.push([
        'GSC Mover',
        m.query,
        `${m.clicks} clicks (Δ ${m.clickDelta !== null ? m.clickDelta : '—'}) | #${m.position.toFixed(1)}`,
        m.statusTag || 'verified',
      ]);
    });
    if (latestHistGsc) {
      latestHistGsc.topPages.slice(0, 10).forEach((p) => {
        rows.push([
          'GSC Landing Page',
          p.page,
          `${p.clicks} clicks / ${p.impressions} impr / ${p.ctr.toFixed(2)}% CTR / #${p.position.toFixed(1)}`,
          latestHistGsc.propertyUrl,
        ]);
      });
    }
    gscOpportunities.slice(0, 10).forEach((opp) => {
      rows.push([
        'GSC Opportunity',
        opp.label,
        opp.query || opp.page || opp.label,
        opp.type,
      ]);
    });
    scopedGscAlerts.slice(0, 10).forEach((alert) => {
      rows.push([
        'GSC Alert',
        alert.title,
        alert.summary,
        `${alert.severity} / ${alert.status}`,
      ]);
    });
    scopedKeywords.forEach((kw) => {
      rows.push([
        'Rank Tracker',
        kw.keyword,
        kw.currentPosition > 0 ? `#${kw.currentPosition}` : 'Unretrieved',
        kw.sourceType,
      ]);
    });
    scopedRecs.slice(0, 20).forEach((rec) => {
      rows.push(['AI Recommendation', `${rec.priority} - ${rec.whatIsWrong}`, rec.status, rec.affectedPage]);
    });
    scopedRefreshTasks.slice(0, 20).forEach((task) => {
      rows.push([
        'Content Refresh',
        task.title,
        `${task.status} | SEO ${task.beforeSeoScore}->${task.afterSeoScore} | Priority ${task.priority.totalScore}/100`,
        task.targetUrl,
      ]);
    });
    if (latestLinkGraph) {
      rows.push([
        'Internal Linking Graph',
        `Coverage: ${latestLinkGraph.coverageStatus} | Crawled: ${latestLinkGraph.summary.crawledPagesCount}/${latestLinkGraph.summary.totalPages}`,
        `${latestLinkGraph.summary.totalPages} pages | ${latestLinkGraph.summary.totalInternalEdges} edges | ${latestLinkGraph.summary.orphanCandidatesCount} orphan candidates | ${latestLinkGraph.summary.brokenLinksCount} broken | ${latestLinkGraph.summary.redirectingLinksCount} redirecting`,
        latestLinkGraph.rootUrl,
      ]);
    }
    scopedLinkRecs.slice(0, 20).forEach((rec) => {
      rows.push([
        'Internal Link Recommendation',
        `${rec.anchorText} -> ${rec.destinationUrl}`,
        `${rec.status} | Priority ${rec.priorityTier} (${rec.opportunityScore}/100) | Live Applied: ${rec.isAppliedOnLiveSite ? 'Yes' : 'No'}`,
        rec.sourceUrl,
      ]);
    });
    if (latestContentGap) {
      rows.push([
        'Content Gap & Authority',
        `${latestContentGap.coverageScore.indicatorLabel} (${latestContentGap.coverageStatus})`,
        `${latestContentGap.coverageScore.overallScore}/100 | ${latestContentGap.summary.totalGaps} gaps | ${scopedTopicClusters.length} clusters`,
        latestContentGap.coverageScore.disclaimer,
      ]);
    }
    scopedGapRecs.slice(0, 20).forEach((rec) => {
      rows.push([
        `Content Strategy (${rec.horizon})`,
        rec.recommendedTitle,
        `${rec.primaryKeyword} | ${rec.status} | ${rec.priorityTier}`,
        rec.suggestedDeadline,
      ]);
    });

    const csv = rows
      .map((r) => r.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(','))
      .join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rankpilot-seo-report-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6">
      {/* Export Controls (hidden on print) */}
      <div className="no-print rounded-xl border border-slate-200 bg-white p-5 flex flex-wrap items-center justify-between gap-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center gap-3">
          <select
            value={reportSiteId}
            onChange={(e) => setReportSiteId(e.target.value)}
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs outline-none dark:border-slate-700 dark:bg-slate-800"
          >
            <option value="all">All Websites ({websites.length})</option>
            {websites.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name} ({w.domain})
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleDownloadCsv}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-2 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
          >
            <FileSpreadsheet className="h-3.5 w-3.5" />
            <span>Export CSV</span>
          </button>
          <button
            type="button"
            onClick={handleDownloadJson}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-2 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
          >
            <Download className="h-3.5 w-3.5" />
            <span>Export JSON</span>
          </button>
          <button
            type="button"
            onClick={() => window.print()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-indigo-700"
          >
            <Printer className="h-3.5 w-3.5" />
            <span>Print / Save PDF</span>
          </button>
        </div>
      </div>

      {/* Printable Report Canvas */}
      <div className="rounded-xl border border-slate-200 bg-white p-6 space-y-6 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-200 pb-4 dark:border-slate-800">
          <div>
            <h2 className="font-display text-lg font-bold">
              RankPilot AI — Organic SEO Performance Report
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Scope: <strong>{reportPayload.scope}</strong> · Generated{' '}
              {new Date().toLocaleDateString()}
            </p>
          </div>
          <StatusText label="Verified Telemetry & Honest Unconnected Flags" tone="info" />
        </div>

        {/* Summary Grid */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-lg border border-slate-200 p-4 dark:border-slate-800">
            <div className="text-xs text-slate-500">Site SEO Health Score</div>
            <div className="mt-1 font-mono text-2xl font-bold tabular-nums">
              {latestCrawl ? `${latestCrawl.overallScore}/100` : latestAudit ? `${latestAudit.score}/100` : '—'}
            </div>
            <div className="mt-1 text-[11px] text-slate-500">
              {latestCrawl ? `${latestCrawl.pagesCrawled} pages crawled` : latestAudit ? 'Homepage audited' : 'Run Website Audit'}
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 p-4 dark:border-slate-800">
            <div className="text-xs text-slate-500">Google Search Clicks (GSC)</div>
            <div className="mt-1 font-mono text-2xl font-bold tabular-nums">
              {latestHistGsc ? latestHistGsc.totalClicks.toLocaleString() : '—'}
            </div>
            <div className="mt-1 text-[11px] text-slate-500">
              {latestHistGsc
                ? `${latestHistGsc.totalImpressions.toLocaleString()} impr · CTR ${latestHistGsc.weightedCtr.toFixed(2)}% · Pos #${latestHistGsc.weightedAvgPosition.toFixed(1)}`
                : 'Search Console not connected'}
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 p-4 dark:border-slate-800">
            <div className="text-xs text-slate-500">Organic Sessions (GA4)</div>
            <div className="mt-1 font-mono text-2xl font-bold tabular-nums">
              {latestGa4 ? latestGa4.organicSessions.toLocaleString() : '—'}
            </div>
            <div className="mt-1 text-[11px] text-slate-500">
              {latestGa4
                ? `${latestGa4.conversions} conversions (${latestGa4.conversionRate}%)`
                : 'GA4 not connected'}
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 p-4 dark:border-slate-800">
            <div className="text-xs text-slate-500">
              PageSpeed / CWV Score{' '}
              {latestTech
                ? `(${latestTech.strategy === 'mobile' ? 'Mobile' : 'Desktop'})`
                : ''}
            </div>
            <div className="mt-1 font-mono text-2xl font-bold tabular-nums">
              {latestTech ? `${latestTech.performanceScore}/100` : '—'}
            </div>
            <div className="mt-1 text-[11px] text-slate-500">
              {latestTech
                ? `${
                    latestTech.lcpMs > 0 ? `LCP ${(latestTech.lcpMs / 1000).toFixed(2)}s` : 'LCP N/A'
                  } · ${latestTech.cls > 0 ? `CLS ${latestTech.cls}` : 'CLS N/A'}${
                    latestMobileTech && latestDesktopTech
                      ? ` · Desktop ${latestDesktopTech.performanceScore}/100`
                      : ''
                  }`
                : 'Run Technical SEO Audit'}
            </div>
          </div>
        </div>

        {/* Ranking Summary */}
        <div>
          <h3 className="font-display text-sm font-semibold mb-3">
            Tracked Keyword Rankings ({scopedKeywords.length})
          </h3>
          {scopedKeywords.length === 0 ? (
            <p className="text-xs text-slate-500">No tracked keywords in this scope.</p>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-slate-500 dark:border-slate-800 dark:bg-slate-800/40">
                  <tr>
                    <th className="px-4 py-2 font-medium">Keyword</th>
                    <th className="px-4 py-2 font-medium">Position</th>
                    <th className="px-4 py-2 font-medium">Previous</th>
                    <th className="px-4 py-2 font-medium">Data Source</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {scopedKeywords.slice(0, 15).map((kw) => (
                    <tr key={kw.id}>
                      <td className="px-4 py-2 font-medium">{kw.keyword}</td>
                      <td className="px-4 py-2 font-mono">
                        {kw.currentPosition > 0 ? `#${kw.currentPosition}` : 'Unretrieved'}
                      </td>
                      <td className="px-4 py-2 font-mono">
                        {kw.previousPosition > 0 ? `#${kw.previousPosition}` : '—'}
                      </td>
                      <td className="px-4 py-2 text-slate-500">{kw.sourceType}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Recommendations Summary */}
        <div>
          <h3 className="font-display text-sm font-semibold mb-3">
            Prioritized SEO Recommendations ({scopedRecs.length})
          </h3>
          {scopedRecs.length === 0 ? (
            <p className="text-xs text-slate-500">
              No AI SEO recommendations saved yet. Generate actions inside AI SEO Recommendations.
            </p>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-slate-500 dark:border-slate-800 dark:bg-slate-800/40">
                  <tr>
                    <th className="px-4 py-2 font-medium">Priority</th>
                    <th className="px-4 py-2 font-medium">Affected Page</th>
                    <th className="px-4 py-2 font-medium">Issue &amp; Remediation</th>
                    <th className="px-4 py-2 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {scopedRecs.slice(0, 15).map((rec) => (
                    <tr key={rec.id}>
                      <td className="px-4 py-2 font-medium">{rec.priority}</td>
                      <td className="px-4 py-2 font-mono text-[11px]">{rec.affectedPage}</td>
                      <td className="px-4 py-2">
                        <div className="font-medium">{rec.whatIsWrong}</div>
                        <div className="text-slate-500 mt-0.5">{rec.howToFix}</div>
                      </td>
                      <td className="px-4 py-2 uppercase font-mono text-[11px]">{rec.status}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
        {/* Historical GSC Summary: Top Landing Pages, Movers, Opportunities & Alerts */}
        {latestHistGsc && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-display text-sm font-semibold">
                Search Console Monitoring ({latestHistGsc.dateRangeStart} → {latestHistGsc.dateRangeEnd})
              </h3>
              <span className="text-[11px] text-slate-500">
                Freshness: {latestHistGsc.dataFreshness} · {GSC_DEFAULT_DELAY_NOTE}
              </span>
            </div>

            {latestHistGsc.topPages.length > 0 && (
              <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 bg-slate-50 text-slate-500 dark:border-slate-800 dark:bg-slate-800/40">
                    <tr>
                      <th className="px-4 py-2 font-medium">Top GSC Landing Page</th>
                      <th className="px-4 py-2 font-medium">Clicks</th>
                      <th className="px-4 py-2 font-medium">Impressions</th>
                      <th className="px-4 py-2 font-medium">CTR</th>
                      <th className="px-4 py-2 font-medium">Weighted Pos</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                    {latestHistGsc.topPages.slice(0, 8).map((p) => (
                      <tr key={p.page}>
                        <td className="px-4 py-2 font-mono text-[11px]">{p.page}</td>
                        <td className="px-4 py-2 font-mono tabular-nums">{p.clicks.toLocaleString()}</td>
                        <td className="px-4 py-2 font-mono tabular-nums">{p.impressions.toLocaleString()}</td>
                        <td className="px-4 py-2 font-mono tabular-nums">{p.ctr.toFixed(2)}%</td>
                        <td className="px-4 py-2 font-mono tabular-nums">#{p.position.toFixed(1)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {(gscTopMovers.length > 0 || gscOpportunities.length > 0 || scopedGscAlerts.length > 0) && (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                {gscTopMovers.length > 0 && (
                  <div className="rounded-lg border border-slate-200 p-4 dark:border-slate-800">
                    <h4 className="text-xs font-semibold mb-2">Top Query Movers</h4>
                    <div className="space-y-1.5 text-xs">
                      {gscTopMovers.slice(0, 6).map((m) => (
                        <div key={m.query} className="flex items-center justify-between gap-2">
                          <span className="truncate font-medium">{m.query}</span>
                          <span className="shrink-0 font-mono text-[11px] tabular-nums text-slate-500">
                            {m.clicks} clicks (
                            {m.clickDelta !== null
                              ? `${m.clickDelta >= 0 ? '+' : ''}${m.clickDelta}`
                              : '—'}
                            ) · #{m.position.toFixed(1)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {(gscOpportunities.length > 0 || scopedGscAlerts.length > 0) && (
                  <div className="rounded-lg border border-slate-200 p-4 dark:border-slate-800">
                    <h4 className="text-xs font-semibold mb-2">
                      Opportunities ({gscOpportunities.length}) &amp; Active Alerts ({scopedGscAlerts.length})
                    </h4>
                    <div className="space-y-1.5 text-xs">
                      {scopedGscAlerts.slice(0, 3).map((a) => (
                        <div key={a.id} className="text-amber-700 dark:text-amber-300">
                          [{a.severity.toUpperCase()}] {a.title}
                        </div>
                      ))}
                      {gscOpportunities.slice(0, 4).map((opp) => (
                        <div key={opp.id} className="text-slate-700 dark:text-slate-300">
                          • {opp.label}: {opp.query || opp.page}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Content Refresh Automation Summary */}
        <div>
          <h3 className="font-display text-sm font-semibold mb-3">
            Content Refresh Automation ({scopedRefreshTasks.length})
          </h3>
          {scopedRefreshTasks.length === 0 ? (
            <p className="text-xs text-slate-500">
              No Content Refresh tasks saved in this scope yet.
            </p>
          ) : (
            <div className="space-y-3">
              <div className="text-xs text-slate-600 dark:text-slate-300">
                Approved/Completed: <strong>{refreshApprovedOrCompleted.length}</strong> · Measured Post-Refresh Windows:{' '}
                <strong>{measuredPostRefresh.length}</strong>
                {avgRefreshBefore !== null && avgRefreshAfter !== null
                  ? ` · Avg Draft SEO Score: ${avgRefreshBefore} → ${avgRefreshAfter}`
                  : ''}
              </div>
              <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 bg-slate-50 text-slate-500 dark:border-slate-800 dark:bg-slate-800/40">
                    <tr>
                      <th className="px-4 py-2 font-medium">Target Page</th>
                      <th className="px-4 py-2 font-medium">Priority</th>
                      <th className="px-4 py-2 font-medium">Status</th>
                      <th className="px-4 py-2 font-medium">SEO Score</th>
                      <th className="px-4 py-2 font-medium">Post-Refresh Clicks Δ</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                    {scopedRefreshTasks.slice(0, 10).map((t) => (
                      <tr key={t.id}>
                        <td className="px-4 py-2">
                          <div className="font-medium">{t.title}</div>
                          <div className="font-mono text-[11px] text-slate-500">{t.targetUrl}</div>
                        </td>
                        <td className="px-4 py-2 font-mono tabular-nums">
                          {t.priority.priorityTier} ({t.priority.totalScore})
                        </td>
                        <td className="px-4 py-2">{t.status}</td>
                        <td className="px-4 py-2 font-mono tabular-nums">
                          {t.beforeSeoScore} → {t.afterSeoScore}
                        </td>
                        <td className="px-4 py-2 font-mono tabular-nums">
                          {t.postRefreshMetrics?.clicksDelta !== null &&
                          t.postRefreshMetrics?.clicksDelta !== undefined
                            ? `${t.postRefreshMetrics.clicksDelta >= 0 ? '+' : ''}${t.postRefreshMetrics.clicksDelta}`
                            : 'Pending'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>

        {/* Internal Linking Automation Summary */}
        <div>
          <h3 className="font-display text-sm font-semibold mb-3">
            Internal Linking Automation ({scopedLinkRecs.length})
          </h3>
          {!latestLinkGraph && scopedLinkRecs.length === 0 ? (
            <p className="text-xs text-slate-500">
              No Internal Linking graph analysis or recommendations saved in this scope yet.
            </p>
          ) : (
            <div className="space-y-3">
              {latestLinkGraph && (
                <div className="text-xs text-slate-600 dark:text-slate-300">
                  Coverage: <strong>{latestLinkGraph.coverageStatus}</strong> · Crawled:{' '}
                  <strong>
                    {latestLinkGraph.summary.crawledPagesCount}/{latestLinkGraph.summary.totalPages}
                  </strong>{' '}
                  · Edges: <strong>{latestLinkGraph.summary.totalInternalEdges}</strong> · Orphan Candidates:{' '}
                  <strong>{latestLinkGraph.summary.orphanCandidatesCount}</strong> · Broken:{' '}
                  <strong>{latestLinkGraph.summary.brokenLinksCount}</strong> · Redirecting:{' '}
                  <strong>{latestLinkGraph.summary.redirectingLinksCount}</strong> · Approved/Prepared:{' '}
                  <strong>{approvedOrPreparedLinkRecs.length}</strong> · Live Applied:{' '}
                  <strong>{verifiedAppliedLinkRecs.length}</strong>
                </div>
              )}
              {scopedLinkRecs.length > 0 && (
                <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-slate-200 bg-slate-50 text-slate-500 dark:border-slate-800 dark:bg-slate-800/40">
                      <tr>
                        <th className="px-4 py-2 font-medium">Source → Destination</th>
                        <th className="px-4 py-2 font-medium">Anchor Text</th>
                        <th className="px-4 py-2 font-medium">Priority</th>
                        <th className="px-4 py-2 font-medium">Status</th>
                        <th className="px-4 py-2 font-medium">Live Verified</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                      {scopedLinkRecs.slice(0, 10).map((r) => (
                        <tr key={r.id}>
                          <td className="px-4 py-2 font-mono text-[11px]">
                            <div className="truncate max-w-xs">{r.sourceUrl}</div>
                            <div className="truncate max-w-xs text-indigo-600 dark:text-indigo-400">
                              → {r.destinationUrl}
                            </div>
                          </td>
                          <td className="px-4 py-2 font-medium">{r.anchorText}</td>
                          <td className="px-4 py-2 font-mono tabular-nums">
                            {r.priorityTier} ({r.opportunityScore})
                          </td>
                          <td className="px-4 py-2">{r.status}</td>
                          <td className="px-4 py-2">
                            {r.isAppliedOnLiveSite ? 'Yes (Live Crawl)' : 'Not yet'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Content Gap & Topical Authority Summary */}
        <div>
          <h3 className="font-display text-sm font-semibold mb-3">
            Content Gap &amp; Topical Authority ({scopedTopicClusters.length} Clusters · {scopedGapRecs.length} Strategy Items)
          </h3>
          {!latestContentGap && scopedTopicClusters.length === 0 && scopedGapRecs.length === 0 ? (
            <p className="text-xs text-slate-500">
              No Content Gap analysis, topic clusters, or strategy recommendations saved in this scope yet.
            </p>
          ) : (
            <div className="space-y-3">
              {latestContentGap && (
                <div className="text-xs text-slate-600 dark:text-slate-300 space-y-1">
                  <div>
                    <strong>{latestContentGap.coverageScore.indicatorLabel}:</strong>{' '}
                    <strong>{latestContentGap.coverageScore.overallScore}/100</strong> ({latestContentGap.coverageStatus}) · Verified Pages:{' '}
                    <strong>{latestContentGap.summary.totalVerifiedPages}</strong> · Content Gaps:{' '}
                    <strong>{latestContentGap.summary.totalGaps}</strong> ({latestContentGap.summary.missingTopicsCount} missing)
                  </div>
                  <div className="text-[11px] text-slate-500">
                    {latestContentGap.coverageScore.disclaimer}
                  </div>
                </div>
              )}
              {scopedGapRecs.length > 0 && (
                <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-slate-200 bg-slate-50 text-slate-500 dark:border-slate-800 dark:bg-slate-800/40">
                      <tr>
                        <th className="px-4 py-2 font-medium">Horizon</th>
                        <th className="px-4 py-2 font-medium">Recommended Content</th>
                        <th className="px-4 py-2 font-medium">Keyword</th>
                        <th className="px-4 py-2 font-medium">Priority</th>
                        <th className="px-4 py-2 font-medium">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                      {scopedGapRecs.slice(0, 10).map((r) => (
                        <tr key={r.id}>
                          <td className="px-4 py-2 font-mono">{r.horizon}</td>
                          <td className="px-4 py-2 font-medium">{r.recommendedTitle}</td>
                          <td className="px-4 py-2">{r.primaryKeyword}</td>
                          <td className="px-4 py-2">{r.priorityTier}</td>
                          <td className="px-4 py-2">{r.status}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
