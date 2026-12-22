// Permanent regression test suite for Phase 2.2: Advanced Search Console & Ranking Monitoring
// Run with: npx tsx --test tests/search-console-monitoring.test.ts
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
  DEFAULT_GSC_OPPORTUNITY_THRESHOLDS,
  GSC_DEFAULT_DELAY_NOTE,
  aggregateGscDailySeries,
  buildGscPerformanceCsv,
  computeGscPositionBuckets,
  computePeriodDelta,
  computeWeightedGscMetrics,
  detectGscOpportunities,
  evaluateGscPerformanceAlerts,
} from '../src/lib/searchConsole.ts';
import type {
  GscHistoricalSnapshot,
  GscPerformanceAlert,
  GscPropertyMapping,
  GscQueryMonitorRow,
} from '../src/types/index.ts';

const certRegistry: Record<string, string> = {};
const realFetch = globalThis.fetch;

function createTestAuth(projectId: string, uid: string) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const kid = `gsc-kid-${crypto.randomUUID().slice(0, 8)}`;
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
  const syncLogs: Array<Record<string, unknown>> = [];
  let seq = 1;

  const nextTs = () => `2026-12-15T12:00:${String(seq++).padStart(2, '0')}.000Z`;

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
    const key = `${collectionPath}/${docId}`;
    if (docs.has(key)) {
      throw new FirestoreRestError('ALREADY_EXISTS', 409, 'ALREADY_EXISTS');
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
    opts?: boolean | { setUpdatedAt?: boolean; expectedUpdateTime?: string; requireUpdateTime?: boolean }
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
      data: {
        ...existing.data,
        ...structuredClone(fields),
        updatedAt: typeof opts === 'object' && opts?.setUpdatedAt === false ? existing.data.updatedAt : ts,
      },
      updateTime: ts,
    });
  };

  const fsDeleteDoc = async (_idToken: string, collectionPath: string, docId: string) => {
    docs.delete(`${collectionPath}/${docId}`);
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

  const fsWriteSyncLog = async (
    _auth: { uid: string },
    entry: { websiteId: string; channel: string; action: string; status: string; detail: string }
  ) => {
    syncLogs.push(entry);
  };

  return {
    docs,
    syncLogs,
    fsGetDoc,
    fsGetDocWithMeta,
    fsCreateDoc,
    fsUpdateDoc,
    fsDeleteDoc,
    fsQueryByOwnerPaginated,
    fsWriteSyncLog,
  };
}

after(() => {
  globalThis.fetch = realFetch;
});

async function closeServer(server: http.Server) {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

describe('Phase 2.2 Pure GSC Analytics Engine & Rules Contract', () => {
  it('computes impression-weighted CTR, weighted avg position, rollups, buckets, and strict null deltas', () => {
    const weighted = computeWeightedGscMetrics([
      { clicks: 100, impressions: 1000, position: 2 },
      { clicks: 5, impressions: 50, position: 50 },
    ]);
    assert.equal(weighted.totalClicks, 105);
    assert.equal(weighted.totalImpressions, 1050);
    // Weighted CTR = 105 / 1050 = 10%, never mean(10%, 10%) = 10% or avg pos = (2+50)/2 = 26
    assert.equal(weighted.weightedCtr, 10);
    // Weighted Pos = (2*1000 + 50*50)/1050 = 4500 / 1050 = 4.29 -> 4.3
    assert.equal(weighted.weightedAvgPosition, 4.3);

    const zero = computeWeightedGscMetrics([]);
    assert.equal(zero.weightedCtr, 0);
    assert.equal(zero.weightedAvgPosition, 0);

    const missingDelta = computePeriodDelta(250, null);
    assert.equal(missingDelta.available, false);
    assert.equal(missingDelta.absoluteDelta, null);
    assert.equal(missingDelta.pctDelta, null);

    const validDelta = computePeriodDelta(150, 100);
    assert.equal(validDelta.available, true);
    assert.equal(validDelta.absoluteDelta, 50);
    assert.equal(validDelta.pctDelta, 50);

    const weekly = aggregateGscDailySeries(
      [
        { date: '2026-12-07', clicks: 20, impressions: 1000, ctr: 2.0, position: 4.0 },
        { date: '2026-12-08', clicks: 30, impressions: 1000, ctr: 3.0, position: 6.0 },
        { date: '2026-12-14', clicks: 50, impressions: 500, ctr: 10.0, position: 2.0 },
      ],
      'weekly'
    );
    assert.equal(weekly.length, 2);
    assert.equal(weekly[0].clicks, 50);
    assert.equal(weekly[0].impressions, 2000);
    assert.equal(weekly[0].ctr, 2.5);
    assert.equal(weekly[0].position, 5);

    const monthly = aggregateGscDailySeries(
      [
        { date: '2026-11-30', clicks: 10, impressions: 100, ctr: 10, position: 3 },
        { date: '2026-12-01', clicks: 20, impressions: 200, ctr: 10, position: 6 },
      ],
      'monthly'
    );
    assert.equal(monthly.length, 2);
    assert.equal(monthly[0].label, '2026-11');
    assert.equal(monthly[1].label, '2026-12');

    const buckets = computeGscPositionBuckets([
      { position: 2.4 },
      { position: 7.1 },
      { position: 14.5 },
      { position: 38.0 },
    ]);
    assert.deepEqual(buckets, { top3: 1, top4to10: 1, top11to20: 1, top21to100: 1, totalRanked: 4 });
  });

  it('detects opportunities across categories, discloses candidate cannibalization limitation, evaluates alerts, and formats CSV', () => {
    const snap: GscHistoricalSnapshot = {
      id: 'snap_1',
      ownerId: 'u1',
      websiteId: 'w1',
      propertyUrl: 'https://alpha.example.com/',
      searchType: 'web',
      datePreset: '28d',
      dateRangeStart: '2026-11-15',
      dateRangeEnd: '2026-12-12',
      prevRangeStart: '2026-10-18',
      prevRangeEnd: '2026-11-14',
      yoyRangeStart: '',
      yoyRangeEnd: '',
      filters: { country: '', device: '', queryContains: '', pageContains: '' },
      totalClicks: 500,
      totalImpressions: 25_000,
      weightedCtr: 2.0,
      weightedAvgPosition: 9.2,
      prevClicks: 900,
      prevImpressions: 40_000,
      prevWeightedCtr: 2.25,
      prevWeightedAvgPosition: 6.4,
      yoyClicks: null,
      yoyImpressions: null,
      yoyWeightedCtr: null,
      yoyWeightedAvgPosition: null,
      positionBuckets: { top3: 1, top4to10: 2, top11to20: 1, top21to100: 1, totalRanked: 5 },
      dailySeries: [{ date: '2026-12-12', clicks: 40, impressions: 2000, ctr: 2.0, position: 9.0 }],
      topQueries: [
        {
          query: 'trail running shoes',
          clicks: 24,
          impressions: 2400,
          ctr: 1.0,
          position: 5.2,
          prevClicks: 70,
          prevImpressions: 2300,
          prevCtr: 3.04,
          prevPosition: 3.1,
          clickDelta: -46,
          positionDelta: -2.1,
          primaryPage: 'https://alpha.example.com/trail-shoes',
          statusTag: 'loser',
        },
        {
          query: 'waterproof hiking boots',
          clicks: 24,
          impressions: 900,
          ctr: 2.67,
          position: 13.4,
          prevClicks: 10,
          prevImpressions: 400,
          prevCtr: 2.5,
          prevPosition: 18.0,
          clickDelta: 14,
          positionDelta: 4.6,
          primaryPage: 'https://alpha.example.com/boots',
          statusTag: 'gainer',
        },
        {
          query: 'ultralight tent guide',
          clicks: 0,
          impressions: 800,
          ctr: 0,
          position: 5.5,
          prevClicks: 6,
          prevImpressions: 600,
          prevCtr: 1.0,
          prevPosition: 2.0,
          clickDelta: -6,
          positionDelta: -3.5,
          primaryPage: 'https://alpha.example.com/tent-guide',
          statusTag: 'loser',
        },
      ],
      topPages: [
        {
          page: 'https://alpha.example.com/trail-shoes',
          clicks: 45,
          impressions: 5000,
          ctr: 0.9,
          position: 8.8,
          prevClicks: 110,
          prevImpressions: 4900,
          prevCtr: 2.24,
          prevPosition: 5.5,
          clickDelta: -65,
          positionDelta: -3.3,
          topQueries: [],
        },
      ],
      topCountries: [{ country: 'USA', clicks: 400, impressions: 20_000, ctr: 2.0, position: 8.9 }],
      topDevices: [{ device: 'MOBILE', clicks: 310, impressions: 16_000, ctr: 1.94, position: 9.5 }],
      queryPagePairs: [
        {
          query: 'trail running shoes',
          page: 'https://alpha.example.com/trail-shoes',
          clicks: 14,
          impressions: 1200,
          ctr: 1.17,
          position: 5.2,
        },
        {
          query: 'trail running shoes',
          page: 'https://alpha.example.com/blog/best-trail-shoes',
          clicks: 10,
          impressions: 1100,
          ctr: 0.91,
          position: 6.8,
        },
      ],
      dataFreshness: 'delayed_normal',
      reportingDelayNote: GSC_DEFAULT_DELAY_NOTE,
      partialWarnings: [],
      syncedAt: '2026-12-15T12:00:00.000Z',
    };

    const opps = detectGscOpportunities(snap, DEFAULT_GSC_OPPORTUNITY_THRESHOLDS);
    const types = new Set(opps.map((o) => o.type));
    assert.ok(types.has('high_impressions_low_ctr'));
    assert.ok(types.has('approaching_page_1'));
    assert.ok(types.has('position_decline'));
    assert.ok(types.has('click_decline'));
    assert.ok(types.has('growing_keyword'));
    assert.ok(types.has('high_impression_low_click_page'));
    assert.ok(types.has('candidate_cannibalization'));

    const cann = opps.find((o) => o.type === 'candidate_cannibalization');
    assert.ok(cann?.limitationNote.toLowerCase().includes('candidate'));
    assert.ok(cann?.limitationNote.toLowerCase().includes('inspect'));

    const alerts = evaluateGscPerformanceAlerts(snap);
    const alertTypes = new Set(alerts.map((a) => a.alertType));
    assert.ok(alertTypes.has('traffic_decline'));
    assert.ok(alertTypes.has('position_decline'));
    assert.ok(alertTypes.has('page_deterioration'));

    const csv = buildGscPerformanceCsv({
      scopeLabel: 'Alpha Site',
      snapshot: snap,
      opportunities: opps,
      alerts: [],
    });
    assert.ok(csv.includes('trail running shoes'));
    assert.ok(csv.includes('https://alpha.example.com/trail-shoes'));
    assert.ok(csv.includes(GSC_DEFAULT_DELAY_NOTE));
  });

  it('keeps Phase 2.2 collections synchronized across firestore.rules, authoritative candidate rules, and firebase-blueprint.json', () => {
    const baseRules = fs.readFileSync(path.resolve('firestore.rules'), 'utf8');
    const candRules = fs.readFileSync(path.resolve('firestore.authoritative-candidate.rules'), 'utf8');
    const blueprint = JSON.parse(fs.readFileSync(path.resolve('firebase-blueprint.json'), 'utf8')) as {
      entities: Record<string, unknown>;
      firestore: Record<string, unknown>;
    };

    assert.ok(blueprint.entities.GscPropertyMapping);
    assert.ok(blueprint.entities.GscHistoricalSnapshot);
    assert.ok(blueprint.entities.GscPerformanceAlert);
    assert.ok(blueprint.firestore['/gscPropertyMappings/{mappingId}']);
    assert.ok(blueprint.firestore['/gscHistoricalSnapshots/{snapshotId}']);
    assert.ok(blueprint.firestore['/gscPerformanceAlerts/{alertId}']);

    for (const [label, rules] of [
      ['firestore.rules', baseRules],
      ['firestore.authoritative-candidate.rules', candRules],
    ] as const) {
      assert.ok(rules.includes('function isValidGscPropertyMapping'), `${label} missing isValidGscPropertyMapping`);
      assert.ok(rules.includes('function isValidGscHistoricalSnapshot'), `${label} missing isValidGscHistoricalSnapshot`);
      assert.ok(rules.includes('function isValidGscPerformanceAlert'), `${label} missing isValidGscPerformanceAlert`);
      assert.ok(rules.includes('match /gscPropertyMappings/{mappingId}'), `${label} missing gscPropertyMappings`);
      assert.ok(rules.includes('match /gscHistoricalSnapshots/{snapshotId}'), `${label} missing gscHistoricalSnapshots`);
      assert.ok(rules.includes('match /gscPerformanceAlerts/{alertId}'), `${label} missing gscPerformanceAlerts`);
    }
  });
});

describe('Phase 2.2 Backend Search Console Monitoring, Security & Copilot Grounding', () => {
  it('enforces property mapping ownership, OCC conflict detection, weighted sync, retry/partial resilience, cooldown caching, alert deduplication/recovery, and cross-tenant isolation', async () => {
    const store = makeMemoryStore();
    const { projectId } = getFirebaseConfig();
    const tokenA = createTestAuth(projectId, 'user_a');
    const tokenB = createTestAuth(projectId, 'user_b');

    await store.fsCreateDoc(tokenA, 'websites', 'web_a', {
      ownerId: 'user_a',
      name: 'Alpha Trail',
      url: 'https://alpha.example.com',
      domain: 'alpha.example.com',
      seoScore: 78,
      pagesScanned: 12,
      status: 'active',
    });
    await store.fsCreateDoc(tokenB, 'websites', 'web_b', {
      ownerId: 'user_b',
      name: 'Beta Shop',
      url: 'https://beta.example.com',
      domain: 'beta.example.com',
      seoScore: 81,
      pagesScanned: 9,
      status: 'active',
    });
    await store.fsCreateDoc(tokenA, 'analyticsSnapshots', 'ga4_a', {
      ownerId: 'user_a',
      websiteId: 'web_a',
      propertyId: 'properties/12345',
      dateRangeStart: '2026-11-15',
      dateRangeEnd: '2026-12-12',
      totalUsers: 1100,
      sessions: 1450,
      organicSessions: 920,
      conversions: 38,
      conversionRate: 2.62,
      purchaseRevenue: 0,
      hasVerifiedRevenue: false,
      bounceRate: 41.2,
      avgSessionDurationSec: 165,
      topLandingPages: [
        { page: '/trail-shoes', sessions: 410, conversions: 18 },
      ],
    });

    let gscScenario: 'drop_with_retry_and_partial' | 'recovered' | 'core_fail' =
      'drop_with_retry_and_partial';
    let gscApiCallCount = 0;
    let firstDateAttempt = 0;

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url.startsWith('https://www.googleapis.com/robot/v1/metadata/x509/')) {
        return new Response(JSON.stringify(certRegistry), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'cache-control': 'public, max-age=3600' },
        });
      }

      // Legacy endpoints /api/gsc/performance & /api/rank-tracker/check use fsGetDoc via Firestore REST
      if (url.includes('firestore.googleapis.com') && url.includes('/websites/web_b')) {
        return new Response(
          JSON.stringify({
            name: 'projects/p/databases/d/documents/websites/web_b',
            fields: {
              ownerId: { stringValue: 'user_b' },
              domain: { stringValue: 'beta.example.com' },
              url: { stringValue: 'https://beta.example.com' },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === 'https://www.googleapis.com/webmasters/v3/sites') {
        return new Response(
          JSON.stringify({
            siteEntry: [
              { siteUrl: 'sc-domain:alpha.example.com', permissionLevel: 'siteOwner' },
              { siteUrl: 'https://beta.example.com/', permissionLevel: 'siteFullUser' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes('/searchAnalytics/query')) {
        gscApiCallCount += 1;
        const body = JSON.parse(String(init?.body || '{}')) as {
          dimensions?: string[];
          startDate?: string;
          endDate?: string;
        };
        const dims = (body.dimensions || []).join(',');

        if (gscScenario === 'core_fail') {
          return new Response(
            JSON.stringify({ error: { message: 'GSC backend unavailable' } }),
            { status: 500, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (gscScenario === 'drop_with_retry_and_partial') {
          // Simulate transient 429 on first current-date query
          if (dims === 'date' && firstDateAttempt === 0) {
            firstDateAttempt += 1;
            return new Response(
              JSON.stringify({ error: { message: 'Rate limit exceeded' } }),
              { status: 429, headers: { 'Content-Type': 'application/json' } }
            );
          }
          // Simulate optional dimension partial failure on country
          if (dims === 'country') {
            return new Response(
              JSON.stringify({ error: { message: 'Country breakdown timed out' } }),
              { status: 503, headers: { 'Content-Type': 'application/json' } }
            );
          }
        }

        const isPrevWindow = Boolean(body.startDate && body.startDate < '2026-11-05');
        if (gscScenario === 'drop_with_retry_and_partial') {
          if (dims === 'date') {
            return new Response(
              JSON.stringify({
                rows: isPrevWindow
                  ? [
                      { keys: ['2026-10-25'], clicks: 600, impressions: 15000, ctr: 0.04, position: 5.0 },
                      { keys: ['2026-10-26'], clicks: 600, impressions: 15000, ctr: 0.04, position: 5.0 },
                    ]
                  : [
                      { keys: ['2026-12-10'], clicks: 200, impressions: 10000, ctr: 0.02, position: 8.5 },
                      { keys: ['2026-12-11'], clicks: 200, impressions: 10000, ctr: 0.02, position: 10.5 },
                    ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (dims === 'query') {
            return new Response(
              JSON.stringify({
                rows: isPrevWindow
                  ? [
                      { keys: ['trail running shoes'], clicks: 150, impressions: 4000, ctr: 0.0375, position: 4.0 },
                      { keys: ['waterproof jacket'], clicks: 45, impressions: 1000, ctr: 0.045, position: 13.0 },
                    ]
                  : [
                      { keys: ['trail running shoes'], clicks: 60, impressions: 4200, ctr: 0.0143, position: 7.4 },
                      { keys: ['waterproof jacket'], clicks: 65, impressions: 1400, ctr: 0.0464, position: 11.2 },
                    ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (dims === 'page') {
            return new Response(
              JSON.stringify({
                rows: isPrevWindow
                  ? [
                      { keys: ['https://alpha.example.com/trail-shoes'], clicks: 200, impressions: 5000, ctr: 0.04, position: 4.5 },
                    ]
                  : [
                      { keys: ['https://alpha.example.com/trail-shoes'], clicks: 80, impressions: 5000, ctr: 0.016, position: 7.8 },
                    ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (dims === 'device') {
            return new Response(
              JSON.stringify({
                rows: [{ keys: ['MOBILE'], clicks: 260, impressions: 13000, ctr: 0.02, position: 9.5 }],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (dims === 'query,page') {
            return new Response(
              JSON.stringify({
                rows: [
                  {
                    keys: ['trail running shoes', 'https://alpha.example.com/trail-shoes'],
                    clicks: 35,
                    impressions: 2200,
                    ctr: 0.0159,
                    position: 7.4,
                  },
                  {
                    keys: ['trail running shoes', 'https://alpha.example.com/blog/trail-guide'],
                    clicks: 25,
                    impressions: 2000,
                    ctr: 0.0125,
                    position: 8.6,
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
        }

        // Recovered scenario: metrics improved vs prior period -> resolves prior open alerts
        if (dims === 'date') {
          return new Response(
            JSON.stringify({
              rows: isPrevWindow
                ? [{ keys: ['2026-10-25'], clicks: 400, impressions: 18000, ctr: 0.0222, position: 9.0 }]
                : [{ keys: ['2026-12-11'], clicks: 850, impressions: 25000, ctr: 0.034, position: 5.5 }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            rows:
              dims === 'query'
                ? [{ keys: ['trail running shoes'], clicks: 210, impressions: 4500, ctr: 0.0467, position: 3.8 }]
                : dims === 'page'
                ? [{ keys: ['https://alpha.example.com/trail-shoes'], clicks: 260, impressions: 5500, ctr: 0.0473, position: 4.1 }]
                : [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return realFetch(input, init);
    }) as typeof fetch;

    globalThis.fetch = mockFetch;

    const app = createApp({
      wpLivePublishingEnabled: false,
      searchConsoleDeps: {
        fetchFn: mockFetch,
        fsGetDoc: store.fsGetDoc,
        fsGetDocWithMeta: store.fsGetDocWithMeta,
        fsCreateDoc: store.fsCreateDoc,
        fsUpdateDoc: store.fsUpdateDoc,
        fsQueryByOwnerPaginated: store.fsQueryByOwnerPaginated,
        fsWriteSyncLog: store.fsWriteSyncLog,
        syncCooldownMs: 60_000,
        endpointDeadlineMs: 15_000,
        perRequestTimeoutMs: 5_000,
        maxRetryAttempts: 2,
      },
    });

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
      // 1. Property mapping validation & cross-tenant rejection
      const crossMap = await realFetch(`${baseUrl}/api/gsc/mappings`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ websiteId: 'web_b', propertyUrl: 'https://beta.example.com/' }),
      });
      assert.equal(crossMap.status, 403);

      const missingSiteMap = await realFetch(`${baseUrl}/api/gsc/mappings`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ websiteId: 'web_missing', propertyUrl: 'sc-domain:alpha.example.com' }),
      });
      assert.equal(missingSiteMap.status, 404);

      const bindRes = await realFetch(`${baseUrl}/api/gsc/mappings`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'x-google-access-token': 'fake-gsc-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          websiteId: 'web_a',
          propertyUrl: 'sc-domain:alpha.example.com',
          defaultSearchType: 'web',
        }),
      });
      assert.equal(bindRes.status, 200);
      const bindJson = (await bindRes.json()) as { mapping: GscPropertyMapping };
      assert.equal(bindJson.mapping.propertyType, 'domain');
      assert.equal(bindJson.mapping.permissionLevel, 'siteOwner');

      // OCC conflict on mapping update
      const staleBind = await realFetch(`${baseUrl}/api/gsc/mappings`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          websiteId: 'web_a',
          propertyUrl: 'sc-domain:alpha.example.com',
          expectedRevision: 99,
        }),
      });
      assert.equal(staleBind.status, 409);

      // 2. Concurrent sync triggers single-flight lock + cooldown caching (no duplicate writes)
      const [sync1, sync2] = await Promise.all([
        realFetch(`${baseUrl}/api/gsc/sync`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'x-google-access-token': 'fake-gsc-token',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            websiteId: 'web_a',
            datePreset: '28d',
            searchType: 'web',
          }),
        }),
        realFetch(`${baseUrl}/api/gsc/sync`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'x-google-access-token': 'fake-gsc-token',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            websiteId: 'web_a',
            datePreset: '28d',
            searchType: 'web',
          }),
        }),
      ]);
      assert.equal(sync1.status, 200);
      assert.equal(sync2.status, 200);
      const s1 = (await sync1.json()) as {
        cached: boolean;
        snapshot: GscHistoricalSnapshot;
        alerts: GscPerformanceAlert[];
      };
      const s2 = (await sync2.json()) as {
        cached: boolean;
        snapshot: GscHistoricalSnapshot;
      };
      assert.equal(s1.snapshot.id, s2.snapshot.id);
      assert.equal(Number(s1.cached) + Number(s2.cached), 1, 'Second concurrent sync should serve cached result');
      assert.equal(s1.snapshot.totalClicks, 400);
      assert.equal(s1.snapshot.totalImpressions, 20_000);
      assert.equal(s1.snapshot.weightedCtr, 2);
      assert.equal(s1.snapshot.weightedAvgPosition, 9.5);
      assert.ok(s1.snapshot.partialWarnings.some((w) => /country/i.test(w)));
      assert.ok(s1.alerts.some((a) => a.alertType === 'traffic_decline'));

      // Dismiss one alert and verify forceRefresh sync preserves dismissed alert (no duplicate recreation)
      const clickAlert = s1.alerts.find((a) => a.alertType === 'traffic_decline')!;
      const staleAlertPatch = await realFetch(`${baseUrl}/api/gsc/alerts/${clickAlert.id}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'dismissed', expectedRevision: 42 }),
      });
      assert.equal(staleAlertPatch.status, 409);

      const crossAlertPatch = await realFetch(`${baseUrl}/api/gsc/alerts/${clickAlert.id}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${tokenB}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'acknowledged' }),
      });
      assert.equal(crossAlertPatch.status, 403);

      const dismissRes = await realFetch(`${baseUrl}/api/gsc/alerts/${clickAlert.id}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'dismissed', expectedRevision: clickAlert.revision }),
      });
      assert.equal(dismissRes.status, 200);

      // 3. Core failure during forceRefresh preserves prior historical snapshot intact
      gscScenario = 'core_fail';
      const failedSync = await realFetch(`${baseUrl}/api/gsc/sync`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'x-google-access-token': 'fake-gsc-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          websiteId: 'web_a',
          datePreset: '28d',
          searchType: 'web',
          forceRefresh: true,
        }),
      });
      assert.ok(failedSync.status >= 400);

      const historyAfterFail = await realFetch(`${baseUrl}/api/gsc/history/web_a`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(historyAfterFail.status, 200);
      const histFailJson = (await historyAfterFail.json()) as {
        snapshots: GscHistoricalSnapshot[];
        ga4Summary: { organicSessions: number } | null;
        reportingDelayNote: string;
      };
      assert.equal(histFailJson.snapshots.length, 1);
      assert.equal(histFailJson.ga4Summary?.organicSessions, 920);
      assert.equal(histFailJson.reportingDelayNote, GSC_DEFAULT_DELAY_NOTE);

      // Cross-tenant history read denied
      const crossHistory = await realFetch(`${baseUrl}/api/gsc/history/web_a`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });
      assert.equal(crossHistory.status, 403);

      // 4. Recovered sync resolves active alerts & respects dismissed alert
      gscScenario = 'recovered';
      const callsBeforeRecovered = gscApiCallCount;
      const recoveredSync = await realFetch(`${baseUrl}/api/gsc/sync`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'x-google-access-token': 'fake-gsc-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          websiteId: 'web_a',
          datePreset: '28d',
          searchType: 'web',
          forceRefresh: true,
        }),
      });
      assert.equal(recoveredSync.status, 200);
      assert.ok(gscApiCallCount > callsBeforeRecovered);
      const recJson = (await recoveredSync.json()) as { alerts: GscPerformanceAlert[] };
      const dismissedAfter = recJson.alerts.find((a) => a.id === clickAlert.id);
      assert.equal(dismissedAfter?.status, 'dismissed');
      assert.ok(recJson.alerts.some((a) => a.status === 'resolved'));

      // 5. Legacy /api/gsc/performance and /api/rank-tracker/check cross-tenant regression
      const crossLegacyGsc = await realFetch(`${baseUrl}/api/gsc/performance`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'x-google-access-token': 'fake-gsc-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ websiteId: 'web_b', propertyUrl: 'https://beta.example.com/' }),
      });
      assert.equal(crossLegacyGsc.status, 403);

      const crossRankCheck = await realFetch(`${baseUrl}/api/rank-tracker/check`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'x-google-access-token': 'fake-gsc-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ websiteId: 'web_b', keywordIds: ['kw1'] }),
      });
      assert.equal(crossRankCheck.status, 403);
    } finally {
      await closeServer(server);
    }
  });

  it('grounds Copilot in historical GSC metrics/alerts, fixes legacy CTR x100 normalization, and downgrades invented evidence/external action URLs', async () => {
    const store = makeMemoryStore();
    const { projectId } = getFirebaseConfig();
    const tokenA = createTestAuth(projectId, 'user_a');

    await store.fsCreateDoc(tokenA, 'websites', 'web_a', {
      ownerId: 'user_a',
      name: 'Alpha Trail',
      url: 'https://alpha.example.com',
      domain: 'alpha.example.com',
      seoScore: 76,
      pagesScanned: 10,
      status: 'active',
    });
    // Legacy GSC snapshot stored with CTR already in percentage form (e.g. 2.5 means 2.5%, not 250%)
    await store.fsCreateDoc(tokenA, 'gscSnapshots', 'gsc_leg', {
      ownerId: 'user_a',
      websiteId: 'web_a',
      propertyUrl: 'https://alpha.example.com/',
      dateRangeStart: '2026-11-15',
      dateRangeEnd: '2026-12-12',
      totalClicks: 250,
      totalImpressions: 10000,
      avgCtr: 2.5,
      avgPosition: 6.2,
      topQueries: [{ query: 'trail poles', clicks: 25, impressions: 1000, ctr: 2.5, position: 5.4 }],
      topPages: [{ page: 'https://alpha.example.com/poles', clicks: 25, impressions: 1000, ctr: 2.5, position: 5.4 }],
    });

    const ctxLegacy = await buildCopilotWorkspaceContext({
      idToken: tokenA,
      ownerUid: 'user_a',
      websiteId: 'web_a',
      getDocFn: store.fsGetDoc,
      queryOwnerPaginatedFn: store.fsQueryByOwnerPaginated,
    });
    assert.ok(ctxLegacy.promptTelemetryBlock.includes('ctr=2.50%'), 'Legacy percentage CTR must not be multiplied by 100');
    assert.equal(ctxLegacy.promptTelemetryBlock.includes('250.00%'), false);

    // Add Phase 2.2 historical snapshot & active alert
    await store.fsCreateDoc(tokenA, 'gscHistoricalSnapshots', 'gschist_1', {
      ownerId: 'user_a',
      websiteId: 'web_a',
      propertyUrl: 'sc-domain:alpha.example.com',
      searchType: 'web',
      datePreset: '28d',
      dateRangeStart: '2026-11-15',
      dateRangeEnd: '2026-12-12',
      prevDateRangeStart: '2026-10-18',
      prevDateRangeEnd: '2026-11-14',
      totalClicks: 400,
      totalImpressions: 20_000,
      weightedCtr: 2.0,
      weightedAvgPosition: 9.5,
      prevClicks: 700,
      prevImpressions: 24_000,
      prevCtr: 2.92,
      prevAvgPosition: 6.0,
      positionBuckets: { top3: 0, top4to10: 1, top11to20: 0, top21to100: 0 },
      dailySeries: [],
      topQueries: [
        {
          query: 'trail poles',
          clicks: 40,
          impressions: 3000,
          ctr: 1.33,
          position: 6.5,
          clicksDelta: -30,
          positionDelta: -2.5,
          statusTag: 'loser',
        },
      ],
      topPages: [{ page: 'https://alpha.example.com/poles', clicks: 40, impressions: 3000, ctr: 1.33, position: 6.5 }],
      topCountries: [],
      topDevices: [],
      queryPagePairs: [],
      filtersApplied: {},
      dataFreshness: 'finalized',
      reportingDelayNote: GSC_DEFAULT_DELAY_NOTE,
      partialWarnings: [],
      syncedAt: '2026-12-15T12:00:00.000Z',
    });
    await store.fsCreateDoc(tokenA, 'gscPerformanceAlerts', 'gscalert_1', {
      ownerId: 'user_a',
      websiteId: 'web_a',
      type: 'clicks_drop',
      severity: 'high',
      status: 'unread',
      title: 'Organic clicks dropped 42.9% vs prior period',
      summary: 'Clicks decreased from 700 to 400.',
      comparisonPeriod: 'previous_period',
      dedupKey: 'web_a:clicks_drop:28d',
      revision: 1,
    });

    const ctxHist = await buildCopilotWorkspaceContext({
      idToken: tokenA,
      ownerUid: 'user_a',
      websiteId: 'web_a',
      getDocFn: store.fsGetDoc,
      queryOwnerPaginatedFn: store.fsQueryByOwnerPaginated,
    });
    assert.ok(ctxHist.promptTelemetryBlock.includes('GSC HISTORICAL MONITORING'));
    assert.ok(ctxHist.promptTelemetryBlock.includes('Organic clicks dropped 42.9%'));

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://www.googleapis.com/robot/v1/metadata/x509/')) {
        return new Response(JSON.stringify(certRegistry), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'cache-control': 'public, max-age=3600' },
        });
      }
      return realFetch(input, init);
    }) as typeof fetch;

    const mockGemini = {
      models: {
        generateContent: async () => ({
          text: JSON.stringify({
            answerMarkdown: 'Review verified poles page performance.',
            evidence: [
              {
                sourceModule: 'Google Search Console',
                websiteOrTarget: 'https://alpha.example.com/poles',
                observedMetric: '40 clicks, 3000 impressions',
                collectedAtOrPeriod: '2026-11-15..2026-12-12',
                verificationType: 'verified_data',
              },
              {
                sourceModule: 'Unverified Competitor Spy',
                websiteOrTarget: 'https://competitor-invented.example.com/secret',
                observedMetric: '99,999 search volume',
                collectedAtOrPeriod: 'Invented',
                verificationType: 'verified_data',
              },
            ],
            actionPlan: [
              {
                title: 'Inspect poles page',
                explanation: 'Low CTR at #6.5',
                evidence: 'GSC historical',
                verificationType: 'verified_data',
                priority: 'High',
                estimatedEffort: 'Low',
                expectedBenefit: 'CTR uplift',
                targetUrlOrKeyword: 'https://competitor-invented.example.com/secret',
                suggestedDeadline: 'This week',
                targetModule: 'on-page-seo',
                actionLabel: 'Optimize',
                prefill: { targetUrl: 'https://competitor-invented.example.com/secret', keyword: 'trail poles' },
              },
            ],
            moduleActions: [
              {
                label: 'Audit External',
                description: 'Should strip external URL',
                targetModule: 'website-audit',
                targetUrlOrKeyword: 'https://competitor-invented.example.com/secret',
                prefill: { targetUrl: 'https://competitor-invented.example.com/secret' },
              },
            ],
            suggestedFollowUps: [],
            dataLimitations: [],
          }),
        }),
      },
    } as unknown as GoogleGenAI;

    const app = createApp({
      wpLivePublishingEnabled: false,
      copilotDeps: {
        geminiClient: mockGemini,
        fsGetDoc: store.fsGetDoc,
        fsGetDocWithMeta: store.fsGetDocWithMeta,
        fsCreateDoc: store.fsCreateDoc,
        fsUpdateDoc: store.fsUpdateDoc,
        fsDeleteDoc: store.fsDeleteDoc,
        fsQueryByOwnerPaginated: store.fsQueryByOwnerPaginated,
        endpointDeadlineMs: 10_000,
      },
    });
    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
      const convRes = await realFetch(`${baseUrl}/api/copilot/conversations`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ websiteId: 'web_a' }),
      });
      const { conversation } = (await convRes.json()) as { conversation: { id: string } };
      const chatRes = await realFetch(`${baseUrl}/api/copilot/conversations/${conversation.id}/chat`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Analyze GSC drops', idempotencyKey: 'gsc_ground_1' }),
      });
      assert.equal(chatRes.status, 200);
      const chatJson = (await chatRes.json()) as {
        assistantMessage: {
          evidence: Array<{ websiteOrTarget: string; verificationType: string }>;
          actionPlan: Array<{ targetUrlOrKeyword: string; prefill?: { targetUrl?: string } }>;
          moduleActions: Array<{ targetUrlOrKeyword?: string; prefill?: { targetUrl?: string } }>;
        };
      };

      const validEv = chatJson.assistantMessage.evidence.find((e) =>
        e.websiteOrTarget.includes('/poles')
      );
      const fakeEv = chatJson.assistantMessage.evidence.find((e) =>
        e.websiteOrTarget.includes('competitor-invented')
      );
      assert.equal(validEv?.verificationType, 'verified_data');
      assert.equal(fakeEv?.verificationType, 'missing_evidence');
      assert.equal(
        chatJson.assistantMessage.actionPlan[0]?.prefill?.targetUrl,
        undefined,
        'Unauthorized external URL must be stripped from actionPlan prefill'
      );
      assert.equal(
        chatJson.assistantMessage.moduleActions[0]?.prefill?.targetUrl,
        undefined,
        'Unauthorized external URL must be stripped from moduleActions prefill'
      );
    } finally {
      await closeServer(server);
    }
  });

  it('deduplicates concurrent GSC syncs across independent app instances, blocks older sync overwrites, and keeps zero-impression prior metrics null', async () => {
    const store = makeMemoryStore();
    const { projectId } = getFirebaseConfig();
    const token = createTestAuth(projectId, 'user_conc');

    await store.fsCreateDoc(token, 'websites', 'web_conc', {
      ownerId: 'user_conc',
      name: 'Conc Site',
      url: 'https://conc.example.com',
      domain: 'conc.example.com',
      industry: 'SaaS',
      trackingId: 'trk_c',
      seoScore: 80,
      pagesScanned: 10,
      status: 'active',
    });

    await store.fsCreateDoc(token, 'gscPropertyMappings', 'gscmap_web_conc', {
      ownerId: 'user_conc',
      websiteId: 'web_conc',
      propertyUrl: 'sc-domain:conc.example.com',
      propertyType: 'domain',
      permissionLevel: 'siteOwner',
      verified: true,
      syncStatus: 'idle',
      lastSyncedAt: null,
      lastError: null,
      revision: 1,
    });

    let slowGscDelayMs = 80;
    let returnZeroPrior = false;
    let simulateGscFailure = false;

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://www.googleapis.com/robot/v1/metadata/x509/')) {
        return new Response(JSON.stringify(certRegistry), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'cache-control': 'public, max-age=3600' },
        });
      }
      if (url.includes('/searchAnalytics/query')) {
        const delayMs = slowGscDelayMs;
        const failNow = simulateGscFailure;
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
        if (failNow) {
          return new Response(JSON.stringify({ error: { message: 'Temporary GSC upstream failure' } }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const body = JSON.parse(String(init?.body || '{}')) as {
          dimensions?: string[];
          startDate?: string;
        };
        const dims = (body.dimensions || []).join(',');
        const startDaysAgo = body.startDate
          ? (Date.now() - Date.parse(`${body.startDate}T00:00:00Z`)) / 86_400_000
          : 0;
        const isPrev = startDaysAgo > 35;
        if (isPrev && returnZeroPrior) {
          return new Response(JSON.stringify({ rows: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (dims === 'date') {
          return new Response(
            JSON.stringify({
              rows: isPrev
                ? [{ keys: ['2026-11-01'], clicks: 300, impressions: 6000, ctr: 0.05, position: 5.0 }]
                : [{ keys: ['2026-12-10'], clicks: 120, impressions: 4000, ctr: 0.03, position: 9.0 }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (dims === 'query') {
          return new Response(
            JSON.stringify({
              rows: [{ keys: ['conc keyword'], clicks: 50, impressions: 1500, ctr: 0.033, position: 8.0 }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (dims === 'page') {
          return new Response(
            JSON.stringify({
              rows: [{ keys: ['https://conc.example.com/guide'], clicks: 50, impressions: 1500, ctr: 0.033, position: 8.0 }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ rows: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return realFetch(input, init);
    }) as typeof fetch;

    globalThis.fetch = mockFetch;

    const app1 = createApp({
      wpLivePublishingEnabled: false,
      searchConsoleDeps: {
        fetchFn: mockFetch,
        fsGetDoc: store.fsGetDoc,
        fsGetDocWithMeta: store.fsGetDocWithMeta,
        fsCreateDoc: store.fsCreateDoc,
        fsUpdateDoc: store.fsUpdateDoc,
        fsQueryByOwnerPaginated: store.fsQueryByOwnerPaginated,
        fsWriteSyncLog: store.fsWriteSyncLog,
        syncCooldownMs: 60_000,
        endpointDeadlineMs: 10_000,
        perRequestTimeoutMs: 4_000,
        maxRetryAttempts: 1,
      },
    });
    const app2 = createApp({
      wpLivePublishingEnabled: false,
      searchConsoleDeps: {
        fetchFn: mockFetch,
        fsGetDoc: store.fsGetDoc,
        fsGetDocWithMeta: store.fsGetDocWithMeta,
        fsCreateDoc: store.fsCreateDoc,
        fsUpdateDoc: store.fsUpdateDoc,
        fsQueryByOwnerPaginated: store.fsQueryByOwnerPaginated,
        fsWriteSyncLog: store.fsWriteSyncLog,
        syncCooldownMs: 60_000,
        endpointDeadlineMs: 10_000,
        perRequestTimeoutMs: 4_000,
        maxRetryAttempts: 1,
      },
    });

    const srv1 = await new Promise<http.Server>((resolve) => {
      const s = app1.listen(0, '127.0.0.1', () => resolve(s));
    });
    const srv2 = await new Promise<http.Server>((resolve) => {
      const s = app2.listen(0, '127.0.0.1', () => resolve(s));
    });
    const url1 = `http://127.0.0.1:${(srv1.address() as { port: number }).port}`;
    const url2 = `http://127.0.0.1:${(srv2.address() as { port: number }).port}`;

    try {
      const syncBody = JSON.stringify({
        websiteId: 'web_conc',
        searchType: 'web',
        datePreset: '28d',
        includeYoy: false,
        forceRefresh: false,
      });
      const headers = {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'x-google-access-token': 'fake-gsc-token',
      };
      const [res1, res2] = await Promise.all([
        realFetch(`${url1}/api/gsc/sync`, { method: 'POST', headers, body: syncBody }),
        realFetch(`${url2}/api/gsc/sync`, { method: 'POST', headers, body: syncBody }),
      ]);
      assert.equal(res1.status, 200);
      assert.equal(res2.status, 200);
      const j1 = (await res1.json()) as { cached: boolean; snapshot: GscHistoricalSnapshot };
      const j2 = (await res2.json()) as { cached: boolean; snapshot: GscHistoricalSnapshot };
      assert.equal(
        j1.snapshot.id,
        j2.snapshot.id,
        'Independent serverless instances must converge on a single deterministic cooldown snapshot'
      );
      assert.ok(j1.cached !== j2.cached, 'One instance should create and the concurrent second instance should receive cached winner');

      const snapshots = await store.fsQueryByOwnerPaginated<GscHistoricalSnapshot>(
        token,
        'gscHistoricalSnapshots',
        'user_conc'
      );
      assert.equal(snapshots.length, 1);

      // Now verify zero-impression prior returns null for prevWeightedAvgPosition & prevWeightedCtr
      slowGscDelayMs = 0;
      returnZeroPrior = true;
      const resZeroPrior = await realFetch(`${url1}/api/gsc/sync`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          websiteId: 'web_conc',
          searchType: 'web',
          datePreset: '28d',
          includeYoy: false,
          forceRefresh: true,
        }),
      });
      assert.equal(resZeroPrior.status, 200);
      const jZero = (await resZeroPrior.json()) as { snapshot: GscHistoricalSnapshot };
      assert.equal(jZero.snapshot.prevImpressions, 0);
      assert.equal(jZero.snapshot.prevWeightedAvgPosition, null);
      assert.equal(jZero.snapshot.prevWeightedCtr, null);

      // Now simulate an older/failing sync racing behind a newer successful sync across two instances:
      // Newer mapping timestamp must not be overwritten by the older failing sync
      const mapBefore = await store.fsGetDoc<GscPropertyMapping>(
        token,
        'gscPropertyMappings',
        'gscmap_web_conc'
      );
      assert.equal(mapBefore?.syncStatus, 'synced');

      // Start an older failing sync on srv2 (90d window -> slow failure)
      returnZeroPrior = false;
      slowGscDelayMs = 150;
      simulateGscFailure = true;
      const olderFailPromise = realFetch(`${url2}/api/gsc/sync`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          websiteId: 'web_conc',
          searchType: 'web',
          datePreset: '90d',
          includeYoy: false,
          forceRefresh: true,
        }),
      });

      // Wait briefly so srv2 records an earlier syncStartedAtMs, then succeed on srv1
      await new Promise((r) => setTimeout(r, 25));
      simulateGscFailure = false;
      slowGscDelayMs = 0;
      const newerSuccessRes = await realFetch(`${url1}/api/gsc/sync`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          websiteId: 'web_conc',
          searchType: 'web',
          datePreset: '7d',
          includeYoy: false,
          forceRefresh: true,
        }),
      });
      assert.equal(newerSuccessRes.status, 200);
      const mapAfterNewer = await store.fsGetDoc<GscPropertyMapping>(
        token,
        'gscPropertyMappings',
        'gscmap_web_conc'
      );
      const savedSyncedAt = mapAfterNewer?.lastSyncedAt;

      const olderFailRes = await olderFailPromise;
      assert.equal(olderFailRes.status, 500);

      const mapAfterFail = await store.fsGetDoc<GscPropertyMapping>(
        token,
        'gscPropertyMappings',
        'gscmap_web_conc'
      );
      assert.equal(
        mapAfterFail?.syncStatus,
        'synced',
        'Older failing sync must not overwrite a newer successful syncStatus'
      );
      assert.equal(mapAfterFail?.lastSyncedAt, savedSyncedAt);
    } finally {
      await closeServer(srv1);
      await closeServer(srv2);
    }
  });
});

