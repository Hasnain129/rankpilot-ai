// Permanent regression test suite for Step 0 Integration Verification & Phase 1.3 Content Management & Publishing Workflow
// Run with: npx tsx --test tests/content-management.test.ts
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createApp } from '../server/app.ts';
import { getFirebaseConfig } from '../server/firebaseAuth.ts';
import { deriveCalendarStatusFromArticle } from '../src/lib/contentCalendar.ts';
import {
  buildWordPressPublishingPackage,
  canTransitionEditorialStatus,
  computeLineDiff,
  computeMaterialContentHash,
  computeMetadataDiff,
  evaluatePublishingReadiness,
  isScheduledSlotOverdue,
  isValidIanaTimezone,
  isValidTimeHhMm,
  shouldCreateRevisionSnapshot,
} from '../src/lib/contentManagement.ts';
import type {
  ArticleRevisionSnapshot,
  ContentCalendarItem,
  EditorialComment,
  SeoArticle,
  Website,
  WpConnection,
  WpEntity,
} from '../src/types/index.ts';

const testCertRegistry: Record<string, string> = {};

function createTestAuth(projectId: string, uid: string) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const kid = `cm-kid-${crypto.randomUUID().slice(0, 8)}`;
  testCertRegistry[kid] = pubPem;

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
  const sig = signer.sign(privPem).toString('base64url');
  return `${headerB64}.${payloadB64}.${sig}`;
}

function makeMemoryStore() {
  const docs = new Map<string, { data: Record<string, unknown>; updateTime: string }>();
  let seq = 1;
  let force403OnCollection: string | null = null;

  const nextTs = () => `2026-12-14T09:00:${String(seq++).padStart(2, '0')}.000Z`;

  const fsGetDocWithMeta = async <T>(
    _idToken: string,
    collectionPath: string,
    docId: string
  ): Promise<{ data: T & { id: string }; updateTime: string } | null> => {
    const rec = docs.get(`${collectionPath}/${docId}`);
    if (!rec) return null;
    return {
      data: structuredClone(rec.data) as T & { id: string },
      updateTime: rec.updateTime,
    };
  };

  const fsGetDoc = async <T>(
    idToken: string,
    collectionPath: string,
    docId: string
  ): Promise<(T & { id: string }) | null> => {
    const meta = await fsGetDocWithMeta<T>(idToken, collectionPath, docId);
    return meta ? meta.data : null;
  };

  const fsCreateDoc = async (
    _idToken: string,
    collectionPath: string,
    docId: string,
    data: Record<string, unknown>
  ) => {
    if (force403OnCollection === collectionPath) {
      throw Object.assign(new Error('Missing or insufficient permissions.'), {
        status: 403,
        statusCode: 403,
        code: 'PERMISSION_DENIED',
      });
    }
    const key = `${collectionPath}/${docId}`;
    if (docs.has(key)) {
      throw Object.assign(new Error('ALREADY_EXISTS'), { status: 409, statusCode: 409 });
    }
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
    setUpdatedAtOrOptions?:
      | boolean
      | { setUpdatedAt?: boolean; requireUpdateTime?: boolean; expectedUpdateTime?: string }
  ) => {
    if (force403OnCollection === collectionPath) {
      throw Object.assign(new Error('Missing or insufficient permissions.'), {
        status: 403,
        statusCode: 403,
      });
    }
    const options =
      typeof setUpdatedAtOrOptions === 'object' && setUpdatedAtOrOptions !== null
        ? setUpdatedAtOrOptions
        : undefined;
    const key = `${collectionPath}/${docId}`;
    const existing = docs.get(key);
    if (!existing) {
      throw Object.assign(new Error('NOT_FOUND'), { status: 404, statusCode: 404 });
    }
    if (options?.expectedUpdateTime && existing.updateTime !== options.expectedUpdateTime) {
      throw Object.assign(new Error('FAILED_PRECONDITION: updateTime mismatch'), {
        status: 400,
        statusCode: 400,
      });
    }
    const ts = nextTs();
    docs.set(key, {
      data: {
        ...existing.data,
        ...structuredClone(fields),
        updatedAt: options?.setUpdatedAt === false ? existing.data.updatedAt : ts,
      },
      updateTime: ts,
    });
  };

  const fsDeleteDoc = async (
    _idToken: string,
    collectionPath: string,
    docId: string,
    options?: { expectedUpdateTime?: string }
  ) => {
    if (force403OnCollection === collectionPath) {
      throw Object.assign(new Error('Missing or insufficient permissions.'), {
        status: 403,
        statusCode: 403,
      });
    }
    const key = `${collectionPath}/${docId}`;
    const existing = docs.get(key);
    if (!existing) return;
    if (options?.expectedUpdateTime && existing.updateTime !== options.expectedUpdateTime) {
      throw Object.assign(new Error('FAILED_PRECONDITION: updateTime mismatch'), {
        status: 400,
        statusCode: 400,
      });
    }
    docs.delete(key);
  };

  const fsQueryByOwnerPaginated = async <T>(
    _idToken: string,
    collectionPath: string,
    ownerUid: string
  ): Promise<Array<T & { id: string }>> => {
    if (force403OnCollection === collectionPath) {
      throw Object.assign(new Error('Missing or insufficient permissions.'), {
        status: 403,
        statusCode: 403,
      });
    }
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
    setForce403: (collection: string | null) => {
      force403OnCollection = collection;
    },
    fsGetDoc,
    fsGetDocWithMeta,
    fsCreateDoc,
    fsUpdateDoc,
    fsDeleteDoc,
    fsQueryByOwnerPaginated,
  };
}

function makeRichDraftContent(wordTarget = 550): string {
  const baseParagraph =
    'Technical SEO auditing requires structured internal linking, clean semantic headings, descriptive metadata, and verified site architecture to help search engines crawl and understand every commercial and informational page effectively.';
  const words = baseParagraph.split(' ');
  const repeats = Math.ceil(wordTarget / words.length);
  const bodyBlocks: string[] = [];
  for (let i = 0; i < repeats; i += 1) {
    bodyBlocks.push(baseParagraph);
  }
  return [
    '# Technical SEO Audit Workflow Guide',
    '',
    'Technical SEO auditing starts with crawlable architecture and clear keyword intent.',
    '',
    '## Step 1: Audit Site Architecture',
    '',
    bodyBlocks.slice(0, Math.ceil(repeats / 2)).join(' '),
    '',
    'Check our [internal crawl guide](https://example.com/crawl-guide) for details.',
    '',
    '## Step 2: Validate On-Page Signals',
    '',
    bodyBlocks.slice(Math.ceil(repeats / 2)).join(' '),
    '',
    '## Frequently Asked Questions',
    '',
    'How often should audits run? Monthly reviews catch indexation regressions early.',
  ].join('\n');
}

function makeReadyArticle(ownerId: string, id = 'art_ready_1', websiteId = 'web_1'): SeoArticle {
  const content = makeRichDraftContent(540);
  return {
    id,
    ownerId,
    websiteId,
    title: 'Technical SEO Audit Workflow Guide',
    primaryKeyword: 'technical seo audit',
    secondaryKeywords: ['crawl budget', 'site architecture'],
    configuration: {
      websiteId,
      primaryKeyword: 'technical seo audit',
      topic: 'Technical SEO Audit Workflow Guide',
      secondaryKeywords: ['crawl budget', 'site architecture'],
      targetAudience: 'SEO managers and SaaS marketers',
      country: 'US',
      language: 'en',
      searchIntent: 'informational',
      tone: 'professional',
      articleType: 'how_to_guide',
      targetWordCount: 1200,
    },
    brief: {
      primaryKeyword: 'technical seo audit',
      supportingKeywords: ['crawl budget', 'site architecture'],
      semanticKeywords: ['XML sitemap', 'canonical tag'],
      searchIntentAnalysis: 'Informational walkthrough',
      recommendedAngle: 'Step-by-step audit checklist',
      targetAudienceNeeds: ['Identify crawl bottlenecks and canonical issues'],
      importantQuestions: ['How often should technical audits run?'],
      recommendedWordCount: 1200,
      suggestedStructureNotes: ['Intro', 'Architecture', 'On-page signals', 'FAQ'],
      relatedTopics: ['Log file analysis', 'Internal linking'],
      internalLinkingOpportunities: [
        {
          targetUrl: 'https://example.com/crawl-guide',
          title: 'Crawl Guide',
          anchorSuggestion: 'internal crawl guide',
          reason: 'Deep dive into crawl management',
        },
      ],
      aiNotice: 'AI-assisted brief.',
    },
    outline: null,
    content,
    seoMetadata: {
      seoTitle: 'Technical SEO Audit Workflow Guide for Growing Sites',
      metaDescription:
        'Follow this practical technical SEO audit workflow to uncover crawl bottlenecks, canonical conflicts, and internal linking improvements.',
      slug: 'technical-seo-audit-workflow-guide',
      focusKeyword: 'technical seo audit',
      relatedKeywords: ['crawl budget', 'site architecture'],
      suggestedExcerpt: 'Step-by-step technical SEO audit workflow.',
      faqs: [],
    },
    seoAnalysis: {
      overallScore: 86,
      wordCount: 540,
      readingTimeMinutes: 3,
      keywordOccurrences: 8,
      keywordDensityPct: 1.48,
      checks: [],
      recommendations: [],
      methodologyNote: 'Deterministic SEO scoring.',
    },
    wordCount: 540,
    status: 'completed',
    editorialStatus: 'In Progress',
    publishingPlan: {
      targetWebsiteId: websiteId,
      wpTargetSlug: 'technical-seo-audit-workflow-guide',
      featuredImageUrl: 'https://example.com/images/audit-cover.png',
      featuredImageAlt: 'Technical SEO audit dashboard checklist illustration',
    },
    generationProgress: {
      state: 'completed',
      totalSections: 3,
      completedSections: 3,
    },
    revision: 1,
  };
}

async function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
});

function installCertFetchMock() {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('googleapis.com/robot/v1/metadata/x509')) {
      return new Response(JSON.stringify(testCertRegistry), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return realFetch(input, init);
  }) as typeof fetch;
}

describe('Phase 1.3 Pure Engines — Workflow, Revision Throttling, Diff, Readiness & WP Prep', () => {
  it('enforces allowed editorial workflow transitions and calendar status mapping', () => {
    assert.equal(canTransitionEditorialStatus('Draft', 'Ready for Review'), true);
    assert.equal(canTransitionEditorialStatus('Draft', 'Approved'), false);
    assert.equal(canTransitionEditorialStatus('Draft', 'Published'), false);
    assert.equal(canTransitionEditorialStatus('Ready for Review', 'Approved'), true);
    assert.equal(canTransitionEditorialStatus('Ready for Review', 'Changes Requested'), true);
    assert.equal(canTransitionEditorialStatus('Approved', 'Scheduled'), true);
    assert.equal(canTransitionEditorialStatus('Scheduled', 'Published'), true);
    assert.equal(canTransitionEditorialStatus('Archived', 'Published'), false);

    assert.equal(
      deriveCalendarStatusFromArticle('Planned', {
        status: 'completed',
        content: 'body',
        wordCount: 500,
        editorialStatus: 'Approved',
      }),
      'Approved'
    );
    assert.equal(
      deriveCalendarStatusFromArticle('Planned', {
        status: 'draft',
        content: 'body',
        wordCount: 100,
        editorialStatus: 'Ready for Review',
      }),
      'In Review'
    );
  });

  it('throttles revision snapshots during minor autosaves while capturing checkpoints and substantial edits', () => {
    const prev = makeReadyArticle('u1');
    const lastRev: ArticleRevisionSnapshot = {
      id: 'rev_1',
      ownerId: 'u1',
      articleId: prev.id,
      websiteId: prev.websiteId,
      revisionNumber: 1,
      articleRevision: 1,
      changeType: 'initial',
      changeSummary: 'Initial draft',
      contentHash: 'h1',
      actorUid: 'u1',
      actorEmail: 'u1@example.com',
      editorialStatus: 'In Progress',
      title: prev.title,
      primaryKeyword: prev.primaryKeyword,
      secondaryKeywords: prev.secondaryKeywords,
      content: prev.content,
      seoMetadata: prev.seoMetadata,
      wordCount: prev.wordCount,
      seoScore: 86,
      restoredFromRevisionId: null,
      createdAt: new Date(Date.now() - 30_000).toISOString(),
    };

    // Tiny typo tweak -> skip snapshot
    const tinyEdit: SeoArticle = {
      ...prev,
      content: `${prev.content} `,
      wordCount: prev.wordCount,
    };
    assert.equal(
      shouldCreateRevisionSnapshot({
        previousArticle: prev,
        nextArticle: tinyEdit,
        lastRevision: lastRev,
      }).create,
      false
    );

    // Substantial >= 25 word expansion -> capture snapshot
    const bigAddition = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ');
    const majorEdit: SeoArticle = {
      ...prev,
      content: `${prev.content}\n\n${bigAddition}`,
      wordCount: prev.wordCount + 30,
    };
    const majorDecision = shouldCreateRevisionSnapshot({
      previousArticle: prev,
      nextArticle: majorEdit,
      lastRevision: lastRev,
    });
    assert.equal(majorDecision.create, true);
    assert.equal(majorDecision.changeType, 'significant_edit');

    // Explicit checkpoint even when text unchanged -> capture snapshot
    assert.equal(
      shouldCreateRevisionSnapshot({
        previousArticle: prev,
        nextArticle: prev,
        lastRevision: lastRev,
        explicitCheckpoint: true,
      }).changeType,
      'checkpoint'
    );
  });

  it('computes accurate line-level LCS diff and metadata diff', () => {
    const diff = computeLineDiff('line one\nline two\nline three', 'line one\nline updated\nline three\nline four');
    assert.equal(diff.lines.some((d) => d.kind === 'removed' && d.text === 'line two'), true);
    assert.equal(diff.lines.some((d) => d.kind === 'added' && d.text === 'line updated'), true);
    assert.equal(diff.lines.some((d) => d.kind === 'added' && d.text === 'line four'), true);

    const metaDiff = computeMetadataDiff(
      {
        title: 'Old Title',
        primaryKeyword: 'kw',
        seoMetadata: { seoTitle: 'Old SEO', metaDescription: 'Same', slug: 'old-slug', focusKeyword: 'kw' },
      },
      {
        title: 'New Title',
        primaryKeyword: 'kw',
        seoMetadata: { seoTitle: 'Old SEO', metaDescription: 'Same', slug: 'new-slug', focusKeyword: 'kw' },
      }
    );
    assert.deepEqual(
      metaDiff.filter((m) => m.changed).map((m) => m.label),
      ['Article H1 Title', 'URL Slug']
    );
  });

  it('validates IANA timezones, 24h times, and overdue slots', () => {
    assert.equal(isValidIanaTimezone('America/New_York'), true);
    assert.equal(isValidIanaTimezone('Mars/Olympus'), false);
    assert.equal(isValidTimeHhMm('09:30'), true);
    assert.equal(isValidTimeHhMm('25:99'), false);

    assert.equal(
      isScheduledSlotOverdue(
        { plannedDate: '2020-01-01', plannedTime: '09:00', timezone: 'UTC' },
        'Scheduled'
      ),
      true
    );

    assert.equal(
      isScheduledSlotOverdue(
        { plannedDate: '2099-01-01', plannedTime: '09:00', timezone: 'UTC' },
        'Scheduled'
      ),
      false
    );
  });

  it('evaluates publishing readiness and builds draft-only WordPress package using verified catalog categories only', () => {
    const article = makeReadyArticle('user_a');
    const website: Website = {
      id: 'web_1',
      ownerId: 'user_a',
      name: 'Example Co',
      domain: 'example.com',
      url: 'https://example.com',
      industry: 'SaaS',
      trackingId: 'trk_1',
      seoScore: 86,
      pagesScanned: 12,
      status: 'active',
    };
    const wpConn: WpConnection = {
      id: 'wp_1',
      ownerId: 'user_a',
      websiteId: 'web_1',
      siteUrl: 'https://example.com',
      wpUsername: 'editor',
      hasWpAppPassword: false,
      hasWcKeys: false,
      seoPlugin: 'rank_math',
      status: 'connected',
      createdAt: '',
    };
    const wpEntities: WpEntity[] = [
      {
        id: 'cat_1',
        ownerId: 'user_a',
        websiteId: 'web_1',
        remoteId: 12,
        entityType: 'category',
        title: 'Technical SEO',
        slug: 'technical-seo',
        url: 'https://example.com/category/technical-seo',
        seoPlugin: 'rank_math',
        imagesCount: 0,
        missingAltCount: 0,
      },
      {
        id: 'page_1',
        ownerId: 'user_a',
        websiteId: 'web_1',
        remoteId: 20,
        entityType: 'page',
        title: 'Crawl Guide',
        slug: 'crawl-guide',
        url: 'https://example.com/crawl-guide',
        seoPlugin: 'rank_math',
        imagesCount: 0,
        missingAltCount: 0,
      },
    ];
    article.publishingPlan = {
      ...article.publishingPlan,
      wpCategories: ['Technical SEO'],
      wpTags: ['audit', 'crawlability'],
    };

    const readiness = evaluatePublishingReadiness({
      article,
      website,
      wpEntities,
    });
    assert.equal(readiness.readyForApproval, true);
    assert.equal(readiness.blockingIssues.length, 0);

    const pkg = buildWordPressPublishingPackage({
      article,
      website,
      wpConnection: wpConn,
      wpEntities,
    });
    assert.equal(pkg.wpLivePublishingEnabled, false);
    assert.equal(pkg.publicationMode, 'draft_package_only');
    assert.equal(pkg.postPayload.status, 'draft');
    assert.equal(pkg.postPayload.seoMeta.plugin, 'rank_math');
    assert.equal(pkg.postPayload.seoMeta.pluginMetaKeys.rank_math_focus_keyword, 'technical seo audit');
    assert.deepEqual(
      pkg.verifiedCatalogCategories.map((c) => c.title),
      ['Technical SEO']
    );
    assert.equal(pkg.postPayload.contentHtml.includes('<h1>'), false);
    assert.equal(pkg.internalLinkChecks[0]?.status, 'verified_catalog');
  });
});

describe('Step 0 & Phase 1.3 Backend Integration — Dedup, Sync, Workflow, Revisions, Planner & Security', () => {
  it('completes Step 0 verification: manual calendar link/unlink, concurrent duplicate article prevention, and confirmed deletion unlink', async () => {
    installCertFetchMock();
    const store = makeMemoryStore();
    const { projectId } = getFirebaseConfig();
    const tokenA = createTestAuth(projectId, 'user_a');
    const tokenB = createTestAuth(projectId, 'user_b');

    await store.fsCreateDoc(tokenA, 'websites', 'web_1', {
      ownerId: 'user_a',
      name: 'Example Co',
      domain: 'example.com',
      url: 'https://example.com',
    });

    await store.fsCreateDoc(tokenA, 'contentCalendarItems', 'cal_step0', {
      ownerId: 'user_a',
      websiteId: 'web_1',
      title: 'Step 0 Calendar Topic',
      description: '',
      primaryKeyword: 'seo workflow automation',
      secondaryKeywords: [],
      contentType: 'blog_post',
      targetWordCount: 1500,
      language: 'en',
      country: 'US',
      searchIntent: 'informational',
      priority: 'High',
      status: 'Planned',
      plannedDate: '2026-12-20',
      deadlineDate: null,
      editorialNotes: '',
      clusterName: '',
      origin: 'manual',
      sourceNotice: '',
      linkedArticleId: null,
      linkedArticleTitle: '',
      linkedArticleStatus: null,
      linkedArticleSeoScore: null,
      linkedArticleWordCount: null,
      revision: 1,
    });

    const app = createApp({
      wpLivePublishingEnabled: false,
      articleDeps: {
        fsGetDoc: store.fsGetDoc,
        fsGetDocWithMeta: store.fsGetDocWithMeta,
        fsCreateDoc: store.fsCreateDoc,
        fsUpdateDoc: store.fsUpdateDoc,
        fsDeleteDoc: store.fsDeleteDoc,
        fsQueryByOwnerPaginated: store.fsQueryByOwnerPaginated,
      },
      calendarDeps: {
        fsGetDoc: store.fsGetDoc,
        fsGetDocWithMeta: store.fsGetDocWithMeta,
        fsCreateDoc: store.fsCreateDoc,
        fsUpdateDoc: store.fsUpdateDoc,
        fsDeleteDoc: store.fsDeleteDoc,
        fsQueryByOwnerPaginated: store.fsQueryByOwnerPaginated,
      },
      contentManagementDeps: {
        fsGetDoc: store.fsGetDoc,
        fsGetDocWithMeta: store.fsGetDocWithMeta,
        fsCreateDoc: store.fsCreateDoc,
        fsUpdateDoc: store.fsUpdateDoc,
        fsDeleteDoc: store.fsDeleteDoc,
        fsQueryByOwnerPaginated: store.fsQueryByOwnerPaginated,
        wpLivePublishingEnabled: false,
      },
    });

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const addr = server.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      // 1. Concurrent multi-tab POST /api/articles from same calendar item & idempotency key
      const createPayload = {
        websiteId: 'web_1',
        title: 'Step 0 Calendar Topic',
        primaryKeyword: 'seo workflow automation',
        idempotencyKey: 'cal_cal_step0',
        sourceCalendarItemId: 'cal_step0',
        status: 'draft',
        content: '# Step 0 Calendar Topic\n\nInitial outline content.',
        configuration: {
          websiteId: 'web_1',
          primaryKeyword: 'seo workflow automation',
          topic: 'Step 0 Calendar Topic',
          language: 'en',
          targetWordCount: 1500,
        },
        seoMetadata: {
          seoTitle: 'Step 0 Calendar Topic',
          metaDescription: 'Description',
          slug: 'step-0-calendar-topic',
          focusKeyword: 'seo workflow automation',
        },
      };

      const [res1, res2] = await Promise.all([
        realFetch(`${baseUrl}/api/articles`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(createPayload),
        }),
        realFetch(`${baseUrl}/api/articles`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(createPayload),
        }),
      ]);

      const json1 = (await res1.json()) as { article: SeoArticle; deduplicated: boolean };
      const json2 = (await res2.json()) as { article: SeoArticle; deduplicated: boolean };
      assert.equal(json1.article.id, json2.article.id);
      assert.equal(
        [res1.status, res2.status].sort().join(','),
        '200,201'
      );
      assert.equal(json1.deduplicated !== json2.deduplicated, true);

      const createdArticleId = json1.article.id;
      const syncedCal = await store.fsGetDoc<ContentCalendarItem>(
        tokenA,
        'contentCalendarItems',
        'cal_step0'
      );
      assert.equal(syncedCal?.linkedArticleId, createdArticleId);
      assert.equal(syncedCal?.status, 'In Progress');

      // 2. Manual unlink and relink with ownership validation
      const crossLinkRes = await realFetch(`${baseUrl}/api/calendar/cal_step0`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${tokenB}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ linkedArticleId: createdArticleId }),
      });
      assert.equal(crossLinkRes.status, 403);

      const unlinkRes = await realFetch(`${baseUrl}/api/calendar/cal_step0`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ linkedArticleId: null }),
      });
      assert.equal(unlinkRes.status, 200);
      const unlinkedCal = await store.fsGetDoc<ContentCalendarItem>(
        tokenA,
        'contentCalendarItems',
        'cal_step0'
      );
      assert.equal(unlinkedCal?.linkedArticleId, null);

      const relinkRes = await realFetch(`${baseUrl}/api/calendar/cal_step0`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ linkedArticleId: createdArticleId, syncStatusFromArticle: true }),
      });
      assert.equal(relinkRes.status, 200);

      // 3. Deleting article cleanly unlinks calendar item without deleting calendar item
      const delArtRes = await realFetch(`${baseUrl}/api/articles/${createdArticleId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(delArtRes.status, 200);
      const calAfterDelete = await store.fsGetDoc<ContentCalendarItem>(
        tokenA,
        'contentCalendarItems',
        'cal_step0'
      );
      assert.ok(calAfterDelete);
      assert.equal(calAfterDelete.linkedArticleId, null);
    } finally {
      await closeServer(server);
    }
  });

  it('enforces editorial review approval rules, invalidates approval on material edit, preserves immutable revisions & safe restore, schedules with timezone, builds draft-only WP package, and isolates cross-tenant access', async () => {
    installCertFetchMock();
    const store = makeMemoryStore();
    const { projectId } = getFirebaseConfig();
    const tokenA = createTestAuth(projectId, 'user_a');
    const tokenB = createTestAuth(projectId, 'user_b');

    await store.fsCreateDoc(tokenA, 'websites', 'web_1', {
      ownerId: 'user_a',
      name: 'Example Co',
      domain: 'example.com',
      url: 'https://example.com',
    });
    await store.fsCreateDoc(tokenA, 'wpConnections', 'wp_1', {
      ownerId: 'user_a',
      websiteId: 'web_1',
      siteUrl: 'https://example.com',
      wpUsername: 'editor',
      hasWpAppPassword: false,
      hasWcKeys: false,
      seoPlugin: 'yoast',
      status: 'connected',
    });
    await store.fsCreateDoc(tokenA, 'wpEntities', 'cat_1', {
      ownerId: 'user_a',
      websiteId: 'web_1',
      entityType: 'category',
      remoteId: 5,
      title: 'SEO Guides',
      slug: 'seo-guides',
      url: 'https://example.com/category/seo-guides',
      seoPlugin: 'yoast',
      imagesCount: 0,
      missingAltCount: 0,
    });

    const readyArt = makeReadyArticle('user_a', 'art_wf_1', 'web_1');
    readyArt.lastContentHash = computeMaterialContentHash(readyArt);
    await store.fsCreateDoc(tokenA, 'articles', readyArt.id, readyArt as unknown as Record<string, unknown>);
    await store.fsCreateDoc(tokenA, 'contentCalendarItems', 'cal_wf_1', {
      ownerId: 'user_a',
      websiteId: 'web_1',
      title: readyArt.title,
      description: '',
      primaryKeyword: readyArt.primaryKeyword,
      secondaryKeywords: readyArt.secondaryKeywords,
      contentType: 'how_to_guide',
      targetWordCount: 1200,
      language: 'en',
      country: 'US',
      searchIntent: 'informational',
      priority: 'High',
      status: 'Draft Ready',
      plannedDate: '2026-12-22',
      deadlineDate: null,
      editorialNotes: '',
      clusterName: '',
      origin: 'manual',
      sourceNotice: '',
      linkedArticleId: readyArt.id,
      linkedArticleTitle: readyArt.title,
      linkedArticleStatus: 'completed',
      linkedArticleSeoScore: 86,
      linkedArticleWordCount: 540,
      revision: 1,
    });

    // Weak article blocked from approval
    const weakArt = makeReadyArticle('user_a', 'art_weak_1', 'web_1');
    weakArt.content = 'Too short.';
    weakArt.wordCount = 2;
    weakArt.seoMetadata.metaDescription = '';
    weakArt.seoAnalysis.overallScore = 20;
    weakArt.editorialStatus = 'Ready for Review';
    await store.fsCreateDoc(tokenA, 'articles', weakArt.id, weakArt as unknown as Record<string, unknown>);

    const app = createApp({
      wpLivePublishingEnabled: false,
      articleDeps: {
        fsGetDoc: store.fsGetDoc,
        fsGetDocWithMeta: store.fsGetDocWithMeta,
        fsCreateDoc: store.fsCreateDoc,
        fsUpdateDoc: store.fsUpdateDoc,
        fsDeleteDoc: store.fsDeleteDoc,
        fsQueryByOwnerPaginated: store.fsQueryByOwnerPaginated,
      },
      contentManagementDeps: {
        fsGetDoc: store.fsGetDoc,
        fsGetDocWithMeta: store.fsGetDocWithMeta,
        fsCreateDoc: store.fsCreateDoc,
        fsUpdateDoc: store.fsUpdateDoc,
        fsDeleteDoc: store.fsDeleteDoc,
        fsQueryByOwnerPaginated: store.fsQueryByOwnerPaginated,
        wpLivePublishingEnabled: false,
      },
    });

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const addr = server.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      // 1. Cross-tenant access denied
      const crossDetails = await realFetch(`${baseUrl}/api/content-management/articles/${readyArt.id}/details`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });
      assert.equal(crossDetails.status, 403);

      // 2. Weak article blocked on approve
      const blockedApprove = await realFetch(
        `${baseUrl}/api/content-management/articles/${weakArt.id}/transition`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'approve' }),
        }
      );
      assert.equal(blockedApprove.status, 400);
      const blockedJson = (await blockedApprove.json()) as { code?: string };
      assert.equal(blockedJson.code, 'APPROVAL_BLOCKED');

      // 3. Submit review -> request changes requires notes -> approve
      const submitRes = await realFetch(
        `${baseUrl}/api/content-management/articles/${readyArt.id}/transition`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'submit_review' }),
        }
      );
      assert.equal(submitRes.status, 200);
      let current = ((await submitRes.json()) as { article: SeoArticle }).article;
      assert.equal(current.editorialStatus, 'Ready for Review');

      const badReqChanges = await realFetch(
        `${baseUrl}/api/content-management/articles/${readyArt.id}/transition`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'request_changes', notes: '' }),
        }
      );
      assert.equal(badReqChanges.status, 400);

      const approveRes = await realFetch(
        `${baseUrl}/api/content-management/articles/${readyArt.id}/transition`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'approve', notes: 'SEO and links verified.' }),
        }
      );
      assert.equal(approveRes.status, 200);
      current = ((await approveRes.json()) as { article: SeoArticle }).article;
      assert.equal(current.editorialStatus, 'Approved');
      assert.equal(current.editorialReview?.decisionByUid, 'user_a');

      const calAfterApprove = await store.fsGetDoc<ContentCalendarItem>(
        tokenA,
        'contentCalendarItems',
        'cal_wf_1'
      );
      assert.equal(calAfterApprove?.status, 'Approved');

      // 4. Schedule article with invalid timezone rejected, valid timezone succeeds & syncs calendar
      const badTz = await realFetch(
        `${baseUrl}/api/content-management/articles/${readyArt.id}/schedule`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'schedule',
            plannedDate: '2026-12-28',
            plannedTime: '10:30',
            timezone: 'Bad/Zone',
          }),
        }
      );
      assert.equal(badTz.status, 400);

      const schedRes = await realFetch(
        `${baseUrl}/api/content-management/articles/${readyArt.id}/schedule`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'schedule',
            plannedDate: '2026-12-28',
            plannedTime: '10:30',
            timezone: 'America/New_York',
            expectedRevision: current.revision,
          }),
        }
      );
      assert.equal(schedRes.status, 200);
      current = ((await schedRes.json()) as { article: SeoArticle }).article;
      assert.equal(current.editorialStatus, 'Scheduled');
      assert.equal(current.publishingPlan?.plannedDate, '2026-12-28');
      const calAfterSched = await store.fsGetDoc<ContentCalendarItem>(
        tokenA,
        'contentCalendarItems',
        'cal_wf_1'
      );
      assert.equal(calAfterSched?.status, 'Scheduled');
      assert.equal(calAfterSched?.plannedDate, '2026-12-28');

      // 5. Material edit via PUT /api/articles/:id invalidates approval automatically & syncs calendar
      const materialEditContent = `${current.content}\n\n${Array.from({ length: 32 }, (_, i) => `added${i}`).join(' ')}`;
      const putRes = await realFetch(`${baseUrl}/api/articles/${readyArt.id}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...current,
          content: materialEditContent,
          expectedRevision: current.revision,
          expectedUpdateTime: current.updateTime,
        }),
      });
      assert.equal(putRes.status, 200);
      const putJson = (await putRes.json()) as {
        article: SeoArticle;
        approvalInvalidated: boolean;
        revisionCreated: boolean;
      };
      assert.equal(putJson.approvalInvalidated, true);
      assert.equal(putJson.article.editorialStatus, 'In Progress');
      assert.ok(putJson.article.editorialReview?.approvalInvalidatedAt);
      current = putJson.article;

      // 6. Manual checkpoint + non-destructive restore
      const cpRes = await realFetch(
        `${baseUrl}/api/content-management/articles/${readyArt.id}/revisions`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ summary: 'Before rollback test' }),
        }
      );
      assert.equal(cpRes.status, 201);
      const cpJson = (await cpRes.json()) as { article: SeoArticle; revision: ArticleRevisionSnapshot };
      current = cpJson.article;

      const detailsRes = await realFetch(
        `${baseUrl}/api/content-management/articles/${readyArt.id}/details`,
        { headers: { Authorization: `Bearer ${tokenA}` } }
      );
      assert.equal(detailsRes.status, 200);
      const detailsJson = (await detailsRes.json()) as {
        revisions: ArticleRevisionSnapshot[];
        comments: EditorialComment[];
        wpPackage: {
          wpLivePublishingEnabled: boolean;
          verifiedCatalogCategories: Array<{ title: string; slug: string; url: string }>;
        };
      };
      assert.ok(detailsJson.revisions.length >= 2);
      assert.equal(detailsJson.wpPackage.wpLivePublishingEnabled, false);
      assert.equal(
        detailsJson.comments.some((c) => c.kind === 'approval_invalidated'),
        true
      );

      // Restore to earliest recorded snapshot (before material edit)
      const earliestRev = detailsJson.revisions[detailsJson.revisions.length - 1];
      const restoreRes = await realFetch(
        `${baseUrl}/api/content-management/articles/${readyArt.id}/revisions/${earliestRev.id}/restore`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ expectedRevision: current.revision }),
        }
      );
      assert.equal(restoreRes.status, 200);
      const restoreJson = (await restoreRes.json()) as {
        article: SeoArticle;
        restoredRevision: ArticleRevisionSnapshot;
      };
      assert.equal(restoreJson.restoredRevision.changeType, 'restore');
      assert.equal(restoreJson.restoredRevision.restoredFromRevisionId, earliestRev.id);

      // 7. WordPress prep preserves only verified catalog categories & keeps draft_package_only
      const prepRes = await realFetch(
        `${baseUrl}/api/content-management/articles/${readyArt.id}/publishing-prep`,
        {
          method: 'PUT',
          headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            targetWebsiteId: 'web_1',
            wpCategories: ['SEO Guides', 'Bogus Category'],
            wpTags: ['technical-seo'],
            expectedRevision: restoreJson.article.revision,
          }),
        }
      );
      assert.equal(prepRes.status, 200);
      const prepJson = (await prepRes.json()) as {
        article: SeoArticle;
        wpPackage: {
          wpLivePublishingEnabled: boolean;
          publicationMode: string;
          verifiedCatalogCategories: Array<{ title: string; slug: string; url: string }>;
          postPayload: {
            seoMeta: {
              plugin: string;
            };
          };
        };
      };
      assert.deepEqual(prepJson.article.publishingPlan?.wpCategories, ['SEO Guides']);
      assert.equal(prepJson.wpPackage.wpLivePublishingEnabled, false);
      assert.equal(prepJson.wpPackage.publicationMode, 'draft_package_only');
      assert.equal(prepJson.wpPackage.postPayload.seoMeta.plugin, 'yoast');

      // 8. Bulk archive & partial cross-tenant error handling
      const bulkRes = await realFetch(`${baseUrl}/api/content-management/bulk`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'archive',
          articleIds: [readyArt.id, 'non_existent_art'],
        }),
      });
      assert.equal(bulkRes.status, 207);
      const bulkJson = (await bulkRes.json()) as {
        succeededIds: string[];
        failed: Array<{ id: string; status: number }>;
      };
      assert.deepEqual(bulkJson.succeededIds, [readyArt.id]);
      assert.equal(bulkJson.failed.length, 1);
      assert.equal(bulkJson.failed[0].status, 404);
    } finally {
      await closeServer(server);
    }
  });

  it('keeps firestore.rules, firestore.authoritative-candidate.rules, and firebase-blueprint.json aligned with EditorialCommentKind, ArticleRevision, and PublishingPlan', () => {
    const rulesText = fs.readFileSync(path.resolve('firestore.rules'), 'utf8');
    const candidateRulesText = fs.readFileSync(
      path.resolve('firestore.authoritative-candidate.rules'),
      'utf8'
    );
    const blueprint = JSON.parse(
      fs.readFileSync(path.resolve('firebase-blueprint.json'), 'utf8')
    ) as {
      entities: {
        EditorialComment: { properties: { kind: { enum: string[] }; resultingStatus: { enum: string[] } } };
        ArticleRevision: { properties: { changeType: { enum: string[] }; editorialStatus: { enum: string[] } } };
        SeoArticle: { properties: { editorialStatus: { enum: string[] } } };
      };
    };

    const expectedCommentKinds = [
      'comment',
      'submit_review',
      'request_changes',
      'approve',
      'reject',
      'schedule',
      'publish_manual',
      'archive',
      'restore',
      'approval_invalidated',
    ];
    for (const kind of expectedCommentKinds) {
      assert.ok(
        blueprint.entities.EditorialComment.properties.kind.enum.includes(kind),
        `firebase-blueprint.json EditorialComment.kind missing ${kind}`
      );
      assert.ok(
        rulesText.includes(`'${kind}'`),
        `firestore.rules EditorialComment.kind missing ${kind}`
      );
      assert.ok(
        candidateRulesText.includes(`'${kind}'`),
        `firestore.authoritative-candidate.rules EditorialComment.kind missing ${kind}`
      );
    }

    for (const staleKind of ['approved', 'rejected', 'scheduled', 'published', 'reopened', 'archived']) {
      // Check specifically inside isValidEditorialComment block so lowercase status strings elsewhere don't confuse
      const commentFnStart = candidateRulesText.indexOf('function isValidEditorialComment');
      const commentFnEnd = candidateRulesText.indexOf('function isValidContentCalendarItem');
      const commentFnSlice = candidateRulesText.slice(commentFnStart, commentFnEnd);
      assert.equal(
        commentFnSlice.includes(`'${staleKind}'`),
        false,
        `firestore.authoritative-candidate.rules isValidEditorialComment must not contain stale kind ${staleKind}`
      );
    }

    for (const [label, content] of [
      ['firestore.rules', rulesText],
      ['firestore.authoritative-candidate.rules', candidateRulesText],
    ] as const) {
      assert.ok(
        content.includes('data.publishingPlan.size() <= 20'),
        `${label} must allow up to 20 keys on ArticlePublishingPlan`
      );
      assert.ok(
        content.includes('data.secondaryKeywords[0] is string && data.secondaryKeywords[0].size() <= 160'),
        `${label} must include element guard on ArticleRevision.secondaryKeywords`
      );
    }
  });

  it('deduplicates concurrent article creation across two independent server instances via atomic deterministic Firestore IDs', async () => {
    installCertFetchMock();
    const store = makeMemoryStore();
    const { projectId } = getFirebaseConfig();
    const uidA = 'user_a';
    const tokenA = createTestAuth(projectId, uidA);

    await store.fsCreateDoc(tokenA, 'websites', 'web_1', {
      ownerId: uidA,
      name: 'Alpha Site',
      url: 'https://alpha.example.com',
      domain: 'alpha.example.com',
    });
    await store.fsCreateDoc(tokenA, 'contentCalendarItems', 'cal_multi_1', {
      ownerId: uidA,
      websiteId: 'web_1',
      title: 'Cross Instance SEO Guide',
      description: 'Test calendar item',
      primaryKeyword: 'cross instance seo',
      secondaryKeywords: [],
      contentType: 'blog_post',
      targetWordCount: 1500,
      language: 'en',
      country: 'US',
      searchIntent: 'informational',
      priority: 'High',
      status: 'Planned',
      plannedDate: '2026-12-20',
      deadlineDate: null,
      editorialNotes: '',
      clusterName: '',
      origin: 'manual',
      sourceNotice: '',
      linkedArticleId: null,
      linkedArticleTitle: '',
      linkedArticleStatus: null,
      linkedArticleSeoScore: null,
      linkedArticleWordCount: null,
      revision: 1,
    });

    // Inject a brief pre-write race window so both independent server instances pass initial read simultaneously
    let barrierArrivals = 0;
    let releaseBarrier!: () => void;
    const barrierPromise = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const slowQueryByOwner: typeof store.fsQueryByOwnerPaginated = async <T>(
      idToken: string,
      collectionPath: string,
      ownerUid: string
    ) => {
      const rows = await store.fsQueryByOwnerPaginated<T>(idToken, collectionPath, ownerUid);
      if (collectionPath === 'articles') {
        barrierArrivals += 1;
        if (barrierArrivals >= 2) releaseBarrier();
        await Promise.race([barrierPromise, new Promise((r) => setTimeout(r, 200))]);
      }
      return rows;
    };

    const instance1 = createApp({
      articleDeps: {
        fsGetDoc: store.fsGetDoc,
        fsGetDocWithMeta: store.fsGetDocWithMeta,
        fsCreateDoc: store.fsCreateDoc,
        fsUpdateDoc: store.fsUpdateDoc,
        fsDeleteDoc: store.fsDeleteDoc,
        fsQueryByOwnerPaginated: slowQueryByOwner,
      },
      calendarDeps: {
        fsGetDoc: store.fsGetDoc,
        fsGetDocWithMeta: store.fsGetDocWithMeta,
        fsCreateDoc: store.fsCreateDoc,
        fsUpdateDoc: store.fsUpdateDoc,
        fsDeleteDoc: store.fsDeleteDoc,
        fsQueryByOwnerPaginated: store.fsQueryByOwnerPaginated,
      },
    });
    const instance2 = createApp({
      articleDeps: {
        fsGetDoc: store.fsGetDoc,
        fsGetDocWithMeta: store.fsGetDocWithMeta,
        fsCreateDoc: store.fsCreateDoc,
        fsUpdateDoc: store.fsUpdateDoc,
        fsDeleteDoc: store.fsDeleteDoc,
        fsQueryByOwnerPaginated: slowQueryByOwner,
      },
      calendarDeps: {
        fsGetDoc: store.fsGetDoc,
        fsGetDocWithMeta: store.fsGetDocWithMeta,
        fsCreateDoc: store.fsCreateDoc,
        fsUpdateDoc: store.fsUpdateDoc,
        fsDeleteDoc: store.fsDeleteDoc,
        fsQueryByOwnerPaginated: store.fsQueryByOwnerPaginated,
      },
    });

    const server1 = await new Promise<http.Server>((resolve) => {
      const s = instance1.listen(0, '127.0.0.1', () => resolve(s));
    });
    const server2 = await new Promise<http.Server>((resolve) => {
      const s = instance2.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl1 = `http://127.0.0.1:${(server1.address() as { port: number }).port}`;
    const baseUrl2 = `http://127.0.0.1:${(server2.address() as { port: number }).port}`;
    try {
      const [res1, res2] = await Promise.all([
        realFetch(`${baseUrl1}/api/articles`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Cross Instance SEO Guide',
            primaryKeyword: 'cross instance seo',
            websiteId: 'web_1',
            sourceCalendarItemId: 'cal_multi_1',
            idempotencyKey: 'tab_one_key_1234',
            status: 'draft',
            content: '# Cross Instance SEO Guide\n\nInitial outline.',
            configuration: {
              websiteId: 'web_1',
              primaryKeyword: 'cross instance seo',
              topic: 'Cross Instance SEO Guide',
              language: 'en',
              targetWordCount: 1500,
            },
            seoMetadata: {
              seoTitle: 'Cross Instance SEO Guide',
              metaDescription: 'Cross instance guide description',
              slug: 'cross-instance-seo-guide',
              focusKeyword: 'cross instance seo',
            },
          }),
        }),
        realFetch(`${baseUrl2}/api/articles`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Cross Instance SEO Guide',
            primaryKeyword: 'cross instance seo',
            websiteId: 'web_1',
            sourceCalendarItemId: 'cal_multi_1',
            idempotencyKey: 'tab_two_key_5678',
            status: 'draft',
            content: '# Cross Instance SEO Guide\n\nInitial outline.',
            configuration: {
              websiteId: 'web_1',
              primaryKeyword: 'cross instance seo',
              topic: 'Cross Instance SEO Guide',
              language: 'en',
              targetWordCount: 1500,
            },
            seoMetadata: {
              seoTitle: 'Cross Instance SEO Guide',
              metaDescription: 'Cross instance guide description',
              slug: 'cross-instance-seo-guide',
              focusKeyword: 'cross instance seo',
            },
          }),
        }),
      ]);

      assert.ok([200, 201].includes(res1.status), `unexpected status1 ${res1.status}`);
      assert.ok([200, 201].includes(res2.status), `unexpected status2 ${res2.status}`);
      const json1 = (await res1.json()) as { article: SeoArticle; deduplicated: boolean };
      const json2 = (await res2.json()) as { article: SeoArticle; deduplicated: boolean };
      assert.equal(json1.article.id, json2.article.id);
      assert.equal(Number(json1.deduplicated) + Number(json2.deduplicated), 1);

      const storedArticles = await store.fsQueryByOwnerPaginated<SeoArticle>(tokenA, 'articles', uidA);
      assert.equal(storedArticles.length, 1);
    } finally {
      await Promise.all([closeServer(server1), closeServer(server2)]);
    }
  });
});
