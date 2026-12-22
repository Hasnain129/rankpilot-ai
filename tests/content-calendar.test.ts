// Permanent regression test suite for Phase 1.2: SEO Content Calendar
// Run with: npx tsx --test tests/content-calendar.test.ts
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { GoogleGenAI } from '@google/genai';
import { createApp } from '../server/app.ts';
import { getFirebaseConfig } from '../server/firebaseAuth.ts';
import {
  addDaysIso,
  buildMonthCalendarDays,
  buildWeekCalendarDays,
  computeCalendarStatistics,
  deriveCalendarStatusFromArticle,
  detectDuplicateCalendarKeywords,
  diffDaysIso,
  shiftCalendarAnchor,
  stripUnsafeCalendarText,
  validateAiContentPlanRequest,
  validateAndNormalizeCalendarItemInput,
} from '../src/lib/contentCalendar.ts';
import type { ContentCalendarItem, SeoArticle } from '../src/types/index.ts';

const testCertRegistry: Record<string, string> = {};

function createTestAuth(projectId: string, uid: string) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const kid = `cal-kid-${crypto.randomUUID().slice(0, 8)}`;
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

function makeMockGemini(
  handler: (params: {
    model: string;
    contents: unknown;
    config?: Record<string, unknown>;
  }) => Promise<{ text?: string }>
): GoogleGenAI {
  return {
    models: {
      generateContent: handler,
    },
  } as unknown as GoogleGenAI;
}

function makeMemoryStore() {
  const docs = new Map<string, { data: Record<string, unknown>; updateTime: string }>();
  let seq = 1;
  let forceCalendarWrite403 = false;

  const nextTs = () => `2026-12-10T06:00:${String(seq++).padStart(2, '0')}.000Z`;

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
    if (forceCalendarWrite403 && collectionPath === 'contentCalendarItems') {
      const err = Object.assign(new Error('Missing or insufficient permissions.'), {
        status: 403,
        statusCode: 403,
        code: 'PERMISSION_DENIED',
      });
      throw err;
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
    setUpdatedAtOrOptions?: boolean | { setUpdatedAt?: boolean; requireUpdateTime?: boolean; expectedUpdateTime?: string }
  ) => {
    const options =
      typeof setUpdatedAtOrOptions === 'object' && setUpdatedAtOrOptions !== null
        ? setUpdatedAtOrOptions
        : undefined;
    if (forceCalendarWrite403 && collectionPath === 'contentCalendarItems') {
      throw Object.assign(new Error('Missing or insufficient permissions.'), {
        status: 403,
        statusCode: 403,
      });
    }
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
        updatedAt: ts,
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
    setForceCalendarWrite403: (val: boolean) => {
      forceCalendarWrite403 = val;
    },
    fsGetDoc,
    fsGetDocWithMeta,
    fsCreateDoc,
    fsUpdateDoc,
    fsDeleteDoc,
    fsQueryByOwnerPaginated,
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

describe('Phase 1.2 SEO Content Calendar — Date Math, Validation, Sanitization & Stats Engine', () => {
  it('handles UTC date math across month and year boundaries without timezone drift', () => {
    assert.equal(addDaysIso('2026-12-30', 3), '2027-01-02');
    assert.equal(addDaysIso('2024-02-28', 1), '2024-02-29'); // leap year
    assert.equal(diffDaysIso('2026-04-10', '2026-04-17'), 7);
    assert.equal(shiftCalendarAnchor('2026-12-15', 'month', 1), '2027-01-01');
    assert.equal(shiftCalendarAnchor('2026-01-15', 'month', -1), '2025-12-01');
    assert.equal(shiftCalendarAnchor('2026-04-15', 'week', 1), '2026-04-22');

    const monthCells = buildMonthCalendarDays('2026-04-15', '2026-04-15');
    assert.equal(monthCells.length, 42);
    assert.equal(monthCells.find((c) => c.isToday)?.isoDate, '2026-04-15');

    const weekCells = buildWeekCalendarDays('2026-04-15', '2026-04-15');
    assert.equal(weekCells.length, 7);
    assert.equal(weekCells[0].isoDate, '2026-04-12'); // Sunday
    assert.equal(weekCells[6].isoDate, '2026-04-18'); // Saturday
  });

  it('sanitizes XSS vectors and enforces input boundaries cleanly', () => {
    const cleaned = stripUnsafeCalendarText(
      'Guide <script>alert(1)</script><img src=x onerror="steal()"> Notes',
      500
    );
    assert.ok(!/<script/i.test(cleaned));
    assert.ok(!/onerror/i.test(cleaned));
    assert.ok(cleaned.includes('Guide'));
    assert.ok(cleaned.includes('Notes'));

    const invalidDate = validateAndNormalizeCalendarItemInput({
      title: 'Valid Title',
      primaryKeyword: 'seo audit',
      plannedDate: '2026-02-30',
    });
    assert.equal(invalidDate.valid, false);
    assert.match(invalidDate.errors[0], /YYYY-MM-DD/i);

    const invalidPlan = validateAiContentPlanRequest({
      durationDays: 120,
      niche: 'SEO',
      startDate: '2026-04-10',
    });
    assert.equal(invalidPlan.valid, false);
  });

  it('detects duplicate or overlapping planned keywords scoped safely by website', () => {
    const sampleItems = [
      {
        id: 'cal_1',
        ownerId: 'u1',
        websiteId: 'web_a',
        title: 'Technical SEO Guide',
        primaryKeyword: 'technical seo checklist',
        secondaryKeywords: ['crawl budget'],
        plannedDate: '2026-04-10',
        status: 'Planned',
      },
      {
        id: 'cal_2',
        ownerId: 'u1',
        websiteId: 'web_b',
        title: 'Other Site Guide',
        primaryKeyword: 'technical seo checklist',
        secondaryKeywords: [],
        plannedDate: '2026-04-12',
        status: 'Planned',
      },
    ] as ContentCalendarItem[];

    const matchesWebA = detectDuplicateCalendarKeywords(sampleItems, 'Technical SEO Checklist', {
      websiteId: 'web_a',
    });
    assert.equal(matchesWebA.length, 1);
    assert.equal(matchesWebA[0].item.id, 'cal_1');
    assert.equal(matchesWebA[0].matchType, 'exact');

    const relatedMatch = detectDuplicateCalendarKeywords(sampleItems, 'ecommerce technical seo checklist', {
      websiteId: 'web_a',
    });
    assert.equal(relatedMatch.length, 1);
    assert.equal(relatedMatch[0].matchType, 'related_phrase');
  });

  it('calculates real persisted statistics, overdue tasks, upcoming deadlines, and editorial status sync', () => {
    const today = '2026-04-15';
    const items: ContentCalendarItem[] = [
      {
        id: 'c_overdue',
        ownerId: 'u1',
        websiteId: 'w1',
        title: 'Overdue Audit Post',
        description: '',
        primaryKeyword: 'seo audit',
        secondaryKeywords: [],
        contentType: 'blog_post',
        targetWordCount: 1500,
        language: 'en',
        country: 'US',
        searchIntent: 'informational',
        priority: 'Urgent',
        status: 'Planned',
        plannedDate: '2026-04-10',
        deadlineDate: '2026-04-12',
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
      },
      {
        id: 'c_upcoming',
        ownerId: 'u1',
        websiteId: 'w1',
        title: 'Upcoming Guide',
        description: '',
        primaryKeyword: 'schema markup',
        secondaryKeywords: [],
        contentType: 'how_to_guide',
        targetWordCount: 1500,
        language: 'en',
        country: 'US',
        searchIntent: 'informational',
        priority: 'High',
        status: 'Draft Ready',
        plannedDate: '2026-04-17',
        deadlineDate: '2026-04-18',
        editorialNotes: '',
        clusterName: '',
        origin: 'manual',
        sourceNotice: '',
        linkedArticleId: 'art_1',
        linkedArticleTitle: 'Schema Guide',
        linkedArticleStatus: 'completed',
        linkedArticleSeoScore: 88,
        linkedArticleWordCount: 1450,
        revision: 1,
      },
      {
        id: 'c_done',
        ownerId: 'u1',
        websiteId: 'w1',
        title: 'Published Guide',
        description: '',
        primaryKeyword: 'sitemap xml',
        secondaryKeywords: [],
        contentType: 'blog_post',
        targetWordCount: 1200,
        language: 'en',
        country: 'US',
        searchIntent: 'informational',
        priority: 'Medium',
        status: 'Published',
        plannedDate: '2026-04-05',
        deadlineDate: null,
        editorialNotes: '',
        clusterName: '',
        origin: 'manual',
        sourceNotice: '',
        linkedArticleId: 'art_2',
        linkedArticleTitle: 'Sitemap XML',
        linkedArticleStatus: 'completed',
        linkedArticleSeoScore: 92,
        linkedArticleWordCount: 1300,
        revision: 2,
      },
    ];

    const stats = computeCalendarStatistics(items, today);
    assert.equal(stats.totalCount, 3);
    assert.equal(stats.overdueCount, 1);
    assert.equal(stats.upcomingDeadlinesCount, 1);
    assert.equal(stats.completedCount, 1);
    assert.equal(stats.completionRatePct, 33);
    assert.ok(stats.tasks.some((t) => t.kind === 'overdue' && t.itemId === 'c_overdue'));
    assert.ok(stats.tasks.some((t) => t.kind === 'due_soon' && t.itemId === 'c_upcoming'));

    // Editorial progress transitions safely without downgrading Approved/Published
    const draftArt = { status: 'draft', content: 'Intro', wordCount: 40 } as Pick<
      SeoArticle,
      'status' | 'content' | 'wordCount'
    >;
    const doneArt = { status: 'completed', content: 'Full article', wordCount: 1200 } as Pick<
      SeoArticle,
      'status' | 'content' | 'wordCount'
    >;
    assert.equal(deriveCalendarStatusFromArticle('Planned', draftArt), 'In Progress');
    assert.equal(deriveCalendarStatusFromArticle('In Progress', doneArt), 'Draft Ready');
    assert.equal(deriveCalendarStatusFromArticle('Approved', draftArt), 'Approved');
    assert.equal(deriveCalendarStatusFromArticle('Published', draftArt), 'Published');
  });
});

describe('Phase 1.2 SEO Content Calendar — Backend API, Ownership, OCC, Telemetry Grounding & Article Preservation', () => {
  it('enforces CRUD, website/article ownership, OCC conflicts, batch error honesty, AI planning grounding, and article preservation on delete', async () => {
    const fbCfg = getFirebaseConfig();
    const tokenA = createTestAuth(fbCfg.projectId, 'user_cal_a');
    const tokenB = createTestAuth(fbCfg.projectId, 'user_cal_b');

    const mem = makeMemoryStore();
    mem.docs.set('websites/web_a', {
      data: { id: 'web_a', ownerId: 'user_cal_a', name: 'Acme Commerce', url: 'https://acme.io', domain: 'acme.io', industry: 'Ecommerce' },
      updateTime: '2026-12-10T04:00:00.000Z',
    });
    mem.docs.set('websites/web_b', {
      data: { id: 'web_b', ownerId: 'user_cal_b', name: 'Beta Store', url: 'https://beta.io', domain: 'beta.io' },
      updateTime: '2026-12-10T04:00:00.000Z',
    });
    mem.docs.set('articles/art_owned_a', {
      data: {
        id: 'art_owned_a',
        ownerId: 'user_cal_a',
        websiteId: 'web_a',
        title: 'Headless Ecommerce SEO Blueprint',
        primaryKeyword: 'headless ecommerce seo',
        status: 'completed',
        wordCount: 1850,
        seoAnalysis: { overallScore: 89 },
      },
      updateTime: '2026-12-10T04:00:00.000Z',
    });
    // Real owned telemetry for AI planner grounding
    mem.docs.set('keywordProjects/kw_a', {
      data: {
        id: 'kw_a',
        ownerId: 'user_cal_a',
        websiteId: 'web_a',
        seedKeyword: 'shopify speed optimization',
        clusters: [{ clusterName: 'Store Performance', recommendedPrimaryKeyword: 'core web vitals shopify', keywords: ['lcp optimization'] }],
        contentIdeas: [{ title: 'How to Fix Shopify CLS Shifts', targetKeyword: 'shopify cls fix', format: 'Guide' }],
      },
      updateTime: '2026-12-10T04:00:00.000Z',
    });
    mem.docs.set('gscSnapshots/gsc_a', {
      data: {
        id: 'gsc_a',
        ownerId: 'user_cal_a',
        websiteId: 'web_a',
        topQueries: [{ query: 'headless storefront speed', clicks: 45, impressions: 1420, position: 8.4 }],
      },
      updateTime: '2026-12-10T04:00:00.000Z',
    });

    const seenPrompts: string[] = [];
    let simulateTimeout = false;

    const mockGemini = makeMockGemini(async ({ contents, config }) => {
      seenPrompts.push(String(contents || ''));
      const sig = config?.abortSignal as AbortSignal | undefined;
      if (simulateTimeout) {
        await new Promise((_res, reject) => {
          const timer = setTimeout(() => reject(new DOMException('Timeout', 'TimeoutError')), 500);
          sig?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(sig.reason || new DOMException('Aborted', 'TimeoutError'));
            },
            { once: true }
          );
        });
      }
      return {
        text: JSON.stringify({
          suggestions: [
            {
              title: 'How to Fix Shopify CLS Shifts Without Plugins',
              description: 'Actionable guide referencing verified Store Performance gaps.',
              primaryKeyword: 'shopify cls fix',
              secondaryKeywords: ['core web vitals', 'layout shift'],
              searchIntent: 'informational',
              recommendedAngle: 'Developer-friendly CSS aspect-ratio checklist',
              contentType: 'how_to_guide',
              targetWordCount: 1600,
              priority: 'High',
              recommendedDate: '2026-04-14',
              clusterName: 'Store Performance',
              telemetryBasis: 'Saved Keyword Research session & GSC snapshot',
            },
            {
              title: 'Headless Storefront Speed Architecture',
              description: 'Compare SSR caching and edge hydration patterns.',
              primaryKeyword: 'headless storefront speed',
              secondaryKeywords: ['edge caching', 'ttfb'],
              searchIntent: 'commercial',
              recommendedAngle: 'Technical benchmark criteria',
              contentType: 'blog_post',
              targetWordCount: 1800,
              priority: 'Medium',
              recommendedDate: '2099-01-01', // Out-of-bounds date to test clamping
              clusterName: 'Store Performance',
              telemetryBasis: 'Verified GSC query impressions (1,420)',
            },
          ],
        }),
      };
    });

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.startsWith('https://www.googleapis.com/robot/v1/metadata/x509/')) {
        return new Response(JSON.stringify(testCertRegistry), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=3600' },
        });
      }
      if (urlStr.startsWith('http://127.0.0.1:')) {
        return realFetch(input, init);
      }
      throw new Error(`Unexpected external fetch: ${urlStr}`);
    }) as typeof fetch;

    const app = createApp({
      calendarDeps: {
        geminiClient: mockGemini,
        fsGetDoc: mem.fsGetDoc as never,
        fsGetDocWithMeta: mem.fsGetDocWithMeta as never,
        fsCreateDoc: mem.fsCreateDoc as never,
        fsUpdateDoc: mem.fsUpdateDoc as never,
        fsDeleteDoc: mem.fsDeleteDoc as never,
        fsQueryByOwnerPaginated: mem.fsQueryByOwnerPaginated as never,
        endpointDeadlineMs: 400,
      },
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const base = `http://127.0.0.1:${addr.port}`;

      // 1) Cross-tenant website & article linkage rejection
      const crossSiteRes = await realFetch(`${base}/api/calendar`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenB}` },
        body: JSON.stringify({
          websiteId: 'web_a',
          title: 'Cross-site attempt',
          primaryKeyword: 'unauthorized keyword',
          plannedDate: '2026-04-15',
        }),
      });
      assert.equal(crossSiteRes.status, 403);

      const crossArtRes = await realFetch(`${base}/api/calendar`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenB}` },
        body: JSON.stringify({
          websiteId: 'web_b',
          title: 'Cross-article attempt',
          primaryKeyword: 'unauthorized article link',
          plannedDate: '2026-04-15',
          linkedArticleId: 'art_owned_a',
        }),
      });
      assert.equal(crossArtRes.status, 403);

      // 2) Create owned calendar item
      const createRes = await realFetch(`${base}/api/calendar`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({
          websiteId: 'web_a',
          title: 'Headless Ecommerce SEO Pillar',
          primaryKeyword: 'headless ecommerce seo',
          secondaryKeywords: ['nextjs ecommerce'],
          contentType: 'pillar_content',
          priority: 'High',
          status: 'Planned',
          plannedDate: '2026-04-16',
          deadlineDate: '2026-04-20',
          clusterName: 'Headless Commerce',
        }),
      });
      assert.equal(createRes.status, 201);
      const createdBody = (await createRes.json()) as { item: ContentCalendarItem };
      const calItem = createdBody.item;
      assert.equal(calItem.revision, 1);
      assert.equal(calItem.ownerId, 'user_cal_a');

      // 3) Create second item with overlapping keyword -> duplicateKeywords warning returned
      const dupCheckRes = await realFetch(`${base}/api/calendar`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({
          websiteId: 'web_a',
          title: 'Second Headless Guide',
          primaryKeyword: 'headless ecommerce seo',
          plannedDate: '2026-04-22',
        }),
      });
      assert.equal(dupCheckRes.status, 201);
      const dupBody = (await dupCheckRes.json()) as {
        duplicateKeywords: Array<{ id: string; matchType: string }>;
      };
      assert.equal(dupBody.duplicateKeywords.length, 1);
      assert.equal(dupBody.duplicateKeywords[0].matchType, 'exact');

      // 4) List & cross-tenant isolation check
      const listARes = await realFetch(`${base}/api/calendar?priority=High`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(listARes.status, 200);
      const listA = (await listARes.json()) as { items: ContentCalendarItem[] };
      assert.equal(listA.items.length, 1);

      const listBRes = await realFetch(`${base}/api/calendar`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });
      assert.equal(listBRes.status, 200);
      const listB = (await listBRes.json()) as { items: ContentCalendarItem[] };
      assert.equal(listB.items.length, 0);

      // 5) Update, link article, and sync editorial status + verify OCC conflict
      const linkRes = await realFetch(`${base}/api/calendar/${calItem.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({
          linkedArticleId: 'art_owned_a',
          syncStatusFromArticle: true,
          plannedDate: '2026-04-18',
          expectedRevision: calItem.revision,
          expectedUpdateTime: calItem.updateTime,
        }),
      });
      assert.equal(linkRes.status, 200);
      const linkedBody = (await linkRes.json()) as { item: ContentCalendarItem };
      assert.equal(linkedBody.item.revision, 2);
      assert.equal(linkedBody.item.status, 'Draft Ready');
      assert.equal(linkedBody.item.linkedArticleSeoScore, 89);
      assert.equal(linkedBody.item.plannedDate, '2026-04-18');

      // Stale OCC update must fail with 409 CALENDAR_CONFLICT
      const staleRes = await realFetch(`${base}/api/calendar/${calItem.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({
          status: 'Approved',
          expectedRevision: 1,
        }),
      });
      assert.equal(staleRes.status, 409);

      // 6) Duplicate endpoint produces detached copy
      const dupItemRes = await realFetch(`${base}/api/calendar/${calItem.id}/duplicate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({ plannedDate: '2026-04-28' }),
      });
      assert.equal(dupItemRes.status, 201);
      const dupCreated = (await dupItemRes.json()) as { item: ContentCalendarItem };
      assert.equal(dupCreated.item.linkedArticleId, null);
      assert.equal(dupCreated.item.status, 'Planned');
      assert.match(dupCreated.item.title, /\(Copy\)$/);

      // 7) Delete calendar item MUST preserve linked SeoArticle in articles collection
      const delRes = await realFetch(
        `${base}/api/calendar/${calItem.id}?expectedUpdateTime=${encodeURIComponent(
          linkedBody.item.updateTime || ''
        )}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${tokenA}` },
        }
      );
      assert.equal(delRes.status, 200);
      const delBody = (await delRes.json()) as {
        deleted: boolean;
        preservedLinkedArticleId: string | null;
      };
      assert.equal(delBody.deleted, true);
      assert.equal(delBody.preservedLinkedArticleId, 'art_owned_a');
      assert.ok(mem.docs.has('articles/art_owned_a'), 'Linked article must NEVER be deleted');

      // 8) AI Content Plan uses real owned telemetry, clamps out-of-range dates, and avoids fake metrics
      const planRes = await realFetch(`${base}/api/ai/calendar/plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({
          websiteId: 'web_a',
          durationDays: 14,
          startDate: '2026-04-12',
          niche: 'Shopify Performance',
          targetAudience: 'Ecommerce merchants',
          country: 'US',
          language: 'en',
          goals: 'Grow organic traffic',
          publishingFrequencyPerWeek: 2,
          contentTypes: ['how_to_guide', 'blog_post'],
        }),
      });
      assert.equal(planRes.status, 200);
      const planBody = (await planRes.json()) as {
        plan: {
          telemetrySourcesUsed: string[];
          dataNotice: string;
          suggestions: Array<{
            recommendedDate: string;
            isVerifiedMetric: boolean;
            primaryKeyword: string;
          }>;
        };
      };
      assert.ok(planBody.plan.telemetrySourcesUsed.some((s) => s.includes('Keyword Research')));
      assert.ok(planBody.plan.telemetrySourcesUsed.some((s) => s.includes('Google Search Console')));
      assert.ok(seenPrompts[0].includes('headless storefront speed'));
      assert.equal(planBody.plan.suggestions.length, 2);
      for (const s of planBody.plan.suggestions) {
        assert.equal(s.isVerifiedMetric, false);
        assert.ok(s.recommendedDate >= '2026-04-12' && s.recommendedDate <= '2026-04-25');
      }

      // 9) Batch save returns honest 403 error if Firestore rules deny writes
      mem.setForceCalendarWrite403(true);
      const deniedBatchRes = await realFetch(`${base}/api/calendar/batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({
          items: [
            {
              websiteId: 'web_a',
              title: 'Denied Batch Item',
              primaryKeyword: 'denied keyword',
              plannedDate: '2026-04-14',
            },
          ],
        }),
      });
      assert.equal(deniedBatchRes.status, 403);
      mem.setForceCalendarWrite403(false);

      // 10) Timeout deadline returns clean 504
      simulateTimeout = true;
      const timeoutRes = await realFetch(`${base}/api/ai/calendar/plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({
          websiteId: 'web_a',
          durationDays: 7,
          startDate: '2026-04-12',
          niche: 'Shopify SEO',
          targetAudience: 'Founders',
          country: 'US',
          language: 'en',
          goals: 'Traffic',
          publishingFrequencyPerWeek: 2,
          contentTypes: ['blog_post'],
        }),
      });
      assert.equal(timeoutRes.status, 504);
    } finally {
      await closeServer(server);
    }
  });
});
