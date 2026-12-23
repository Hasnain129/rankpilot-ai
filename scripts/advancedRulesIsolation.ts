import type { RulesTestEnvironment } from '@firebase/rules-unit-testing';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';

export interface AdvancedRulesIsolationDeps {
  testEnv: RulesTestEnvironment;
  expectAllowed: (label: string, promise: Promise<unknown>) => Promise<void>;
  expectDenied: (label: string, promise: Promise<unknown>) => Promise<void>;
  runStep: (num: string, name: string, fn: () => Promise<void>) => Promise<void>;
  stepNumber: string;
}

/**
 * Shared Firestore security rules isolation suite covering the 13 advanced
 * application collections:
 *   - Copilot: copilotConversations, copilotMessages
 *   - GSC Monitoring: gscPropertyMappings, gscHistoricalSnapshots, gscPerformanceAlerts
 *   - Content Refresh: contentRefreshTasks, contentRefreshRevisions
 *   - Internal Linking: internalLinkGraphs, internalLinkRecommendations, internalLinkRevisions
 *   - Content Gap: contentGapAnalyses, topicClusters, contentGapRecommendations
 *
 * Assumes `websites/web_a` (owned by `user_a`) already exists in the emulator.
 */
export async function runAdvancedRulesIsolationTests(
  deps: AdvancedRulesIsolationDeps
): Promise<void> {
  const { testEnv, expectAllowed, expectDenied, runStep, stepNumber } = deps;

  await runStep(
    stepNumber,
    'Advanced modules isolation (Copilot, GSC Monitoring, Content Refresh, Internal Linking, Content Gap — 13 collections)',
    async () => {
      const userA = testEnv.authenticatedContext('user_a', { email_verified: true }).firestore();
      const userB = testEnv.authenticatedContext('user_b', { email_verified: true }).firestore();
      const unverified = testEnv
        .authenticatedContext('user_a', { email_verified: false })
        .firestore();

      const ids = {
        conv: `adv_conv_${stepNumber}`,
        msg: `adv_msg_${stepNumber}`,
        mapping: `adv_map_${stepNumber}`,
        snapshot: `adv_snap_${stepNumber}`,
        alert: `adv_alert_${stepNumber}`,
        refreshTask: `adv_rtask_${stepNumber}`,
        refreshRev: `adv_rrev_${stepNumber}`,
        linkGraph: `adv_lgraph_${stepNumber}`,
        linkRec: `adv_lrec_${stepNumber}`,
        linkRev: `adv_lrev_${stepNumber}`,
        gapAnalysis: `adv_ganalysis_${stepNumber}`,
        cluster: `adv_cluster_${stepNumber}`,
        gapRec: `adv_grec_${stepNumber}`,
      };

      const checkOwnerListAndCrossTenant = async (
        colName: string,
        docId: string
      ) => {
        await expectAllowed(
          `${colName}: verified owner gets doc`,
          getDoc(doc(userA, `${colName}/${docId}`))
        );
        await expectAllowed(
          `${colName}: verified owner lists own docs`,
          getDocs(query(collection(userA, colName), where('ownerId', '==', 'user_a')))
        );
        await expectDenied(
          `${colName}: cross-tenant userB denied get`,
          getDoc(doc(userB, `${colName}/${docId}`))
        );
        await expectDenied(
          `${colName}: cross-tenant userB denied list on userA docs`,
          getDocs(query(collection(userB, colName), where('ownerId', '==', 'user_a')))
        );
        await expectDenied(
          `${colName}: cross-tenant userB denied delete`,
          deleteDoc(doc(userB, `${colName}/${docId}`))
        );
        await expectDenied(
          `${colName}: unverified email denied get`,
          getDoc(doc(unverified, `${colName}/${docId}`))
        );
      };

      // ---------------------------------------------------------------------
      // 1. copilotConversations
      // ---------------------------------------------------------------------
      const validConv = {
        ownerId: 'user_a',
        websiteId: 'web_a',
        websiteName: 'Acme SaaS',
        websiteDomain: 'acme.io',
        title: 'Q1 Technical SEO Plan',
        messageCount: 1,
        lastMessagePreview: 'Prioritize internal links and core guides.',
        activePlanPeriod: '30d',
        revision: 1,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      await expectDenied(
        'copilotConversations: unverified email denied create',
        setDoc(doc(unverified, `copilotConversations/${ids.conv}_unv`), validConv)
      );
      await expectDenied(
        'copilotConversations: malformed create (extra field) denied',
        setDoc(doc(userA, `copilotConversations/${ids.conv}_bad`), {
          ...validConv,
          unexpectedField: true,
        })
      );
      await expectDenied(
        'copilotConversations: cross-tenant userB create on userA website denied',
        setDoc(doc(userB, `copilotConversations/${ids.conv}_cross`), {
          ...validConv,
          ownerId: 'user_b',
        })
      );
      await expectAllowed(
        'copilotConversations: verified owner creates',
        setDoc(doc(userA, `copilotConversations/${ids.conv}`), validConv)
      );
      await checkOwnerListAndCrossTenant('copilotConversations', ids.conv);
      await expectDenied(
        'copilotConversations: OCC revision mismatch denied',
        updateDoc(doc(userA, `copilotConversations/${ids.conv}`), {
          title: 'Stale Write',
          revision: 3,
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'copilotConversations: cross-tenant userB update denied',
        updateDoc(doc(userB, `copilotConversations/${ids.conv}`), {
          title: 'Hijacked',
          revision: 2,
          updatedAt: serverTimestamp(),
        })
      );
      await expectAllowed(
        'copilotConversations: verified owner updates with revision + 1',
        updateDoc(doc(userA, `copilotConversations/${ids.conv}`), {
          title: 'Q1 Technical SEO Plan v2',
          revision: 2,
          updatedAt: serverTimestamp(),
        })
      );

      // ---------------------------------------------------------------------
      // 2. copilotMessages
      // ---------------------------------------------------------------------
      const validMsg = {
        ownerId: 'user_a',
        conversationId: ids.conv,
        websiteId: 'web_a',
        role: 'assistant',
        content: 'Start by auditing orphan product pages.',
        idempotencyKey: 'msg-idem-1',
        evidence: [],
        actionPlan: [],
        suggestedFollowUps: ['Show orphan pages'],
        moduleActions: [],
        dataLimitations: [],
        modelUsed: 'gemini-2.5-flash',
        verificationNotice: 'Grounded in authorized workspace data.',
        revision: 1,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      await expectDenied(
        'copilotMessages: unverified email denied create',
        setDoc(doc(unverified, `copilotMessages/${ids.msg}_unv`), validMsg)
      );
      await expectDenied(
        'copilotMessages: malformed role denied',
        setDoc(doc(userA, `copilotMessages/${ids.msg}_bad`), { ...validMsg, role: 'system' })
      );
      await expectDenied(
        'copilotMessages: cross-tenant userB create in userA conversation denied',
        setDoc(doc(userB, `copilotMessages/${ids.msg}_cross`), {
          ...validMsg,
          ownerId: 'user_b',
        })
      );
      await expectAllowed(
        'copilotMessages: verified owner creates',
        setDoc(doc(userA, `copilotMessages/${ids.msg}`), validMsg)
      );
      await checkOwnerListAndCrossTenant('copilotMessages', ids.msg);
      await expectDenied(
        'copilotMessages: OCC revision mismatch denied',
        updateDoc(doc(userA, `copilotMessages/${ids.msg}`), {
          actionPlan: [{ id: 'a1' }],
          revision: 5,
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'copilotMessages: modifying immutable content denied',
        updateDoc(doc(userA, `copilotMessages/${ids.msg}`), {
          content: 'Tampered content',
          revision: 2,
          updatedAt: serverTimestamp(),
        })
      );
      await expectAllowed(
        'copilotMessages: verified owner updates actionPlan with revision + 1',
        updateDoc(doc(userA, `copilotMessages/${ids.msg}`), {
          actionPlan: [{ id: 'a1', title: 'Review orphan pages' }],
          revision: 2,
          updatedAt: serverTimestamp(),
        })
      );

      // ---------------------------------------------------------------------
      // 3. gscPropertyMappings
      // ---------------------------------------------------------------------
      const validMapping = {
        ownerId: 'user_a',
        websiteId: 'web_a',
        propertyUrl: 'sc-domain:acme.io',
        propertyType: 'domain',
        permissionLevel: 'siteOwner',
        defaultSearchType: 'web',
        syncStatus: 'synced',
        lastSyncedAt: '2026-12-01T00:00:00Z',
        lastSyncStartDate: '2026-11-01',
        lastSyncEndDate: '2026-11-28',
        lastError: '',
        revision: 1,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      await expectDenied(
        'gscPropertyMappings: unverified email denied create',
        setDoc(doc(unverified, `gscPropertyMappings/${ids.mapping}_unv`), validMapping)
      );
      await expectDenied(
        'gscPropertyMappings: malformed propertyType denied',
        setDoc(doc(userA, `gscPropertyMappings/${ids.mapping}_bad`), {
          ...validMapping,
          propertyType: 'invalid',
        })
      );
      await expectAllowed(
        'gscPropertyMappings: verified owner creates',
        setDoc(doc(userA, `gscPropertyMappings/${ids.mapping}`), validMapping)
      );
      await checkOwnerListAndCrossTenant('gscPropertyMappings', ids.mapping);
      await expectDenied(
        'gscPropertyMappings: OCC revision mismatch denied',
        updateDoc(doc(userA, `gscPropertyMappings/${ids.mapping}`), {
          syncStatus: 'stale',
          revision: 4,
          updatedAt: serverTimestamp(),
        })
      );
      await expectAllowed(
        'gscPropertyMappings: verified owner updates with revision + 1',
        updateDoc(doc(userA, `gscPropertyMappings/${ids.mapping}`), {
          syncStatus: 'stale',
          revision: 2,
          updatedAt: serverTimestamp(),
        })
      );

      // ---------------------------------------------------------------------
      // 4. gscHistoricalSnapshots (immutable)
      // ---------------------------------------------------------------------
      const validSnapshot = {
        ownerId: 'user_a',
        websiteId: 'web_a',
        propertyUrl: 'sc-domain:acme.io',
        searchType: 'web',
        datePreset: '28d',
        dateRangeStart: '2026-11-01',
        dateRangeEnd: '2026-11-28',
        totalClicks: 420,
        totalImpressions: 12000,
        weightedCtr: 3.5,
        weightedAvgPosition: 14.2,
        dailySeries: [],
        topQueries: [],
        topPages: [],
        topCountries: [],
        topDevices: [],
        queryPagePairs: [],
        positionBuckets: { top3: 5, pos4to10: 12 },
        dataFreshness: 'fresh',
        reportingDelayNote: 'Standard GSC delay.',
        partialWarnings: [],
        syncedAt: '2026-12-01T00:00:00Z',
        createdAt: serverTimestamp(),
      };
      await expectDenied(
        'gscHistoricalSnapshots: unverified email denied create',
        setDoc(doc(unverified, `gscHistoricalSnapshots/${ids.snapshot}_unv`), validSnapshot)
      );
      await expectDenied(
        'gscHistoricalSnapshots: negative clicks denied',
        setDoc(doc(userA, `gscHistoricalSnapshots/${ids.snapshot}_bad`), {
          ...validSnapshot,
          totalClicks: -1,
        })
      );
      await expectAllowed(
        'gscHistoricalSnapshots: verified owner creates',
        setDoc(doc(userA, `gscHistoricalSnapshots/${ids.snapshot}`), validSnapshot)
      );
      await checkOwnerListAndCrossTenant('gscHistoricalSnapshots', ids.snapshot);
      await expectDenied(
        'gscHistoricalSnapshots: immutable update denied',
        updateDoc(doc(userA, `gscHistoricalSnapshots/${ids.snapshot}`), {
          totalClicks: 999,
        })
      );

      // ---------------------------------------------------------------------
      // 5. gscPerformanceAlerts
      // ---------------------------------------------------------------------
      const validAlert = {
        ownerId: 'user_a',
        websiteId: 'web_a',
        snapshotId: ids.snapshot,
        alertType: 'ctr_decline',
        severity: 'High',
        status: 'unread',
        dedupKey: 'ctr_decline:acme:pricing',
        title: 'CTR drop on pricing page',
        summary: 'CTR dropped by 24% compared to previous period.',
        targetQuery: 'acme pricing',
        targetPage: 'https://acme.io/pricing',
        comparisonPeriod: '28d',
        evidence: { prevCtr: 4.5, currCtr: 3.4 },
        recommendedAction: 'Refresh title and meta description.',
        targetModule: 'content-gap',
        detectedAt: '2026-12-01T00:00:00Z',
        resolvedAt: null,
        revision: 1,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      await expectDenied(
        'gscPerformanceAlerts: unverified email denied create',
        setDoc(doc(unverified, `gscPerformanceAlerts/${ids.alert}_unv`), validAlert)
      );
      await expectDenied(
        'gscPerformanceAlerts: invalid targetModule denied',
        setDoc(doc(userA, `gscPerformanceAlerts/${ids.alert}_bad`), {
          ...validAlert,
          targetModule: 'unknown-module',
        })
      );
      await expectAllowed(
        'gscPerformanceAlerts: verified owner creates with content-gap targetModule',
        setDoc(doc(userA, `gscPerformanceAlerts/${ids.alert}`), validAlert)
      );
      await checkOwnerListAndCrossTenant('gscPerformanceAlerts', ids.alert);
      await expectDenied(
        'gscPerformanceAlerts: OCC revision mismatch denied',
        updateDoc(doc(userA, `gscPerformanceAlerts/${ids.alert}`), {
          status: 'acknowledged',
          revision: 3,
          updatedAt: serverTimestamp(),
        })
      );
      await expectAllowed(
        'gscPerformanceAlerts: verified owner updates with revision + 1',
        updateDoc(doc(userA, `gscPerformanceAlerts/${ids.alert}`), {
          status: 'acknowledged',
          revision: 2,
          updatedAt: serverTimestamp(),
        })
      );

      // ---------------------------------------------------------------------
      // 6. contentRefreshTasks
      // ---------------------------------------------------------------------
      const validRefreshTask = {
        ownerId: 'user_a',
        websiteId: 'web_a',
        websiteName: 'Acme SaaS',
        websiteDomain: 'acme.io',
        targetUrl: 'https://acme.io/guide',
        candidateKey: 'web_a:guide',
        idempotencyKey: 'rtask-idem-1',
        title: 'Refresh SEO Guide',
        primaryKeyword: 'seo guide',
        secondaryKeywords: ['technical seo'],
        status: 'ready_for_review',
        signals: [],
        priority: { score: 82, tier: 'High' },
        dataQuality: 'complete',
        limitations: [],
        originalSnapshot: { wordCount: 900 },
        proposedRefresh: null,
        sectionSuggestions: [],
        beforeSeoScore: 61,
        afterSeoScore: 84,
        humanApproved: false,
        approvedByUid: null,
        approvedByEmail: null,
        approvedAt: null,
        approvedContentHash: null,
        completedAt: null,
        linkedCalendarItemId: null,
        linkedArticleId: null,
        postRefreshMetrics: null,
        auditTrail: [],
        latestRevisionNumber: 1,
        revision: 1,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      await expectDenied(
        'contentRefreshTasks: unverified email denied create',
        setDoc(doc(unverified, `contentRefreshTasks/${ids.refreshTask}_unv`), validRefreshTask)
      );
      await expectDenied(
        'contentRefreshTasks: approved status without humanApproved denied',
        setDoc(doc(userA, `contentRefreshTasks/${ids.refreshTask}_bad`), {
          ...validRefreshTask,
          status: 'approved',
          humanApproved: false,
        })
      );
      await expectAllowed(
        'contentRefreshTasks: verified owner creates',
        setDoc(doc(userA, `contentRefreshTasks/${ids.refreshTask}`), validRefreshTask)
      );
      await checkOwnerListAndCrossTenant('contentRefreshTasks', ids.refreshTask);
      await expectDenied(
        'contentRefreshTasks: OCC revision mismatch denied',
        updateDoc(doc(userA, `contentRefreshTasks/${ids.refreshTask}`), {
          status: 'in_progress',
          revision: 9,
          updatedAt: serverTimestamp(),
        })
      );
      await expectAllowed(
        'contentRefreshTasks: verified owner updates with revision + 1',
        updateDoc(doc(userA, `contentRefreshTasks/${ids.refreshTask}`), {
          status: 'in_progress',
          revision: 2,
          updatedAt: serverTimestamp(),
        })
      );

      // ---------------------------------------------------------------------
      // 7. contentRefreshRevisions (immutable)
      // ---------------------------------------------------------------------
      const validRefreshRev = {
        ownerId: 'user_a',
        taskId: ids.refreshTask,
        websiteId: 'web_a',
        revisionNumber: 1,
        taskRevision: 1,
        changeType: 'initial',
        changeSummary: 'Initial baseline snapshot',
        contentHash: 'sha256:abc123',
        actorUid: 'user_a',
        actorEmail: 'user_a@example.com',
        status: 'ready_for_review',
        title: 'Refresh SEO Guide',
        seoTitle: 'Refresh SEO Guide',
        metaDescription: 'Updated technical SEO checklist.',
        slug: 'guide',
        contentMarkdown: '# Refresh SEO Guide',
        wordCount: 3,
        seoScore: 61,
        restoredFromRevisionId: null,
        createdAt: serverTimestamp(),
      };
      await expectDenied(
        'contentRefreshRevisions: unverified email denied create',
        setDoc(doc(unverified, `contentRefreshRevisions/${ids.refreshRev}_unv`), validRefreshRev)
      );
      await expectDenied(
        'contentRefreshRevisions: cross-tenant userB create on userA task denied',
        setDoc(doc(userB, `contentRefreshRevisions/${ids.refreshRev}_cross`), {
          ...validRefreshRev,
          ownerId: 'user_b',
          actorUid: 'user_b',
        })
      );
      await expectAllowed(
        'contentRefreshRevisions: verified owner creates',
        setDoc(doc(userA, `contentRefreshRevisions/${ids.refreshRev}`), validRefreshRev)
      );
      await checkOwnerListAndCrossTenant('contentRefreshRevisions', ids.refreshRev);
      await expectDenied(
        'contentRefreshRevisions: immutable update denied',
        updateDoc(doc(userA, `contentRefreshRevisions/${ids.refreshRev}`), {
          changeSummary: 'Tampered',
        })
      );

      // ---------------------------------------------------------------------
      // 8. internalLinkGraphs
      // ---------------------------------------------------------------------
      const validLinkGraph = {
        ownerId: 'user_a',
        websiteId: 'web_a',
        websiteName: 'Acme SaaS',
        websiteDomain: 'acme.io',
        rootUrl: 'https://acme.io',
        idempotencyKey: 'lgraph-idem-1',
        coverageStatus: 'partial',
        crawlAttempted: true,
        crawlPagesScanned: 8,
        crawlPageLimit: 25,
        dataFreshness: 'fresh',
        analyzedAt: '2026-12-01T00:00:00Z',
        limitations: [],
        summary: { nodeCount: 8, edgeCount: 14 },
        nodes: [],
        edges: [],
        issues: [],
        topicalSummary: [],
        revision: 1,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      await expectDenied(
        'internalLinkGraphs: unverified email denied create',
        setDoc(doc(unverified, `internalLinkGraphs/${ids.linkGraph}_unv`), validLinkGraph)
      );
      await expectDenied(
        'internalLinkGraphs: invalid coverageStatus denied',
        setDoc(doc(userA, `internalLinkGraphs/${ids.linkGraph}_bad`), {
          ...validLinkGraph,
          coverageStatus: 'imaginary',
        })
      );
      await expectAllowed(
        'internalLinkGraphs: verified owner creates',
        setDoc(doc(userA, `internalLinkGraphs/${ids.linkGraph}`), validLinkGraph)
      );
      await checkOwnerListAndCrossTenant('internalLinkGraphs', ids.linkGraph);
      await expectDenied(
        'internalLinkGraphs: OCC revision mismatch denied',
        updateDoc(doc(userA, `internalLinkGraphs/${ids.linkGraph}`), {
          dataFreshness: 'stale',
          revision: 3,
          updatedAt: serverTimestamp(),
        })
      );
      await expectAllowed(
        'internalLinkGraphs: verified owner updates with revision + 1',
        updateDoc(doc(userA, `internalLinkGraphs/${ids.linkGraph}`), {
          dataFreshness: 'stale',
          revision: 2,
          updatedAt: serverTimestamp(),
        })
      );

      // ---------------------------------------------------------------------
      // 9. internalLinkRecommendations
      // ---------------------------------------------------------------------
      const validLinkRec = {
        ownerId: 'user_a',
        websiteId: 'web_a',
        websiteName: 'Acme SaaS',
        websiteDomain: 'acme.io',
        graphId: ids.linkGraph,
        pairKey: 'https://acme.io/a->https://acme.io/b',
        idempotencyKey: 'lrec-idem-1',
        sourceUrl: 'https://acme.io/a',
        sourceTitle: 'Page A',
        sourceArticleId: null,
        sourceWpEntityId: null,
        sourceWpRemoteId: null,
        sourceWpEntityType: null,
        destinationUrl: 'https://acme.io/b',
        destinationTitle: 'Page B',
        destinationVerifiedInCatalog: true,
        anchorText: 'Page B guide',
        originalAnchorText: 'Page B guide',
        suggestedPlacement: 'Middle paragraph',
        contextSnippet: 'See our Page B guide for details.',
        topicalRelevanceReason: 'Shared technical SEO cluster.',
        priorityTier: 'High',
        opportunityScore: 84,
        opportunityBreakdown: { relevance: 30, authority: 24 },
        evidence: [],
        limitations: [],
        status: 'suggested',
        originalContentSnapshot: 'Original text.',
        proposedContentMarkdown: 'See our [Page B guide](https://acme.io/b).',
        proposedContentHtml: '<p>See our <a href="https://acme.io/b">Page B guide</a>.</p>',
        humanApproved: false,
        approvedByUid: null,
        approvedByEmail: null,
        approvedAt: null,
        approvedContentHash: null,
        preparedAt: null,
        isAppliedOnLiveSite: false,
        liveVerificationNote: '',
        modelUsed: 'deterministic',
        auditTrail: [],
        latestRevisionNumber: 1,
        revision: 1,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      await expectDenied(
        'internalLinkRecommendations: unverified email denied create',
        setDoc(doc(unverified, `internalLinkRecommendations/${ids.linkRec}_unv`), validLinkRec)
      );
      await expectDenied(
        'internalLinkRecommendations: unverified destination denied',
        setDoc(doc(userA, `internalLinkRecommendations/${ids.linkRec}_bad`), {
          ...validLinkRec,
          destinationVerifiedInCatalog: false,
        })
      );
      await expectAllowed(
        'internalLinkRecommendations: verified owner creates',
        setDoc(doc(userA, `internalLinkRecommendations/${ids.linkRec}`), validLinkRec)
      );
      await checkOwnerListAndCrossTenant('internalLinkRecommendations', ids.linkRec);
      await expectDenied(
        'internalLinkRecommendations: OCC revision mismatch denied',
        updateDoc(doc(userA, `internalLinkRecommendations/${ids.linkRec}`), {
          anchorText: 'Updated anchor',
          revision: 5,
          updatedAt: serverTimestamp(),
        })
      );
      await expectAllowed(
        'internalLinkRecommendations: verified owner updates with revision + 1',
        updateDoc(doc(userA, `internalLinkRecommendations/${ids.linkRec}`), {
          anchorText: 'Updated Page B guide',
          revision: 2,
          updatedAt: serverTimestamp(),
        })
      );

      // ---------------------------------------------------------------------
      // 10. internalLinkRevisions (immutable)
      // ---------------------------------------------------------------------
      const validLinkRev = {
        ownerId: 'user_a',
        recommendationId: ids.linkRec,
        websiteId: 'web_a',
        revisionNumber: 1,
        recommendationRevision: 1,
        changeType: 'initial',
        changeSummary: 'Initial recommendation snapshot',
        contentHash: 'sha256:link123',
        actorUid: 'user_a',
        actorEmail: 'user_a@example.com',
        status: 'suggested',
        sourceUrl: 'https://acme.io/a',
        destinationUrl: 'https://acme.io/b',
        anchorText: 'Page B guide',
        proposedContentMarkdown: 'See our [Page B guide](https://acme.io/b).',
        restoredFromRevisionId: null,
        createdAt: serverTimestamp(),
      };
      await expectDenied(
        'internalLinkRevisions: unverified email denied create',
        setDoc(doc(unverified, `internalLinkRevisions/${ids.linkRev}_unv`), validLinkRev)
      );
      await expectDenied(
        'internalLinkRevisions: cross-tenant userB create on userA recommendation denied',
        setDoc(doc(userB, `internalLinkRevisions/${ids.linkRev}_cross`), {
          ...validLinkRev,
          ownerId: 'user_b',
          actorUid: 'user_b',
        })
      );
      await expectAllowed(
        'internalLinkRevisions: verified owner creates',
        setDoc(doc(userA, `internalLinkRevisions/${ids.linkRev}`), validLinkRev)
      );
      await checkOwnerListAndCrossTenant('internalLinkRevisions', ids.linkRev);
      await expectDenied(
        'internalLinkRevisions: immutable update denied',
        updateDoc(doc(userA, `internalLinkRevisions/${ids.linkRev}`), {
          changeSummary: 'Tampered',
        })
      );

      // ---------------------------------------------------------------------
      // 11. contentGapAnalyses
      // ---------------------------------------------------------------------
      const validGapAnalysis = {
        ownerId: 'user_a',
        websiteId: 'web_a',
        websiteName: 'Acme SaaS',
        websiteDomain: 'acme.io',
        idempotencyKey: 'ganalysis-idem-1',
        coverageStatus: 'partial',
        crawlPagesScanned: 8,
        dataFreshness: 'fresh',
        analyzedAt: '2026-12-01T00:00:00Z',
        limitations: [],
        coverageScore: { overall: 64 },
        summary: { clusterCount: 3, gapCount: 5 },
        existingPages: [],
        gaps: [],
        competitorEvidence: [],
        revision: 1,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      await expectDenied(
        'contentGapAnalyses: unverified email denied create',
        setDoc(doc(unverified, `contentGapAnalyses/${ids.gapAnalysis}_unv`), validGapAnalysis)
      );
      await expectDenied(
        'contentGapAnalyses: negative crawlPagesScanned denied',
        setDoc(doc(userA, `contentGapAnalyses/${ids.gapAnalysis}_bad`), {
          ...validGapAnalysis,
          crawlPagesScanned: -5,
        })
      );
      await expectAllowed(
        'contentGapAnalyses: verified owner creates',
        setDoc(doc(userA, `contentGapAnalyses/${ids.gapAnalysis}`), validGapAnalysis)
      );
      await checkOwnerListAndCrossTenant('contentGapAnalyses', ids.gapAnalysis);
      await expectDenied(
        'contentGapAnalyses: OCC revision mismatch denied',
        updateDoc(doc(userA, `contentGapAnalyses/${ids.gapAnalysis}`), {
          dataFreshness: 'stale',
          revision: 4,
          updatedAt: serverTimestamp(),
        })
      );
      await expectAllowed(
        'contentGapAnalyses: verified owner updates with revision + 1',
        updateDoc(doc(userA, `contentGapAnalyses/${ids.gapAnalysis}`), {
          dataFreshness: 'stale',
          revision: 2,
          updatedAt: serverTimestamp(),
        })
      );

      // ---------------------------------------------------------------------
      // 12. topicClusters
      // ---------------------------------------------------------------------
      const validCluster = {
        ownerId: 'user_a',
        websiteId: 'web_a',
        websiteName: 'Acme SaaS',
        websiteDomain: 'acme.io',
        analysisId: ids.gapAnalysis,
        clusterKey: 'technical-seo',
        idempotencyKey: 'cluster-idem-1',
        name: 'Technical SEO',
        pillarTopic: 'Technical SEO Audits',
        primaryKeyword: 'technical seo',
        secondaryKeywords: ['crawl budget'],
        searchIntent: 'informational',
        coverageState: 'partially_covered',
        coverageRatio: 55,
        pillarPageUrl: 'https://acme.io/guide',
        pillarPageTitle: 'Technical SEO Guide',
        pillarPageStatus: 'verified_existing',
        supportingPages: [],
        subtopics: [],
        missingTopics: ['log file analysis'],
        internalLinkStatus: { incomingCount: 2 },
        duplicateWarnings: [],
        evidenceSources: ['catalog'],
        origin: 'deterministic',
        humanApproved: false,
        approvedByUid: null,
        approvedByEmail: null,
        approvedAt: null,
        revision: 1,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      await expectDenied(
        'topicClusters: unverified email denied create',
        setDoc(doc(unverified, `topicClusters/${ids.cluster}_unv`), validCluster)
      );
      await expectDenied(
        'topicClusters: coverageRatio > 100 denied',
        setDoc(doc(userA, `topicClusters/${ids.cluster}_bad`), {
          ...validCluster,
          coverageRatio: 150,
        })
      );
      await expectAllowed(
        'topicClusters: verified owner creates',
        setDoc(doc(userA, `topicClusters/${ids.cluster}`), validCluster)
      );
      await checkOwnerListAndCrossTenant('topicClusters', ids.cluster);
      await expectDenied(
        'topicClusters: OCC revision mismatch denied',
        updateDoc(doc(userA, `topicClusters/${ids.cluster}`), {
          coverageRatio: 60,
          revision: 3,
          updatedAt: serverTimestamp(),
        })
      );
      await expectAllowed(
        'topicClusters: verified owner updates with revision + 1',
        updateDoc(doc(userA, `topicClusters/${ids.cluster}`), {
          coverageRatio: 60,
          revision: 2,
          updatedAt: serverTimestamp(),
        })
      );

      // ---------------------------------------------------------------------
      // 13. contentGapRecommendations
      // ---------------------------------------------------------------------
      const validGapRec = {
        ownerId: 'user_a',
        websiteId: 'web_a',
        websiteName: 'Acme SaaS',
        websiteDomain: 'acme.io',
        analysisId: ids.gapAnalysis,
        clusterId: ids.cluster,
        clusterName: 'Technical SEO',
        recommendationKey: 'technical-seo:log-file-analysis',
        idempotencyKey: 'grec-idem-1',
        horizon: '30d',
        phaseLabel: 'Quick Win',
        recommendedTitle: 'Log File Analysis Guide',
        targetTopic: 'Log file analysis',
        primaryKeyword: 'seo log file analysis',
        secondaryKeywords: ['bot crawl logs'],
        searchIntent: 'informational',
        contentRole: 'supporting',
        contentType: 'how_to_guide',
        contentAngles: ['Step-by-step walkthrough'],
        priorityTier: 'High',
        priorityScore: 81,
        supportingEvidence: [],
        suggestedPillarUrl: 'https://acme.io/guide',
        suggestedInternalLinks: [],
        estimatedEffort: 'Medium',
        suggestedDeadline: '2027-01-15',
        status: 'suggested',
        linkedArticleId: null,
        linkedCalendarItemId: null,
        linkedRefreshTaskId: null,
        duplicateWarnings: [],
        limitationNote: '',
        origin: 'deterministic',
        revision: 1,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      await expectDenied(
        'contentGapRecommendations: unverified email denied create',
        setDoc(doc(unverified, `contentGapRecommendations/${ids.gapRec}_unv`), validGapRec)
      );
      await expectDenied(
        'contentGapRecommendations: invalid horizon denied',
        setDoc(doc(userA, `contentGapRecommendations/${ids.gapRec}_bad`), {
          ...validGapRec,
          horizon: '180d',
        })
      );
      await expectAllowed(
        'contentGapRecommendations: verified owner creates',
        setDoc(doc(userA, `contentGapRecommendations/${ids.gapRec}`), validGapRec)
      );
      await checkOwnerListAndCrossTenant('contentGapRecommendations', ids.gapRec);
      await expectDenied(
        'contentGapRecommendations: OCC revision mismatch denied',
        updateDoc(doc(userA, `contentGapRecommendations/${ids.gapRec}`), {
          status: 'accepted',
          revision: 6,
          updatedAt: serverTimestamp(),
        })
      );
      await expectAllowed(
        'contentGapRecommendations: verified owner updates with revision + 1',
        updateDoc(doc(userA, `contentGapRecommendations/${ids.gapRec}`), {
          status: 'accepted',
          revision: 2,
          updatedAt: serverTimestamp(),
        })
      );

      // ---------------------------------------------------------------------
      // Cleanup (children before parents)
      // ---------------------------------------------------------------------
      await expectAllowed('cleanup contentGapRecommendations', deleteDoc(doc(userA, `contentGapRecommendations/${ids.gapRec}`)));
      await expectAllowed('cleanup topicClusters', deleteDoc(doc(userA, `topicClusters/${ids.cluster}`)));
      await expectAllowed('cleanup contentGapAnalyses', deleteDoc(doc(userA, `contentGapAnalyses/${ids.gapAnalysis}`)));
      await expectAllowed('cleanup internalLinkRevisions', deleteDoc(doc(userA, `internalLinkRevisions/${ids.linkRev}`)));
      await expectAllowed('cleanup internalLinkRecommendations', deleteDoc(doc(userA, `internalLinkRecommendations/${ids.linkRec}`)));
      await expectAllowed('cleanup internalLinkGraphs', deleteDoc(doc(userA, `internalLinkGraphs/${ids.linkGraph}`)));
      await expectAllowed('cleanup contentRefreshRevisions', deleteDoc(doc(userA, `contentRefreshRevisions/${ids.refreshRev}`)));
      await expectAllowed('cleanup contentRefreshTasks', deleteDoc(doc(userA, `contentRefreshTasks/${ids.refreshTask}`)));
      await expectAllowed('cleanup gscPerformanceAlerts', deleteDoc(doc(userA, `gscPerformanceAlerts/${ids.alert}`)));
      await expectAllowed('cleanup gscHistoricalSnapshots', deleteDoc(doc(userA, `gscHistoricalSnapshots/${ids.snapshot}`)));
      await expectAllowed('cleanup gscPropertyMappings', deleteDoc(doc(userA, `gscPropertyMappings/${ids.mapping}`)));
      await expectAllowed('cleanup copilotMessages', deleteDoc(doc(userA, `copilotMessages/${ids.msg}`)));
      await expectAllowed('cleanup copilotConversations', deleteDoc(doc(userA, `copilotConversations/${ids.conv}`)));
    }
  );
}
