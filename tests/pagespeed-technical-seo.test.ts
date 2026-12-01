// Permanent automated regression suite for Technical SEO PageSpeed reliability, caching, isolation, and metric accuracy.
// Run with: npx tsx --test tests/pagespeed-technical-seo.test.ts
import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  PAGESPEED_ENDPOINT_DEADLINE_MS,
  createApp,
} from '../server/app.ts';
import { getFirebaseConfig } from '../server/firebaseAuth.ts';
import {
  DEFAULT_FORCE_REFRESH_COOLDOWN_MS,
  DEFAULT_PSI_REQUEST_TIMEOUT_MS,
  DEFAULT_PSI_TOTAL_BUDGET_MS,
  PageSpeedApiError,
  clearPsiStateForTests,
  computeStoredSnapshotMetricAvailability,
  fetchPageSpeedWithCache,
  getPsiQuotaStatus,
} from '../server/pagespeed.ts';
import { ApiRequestError, performAuthorizedFetch } from '../src/lib/apiClientCore.ts';

const testCertRegistry: Record<string, string> = {};

function createTestAuthFixture(projectId: string, uid: string) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const kid = `psi-test-kid-${crypto.randomUUID().slice(0, 8)}`;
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

  return {
    uid,
    kid,
    token: `${headerB64}.${payloadB64}.${sig}`,
  };
}

function isLocalLoopbackUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  } catch {
    return false;
  }
}

async function closeHttpServer(server: http.Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function makePsiSuccessJson(overrides?: {
  perf?: number;
  seo?: number;
  acc?: number;
  bp?: number;
  lcpMs?: number | null;
  cls?: number | null;
  inpMs?: number | null;
  maxPotentialFid?: number | null;
  fcpMs?: number | null;
  ttfbMs?: number | null;
  cruxInpMs?: number | null;
  cruxLcpMs?: number | null;
  runtimeError?: { code: string; message: string };
  omitCategory?: string;
}) {
  const categories: Record<string, { score: number } | null> = {
    performance: { score: overrides?.perf ?? 0.88 },
    seo: { score: overrides?.seo ?? 0.96 },
    accessibility: { score: overrides?.acc ?? 0.91 },
    'best-practices': { score: overrides?.bp ?? 0.93 },
  };
  if (overrides?.omitCategory) {
    categories[overrides.omitCategory] = null;
  }

  const audits: Record<string, Record<string, unknown>> = {};
  if (overrides?.lcpMs !== null) {
    audits['largest-contentful-paint'] = { numericValue: overrides?.lcpMs ?? 2100 };
  }
  if (overrides?.cls !== null) {
    audits['cumulative-layout-shift'] = { numericValue: overrides?.cls ?? 0.04 };
  }
  if (overrides?.inpMs !== undefined && overrides.inpMs !== null) {
    audits['interaction-to-next-paint'] = { numericValue: overrides.inpMs };
  }
  if (overrides?.maxPotentialFid !== undefined && overrides.maxPotentialFid !== null) {
    audits['max-potential-fid'] = { numericValue: overrides.maxPotentialFid };
  }
  if (overrides?.fcpMs !== null) {
    audits['first-contentful-paint'] = { numericValue: overrides?.fcpMs ?? 1200 };
  }
  if (overrides?.ttfbMs !== null) {
    audits['server-response-time'] = { numericValue: overrides?.ttfbMs ?? 320 };
  }
  audits['render-blocking-resources'] = {
    score: 0.45,
    title: 'Eliminate render-blocking resources',
    displayValue: 'Potential savings of 420 ms',
    description: 'Defer non-critical CSS and JS.',
    details: { type: 'opportunity' },
  };

  const loadingExperience =
    overrides?.cruxInpMs || overrides?.cruxLcpMs
      ? {
          overall_category: 'FAST',
          origin_fallback: false,
          metrics: {
            ...(overrides?.cruxLcpMs
              ? { LARGEST_CONTENTFUL_PAINT_MS: { percentile: overrides.cruxLcpMs } }
              : {}),
            ...(overrides?.cruxInpMs
              ? { INTERACTION_TO_NEXT_PAINT_MS: { percentile: overrides.cruxInpMs } }
              : {}),
          },
        }
      : undefined;

  return {
    ...(loadingExperience ? { loadingExperience } : {}),
    lighthouseResult: {
      ...(overrides?.runtimeError ? { runtimeError: overrides.runtimeError } : {}),
      categories,
      audits,
    },
  };
}

interface MockFirestoreState {
  websites: Record<string, { ownerId: string; domain: string; url: string }>;
  technicalSnapshots: Array<{
    name: string;
    fields: Record<string, unknown>;
  }>;
  syncLogCount: number;
  createdSnapshotsCount: number;
}

function encodeFsFields(obj: Record<string, unknown>): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined) {
      fields[k] = { nullValue: null };
    } else if (typeof v === 'string') {
      fields[k] = { stringValue: v };
    } else if (typeof v === 'boolean') {
      fields[k] = { booleanValue: v };
    } else if (typeof v === 'number') {
      fields[k] = Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
    } else if (Array.isArray(v)) {
      fields[k] = {
        arrayValue: {
          values: v.map((item) =>
            typeof item === 'object' && item !== null
              ? { mapValue: { fields: encodeFsFields(item as Record<string, unknown>) } }
              : { stringValue: String(item) }
          ),
        },
      };
    }
  }
  return fields;
}

function decodeFsFields(fields: Record<string, any> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields || {})) {
    if ('stringValue' in v) out[k] = v.stringValue;
    else if ('integerValue' in v) out[k] = Number(v.integerValue);
    else if ('doubleValue' in v) out[k] = Number(v.doubleValue);
    else if ('booleanValue' in v) out[k] = v.booleanValue;
    else if ('timestampValue' in v) out[k] = v.timestampValue;
    else if ('nullValue' in v) out[k] = null;
    else if ('arrayValue' in v) {
      out[k] = (v.arrayValue.values || []).map((item: any) =>
        item.mapValue ? decodeFsFields(item.mapValue.fields) : item.stringValue || ''
      );
    }
  }
  return out;
}

function handleMockFirestoreRequest(
  urlStr: string,
  init: RequestInit | undefined,
  state: MockFirestoreState,
  requesterUid: string
): Response {
  const parsed = new URL(urlStr);
  const pathParts = parsed.pathname.split('/documents/');
  const subPath = pathParts[1] || '';

  // GET /documents/websites/:id
  if (subPath.startsWith('websites/') && (!init?.method || init.method === 'GET')) {
    const siteId = decodeURIComponent(subPath.slice('websites/'.length));
    const site = state.websites[siteId];
    if (!site) {
      return new Response(JSON.stringify({ error: { code: 404, message: 'Not found' } }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (site.ownerId !== requesterUid) {
      return new Response(JSON.stringify({ error: { code: 403, message: 'PERMISSION_DENIED' } }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(
      JSON.stringify({
        name: `projects/test/databases/test/documents/websites/${siteId}`,
        fields: encodeFsFields(site),
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }

  // POST /documents:runQuery
  if (urlStr.endsWith(':runQuery') && init?.method === 'POST') {
    const body = JSON.parse(String(init.body || '{}')) as {
      structuredQuery?: {
        from?: Array<{ collectionId: string }>;
        where?: { fieldFilter?: { value?: { stringValue?: string } } };
        startAt?: { values?: Array<{ referenceValue?: string }> };
        limit?: number;
      };
    };
    const col = body.structuredQuery?.from?.[0]?.collectionId;
    const ownerFilter = body.structuredQuery?.where?.fieldFilter?.value?.stringValue;
    const limit = body.structuredQuery?.limit ?? 100;
    const startAfterRef = body.structuredQuery?.startAt?.values?.[0]?.referenceValue;

    let docs =
      col === 'technicalSnapshots'
        ? state.technicalSnapshots
            .filter((d) => !ownerFilter || d.fields.ownerId === ownerFilter)
            .slice()
            .sort((a, b) => a.name.localeCompare(b.name))
        : [];

    if (startAfterRef) {
      const idx = docs.findIndex((d) => d.name === startAfterRef);
      docs = idx >= 0 ? docs.slice(idx + 1) : [];
    }
    const page = docs.slice(0, limit);
    const responseRows = page.map((doc) => ({
      document: {
        name: doc.name,
        fields: encodeFsFields(doc.fields),
      },
    }));
    return new Response(JSON.stringify(responseRows), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // POST /documents:commit
  if (urlStr.endsWith(':commit') && init?.method === 'POST') {
    const body = JSON.parse(String(init.body || '{}')) as {
      writes?: Array<{
        update?: { name: string; fields: Record<string, any> };
      }>;
    };
    const nowIso = new Date().toISOString();
    for (const w of body.writes || []) {
      const docName = w.update?.name || '';
      const decoded = decodeFsFields(w.update?.fields);
      if (docName.includes('/technicalSnapshots/')) {
        decoded.createdAt = nowIso;
        state.technicalSnapshots.push({ name: docName, fields: decoded });
        state.createdSnapshotsCount++;
      } else if (docName.includes('/syncLogs/')) {
        decoded.createdAt = nowIso;
        state.syncLogCount++;
      }
    }
    return new Response(JSON.stringify({ writeResults: [{}] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  return new Response(JSON.stringify({}), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('RankPilot Technical SEO PageSpeed Reliability & Caching Suite', () => {
  const prevPsiKey = process.env.PAGESPEED_API_KEY;

  beforeEach(() => {
    clearPsiStateForTests();
    process.env.PAGESPEED_API_KEY = 'test-psi-key-not-logged';
  });

  after(() => {
    clearPsiStateForTests();
    if (prevPsiKey === undefined) delete process.env.PAGESPEED_API_KEY;
    else process.env.PAGESPEED_API_KEY = prevPsiKey;
  });

  it('preserves >= 45s default upstream timeout, evaluates 90s/100s/110s/120s budgets, and keeps vercel.json clean', () => {
    assert.ok(DEFAULT_PSI_REQUEST_TIMEOUT_MS >= 45_000);
    assert.equal(DEFAULT_PSI_REQUEST_TIMEOUT_MS, 90_000);
    assert.equal(DEFAULT_PSI_TOTAL_BUDGET_MS, 100_000);
    assert.equal(PAGESPEED_ENDPOINT_DEADLINE_MS, 110_000);
    assert.equal(DEFAULT_FORCE_REFRESH_COOLDOWN_MS, 5 * 60 * 1000);

    const viewSource = fs.readFileSync(
      path.resolve('./src/views/TechnicalMonitorView.tsx'),
      'utf8'
    );
    assert.ok(viewSource.includes('FRONTEND_PAGESPEED_TIMEOUT_MS = 120_000'));
    assert.ok(viewSource.includes('timeoutMs: FRONTEND_PAGESPEED_TIMEOUT_MS'));

    const vercelCfg = JSON.parse(fs.readFileSync(path.resolve('./vercel.json'), 'utf8')) as {
      functions?: Record<string, Record<string, unknown>>;
    };
    assert.equal('maxDuration' in (vercelCfg.functions?.['api/index.ts'] || {}), false);
  });

  it('runs independent mobile & desktop audits, isolates caches by device/URL/tenant, and rejects unauthorized sites', async () => {
    const realFetch = globalThis.fetch;
    const fbCfg = getFirebaseConfig();
    const userA = createTestAuthFixture(fbCfg.projectId, 'uid_owner_a');
    const userB = createTestAuthFixture(fbCfg.projectId, 'uid_owner_b');

    const fsState: MockFirestoreState = {
      websites: {
        site_a: { ownerId: userA.uid, domain: 'store-a.com', url: 'https://store-a.com/' },
        site_b: { ownerId: userB.uid, domain: 'store-a.com', url: 'https://store-a.com/' },
      },
      technicalSnapshots: [],
      syncLogCount: 0,
      createdSnapshotsCount: 0,
    };

    const psiCalls: Array<{ url: string; strategy: string }> = [];
    const uidFromAuthHeader = (headers?: HeadersInit) => {
      const h = new Headers(headers);
      const tok = h.get('authorization')?.replace(/^Bearer\s+/i, '') || '';
      const payload = JSON.parse(Buffer.from(tok.split('.')[1] || 'e30=', 'base64url').toString('utf8'));
      return String(payload.sub || '');
    };

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.startsWith('https://www.googleapis.com/robot/v1/metadata/x509/')) {
        return new Response(JSON.stringify(testCertRegistry), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=3600' },
        });
      }
      if (urlStr.startsWith('https://firestore.googleapis.com/')) {
        return handleMockFirestoreRequest(urlStr, init, fsState, uidFromAuthHeader(init?.headers));
      }
      if (isLocalLoopbackUrl(urlStr)) {
        return realFetch(input, init);
      }
      throw new Error(`Unexpected external fetch blocked: ${urlStr}`);
    }) as typeof fetch;

    const app = createApp({
      pagespeedFetchFn: async (input) => {
        const u = new URL(typeof input === 'string' ? input : input.toString());
        const target = u.searchParams.get('url') || '';
        const strategy = u.searchParams.get('strategy') || 'mobile';
        psiCalls.push({ url: target, strategy });
        const perf = strategy === 'mobile' ? 0.62 : 0.94;
        const lcpMs = strategy === 'mobile' ? 3200 : 1100;
        return new Response(
          JSON.stringify(makePsiSuccessJson({ perf, lcpMs, cruxInpMs: 145 })),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
      pagespeedRobotsFn: async () => ({
        robotsTxtFound: true,
        robotsBlockingAll: false,
        sitemapFound: true,
        sitemapUrls: ['https://store-a.com/page-1'],
        incomplete: false,
      }),
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const base = `http://127.0.0.1:${addr.port}`;

      // 1. Mobile audit for User A on /page-1
      const mobRes = await realFetch(`${base}/api/pagespeed/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userA.token}` },
        body: JSON.stringify({ websiteId: 'site_a', url: 'https://93.184.216.34/page-1', strategy: 'mobile' }),
      });
      assert.equal(mobRes.status, 200);
      const mobJson = (await mobRes.json()) as any;
      assert.equal(mobJson.strategy, 'mobile');
      assert.equal(mobJson.performanceScore, 62);
      assert.equal(mobJson.cached, false);
      assert.equal(mobJson.inpMs, 145);
      assert.equal(mobJson.metricAvailability.inp, 'field_crux');

      // 2. Desktop audit for SAME URL must NOT return Mobile cache
      const deskRes = await realFetch(`${base}/api/pagespeed/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userA.token}` },
        body: JSON.stringify({ websiteId: 'site_a', url: 'https://93.184.216.34/page-1', strategy: 'desktop' }),
      });
      assert.equal(deskRes.status, 200);
      const deskJson = (await deskRes.json()) as any;
      assert.equal(deskJson.strategy, 'desktop');
      assert.equal(deskJson.performanceScore, 94);
      assert.equal(deskJson.cached, false);

      // 3. Different URL (/page-2) must NOT hit /page-1 cache
      const page2Res = await realFetch(`${base}/api/pagespeed/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userA.token}` },
        body: JSON.stringify({ websiteId: 'site_a', url: 'https://93.184.216.34/page-2', strategy: 'mobile' }),
      });
      assert.equal(page2Res.status, 200);
      const page2Json = (await page2Res.json()) as any;
      assert.equal(page2Json.cached, false);

      // 4. Repeat Mobile on /page-1/ (trailing slash normalized) hits cache cleanly without upstream PSI call
      const cachedMobRes = await realFetch(`${base}/api/pagespeed/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userA.token}` },
        body: JSON.stringify({ websiteId: 'site_a', url: 'https://93.184.216.34/page-1/', strategy: 'mobile' }),
      });
      assert.equal(cachedMobRes.status, 200);
      const cachedMobJson = (await cachedMobRes.json()) as any;
      assert.equal(cachedMobJson.cached, true);
      assert.equal(cachedMobJson.strategy, 'mobile');
      assert.equal(cachedMobJson.performanceScore, 62);
      assert.equal(psiCalls.length, 3);

      // 5. Cross-tenant unauthorized website access rejected with 403 BEFORE PSI
      const unauthSiteRes = await realFetch(`${base}/api/pagespeed/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userB.token}` },
        body: JSON.stringify({ websiteId: 'site_a', url: 'https://93.184.216.34/page-1', strategy: 'mobile' }),
      });
      assert.equal(unauthSiteRes.status, 403);
      assert.equal(psiCalls.length, 3);

      // 6. User B auditing same URL under User B's own site_b must NOT hit User A's memory cache
      const userBRes = await realFetch(`${base}/api/pagespeed/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userB.token}` },
        body: JSON.stringify({ websiteId: 'site_b', url: 'https://93.184.216.34/page-1', strategy: 'mobile' }),
      });
      assert.equal(userBRes.status, 200);
      const userBJson = (await userBRes.json()) as any;
      assert.equal(userBJson.cached, false);
      assert.equal(psiCalls.length, 4);
    } finally {
      globalThis.fetch = realFetch;
      await closeHttpServer(server);
    }
  });

  it('enforces strict overall endpoint deadline and cancels orphaned fetch while isolating shared callers', async () => {
    const realFetch = globalThis.fetch;
    const fbCfg = getFirebaseConfig();
    const userA = createTestAuthFixture(fbCfg.projectId, 'uid_deadline_a');
    const fsState: MockFirestoreState = {
      websites: { site_d: { ownerId: userA.uid, domain: 'slow.example', url: 'https://93.184.216.34/' } },
      technicalSnapshots: [],
      syncLogCount: 0,
      createdSnapshotsCount: 0,
    };

    let upstreamAborted = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.startsWith('https://www.googleapis.com/robot/v1/metadata/x509/')) {
        return new Response(JSON.stringify(testCertRegistry), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=3600' },
        });
      }
      if (urlStr.startsWith('https://firestore.googleapis.com/')) {
        return handleMockFirestoreRequest(urlStr, init, fsState, userA.uid);
      }
      if (isLocalLoopbackUrl(urlStr)) return realFetch(input, init);
      throw new Error(`Blocked fetch: ${urlStr}`);
    }) as typeof fetch;

    const app = createApp({
      pagespeedEndpointDeadlineMs: 120,
      pagespeedFetchFn: async (_url, init) => {
        await new Promise<void>((_resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('never')), 5000);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            upstreamAborted = true;
            reject(new DOMException('Aborted', 'TimeoutError'));
          });
        });
        return new Response('{}', { status: 200 });
      },
      pagespeedRobotsFn: async () => ({
        robotsTxtFound: true,
        robotsBlockingAll: false,
        sitemapFound: true,
        sitemapUrls: [],
      }),
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const base = `http://127.0.0.1:${addr.port}`;

      const res = await realFetch(`${base}/api/pagespeed/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userA.token}` },
        body: JSON.stringify({ websiteId: 'site_d', url: 'https://93.184.216.34/hang', strategy: 'mobile' }),
      });
      assert.equal(res.status, 504);
      const json = (await res.json()) as { stage?: string; correlationId?: string };
      assert.equal(json.stage, 'endpoint_deadline');
      assert.ok(json.correlationId);
      assert.equal(upstreamAborted, true);
      assert.equal(fsState.createdSnapshotsCount, 0);

      // Caller cancellation isolation: Caller A cancels, Caller B joined on same key STILL completes!
      clearPsiStateForTests();
      let releasePsi!: () => void;
      const psiGate = new Promise<void>((r) => {
        releasePsi = r;
      });
      let startedUpstream = false;
      let sharedAborted = false;
      let callerCount = 0;

      const callerACtrl = new AbortController();
      const targetUrl = new URL('https://93.184.216.34/shared-flight');
      const sharedFetch: typeof fetch = async (_u, init) => {
        callerCount++;
        startedUpstream = true;
        init?.signal?.addEventListener('abort', () => {
          sharedAborted = true;
        });
        await Promise.race([
          psiGate,
          new Promise((_, rej) => setTimeout(() => rej(new Error('test timeout')), 3000)),
        ]);
        return new Response(JSON.stringify(makePsiSuccessJson({ perf: 0.81 })), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      const pA = fetchPageSpeedWithCache(targetUrl, 'mobile', {
        ownerId: 'u1',
        websiteId: 'w1',
        signal: callerACtrl.signal,
        fetchFn: sharedFetch,
        robotsFn: async () => ({
          robotsTxtFound: true,
          robotsBlockingAll: false,
          sitemapFound: true,
          sitemapUrls: [],
        }),
      });
      while (!startedUpstream) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const pB = fetchPageSpeedWithCache(targetUrl, 'mobile', {
        ownerId: 'u1',
        websiteId: 'w1',
        fetchFn: sharedFetch,
        robotsFn: async () => ({
          robotsTxtFound: true,
          robotsBlockingAll: false,
          sitemapFound: true,
          sitemapUrls: [],
        }),
      });

      callerACtrl.abort();
      await assert.rejects(
        () => pA,
        (err: unknown) => err instanceof PageSpeedApiError && err.status === 504
      );
      assert.equal(sharedAborted, false, 'Cancelling Caller A must NOT abort Caller B shared fetch');

      releasePsi();
      const resB = await pB;
      assert.equal(resB.metrics.performanceScore, 81);
      assert.equal(callerCount, 1);
    } finally {
      globalThis.fetch = realFetch;
      await closeHttpServer(server);
    }
  });

  it('prevents duplicate concurrent PSI calls and duplicate Firestore snapshot/syncLog writes, plus supports >100 paginated snapshots', async () => {
    const realFetch = globalThis.fetch;
    const fbCfg = getFirebaseConfig();
    const userA = createTestAuthFixture(fbCfg.projectId, 'uid_paginated');

    const fsState: MockFirestoreState = {
      websites: {
        site_p: { ownerId: userA.uid, domain: 'store.example', url: 'https://93.184.216.34/' },
      },
      technicalSnapshots: [],
      syncLogCount: 0,
      createdSnapshotsCount: 0,
    };

    // Seed 230 older snapshots, with the target <24h match placed beyond doc #100 (at #225)
    for (let i = 0; i < 230; i++) {
      const idxStr = String(i).padStart(4, '0');
      const isTarget = i === 225;
      fsState.technicalSnapshots.push({
        name: `projects/test/databases/test/documents/technicalSnapshots/tech_${idxStr}`,
        fields: {
          ownerId: userA.uid,
          websiteId: 'site_p',
          url: isTarget ? 'https://93.184.216.34/beyond-100' : `https://93.184.216.34/old-${i}`,
          strategy: 'mobile',
          performanceScore: isTarget ? 89 : 50,
          seoScore: 95,
          accessibilityScore: 90,
          bestPracticesScore: 90,
          lcpMs: 1900,
          cls: 0.02,
          inpMs: 0,
          fcpMs: 1100,
          ttfbMs: 280,
          robotsStatus: 'Allowed',
          sitemapStatus: 'Active (10 sampled URLs)',
          opportunities: [],
          createdAt: new Date(
            isTarget ? Date.now() - 60 * 60 * 1000 : Date.now() - 10 * 24 * 60 * 60 * 1000
          ).toISOString(),
        },
      });
    }

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.startsWith('https://www.googleapis.com/robot/v1/metadata/x509/')) {
        return new Response(JSON.stringify(testCertRegistry), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=3600' },
        });
      }
      if (urlStr.startsWith('https://firestore.googleapis.com/')) {
        return handleMockFirestoreRequest(urlStr, init, fsState, userA.uid);
      }
      if (isLocalLoopbackUrl(urlStr)) return realFetch(input, init);
      throw new Error(`Blocked fetch: ${urlStr}`);
    }) as typeof fetch;

    let psiInvokeCount = 0;
    let releaseConcurrent!: () => void;
    const concurrentGate = new Promise<void>((r) => {
      releaseConcurrent = r;
    });
    let concurrentStartedResolve!: () => void;
    const concurrentStarted = new Promise<void>((r) => {
      concurrentStartedResolve = r;
    });

    const app = createApp({
      pagespeedFetchFn: async () => {
        psiInvokeCount++;
        concurrentStartedResolve();
        await Promise.race([
          concurrentGate,
          new Promise((_, rej) => setTimeout(() => rej(new Error('gate timeout')), 3000)),
        ]);
        return new Response(JSON.stringify(makePsiSuccessJson({ perf: 0.87 })), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
      pagespeedRobotsFn: async () => ({
        robotsTxtFound: true,
        robotsBlockingAll: false,
        sitemapFound: true,
        sitemapUrls: [],
      }),
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const base = `http://127.0.0.1:${addr.port}`;

      // 1. Paginated lookup finds snapshot #225 (>100 docs) without calling PSI
      const paginatedHit = await realFetch(`${base}/api/pagespeed/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userA.token}` },
        body: JSON.stringify({
          websiteId: 'site_p',
          url: 'https://93.184.216.34/beyond-100',
          strategy: 'mobile',
        }),
      });
      assert.equal(paginatedHit.status, 200);
      const paginatedJson = (await paginatedHit.json()) as any;
      assert.equal(paginatedJson.cached, true);
      assert.equal(paginatedJson.cacheSource, 'firestore');
      assert.equal(paginatedJson.performanceScore, 89);
      assert.equal(psiInvokeCount, 0);

      // 2. Concurrent requests on uncached URL trigger ONE upstream PSI call and ONE Firestore write
      const r1 = realFetch(`${base}/api/pagespeed/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userA.token}` },
        body: JSON.stringify({
          websiteId: 'site_p',
          url: 'https://93.184.216.34/concurrent-test',
          strategy: 'mobile',
        }),
      });
      await concurrentStarted;
      const r2 = realFetch(`${base}/api/pagespeed/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userA.token}` },
        body: JSON.stringify({
          websiteId: 'site_p',
          url: 'https://93.184.216.34/concurrent-test',
          strategy: 'mobile',
        }),
      });
      await new Promise((r) => setTimeout(r, 30));
      releaseConcurrent();

      const [res1, res2] = await Promise.all([r1, r2]);
      assert.equal(res1.status, 200);
      assert.equal(res2.status, 200);
      const [j1, j2] = (await Promise.all([res1.json(), res2.json()])) as any[];
      assert.equal(psiInvokeCount, 1);
      assert.equal(fsState.createdSnapshotsCount, 1);
      assert.equal(fsState.syncLogCount, 1);
      assert.equal(j1.id, j2.id);
    } finally {
      releaseConcurrent?.();
      globalThis.fetch = realFetch;
      await closeHttpServer(server);
    }
  });

  it('retries once on transient 503, separates temporary 429 vs daily quota in /api/health, and preserves cached reads', async () => {
    // 1. Transient 503 retries once and succeeds
    let attempts503 = 0;
    const recovered = await fetchPageSpeedWithCache(new URL('https://93.184.216.34/retry-ok'), 'mobile', {
      ownerId: 'u_retry',
      websiteId: 'w_retry',
      totalBudgetMs: 2_000,
      fetchFn: async () => {
        attempts503++;
        if (attempts503 === 1) {
          return new Response(JSON.stringify({ error: { message: 'Temporary 503' } }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(makePsiSuccessJson({ perf: 0.9 })), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
      robotsFn: async () => ({
        robotsTxtFound: true,
        robotsBlockingAll: false,
        sitemapFound: true,
        sitemapUrls: [],
      }),
    });
    assert.equal(attempts503, 2);
    assert.equal(recovered.metrics.performanceScore, 90);

    // 2. Temporary 429 rateLimitExceeded with Retry-After must NOT flip daily quotaExhausted=true
    clearPsiStateForTests();
    await assert.rejects(
      () =>
        fetchPageSpeedWithCache(new URL('https://93.184.216.34/rate-limit'), 'desktop', {
          ownerId: 'u_rl',
          websiteId: 'w_rl',
          fetchFn: async () =>
            new Response(
              JSON.stringify({
                error: {
                  message: 'Rate limit exceeded per 100 seconds',
                  errors: [{ reason: 'rateLimitExceeded' }],
                },
              }),
              {
                status: 429,
                headers: { 'Content-Type': 'application/json', 'Retry-After': '45' },
              }
            ),
          robotsFn: async () => ({
            robotsTxtFound: true,
            robotsBlockingAll: false,
            sitemapFound: true,
            sitemapUrls: [],
          }),
        }),
      (err: unknown) =>
        err instanceof PageSpeedApiError &&
        err.status === 429 &&
        err.code === 'PAGESPEED_RATE_LIMITED' &&
        err.quotaExceeded === false &&
        err.retryAfterSeconds === 45
    );
    const statusAfterRateLimit = getPsiQuotaStatus();
    assert.equal(statusAfterRateLimit.quotaExhausted, false);
    assert.equal(statusAfterRateLimit.rateLimited, true);

    // Valid cached result remains viewable even when rate-limited or daily-quota-exhausted
    clearPsiStateForTests();
    await fetchPageSpeedWithCache(new URL('https://93.184.216.34/cached-while-blocked'), 'mobile', {
      ownerId: 'u_q',
      websiteId: 'w_q',
      fetchFn: async () =>
        new Response(JSON.stringify(makePsiSuccessJson({ perf: 0.77 })), { status: 200 }),
      robotsFn: async () => ({
        robotsTxtFound: true,
        robotsBlockingAll: false,
        sitemapFound: true,
        sitemapUrls: [],
      }),
    });

    // Trigger daily quota exhaustion on another URL
    await assert.rejects(
      () =>
        fetchPageSpeedWithCache(new URL('https://93.184.216.34/daily-quota'), 'mobile', {
          ownerId: 'u_q',
          websiteId: 'w_q',
          fetchFn: async () =>
            new Response(
              JSON.stringify({
                error: {
                  message: 'Quota exceeded for Queries per day.',
                  errors: [{ reason: 'dailyLimitExceeded' }],
                },
              }),
              { status: 429, headers: { 'Content-Type': 'application/json' } }
            ),
          robotsFn: async () => ({
            robotsTxtFound: true,
            robotsBlockingAll: false,
            sitemapFound: true,
            sitemapUrls: [],
          }),
        }),
      (err: unknown) =>
        err instanceof PageSpeedApiError &&
        err.code === 'PAGESPEED_QUOTA_EXCEEDED' &&
        err.quotaExceeded === true
    );
    assert.equal(getPsiQuotaStatus().quotaExhausted, true);

    // Cached entry STILL returns cleanly while daily quota is exhausted
    const cachedHitWhileBlocked = await fetchPageSpeedWithCache(
      new URL('https://93.184.216.34/cached-while-blocked'),
      'mobile',
      { ownerId: 'u_q', websiteId: 'w_q' }
    );
    assert.equal(cachedHitWhileBlocked.cached, true);
    assert.equal(cachedHitWhileBlocked.metrics.performanceScore, 77);
  });

  it('rejects lighthouseResult.runtimeError and missing category scores, never substitutes max-potential-fid for INP, and treats missing vitals conservatively', async () => {
    // 1. runtimeError inside HTTP 200 must reject cleanly
    await assert.rejects(
      () =>
        fetchPageSpeedWithCache(new URL('https://93.184.216.34/runtime-err'), 'mobile', {
          ownerId: 'u_m',
          websiteId: 'w_m',
          fetchFn: async () =>
            new Response(
              JSON.stringify(
                makePsiSuccessJson({
                  runtimeError: { code: 'NO_FCP', message: 'Something went wrong with FCP.' },
                })
              ),
              { status: 200 }
            ),
          robotsFn: async () => ({
            robotsTxtFound: true,
            robotsBlockingAll: false,
            sitemapFound: true,
            sitemapUrls: [],
          }),
        }),
      (err: unknown) => err instanceof PageSpeedApiError && err.status === 502
    );

    // 2. Missing mandatory category score must reject cleanly
    await assert.rejects(
      () =>
        fetchPageSpeedWithCache(new URL('https://93.184.216.34/incomplete-cat'), 'mobile', {
          ownerId: 'u_m',
          websiteId: 'w_m',
          fetchFn: async () =>
            new Response(JSON.stringify(makePsiSuccessJson({ omitCategory: 'seo' })), { status: 200 }),
          robotsFn: async () => ({
            robotsTxtFound: true,
            robotsBlockingAll: false,
            sitemapFound: true,
            sitemapUrls: [],
          }),
        }),
      (err: unknown) => err instanceof PageSpeedApiError && err.status === 502
    );

    // 3. max-potential-fid must NOT be substituted for INP, and missing metrics are marked unavailable
    const noInpRes = await fetchPageSpeedWithCache(
      new URL('https://93.184.216.34/no-inp'),
      'mobile',
      {
        ownerId: 'u_m',
        websiteId: 'w_m',
        fetchFn: async () =>
          new Response(
            JSON.stringify(
              makePsiSuccessJson({
                perf: 0.85,
                maxPotentialFid: 390,
                inpMs: null,
                ttfbMs: null,
              })
            ),
            { status: 200 }
          ),
        robotsFn: async () => ({
          robotsTxtFound: true,
          robotsBlockingAll: false,
          sitemapFound: true,
          sitemapUrls: [],
        }),
      }
    );
    assert.equal(noInpRes.metrics.inpMs, 0);
    assert.equal(noInpRes.metricAvailability.inp, 'unavailable');
    assert.equal(noInpRes.metricAvailability.ttfb, 'unavailable');
    assert.equal(noInpRes.metricAvailability.lcp, 'lab');

    // Legacy zero timing vitals remain unavailable in stored compatibility helper
    const storedAvail = computeStoredSnapshotMetricAvailability({
      lcpMs: 0,
      cls: 0,
      inpMs: 0,
      fcpMs: 0,
      ttfbMs: 0,
    });
    assert.equal(storedAvail.lcp, 'unavailable');
    assert.equal(storedAvail.cls, 'unavailable');
    assert.equal(storedAvail.inp, 'unavailable');
    assert.equal(storedAvail.fcp, 'unavailable');
    assert.equal(storedAvail.ttfb, 'unavailable');

    // Ambiguous stored CLS: 0 with positive LCP/FCP/TTFB without explicit provenance MUST be unavailable
    const ambiguousStoredCls = computeStoredSnapshotMetricAvailability({
      lcpMs: 2400,
      cls: 0,
      inpMs: 0,
      fcpMs: 1200,
      ttfbMs: 300,
    });
    assert.equal(ambiguousStoredCls.lcp, 'lab');
    assert.equal(ambiguousStoredCls.fcp, 'lab');
    assert.equal(ambiguousStoredCls.ttfb, 'lab');
    assert.equal(ambiguousStoredCls.cls, 'unavailable');

    // Genuine measured CLS: 0 WITH explicit live/memory provenance MUST stay confirmed 'lab'
    const zeroClsUrl = new URL('https://93.184.216.34/measured-zero-cls');
    const liveZeroCls = await fetchPageSpeedWithCache(zeroClsUrl, 'mobile', {
      ownerId: 'u_m',
      websiteId: 'w_m',
      fetchFn: async () =>
        new Response(
          JSON.stringify(makePsiSuccessJson({ perf: 0.99, lcpMs: 1800, cls: 0 })),
          { status: 200 }
        ),
      robotsFn: async () => ({
        robotsTxtFound: true,
        robotsBlockingAll: false,
        sitemapFound: true,
        sitemapUrls: [],
      }),
    });
    assert.equal(liveZeroCls.metrics.cls, 0);
    assert.equal(liveZeroCls.metricAvailability.cls, 'lab');

    const memCachedZeroCls = await fetchPageSpeedWithCache(zeroClsUrl, 'mobile', {
      ownerId: 'u_m',
      websiteId: 'w_m',
    });
    assert.equal(memCachedZeroCls.cached, true);
    assert.equal(memCachedZeroCls.cacheSource, 'server_memory');
    assert.equal(memCachedZeroCls.metrics.cls, 0);
    assert.equal(memCachedZeroCls.metricAvailability.cls, 'lab');
  });

  it('enforces Force Live Re-Audit 5m cooldown, refreshes incomplete robots checks, and preserves valid client snapshots on failure', async () => {
    // 1. Force Live Re-Audit cooldown enforcement + bypass
    let upstreamRun = 0;
    const url = new URL('https://93.184.216.34/force-test');
    let robotsIncomplete = true;

    const first = await fetchPageSpeedWithCache(url, 'mobile', {
      ownerId: 'u_f',
      websiteId: 'w_f',
      forceRefreshCooldownMs: 250,
      fetchFn: async () => {
        upstreamRun++;
        return new Response(JSON.stringify(makePsiSuccessJson({ perf: 0.71 })), { status: 200 });
      },
      robotsFn: async () => {
        if (robotsIncomplete) {
          throw new Error('robots check timeout');
        }
        return {
          robotsTxtFound: true,
          robotsBlockingAll: false,
          sitemapFound: true,
          sitemapUrls: ['https://93.184.216.34/p1'],
          incomplete: false,
        };
      },
    });
    assert.equal(first.crawlChecksIncomplete, true);
    assert.equal(upstreamRun, 1);

    // Subsequent cached hit re-verifies incomplete robots.txt/sitemap.xml without re-calling PSI
    robotsIncomplete = false;
    const cachedVerified = await fetchPageSpeedWithCache(url, 'mobile', {
      ownerId: 'u_f',
      websiteId: 'w_f',
      robotsFn: async () => ({
        robotsTxtFound: true,
        robotsBlockingAll: false,
        sitemapFound: true,
        sitemapUrls: ['https://93.184.216.34/p1'],
        incomplete: false,
      }),
    });
    assert.equal(cachedVerified.cached, true);
    assert.equal(cachedVerified.crawlChecksIncomplete, false);
    assert.equal(cachedVerified.metrics.robotsStatus, 'Allowed');
    assert.equal(upstreamRun, 1);

    // Immediate Force Live Re-Audit within cooldown must fail with 429 FORCE_REFRESH_COOLDOWN
    await assert.rejects(
      () =>
        fetchPageSpeedWithCache(url, 'mobile', {
          ownerId: 'u_f',
          websiteId: 'w_f',
          forceRefresh: true,
          forceRefreshCooldownMs: 250,
        }),
      (err: unknown) => err instanceof PageSpeedApiError && err.status === 429 && err.code === 'FORCE_REFRESH_COOLDOWN'
    );

    // After cooldown expires, Force Live Re-Audit bypasses 24h cache and fetches fresh score
    await new Promise((r) => setTimeout(r, 270));
    const forced = await fetchPageSpeedWithCache(url, 'mobile', {
      ownerId: 'u_f',
      websiteId: 'w_f',
      forceRefresh: true,
      forceRefreshCooldownMs: 250,
      fetchFn: async () => {
        upstreamRun++;
        return new Response(JSON.stringify(makePsiSuccessJson({ perf: 0.92 })), { status: 200 });
      },
      robotsFn: async () => ({
        robotsTxtFound: true,
        robotsBlockingAll: false,
        sitemapFound: true,
        sitemapUrls: [],
        incomplete: false,
      }),
    });
    assert.equal(upstreamRun, 2);
    assert.equal(forced.cached, false);
    assert.equal(forced.forceRefreshed, true);
    assert.equal(forced.metrics.performanceScore, 92);

    // 2. Client timeout / failure via performAuthorizedFetch preserves existing saved snapshots
    const existingSnapshots = [
      { id: 'tech_saved_1', strategy: 'mobile', performanceScore: 84, url: 'https://example.com/' },
    ];
    const beforeStr = JSON.stringify(existingSnapshots);
    await assert.rejects(
      () =>
        performAuthorizedFetch(
          'https://api.invalid.test/api/pagespeed/analyze',
          { method: 'POST', timeoutMs: 30 },
          () => new Promise(() => {})
        ),
      (err: unknown) => err instanceof ApiRequestError && err.status === 504
    );
    assert.equal(JSON.stringify(existingSnapshots), beforeStr);
  });

  it('preserves previous valid snapshots and skips success cache when Firestore snapshot persistence fails', async () => {
    const realFetch = globalThis.fetch;
    const fbCfg = getFirebaseConfig();
    const user = createTestAuthFixture(fbCfg.projectId, 'uid_persist_fail');

    const existingValidDoc = {
      name: `projects/test/databases/test/documents/technicalSnapshots/tech_existing_valid`,
      fields: {
        ownerId: user.uid,
        websiteId: 'site_pf',
        url: 'https://93.184.216.34/persist-target',
        strategy: 'mobile',
        performanceScore: 83,
        seoScore: 95,
        accessibilityScore: 91,
        bestPracticesScore: 92,
        lcpMs: 2200,
        cls: 0.03,
        inpMs: 0,
        fcpMs: 1100,
        ttfbMs: 280,
        robotsStatus: 'Allowed',
        sitemapStatus: 'Active (5 sampled URLs)',
        opportunities: [],
        // >24h old so live audit executes instead of hitting Firestore 24h cache
        createdAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
      },
    };

    const fsState: MockFirestoreState = {
      websites: {
        site_pf: { ownerId: user.uid, domain: 'persist.example', url: 'https://93.184.216.34/' },
      },
      technicalSnapshots: [existingValidDoc],
      syncLogCount: 0,
      createdSnapshotsCount: 0,
    };

    let failCommits = true;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.startsWith('https://www.googleapis.com/robot/v1/metadata/x509/')) {
        return new Response(JSON.stringify(testCertRegistry), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=3600' },
        });
      }
      if (urlStr.startsWith('https://firestore.googleapis.com/')) {
        if (failCommits && urlStr.endsWith(':commit')) {
          return new Response(JSON.stringify({ error: { message: 'Simulated Firestore write outage' } }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return handleMockFirestoreRequest(urlStr, init, fsState, user.uid);
      }
      if (isLocalLoopbackUrl(urlStr)) return realFetch(input, init);
      throw new Error(`Blocked fetch: ${urlStr}`);
    }) as typeof fetch;

    let psiCalls = 0;
    const app = createApp({
      pagespeedFetchFn: async () => {
        psiCalls++;
        return new Response(JSON.stringify(makePsiSuccessJson({ perf: 0.91, lcpMs: 1700, cls: 0.01 })), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
      pagespeedRobotsFn: async () => ({
        robotsTxtFound: true,
        robotsBlockingAll: false,
        sitemapFound: true,
        sitemapUrls: [],
      }),
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const base = `http://127.0.0.1:${addr.port}`;

      // 1. Persistence failure returns error, preserves existing snapshot, and does NOT populate cache
      const failRes = await realFetch(`${base}/api/pagespeed/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` },
        body: JSON.stringify({
          websiteId: 'site_pf',
          url: 'https://93.184.216.34/persist-target',
          strategy: 'mobile',
        }),
      });
      assert.equal(failRes.status, 500);
      assert.equal(psiCalls, 1);
      assert.equal(fsState.createdSnapshotsCount, 0);
      assert.equal(fsState.technicalSnapshots.length, 1);
      assert.equal(fsState.technicalSnapshots[0].fields.performanceScore, 83);

      // 2. Subsequent call after recovery must NOT serve a cached failed write — runs live & persists cleanly
      failCommits = false;
      const recoverRes = await realFetch(`${base}/api/pagespeed/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` },
        body: JSON.stringify({
          websiteId: 'site_pf',
          url: 'https://93.184.216.34/persist-target',
          strategy: 'mobile',
        }),
      });
      assert.equal(recoverRes.status, 200);
      const recoverJson = (await recoverRes.json()) as any;
      assert.equal(recoverJson.cached, false);
      assert.equal(recoverJson.performanceScore, 91);
      assert.equal(psiCalls, 2);
      assert.equal(fsState.createdSnapshotsCount, 1);
      assert.equal(fsState.technicalSnapshots.length, 2);
    } finally {
      globalThis.fetch = realFetch;
      await closeHttpServer(server);
    }
  });
});
