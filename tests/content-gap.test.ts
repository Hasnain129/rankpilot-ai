// Permanent regression test suite for Phase 3.3: Content Gap & Topical Authority
// Run with: npx tsx --test tests/content-gap.test.ts
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { GoogleGenAI } from '@google/genai';
import { createApp } from '../server/app.ts';
import { buildCopilotWorkspaceContext } from '../server/copilot.ts';
import { FirestoreRestError, getFirebaseConfig } from '../server/firebaseAuth.ts';
import {
  CONTENT_GAP_SCORE_DISCLAIMER,
  CONTENT_GAP_SCORE_LABEL,
  analyzeWorkspaceContentCoverage,
  buildContentGapCsv,
  buildContentStrategyMarkdown,
  computeInternalCoverageScore,
  detectDuplicatesAndOverlaps,
  mergeTwoClustersData,
  safeCsvCell,
} from '../src/lib/contentGap.ts';
import type {
  ContentCalendarItem,
  KeywordProject,
  SeoArticle,
  SiteCrawl,
  TopicCluster,
  Website,
  WpEntity,
} from '../src/types/index.ts';

const certRegistry: Record<string, string> = {};
const realFetch = globalThis.fetch;

function createTestAuth(projectId: string, uid: string) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const kid = `cg-kid-${crypto.randomUUID().slice(0, 8)}`;
  certRegistry[kid] = pubPem;

  const now = Math.floor(Date.now() / 1000);
  const b64url = (obj: unknown) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const headerB64 = b64url({ alg: 'RS256', kid });
  const payloadB64 = b64url({
    aud: projectId,
    iss: `https://securetoken.google.com/${projectId}`,
    sub: uid,
    iat: now - 10,
    auth_time: now - 10,
    exp: now + 3600,
    email: `${uid}@example.com`,
    email_verified: true,
  });
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${headerB64}.${payloadB64}`);
  signer.end();
  return `${headerB64}.${payloadB64}.${signer.sign(privPem).toString('base64url')}`;
}

function makeMemoryStore() {
  const docs = new Map<string, { data: Record<string, unknown>; updateTime: string }>();
  let seq = 1;
  const nextTs = () => `2026-12-18T10:00:${String(seq++).padStart(2, '0')}.000Z`;

  const fsGetDocWithMeta = async <T>(
    _idToken: string,
    collectionPath: string,
    docId: string
  ): Promise<{ data: T & { id: string }; updateTime: string } | null> => {
    const rec = docs.get(`${collectionPath}/${docId}`);
    if (!rec) return null;
    return { data: structuredClone(rec.data) as T & { id: string }, updateTime: rec.updateTime };
  };

  const fsGetDoc = async <T>(idToken: string, collectionPath: string, docId: string) =>
    (await fsGetDocWithMeta<T>(idToken, collectionPath, docId))?.data ?? null;

  const fsCreateDoc = async (
    _idToken: string,
    collectionPath: string,
    docId: string,
    data: Record<string, unknown>
  ) => {
    const key = `${collectionPath}/${docId}`;
    if (docs.has(key)) throw new FirestoreRestError('ALREADY_EXISTS', 409, 'ALREADY_EXISTS');
    const ts = nextTs();
    docs.set(key, {
      data: { ...structuredClone(data), id: docId, createdAt: ts, updatedAt: ts },
      updateTime: ts,
    });
  };

  const fsUpdateDoc = async (
    _idToken: string,
    collectionPath: string,
    docId: string,
    fields: Record<string, unknown>,
    opts?: boolean | { setUpdatedAt?: boolean; expectedUpdateTime?: string }
  ) => {
    const key = `${collectionPath}/${docId}`;
    const existing = docs.get(key);
    if (!existing) throw new FirestoreRestError('NOT_FOUND', 404, 'NOT_FOUND');
    const expectedUpdateTime =
      typeof opts === 'object' && opts !== null ? opts.expectedUpdateTime : undefined;
    if (expectedUpdateTime && existing.updateTime !== expectedUpdateTime) {
      throw new FirestoreRestError('FAILED_PRECONDITION', 409, 'FAILED_PRECONDITION');
    }
    const ts = nextTs();
    docs.set(key, {
      data: { ...existing.data, ...structuredClone(fields), updatedAt: ts },
      updateTime: ts,
    });
  };

  const fsDeleteDoc = async (
    _idToken: string,
    collectionPath: string,
    docId: string
  ) => {
    const key = `${collectionPath}/${docId}`;
    if (!docs.has(key)) throw new FirestoreRestError('NOT_FOUND', 404, 'NOT_FOUND');
    docs.delete(key);
  };

  const fsQueryByOwnerPaginated = async <T>(
    _idToken: string,
    collectionPath: string,
    ownerUid: string
  ): Promise<Array<T & { id: string }>> => {
    const prefix = `${collectionPath}/`;
    const out: Array<T & { id: string }> = [];
    for (const [k, v] of docs.entries()) {
      if (k.startsWith(prefix) && v.data.ownerId === ownerUid) {
        out.push(structuredClone(v.data) as T & { id: string });
      }
    }
    return out;
  };

  return {
    docs,
    fsGetDoc,
    fsGetDocWithMeta,
    fsCreateDoc,
    fsUpdateDoc,
    fsDeleteDoc,
    fsQueryByOwnerPaginated,
  };
}

after(() => {
  globalThis.fetch = realFetch;
});

async function closeServer(server: http.Server) {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function makeWebsite(ownerId = 'cg-user-1'): Website {
  return {
    id: 'site_cg_1',
    ownerId,
    name: 'Alpine Gear Hub',
    url: 'https://alpinegear.example.com',
    domain: 'alpinegear.example.com',
    trackingId: 'rp_cg_1',
    seoScore: 76,
    pagesScanned: 4,
    status: 'active',
  };
}

describe('Phase 3.3 Pure Content Gap & Topical Authority Engine', () => {
  it('marks uncrawled workspace gaps cautiously as unknown instead of asserting missing pages', () => {
    const website = makeWebsite();
    const keywordProjects: KeywordProject[] = [
      {
        id: 'kp_1',
        ownerId: website.ownerId,
        websiteId: website.id,
        seedKeyword: 'ultralight winter tent',
        relatedKeywords: [{ keyword: 'four season tent insulation', intent: 'informational', competitionEstimate: 'Medium', rationale: 'Subtopic' }],
        longTailKeywords: [],
        opportunities: [
          {
            keyword: 'best ultralight winter tent',
            bucket: 'commercial_buying',
            intent: 'commercial',
            whyItWins: 'High buyer intent',
            recommendedAssetType: 'buying_guide',
            isVerifiedMetric: false,
          },
        ],
        clusters: [],
        contentIdeas: [],
        suggestedTitles: [],
      },
    ];

    const computed = analyzeWorkspaceContentCoverage({
      website,
      keywordProjects,
      nowIso: '2026-12-18T10:00:00.000Z',
    });

    assert.equal(computed.coverageStatus, 'not_crawled');
    assert.ok(computed.gaps.length >= 2);
    assert.ok(computed.gaps.every((g) => g.coverageState === 'unknown'));
    assert.equal(computed.coverageScore.indicatorLabel, CONTENT_GAP_SCORE_LABEL);
    assert.ok(computed.coverageScore.disclaimer.includes('NOT an official Google'));
  });

  it('distinguishes covered vs missing topics on complete crawl, detects duplicates, merges clusters, and sanitizes CSV formulas', () => {
    const website = makeWebsite();
    const siteCrawl: SiteCrawl = {
      id: 'crawl_1',
      ownerId: website.ownerId,
      websiteId: website.id,
      rootUrl: 'https://alpinegear.example.com',
      pagesCrawled: 3,
      overallScore: 80,
      robotsTxtFound: true,
      robotsBlockingAll: false,
      sitemapFound: true,
      sitemapUrlsCount: 3,
      duplicateTitlesCount: 0,
      duplicateMetaCount: 0,
      noindexCount: 0,
      brokenLinksCount: 0,
      pages: [
        {
          url: 'https://alpinegear.example.com/',
          pageType: 'landing',
          httpStatus: 200,
          loadTimeMs: 120,
          title: 'Alpine Gear Hub',
          metaDescription: 'Winter mountaineering equipment',
          h1: 'Alpine Gear Hub',
          h1Count: 1,
          canonicalUrl: 'https://alpinegear.example.com/',
          noindex: false,
          wordCount: 900,
          missingAltCount: 0,
          brokenLinksCount: 0,
          schemaTypes: [],
          score: 85,
          issuesCount: 0,
        },
        {
          url: 'https://alpinegear.example.com/guides/crampon-buying-guide',
          pageType: 'blog',
          httpStatus: 200,
          loadTimeMs: 140,
          title: 'Crampon Buying Guide',
          metaDescription: 'How to choose crampons',
          h1: 'Crampon Buying Guide',
          h1Count: 1,
          canonicalUrl: 'https://alpinegear.example.com/guides/crampon-buying-guide',
          noindex: false,
          wordCount: 1650,
          missingAltCount: 0,
          brokenLinksCount: 0,
          schemaTypes: [],
          score: 88,
          issuesCount: 0,
        },
      ],
      siteIssues: [],
      summary: 'Complete crawl',
    };

    const keywordProjects: KeywordProject[] = [
      {
        id: 'kp_2',
        ownerId: website.ownerId,
        websiteId: website.id,
        seedKeyword: 'crampon buying guide',
        relatedKeywords: [
          { keyword: 'microspikes vs crampons', intent: 'commercial', competitionEstimate: 'Low', rationale: 'Comparison gap' },
        ],
        longTailKeywords: [],
        clusters: [
          {
            clusterName: 'Winter Traction',
            pillarTopic: 'crampon buying guide',
            recommendedPrimaryKeyword: 'crampon buying guide',
            keywords: ['microspikes vs crampons', 'crampon strap fitting'],
          },
        ],
        contentIdeas: [],
        suggestedTitles: [],
      },
    ];

    const articles: SeoArticle[] = [
      {
        id: 'art_dup_1',
        ownerId: website.ownerId,
        websiteId: website.id,
        title: 'Microspikes vs Crampons Comparison',
        primaryKeyword: 'microspikes vs crampons',
        secondaryKeywords: [],
        configuration: {
          websiteId: website.id,
          primaryKeyword: 'microspikes vs crampons',
          secondaryKeywords: [],
          topic: 'Microspikes vs Crampons Comparison',
          targetAudience: 'Hikers',
          country: 'US',
          language: 'en',
          searchIntent: 'commercial',
          tone: 'authoritative',
          articleType: 'product_comparison',
          targetWordCount: 1500,
        },
        brief: null,
        outline: null,
        content: 'Draft comparison',
        seoMetadata: {
          seoTitle: 'Microspikes vs Crampons',
          metaDescription: 'Compare traction',
          slug: 'microspikes-vs-crampons',
          focusKeyword: 'microspikes vs crampons',
          suggestedExcerpt: '',
          relatedKeywords: [],
          faqs: [],
        },
        seoAnalysis: {
          overallScore: 70,
          wordCount: 800,
          readingTimeMinutes: 4,
          keywordOccurrences: 3,
          keywordDensityPct: 0.5,
          checks: [],
          recommendations: [],
          methodologyNote: '',
        },
        wordCount: 800,
        status: 'draft',
        editorialStatus: 'Draft',
        revision: 1,
        generationProgress: { state: 'idle', completedSections: 0, totalSections: 0 },
      },
    ];

    const computed = analyzeWorkspaceContentCoverage({
      website,
      crawls: [siteCrawl],
      keywordProjects,
      articles,
    });

    assert.equal(computed.coverageStatus, 'complete');
    const missingGap = computed.gaps.find((g) => g.primaryKeyword === 'microspikes vs crampons');
    assert.ok(missingGap);
    assert.equal(missingGap.coverageState, 'missing');
    assert.ok(
      missingGap.duplicateWarnings.some((w) => w.includes('Article Writer draft')),
      'Duplicate article warning should surface on overlapping gap'
    );

    const dupCheck = detectDuplicatesAndOverlaps({
      topic: '=HYPERLINK("http://evil") Crampon Buying Guide',
      primaryKeyword: 'crampon buying guide',
      existingPages: computed.existingPages,
      articles,
    });
    assert.ok(dupCheck.some((w) => w.includes('Existing page')));

    assert.equal(safeCsvCell('=SUM(A1:A2)'), `"'=SUM(A1:A2)"`);

    const score = computeInternalCoverageScore({
      clusters: computed.clusters,
      totalTrackedOrResearchedKeywords: 3,
      coveredKeywordCount: 1,
      totalExistingPages: 2,
      staleOrRefreshPendingCount: 0,
      coverageStatus: 'complete',
    });
    assert.ok(score.overallScore >= 0 && score.overallScore <= 100);
    assert.equal(score.dimensions.length, 4);

    // Cluster merge & CSV/Markdown export verification
    const c1: TopicCluster = {
      id: 'c1',
      ownerId: website.ownerId,
      websiteId: website.id,
      websiteName: website.name,
      websiteDomain: website.domain,
      analysisId: 'a1',
      clusterKey: 'cl_1',
      idempotencyKey: '',
      name: 'Winter Traction',
      pillarTopic: 'Crampon Buying Guide',
      primaryKeyword: 'crampon buying guide',
      secondaryKeywords: ['ice traction'],
      searchIntent: 'commercial',
      coverageState: 'partially_covered',
      coverageRatio: 50,
      pillarPageUrl: 'https://alpinegear.example.com/guides/crampon-buying-guide',
      pillarPageTitle: 'Crampon Buying Guide',
      pillarPageStatus: 'verified_existing',
      supportingPages: [],
      subtopics: [],
      missingTopics: ['microspikes vs crampons'],
      internalLinkStatus: {
        totalSupporting: 0,
        linkedToPillarCount: 0,
        pillarToSupportingCount: 0,
        missingInternalLinksCount: 0,
      },
      duplicateWarnings: [],
      evidenceSources: ['keyword_research'],
      origin: 'deterministic',
      humanApproved: true,
      approvedByUid: website.ownerId,
      approvedByEmail: 'u@example.com',
      approvedAt: '2026-12-18T10:00:00.000Z',
      revision: 1,
    };
    const c2: TopicCluster = {
      ...c1,
      id: 'c2',
      clusterKey: 'cl_2',
      name: '=cmd|Snowshoes',
      pillarTopic: 'Snowshoe Binding Guide',
      primaryKeyword: 'snowshoe bindings',
      pillarPageUrl: null,
      pillarPageStatus: 'missing',
    };
    const merged = mergeTwoClustersData(c1, c2, 'Merged Traction & Snowshoes');
    assert.equal(merged.name, 'Merged Traction & Snowshoes');
    assert.equal(merged.humanApproved, false, 'Merged clusters must require re-approval');
    assert.ok(merged.supportingPages.some((sp) => sp.primaryKeyword === 'snowshoe bindings'));

    const csv = buildContentGapCsv({ analysis: null, clusters: [c2], recommendations: [] });
    assert.ok(csv.includes(`"'=cmd|Snowshoes"`));
    const md = buildContentStrategyMarkdown({
      websiteName: website.name,
      analysis: null,
      clusters: [c1],
      recommendations: [],
    });
    assert.ok(md.includes('Winter Traction'));
  });
});

describe('Phase 3.3 Backend API, Cross-Instance Idempotency, Security & Copilot Grounding', () => {
  it('enforces SSRF protection, insufficient competitor honesty, review-first AI clusters, cluster OCC/merge/split, cross-instance strategy deduplication, calendar handoff duplicates, and 403 error propagation', async () => {
    const projectId = getFirebaseConfig().projectId;
    const uidA = 'cg-user-a';
    const uidB = 'cg-user-b';
    const tokenA = createTestAuth(projectId, uidA);
    const tokenB = createTestAuth(projectId, uidB);
    const mem = makeMemoryStore();

    const websiteA = makeWebsite(uidA);
    const websiteB = { ...makeWebsite(uidB), id: 'site_cg_b' };
    await mem.fsCreateDoc(tokenA, 'websites', websiteA.id, websiteA as unknown as Record<string, unknown>);
    await mem.fsCreateDoc(tokenB, 'websites', websiteB.id, websiteB as unknown as Record<string, unknown>);

    const wpPost: WpEntity = {
      id: 'wp_1',
      ownerId: uidA,
      websiteId: websiteA.id,
      remoteId: 101,
      entityType: 'post',
      title: 'Crampon Buying Guide',
      url: 'https://alpinegear.example.com/guides/crampon-buying-guide',
      focusKeyword: 'crampon buying guide',
      seoPlugin: 'rank_math',
      imagesCount: 2,
      missingAltCount: 0,
    };
    await mem.fsCreateDoc(tokenA, 'wpEntities', wpPost.id, wpPost as unknown as Record<string, unknown>);

    const calExisting: ContentCalendarItem = {
      id: 'cal_existing_1',
      ownerId: uidA,
      websiteId: websiteA.id,
      title: 'Existing Ice Axe Comparison',
      description: 'Compare alpine ice axes',
      primaryKeyword: 'alpine ice axe comparison',
      secondaryKeywords: [],
      contentType: 'product_comparison',
      targetWordCount: 1600,
      language: 'en',
      country: 'US',
      searchIntent: 'commercial',
      priority: 'Medium',
      status: 'Planned',
      plannedDate: '2026-12-25',
      deadlineDate: '2026-12-25',
      editorialNotes: '',
      clusterName: 'Winter Hardware',
      origin: 'manual',
      sourceNotice: 'Test fixture',
      linkedArticleId: null,
      linkedArticleTitle: '',
      linkedArticleStatus: null,
      linkedArticleSeoScore: null,
      linkedArticleWordCount: null,
      revision: 1,
    };
    await mem.fsCreateDoc(
      tokenA,
      'contentCalendarItems',
      calExisting.id,
      calExisting as unknown as Record<string, unknown>
    );

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u.includes('googleapis.com/robot/v1/metadata/x509')) {
        return new Response(JSON.stringify(certRegistry), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return realFetch(input, init);
    }) as typeof fetch;

    const fakeGeminiClient = {
      models: {
        generateContent: async (args: { contents?: unknown }) => {
          const textPrompt = String(args?.contents || '');
          if (textPrompt.includes('Pillar + Supporting Topic Clusters')) {
            return {
              text: JSON.stringify({
                clusters: [
                  {
                    name: 'Alpine Climbing Gear',
                    pillarTopic: 'Crampon Buying Guide',
                    primaryKeyword: 'crampon buying guide',
                    searchIntent: 'commercial',
                    existingPillarUrl: 'https://alpinegear.example.com/guides/crampon-buying-guide',
                    supportingTopics: [
                      {
                        topic: 'Alpine Ice Axe Comparison',
                        primaryKeyword: 'alpine ice axe comparison',
                        existingUrl: 'https://alpinegear.example.com/invented-hallucinated-url',
                      },
                      {
                        topic: 'Mountaineering Gaiter Guide',
                        primaryKeyword: 'mountaineering gaiters',
                      },
                    ],
                  },
                ],
              }),
            };
          }
          return {
            text: JSON.stringify({
              recommendations: [
                {
                  recommendedTitle: 'Alpine Ice Axe Comparison — guaranteed #1 rankings for buyers',
                  targetTopic: 'Alpine Ice Axe Comparison',
                  primaryKeyword: 'alpine ice axe comparison',
                  searchIntent: 'commercial',
                  contentRole: 'comparison',
                  contentType: 'product_comparison',
                  contentAngles: ['Technical vs mountaineering axes'],
                  suggestedPillarUrl: 'https://alpinegear.example.com/invented-pillar',
                  suggestedInternalLinks: [
                    {
                      url: 'https://alpinegear.example.com/guides/crampon-buying-guide',
                      anchorText: 'crampon buying guide',
                      direction: 'from_new',
                    },
                    {
                      url: 'https://alpinegear.example.com/fake-link-url',
                      anchorText: 'fake anchor',
                      direction: 'to_new',
                    },
                  ],
                  estimatedEffort: 'Medium',
                  horizon: '30d',
                  priorityTier: 'High',
                },
              ],
            }),
          };
        },
      },
    } as unknown as GoogleGenAI;

    const commonDeps = {
      geminiClient: fakeGeminiClient,
      fsGetDoc: mem.fsGetDoc,
      fsGetDocWithMeta: mem.fsGetDocWithMeta,
      fsCreateDoc: mem.fsCreateDoc,
      fsUpdateDoc: mem.fsUpdateDoc,
      fsDeleteDoc: mem.fsDeleteDoc,
      fsQueryByOwnerPaginated: mem.fsQueryByOwnerPaginated,
      validatePublicHttpUrlFn: async (rawUrl: string) => {
        const parsed = new URL(rawUrl);
        if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') {
          throw new Error('Blocked private or loopback host by SSRF protection.');
        }
        return parsed;
      },
      inspectPageRawFn: async (targetUrl: string) => ({
        page: {
          url: targetUrl,
          pageType: 'other' as const,
          httpStatus: 404,
          loadTimeMs: 40,
          title: '',
          metaDescription: '',
          h1: '',
          h1Count: 0,
          h2Count: 0,
          h3Count: 0,
          canonicalUrl: '',
          hasCanonical: false,
          noindex: false,
          wordCount: 12,
          totalImages: 0,
          missingAltCount: 0,
          internalLinks: 0,
          externalLinks: 0,
          brokenLinksCount: 0,
          schemaTypes: [],
          mobileFriendly: true,
          redirectChain: [],
          redirectCount: 0,
          metaRobots: '',
          xRobotsTag: '',
          score: 0,
          issuesCount: 1,
          contentHash: 'empty',
          bodyExcerpt: '',
          imageAltsMissingSample: [],
        },
        discoveredInternalLinks: [],
      }),
    };

    // Create two independent app instances to simulate separate serverless instances
    const app1 = createApp({ contentGapDeps: commonDeps });
    const app2 = createApp({ contentGapDeps: commonDeps });
    const server1 = await new Promise<http.Server>((resolve) => {
      const s = app1.listen(0, '127.0.0.1', () => resolve(s));
    });
    const server2 = await new Promise<http.Server>((resolve) => {
      const s = app2.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const base1 = `http://127.0.0.1:${(server1.address() as { port: number }).port}`;
      const base2 = `http://127.0.0.1:${(server2.address() as { port: number }).port}`;

      // 1. SSRF rejection on loopback competitor URL
      const ssrfResp = await realFetch(`${base1}/api/content-gap/analyze`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          websiteId: websiteA.id,
          competitorUrls: ['http://127.0.0.1:8080/internal'],
        }),
      });
      assert.equal(ssrfResp.status, 400);

      // 2. Analyze with thin/404 competitor URL -> honest insufficient competitor evidence
      const analyzeResp = await realFetch(`${base1}/api/content-gap/analyze`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          websiteId: websiteA.id,
          competitorUrls: ['https://rivalgear.example.com/missing-guide'],
          idempotencyKey: 'an_key_1',
        }),
      });
      assert.equal(analyzeResp.status, 200);
      const analyzeBody = (await analyzeResp.json()) as {
        analysis: { competitorEvidence: Array<{ topicsDiscovered: string[]; limitations: string[] }> };
        clusters: TopicCluster[];
      };
      assert.equal(analyzeBody.analysis.competitorEvidence[0].topicsDiscovered.length, 0);
      assert.ok(
        analyzeBody.analysis.competitorEvidence[0].limitations[0].includes('Insufficient competitor')
      );

      // 3. AI cluster suggestions strip hallucinated URLs and do NOT auto-save before user review
      const countBeforeAiClusters = Array.from(mem.docs.keys()).filter((k) =>
        k.startsWith('topicClusters/')
      ).length;
      const genClResp = await realFetch(`${base1}/api/content-gap/clusters/generate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ websiteId: websiteA.id, focusTopic: 'alpine climbing' }),
      });
      assert.equal(genClResp.status, 200);
      const genClBody = (await genClResp.json()) as {
        draftClusters: Array<{
          name: string;
          pillarPageUrl: string | null;
          supportingPages: Array<{ topic: string; existingUrl: string | null }>;
          requiresUserApproval: boolean;
        }>;
      };
      assert.equal(genClBody.draftClusters[0].requiresUserApproval, true);
      assert.equal(
        genClBody.draftClusters[0].pillarPageUrl,
        'https://alpinegear.example.com/guides/crampon-buying-guide'
      );
      assert.equal(
        genClBody.draftClusters[0].supportingPages[0].existingUrl,
        null,
        'Invented supporting page URL must be stripped'
      );
      const countAfterAiClusters = Array.from(mem.docs.keys()).filter((k) =>
        k.startsWith('topicClusters/')
      ).length;
      assert.equal(countAfterAiClusters, countBeforeAiClusters, 'AI draft must require review before save');

      // 4. Create cluster, check duplicate prevention (409), enforce approval gate, edit invalidates approval, OCC conflict (409), cross-tenant 403, split & merge
      const createClResp = await realFetch(`${base1}/api/content-gap/clusters`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          websiteId: websiteA.id,
          name: 'Ice Climbing Hardware',
          pillarTopic: 'Ice Climbing Hardware',
          primaryKeyword: 'ice climbing hardware',
          supportingPages: [
            { id: 'sp_a', topic: 'Ice Screws', primaryKeyword: 'ice screws' },
            { id: 'sp_b', topic: 'Alpine Belay Devices', primaryKeyword: 'alpine belay devices' },
          ],
          humanApproved: false,
        }),
      });
      assert.equal(createClResp.status, 201);
      const { cluster: cl1 } = (await createClResp.json()) as { cluster: TopicCluster };

      // Duplicate blocked
      const dupClResp = await realFetch(`${base1}/api/content-gap/clusters`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          websiteId: websiteA.id,
          name: 'Ice Climbing Hardware',
          primaryKeyword: 'ice climbing hardware',
        }),
      });
      assert.equal(dupClResp.status, 409);

      // Cross-tenant PATCH forbidden
      const crossTenantPatch = await realFetch(`${base1}/api/content-gap/clusters/${cl1.id}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${tokenB}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'approve', confirmApproval: true, expectedRevision: cl1.revision }),
      });
      assert.equal(crossTenantPatch.status, 403);

      // Approve cluster
      const approveResp = await realFetch(`${base1}/api/content-gap/clusters/${cl1.id}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'approve', confirmApproval: true, expectedRevision: cl1.revision }),
      });
      assert.equal(approveResp.status, 200);
      const { cluster: clApproved } = (await approveResp.json()) as { cluster: TopicCluster };
      assert.equal(clApproved.humanApproved, true);

      // Stale revision rejected with 409
      const occResp = await realFetch(`${base1}/api/content-gap/clusters/${cl1.id}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'update', name: 'Renamed', expectedRevision: 1 }),
      });
      assert.equal(occResp.status, 409);

      // Material edit invalidates approval
      const editResp = await realFetch(`${base1}/api/content-gap/clusters/${cl1.id}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'update',
          name: 'Ice Climbing Gear & Hardware',
          expectedRevision: clApproved.revision,
        }),
      });
      assert.equal(editResp.status, 200);
      const { cluster: clEdited } = (await editResp.json()) as { cluster: TopicCluster };
      assert.equal(clEdited.humanApproved, false);

      // Split cluster -> creates second cluster
      const splitResp = await realFetch(`${base1}/api/content-gap/clusters/${cl1.id}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'split',
          supportingIdsToSplit: ['sp_b'],
          newClusterName: 'Belay Systems Cluster',
          expectedRevision: clEdited.revision,
        }),
      });
      assert.equal(splitResp.status, 200);
      const splitBody = (await splitResp.json()) as { cluster: TopicCluster; splitCluster: TopicCluster };
      assert.equal(splitBody.splitCluster.name, 'Belay Systems Cluster');

      // Merge splitCluster back into parent
      const mergeResp = await realFetch(`${base1}/api/content-gap/clusters/merge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceClusterId: splitBody.splitCluster.id,
          targetClusterId: splitBody.cluster.id,
          mergedName: 'Unified Ice Hardware',
        }),
      });
      assert.equal(mergeResp.status, 200);
      const mergeBody = (await mergeResp.json()) as { mergedCluster: TopicCluster; removedClusterId: string };
      assert.equal(mergeBody.mergedCluster.name, 'Unified Ice Hardware');
      assert.equal(mergeBody.removedClusterId, splitBody.splitCluster.id);

      // 5. Strategy generation strips ranking guarantees & hallucinated internal links
      const stratResp = await realFetch(`${base1}/api/content-gap/strategy/generate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ websiteId: websiteA.id, horizon: '60d' }),
      });
      assert.equal(stratResp.status, 200);
      const stratBody = (await stratResp.json()) as {
        strategyItems: Array<{
          recommendedTitle: string;
          suggestedPillarUrl: string | null;
          suggestedInternalLinks: Array<{ url: string }>;
        }>;
      };
      const item = stratBody.strategyItems[0];
      assert.ok(!/guaranteed\s+#1/i.test(item.recommendedTitle), 'Must strip ranking guarantees');
      assert.equal(item.suggestedPillarUrl, null, 'Invented pillar URL must be stripped');
      assert.equal(item.suggestedInternalLinks.length, 1);
      assert.equal(
        item.suggestedInternalLinks[0].url,
        'https://alpinegear.example.com/guides/crampon-buying-guide'
      );

      // 6. Cross-instance duplicate-safe strategy save across app1 and app2
      const [save1, save2] = await Promise.all([
        realFetch(`${base1}/api/content-gap/recommendations/save`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ websiteId: websiteA.id, recommendations: stratBody.strategyItems }),
        }),
        realFetch(`${base2}/api/content-gap/recommendations/save`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ websiteId: websiteA.id, recommendations: stratBody.strategyItems }),
        }),
      ]);
      assert.equal(save1.status, 201);
      assert.equal(save2.status, 201);
      const recDocs = Array.from(mem.docs.keys()).filter((k) =>
        k.startsWith('contentGapRecommendations/')
      );
      assert.equal(recDocs.length, 1, 'Cross-instance concurrent saves must not create duplicate recommendations');

      const savedRecId = recDocs[0].split('/')[1];

      // 7. Confirmation-gated Calendar Handoff prevents duplicate calendar creation
      const noConfirmHandoff = await realFetch(
        `${base1}/api/content-gap/recommendations/${savedRecId}/handoff`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ targetModule: 'content-calendar' }),
        }
      );
      assert.equal(noConfirmHandoff.status, 400);

      const confirmedHandoff = await realFetch(
        `${base1}/api/content-gap/recommendations/${savedRecId}/handoff`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ confirmCreate: true, targetModule: 'content-calendar' }),
        }
      );
      assert.equal(confirmedHandoff.status, 200);
      const handoffBody = (await confirmedHandoff.json()) as {
        deduplicated: boolean;
        calendarItem: { id: string };
      };
      assert.equal(handoffBody.deduplicated, true);
      assert.equal(handoffBody.calendarItem.id, calExisting.id);

      // 8. Copilot workspace grounding includes content-gap module & verified records
      const copilotCtx = await buildCopilotWorkspaceContext({
        idToken: tokenA,
        ownerUid: uidA,
        websiteId: websiteA.id,
        getDocFn: mem.fsGetDoc,
        queryOwnerPaginatedFn: mem.fsQueryByOwnerPaginated,
      });
      const cgStatus = copilotCtx.overview.modules.find((m) => m.module === 'content-gap');
      assert.ok(cgStatus && cgStatus.status !== 'missing');
      assert.ok(copilotCtx.promptTelemetryBlock.includes('CONTENT GAP & TOPICAL AUTHORITY'));
      assert.ok(
        copilotCtx.allowedUrls.has('https://alpinegear.example.com/guides/crampon-buying-guide')
      );
    } finally {
      await closeServer(server1);
      await closeServer(server2);
    }
  });

  it('propagates 403 PERMISSION_DENIED honestly when Firestore rules reject Content Gap writes', async () => {
    const projectId = getFirebaseConfig().projectId;
    const uid = 'cg-perm-user';
    const token = createTestAuth(projectId, uid);
    const website = makeWebsite(uid);

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u.includes('googleapis.com/robot/v1/metadata/x509')) {
        return new Response(JSON.stringify(certRegistry), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return realFetch(input, init);
    }) as typeof fetch;

    const app = createApp({
      contentGapDeps: {
        fsGetDoc: async <T>(_tok: string, col: string, id: string) =>
          col === 'websites' && id === website.id ? (website as unknown as T) : null,
        fsGetDocWithMeta: async () => null,
        fsQueryByOwnerPaginated: async () => [],
        fsCreateDoc: async () => {
          throw new FirestoreRestError('Missing or insufficient permissions.', 403, 'PERMISSION_DENIED');
        },
      },
    });
    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const resp = await realFetch(`${base}/api/content-gap/analyze`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ websiteId: website.id }),
      });
      assert.equal(resp.status, 403);
      const body = (await resp.json()) as { error: string; code: string };
      assert.equal(body.code, 'PERMISSION_DENIED');
      assert.ok(body.error.includes('permissions'));
    } finally {
      await closeServer(server);
    }
  });

  it('maintains schema & security rules parity across firestore.rules, authoritative-candidate.rules, and firebase-blueprint.json', () => {
    const root = process.cwd();
    const baseRules = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');
    const authRules = fs.readFileSync(
      path.join(root, 'firestore.authoritative-candidate.rules'),
      'utf8'
    );
    const blueprint = JSON.parse(
      fs.readFileSync(path.join(root, 'firebase-blueprint.json'), 'utf8')
    ) as {
      entities: Record<string, unknown>;
      firestore: Record<string, unknown>;
    };

    for (const validator of [
      'isValidContentGapAnalysis',
      'isValidTopicCluster',
      'isValidContentGapRecommendation',
    ]) {
      assert.ok(baseRules.includes(validator), `firestore.rules missing ${validator}`);
      assert.ok(
        authRules.includes(validator),
        `firestore.authoritative-candidate.rules missing ${validator}`
      );
    }

    for (const matchPath of [
      '/contentGapAnalyses/{analysisId}',
      '/topicClusters/{clusterId}',
      '/contentGapRecommendations/{recId}',
    ]) {
      assert.ok(blueprint.firestore[matchPath], `firebase-blueprint.json missing ${matchPath}`);
    }
    assert.ok(blueprint.entities.ContentGapAnalysis);
    assert.ok(blueprint.entities.TopicCluster);
    assert.ok(blueprint.entities.ContentGapRecommendation);

    assert.ok(baseRules.includes("'content-gap'"));
    assert.ok(authRules.includes("'content-gap'"));
  });
});
