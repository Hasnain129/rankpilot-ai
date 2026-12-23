// Maintainable regression test suite for On-Page SEO timeout, fallback, deadline, and compatibility.
// Run with: npx tsx --test tests/onpage-seo-timeout.test.ts
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { GoogleGenAI } from '@google/genai';
import {
  GeminiClassifiedError,
  generateGeminiContentWithFallback,
  getConfiguredGeminiModels,
} from '../server/gemini.ts';
import {
  OPTIMIZE_ENDPOINT_DEADLINE_MS,
  createApp,
  runOnPageSeoOptimization,
} from '../server/app.ts';
import { getFirebaseConfig } from '../server/firebaseAuth.ts';
import { ApiRequestError, performAuthorizedFetch } from '../src/lib/apiClientCore.ts';

interface CapturedLog {
  level: 'info' | 'warn' | 'error';
  line: string;
}

const capturedLogs: CapturedLog[] = [];
const origInfo = console.info.bind(console);
const origWarn = console.warn.bind(console);
const origError = console.error.bind(console);

console.info = (...args: unknown[]) => {
  capturedLogs.push({
    level: 'info',
    line: args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '),
  });
};
console.warn = (...args: unknown[]) => {
  capturedLogs.push({
    level: 'warn',
    line: args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '),
  });
};
console.error = (...args: unknown[]) => {
  capturedLogs.push({
    level: 'error',
    line: args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '),
  });
};

after(() => {
  console.info = origInfo;
  console.warn = origWarn;
  console.error = origError;
});

function makeValidSeoPayload(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    focusKeyword: 'organic espresso beans',
    optimizedTitle: 'Organic Espresso Beans — Single-Origin Fresh Roast',
    optimizedSeoTitle: 'Organic Espresso Beans | Fresh Single-Origin Roast',
    optimizedSeoDescription:
      'Shop organic espresso beans roasted daily for rich crema and chocolate notes. Free shipping on orders over $40.',
    optimizedShortDescription:
      '<p>Small-batch organic espresso beans roasted weekly for balanced crema and sweetness.</p>',
    optimizedDescription:
      '<h2>Why Choose Our Organic Espresso Beans</h2><p>Crafted from certified organic high-altitude beans for velvety crema and rich cocoa notes in every shot.</p><ul><li>100% USDA Organic certified farms</li><li>Roasted fresh to order every week</li></ul>',
    headingSuggestions: [
      'H2: Why Choose Our Organic Espresso Beans',
      'H2: Tasting Notes & Roast Profile',
      'H3: Recommended Espresso Brew Ratios',
    ],
    imageAltSuggestions: ['Bag of organic espresso beans next to crema shot'],
    faqs: [
      {
        question: 'Are these espresso beans roasted fresh to order?',
        answer: 'Yes, every batch of organic espresso beans is roasted weekly before shipping.',
      },
      {
        question: 'What grind works best for home espresso machines?',
        answer: 'Use a fine grind setting calibrated for 25 to 30 second espresso extractions.',
      },
    ],
    internalLinksSuggested: [
      {
        anchorText: 'espresso grinder guide',
        targetUrl: 'https://example.com/grinder-guide',
        reason: 'Helps shoppers pair grind size with fresh espresso beans.',
      },
      {
        anchorText: 'hallucinated internal link',
        targetUrl: 'https://example.com/not-in-inventory',
        reason: 'Should be filtered out strictly.',
      },
    ],
    aiNotes: 'Tightened title and meta description around organic espresso beans with clearer CTA.',
    ...overrides,
  });
}

function makeMockClient(
  handler: (params: {
    model: string;
    contents: unknown;
    config?: Record<string, unknown>;
  }) => Promise<{ text?: string; usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number } }>
): GoogleGenAI {
  return {
    models: {
      generateContent: handler,
    },
  } as unknown as GoogleGenAI;
}

const testCertRegistry: Record<string, string> = {};

function createTestAuthFixture(projectId: string, uid: string) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const kid = `test-kid-${crypto.randomUUID().slice(0, 8)}`;
  testCertRegistry[kid] = pubPem;
  return {
    kid,
    pubPem,
    privPem,
    token: signTestFirebaseJwt(privPem, projectId, uid, kid),
  };
}

function signTestFirebaseJwt(
  privateKeyPem: string,
  projectId: string,
  uid = 'test-user-1',
  kid = 'test-kid'
): string {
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
    email: 'tester@example.com',
    email_verified: true,
  });
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${headerB64}.${payloadB64}`);
  signer.end();
  const sig = signer.sign(privateKeyPem).toString('base64url');
  return `${headerB64}.${payloadB64}.${sig}`;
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

const ISOLATED_EXTERNAL_ENV_KEYS = [
  'DATAFORSEO_LOGIN',
  'DATAFORSEO_PASSWORD',
  'GOOGLE_ADS_DEVELOPER_TOKEN',
  'GOOGLE_ADS_CLIENT_ID',
  'GOOGLE_ADS_CLIENT_SECRET',
  'GOOGLE_ADS_REFRESH_TOKEN',
  'GOOGLE_ADS_CUSTOMER_ID',
  'SERP_API_KEY',
  'SERPER_API_KEY',
] as const;

function withProductionModels<T>(fn: () => Promise<T>): Promise<T> {
  const prevPrimary = process.env.GEMINI_PRIMARY_MODEL;
  const prevFallback = process.env.GEMINI_FALLBACK_MODEL;
  const prevFallbacks = process.env.GEMINI_FALLBACK_MODELS;
  const prevOptional: Record<string, string | undefined> = {};
  for (const key of ISOLATED_EXTERNAL_ENV_KEYS) {
    prevOptional[key] = process.env[key];
    delete process.env[key];
  }
  process.env.GEMINI_PRIMARY_MODEL = 'gemini-3.5-flash';
  process.env.GEMINI_FALLBACK_MODEL = 'gemini-3.6-flash';
  delete process.env.GEMINI_FALLBACK_MODELS;
  return fn().finally(() => {
    if (prevPrimary === undefined) delete process.env.GEMINI_PRIMARY_MODEL;
    else process.env.GEMINI_PRIMARY_MODEL = prevPrimary;
    if (prevFallback === undefined) delete process.env.GEMINI_FALLBACK_MODEL;
    else process.env.GEMINI_FALLBACK_MODEL = prevFallback;
    if (prevFallbacks === undefined) delete process.env.GEMINI_FALLBACK_MODELS;
    else process.env.GEMINI_FALLBACK_MODELS = prevFallbacks;
    for (const key of ISOLATED_EXTERNAL_ENV_KEYS) {
      if (prevOptional[key] === undefined) delete process.env[key];
      else process.env[key] = prevOptional[key];
    }
  });
}

describe('RankPilot On-Page SEO Timeout & Reliability Regression Suite', () => {
  it('restores vercel.json without maxDuration override while preserving auth rewrites', () => {
    const vercelCfg = JSON.parse(fs.readFileSync(path.resolve('./vercel.json'), 'utf8')) as {
      functions?: Record<string, Record<string, unknown>>;
      rewrites?: Array<{ source: string; destination: string }>;
    };
    const fnCfg = vercelCfg.functions?.['api/index.ts'];
    assert.ok(fnCfg);
    assert.equal(fnCfg.includeFiles, 'firebase-applet-config.json');
    assert.equal('maxDuration' in fnCfg, false, 'maxDuration override must be removed');
    assert.equal('memory' in fnCfg, false);
    assert.equal('regions' in fnCfg, false);
    assert.equal(vercelCfg.rewrites?.length, 4);
    const firebaseCfg = JSON.parse(fs.readFileSync(path.resolve('./firebase-applet-config.json'), 'utf8')) as { authDomain: string };
    assert.ok(firebaseCfg.authDomain);
    assert.deepEqual(vercelCfg.rewrites?.[0], {
      source: '/__/auth/(.*)',
      destination: `https://${firebaseCfg.authDomain}/__/auth/$1`,
    });
    assert.deepEqual(vercelCfg.rewrites?.[1], {
      source: '/__/firebase/init.json',
      destination: '/api/firebase-init',
    });
    assert.equal(OPTIMIZE_ENDPOINT_DEADLINE_MS, 51_000);
  });

  it('recovers via fallback when primary model hits real AbortSignal timeout', async () => {
    await withProductionModels(async () => {
      const models = getConfiguredGeminiModels();
      assert.equal(models.primaryModel, 'gemini-3.5-flash');
      assert.deepEqual(models.fallbackModels, ['gemini-3.6-flash']);

      const seenCalls: Array<{ model: string; timeout?: number }> = [];
      const client = makeMockClient(async ({ model, config }) => {
        const httpTimeout = (config?.httpOptions as { timeout?: number } | undefined)?.timeout;
        seenCalls.push({ model, timeout: httpTimeout });
        const signal = config?.abortSignal as AbortSignal | undefined;
        if (model === 'gemini-3.5-flash') {
          await new Promise((_resolve, reject) => {
            const keepAlive = setTimeout(() => {}, 30_000);
            if (signal?.aborted) {
              clearTimeout(keepAlive);
              reject(
                signal.reason ||
                  new DOMException('The operation was aborted due to timeout', 'TimeoutError')
              );
              return;
            }
            signal?.addEventListener('abort', () => {
              clearTimeout(keepAlive);
              reject(
                signal.reason ||
                  new DOMException('The operation was aborted due to timeout', 'TimeoutError')
              );
            });
          });
        }
        return {
          text: makeValidSeoPayload(),
          usageMetadata: { promptTokenCount: 410, candidatesTokenCount: 320 },
        };
      });

      const res = await generateGeminiContentWithFallback({
        operation: 'seo_optimize',
        endpoint: '/api/ai/optimize',
        correlationId: 'test_abort',
        client,
        perCallTimeoutMs: 10_000,
        totalBudgetMs: 25_000,
        maxPrimaryAttempts: 1,
        maxFallbackAttempts: 1,
        preferLowThinking: true,
        contents: 'Optimize page SECRET_PROMPT_SENTINEL',
      });

      assert.equal(seenCalls.length, 2);
      assert.equal(seenCalls[0].model, 'gemini-3.5-flash');
      assert.equal(seenCalls[1].model, 'gemini-3.6-flash');
      assert.equal(res.modelUsed, 'gemini-3.6-flash');
      assert.equal(res.fallbackUsed, true);
      assert.equal(res.attemptsSummary[0].status, 504);
      assert.equal(res.attemptsSummary[1].status, 200);
    });
  });

  it('uses 1 structured call (22s/22s/46s budget), falls back on primary timeout, and preserves all fields', async () => {
    await withProductionModels(async () => {
      const callRecords: Array<{ model: string; httpTimeout?: number }> = [];
      const client = makeMockClient(async ({ model, config }) => {
        const httpTimeout = (config?.httpOptions as { timeout?: number } | undefined)?.timeout;
        callRecords.push({ model, httpTimeout });
        if (model === 'gemini-3.5-flash') {
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        }
        return {
          text: makeValidSeoPayload(),
          usageMetadata: { promptTokenCount: 520, candidatesTokenCount: 390 },
        };
      });

      const inventory = Array.from({ length: 10 }, (_, idx) => ({
        title: `Guide ${idx + 1}`,
        url: idx === 0 ? 'https://example.com/grinder-guide' : `https://example.com/guide-${idx + 1}`,
      }));

      const out = await runOnPageSeoOptimization(
        {
          entityType: 'product',
          targetUrl: 'https://example.com/product/espresso-beans',
          targetKeyword: 'organic espresso beans',
          currentTitle: 'Espresso Beans',
          currentSeoTitle: 'Espresso Beans | Store',
          currentSeoDescription: 'Buy espresso beans online.',
          currentShortDescription: 'Fresh beans',
          currentDescription: '<p>' + 'A'.repeat(150) + '</p>',
          siteInventory: inventory,
        },
        { correlationId: 'opt_fb1', client }
      );

      assert.equal(callRecords.length, 2);
      assert.equal(callRecords[0].model, 'gemini-3.5-flash');
      assert.equal(callRecords[0].httpTimeout, 22_000);
      assert.equal(callRecords[1].model, 'gemini-3.6-flash');
      assert.equal(callRecords[1].httpTimeout, 22_000);
      assert.equal(out.meta.fallbackUsed, true);
      assert.equal(out.meta.modelUsed, 'gemini-3.6-flash');
      assert.equal(out.meta.step1Model, 'gemini-3.6-flash');
      assert.equal(out.meta.step2Model, 'gemini-3.6-flash');
      assert.equal(out.correlationId, 'opt_fb1');
      assert.equal(out.internalLinksSuggested.length, 1);
      assert.equal(out.internalLinksSuggested[0].targetUrl, 'https://example.com/grinder-guide');
      assert.ok(out.faqSchemaJson.includes('FAQPage'));
      assert.ok(out.optimizedDraft.shortDescription.length > 0);
    });
  });

  it('reports both primary and fallback models on double 504 timeout and on invalid JSON fallback', async () => {
    await withProductionModels(async () => {
      const bothTimeoutClient = makeMockClient(async () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      });

      await assert.rejects(
        () =>
          runOnPageSeoOptimization(
            {
              entityType: 'page',
              targetUrl: 'https://example.com/landing',
              currentTitle: 'Landing Page',
              currentSeoTitle: 'Landing Page',
              currentDescription: 'Complete description text '.repeat(10),
            },
            { correlationId: 'opt_504both', client: bothTimeoutClient }
          ),
        (err: unknown) => {
          assert.ok(err instanceof GeminiClassifiedError);
          assert.equal(err.status, 504);
          assert.equal(err.correlationId, 'opt_504both');
          assert.equal(err.attemptsSummary?.length, 2);
          assert.ok(
            err.message.includes('Attempted: gemini-3.5-flash (504 x1), gemini-3.6-flash (504 x1).')
          );
          return true;
        }
      );

      // Malformed JSON on primary -> fallback succeeds
      const malformedClient = makeMockClient(async ({ model }) =>
        model === 'gemini-3.5-flash'
          ? { text: '{"optimizedTitle": "Broken' }
          : { text: makeValidSeoPayload() }
      );
      const recovered = await runOnPageSeoOptimization(
        {
          entityType: 'page',
          targetUrl: 'https://example.com/about',
          currentTitle: 'About',
          currentSeoTitle: 'About',
          currentDescription: 'About copy '.repeat(20),
        },
        { correlationId: 'opt_badjson', client: malformedClient }
      );
      assert.equal(recovered.meta.fallbackUsed, true);
      assert.equal(recovered.meta.attemptsSummary[0].status, 502);
      assert.equal(recovered.meta.attemptsSummary[0].apiStatus, 'INVALID_RESPONSE');
      assert.equal(recovered.meta.attemptsSummary[1].status, 200);

      // Incomplete JSON on primary -> fallback succeeds
      const incompleteClient = makeMockClient(async ({ model }) =>
        model === 'gemini-3.5-flash'
          ? { text: JSON.stringify({ optimizedTitle: 'Only title' }) }
          : { text: makeValidSeoPayload() }
      );
      const recovered2 = await runOnPageSeoOptimization(
        {
          entityType: 'page',
          targetUrl: 'https://example.com/contact',
          currentTitle: 'Contact',
          currentSeoTitle: 'Contact',
          currentDescription: 'Contact copy '.repeat(20),
        },
        { correlationId: 'opt_incomplete', client: incompleteClient }
      );
      assert.equal(recovered2.meta.fallbackUsed, true);
      assert.equal(recovered2.meta.attemptsSummary[0].status, 502);
      assert.equal(recovered2.meta.attemptsSummary[1].status, 200);
    });
  });

  it('enforces 3.5s crawler deadline on sparse metadata and skips crawl when metadata is sufficient', async () => {
    await withProductionModels(async () => {
      const seenCrawlCalls: Array<{ limit?: number; timeoutMs?: number }> = [];
      const client = makeMockClient(async () => ({ text: makeValidSeoPayload() }));

      const outSparse = await runOnPageSeoOptimization(
        {
          entityType: 'page',
          targetUrl: 'https://example.com/sparse',
          currentTitle: 'Sparse Page',
        },
        {
          correlationId: 'opt_crawl_abort',
          client,
          inspectPageFn: async (_url, limit, timeoutMs) => {
            seenCrawlCalls.push({ limit, timeoutMs });
            throw new DOMException('Aborted after 3500ms', 'AbortError');
          },
        }
      );
      assert.equal(seenCrawlCalls.length, 1);
      assert.equal(seenCrawlCalls[0].limit, 0);
      assert.equal(seenCrawlCalls[0].timeoutMs, 3500);
      assert.ok(outSparse.optimizedDraft.title.length > 0);

      let richCrawlCalled = 0;
      await runOnPageSeoOptimization(
        {
          entityType: 'page',
          targetUrl: 'https://example.com/rich',
          currentTitle: 'Rich Page',
          currentSeoTitle: 'Rich Page Meta',
          currentDescription: 'Rich copy '.repeat(30),
        },
        {
          correlationId: 'opt_crawl_skip',
          client,
          inspectPageFn: async () => {
            richCrawlCalled++;
            throw new Error('Should not crawl');
          },
        }
      );
      assert.equal(richCrawlCalled, 0);
    });
  });

  it('enforces strict overall endpoint deadline across auth, crawl, generation, and response handling', async () => {
    await withProductionModels(async () => {
      const realFetch = globalThis.fetch;
      const fbCfg = getFirebaseConfig();
      const { token: testToken } = createTestAuthFixture(fbCfg.projectId, 'uid_deadline_tester');
      const prevApiKey = process.env.GEMINI_API_KEY;
      process.env.GEMINI_API_KEY = 'test-sentinel-key-not-logged';

      // Case A: Overall deadline expires while auth cert lookup is stalled
      let authStallMode = true;
      let geminiAbortObserved = false;

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlStr =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (urlStr.startsWith('https://www.googleapis.com/robot/v1/metadata/x509/')) {
          if (authStallMode) {
            await new Promise((r) => setTimeout(r, 300));
          }
          return new Response(JSON.stringify(testCertRegistry), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=60' },
          });
        }
        if (urlStr.includes('generativelanguage.googleapis.com')) {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, 600);
            if (init?.signal?.aborted) {
              clearTimeout(t);
              geminiAbortObserved = true;
              reject(new DOMException('Aborted', 'TimeoutError'));
              return;
            }
            init?.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(t);
                geminiAbortObserved = true;
                reject(new DOMException('Aborted', 'TimeoutError'));
              },
              { once: true }
            );
          });
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: makeValidSeoPayload() }], role: 'model' } }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (isLocalLoopbackUrl(urlStr)) {
          return realFetch(input, init);
        }
        throw new Error(`Unexpected external fetch blocked in test: ${urlStr}`);
      }) as typeof fetch;

      const app = createApp({ optimizeEndpointDeadlineMs: 120 });
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

      try {
        const addr = server.address();
        assert.ok(addr && typeof addr === 'object');
        const base = `http://127.0.0.1:${addr.port}`;

        // A) Timeout during auth stage -> returns 504 at ~120ms, no crash when auth finishes at 300ms
        const t0 = Date.now();
        const authTimeoutRes = await realFetch(`${base}/api/ai/optimize`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${testToken}`,
          },
          body: JSON.stringify({
            entityType: 'page',
            targetUrl: 'https://example.com/auth-stall',
            currentTitle: 'Auth Stall',
            currentSeoTitle: 'Auth Stall',
            currentDescription: 'Detailed body '.repeat(15),
          }),
        });
        const authElapsed = Date.now() - t0;
        assert.equal(authTimeoutRes.status, 504);
        assert.ok(authElapsed < 280, `Expected overall deadline before auth finished, got ${authElapsed}ms`);
        const authTimeoutJson = (await authTimeoutRes.json()) as {
          stage?: string;
          correlationId?: string;
        };
        assert.equal(authTimeoutJson.stage, 'endpoint_deadline');
        assert.ok(authTimeoutJson.correlationId);

        // Wait past stalled auth lookup to verify late resolution does not crash server
        await new Promise((r) => setTimeout(r, 250));

        // B) Fast auth, stalled Gemini generation -> overall endpoint deadline aborts Gemini & clears lock
        authStallMode = false;
        const genTimeoutRes = await realFetch(`${base}/api/ai/optimize`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${testToken}`,
          },
          body: JSON.stringify({
            entityType: 'page',
            targetUrl: 'https://example.com/gen-stall',
            currentTitle: 'Gen Stall',
            currentSeoTitle: 'Gen Stall',
            currentDescription: 'Detailed body '.repeat(15),
          }),
        });
        assert.equal(genTimeoutRes.status, 504);
        const genTimeoutJson = (await genTimeoutRes.json()) as { stage?: string };
        assert.equal(genTimeoutJson.stage, 'endpoint_deadline');
        assert.equal(geminiAbortObserved, true);

        // C) Unit verification: insufficient remaining deadline before Gemini fails fast with 504
        let geminiCalledWhenBudgetExhausted = 0;
        await assert.rejects(
          () =>
            runOnPageSeoOptimization(
              {
                entityType: 'page',
                targetUrl: 'https://example.com/budget-low',
                currentTitle: 'Low Budget',
                currentSeoTitle: 'Low Budget',
                currentDescription: 'Detailed body '.repeat(15),
              },
              {
                correlationId: 'opt_low_budget',
                deadlineAt: Date.now() + 3000,
                client: makeMockClient(async () => {
                  geminiCalledWhenBudgetExhausted++;
                  return { text: makeValidSeoPayload() };
                }),
              }
            ),
          (err: unknown) => err instanceof GeminiClassifiedError && err.status === 504
        );
        assert.equal(geminiCalledWhenBudgetExhausted, 0);
      } finally {
        globalThis.fetch = realFetch;
        if (prevApiKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = prevApiKey;
        await closeHttpServer(server);
      }
    });
  });

  it('prevents duplicate concurrent optimization requests (429) and preserves saved drafts on failure', async () => {
    await withProductionModels(async () => {
      const realFetch = globalThis.fetch;
      const fbCfg = getFirebaseConfig();
      const { token: testToken } = createTestAuthFixture(fbCfg.projectId, 'uid_lock_tester');
      const prevApiKey = process.env.GEMINI_API_KEY;
      process.env.GEMINI_API_KEY = 'test-sentinel-key-not-logged';

      const releaseHandlers: Array<() => void> = [];
      const flushReleases = () => {
        while (releaseHandlers.length > 0) {
          releaseHandlers.shift()?.();
        }
      };
      let onGeminiStart: (() => void) | null = null;
      let holdRequests = true;
      let failUpstream504 = false;

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlStr =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (urlStr.startsWith('https://www.googleapis.com/robot/v1/metadata/x509/')) {
          return new Response(JSON.stringify(testCertRegistry), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=3600' },
          });
        }
        if (urlStr.includes('generativelanguage.googleapis.com')) {
          onGeminiStart?.();
          if (holdRequests) {
            await new Promise<void>((resolve, reject) => {
              const release = () => {
                init?.signal?.removeEventListener('abort', onAbort);
                resolve();
              };
              const onAbort = () => {
                const idx = releaseHandlers.indexOf(release);
                if (idx >= 0) releaseHandlers.splice(idx, 1);
                reject(new DOMException('Aborted', 'AbortError'));
              };
              if (init?.signal?.aborted) {
                reject(new DOMException('Aborted', 'AbortError'));
                return;
              }
              init?.signal?.addEventListener('abort', onAbort, { once: true });
              releaseHandlers.push(release);
            });
          }
          if (failUpstream504) {
            return new Response(
              JSON.stringify({ error: { status: 'DEADLINE_EXCEEDED', message: 'timeout' } }),
              {
                status: 504,
                headers: { 'Content-Type': 'application/json' },
              }
            );
          }
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: { parts: [{ text: makeValidSeoPayload() }], role: 'model' },
                  finishReason: 'STOP',
                },
              ],
              usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 150 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (isLocalLoopbackUrl(urlStr)) {
          return realFetch(input, init);
        }
        throw new Error(`Unexpected external fetch blocked in test: ${urlStr}`);
      }) as typeof fetch;

      const app = createApp();
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

      try {
        const addr = server.address();
        assert.ok(addr && typeof addr === 'object');
        const base = `http://127.0.0.1:${addr.port}`;

        let startedTimer: ReturnType<typeof setTimeout> | undefined;
        let markStarted!: () => void;
        const startedGate = new Promise<void>((resolve, reject) => {
          markStarted = () => {
            if (startedTimer) clearTimeout(startedTimer);
            resolve();
          };
          startedTimer = setTimeout(() => {
            reject(new Error('Timed out after 3000ms waiting for Gemini request to start'));
          }, 3000);
        });
        onGeminiStart = markStarted;

        const body = JSON.stringify({
          entityType: 'page',
          targetUrl: 'https://example.com/locked-page',
          currentTitle: 'Locked Page',
          currentSeoTitle: 'Locked Page Meta',
          currentDescription: 'Detailed description '.repeat(12),
        });

        const req1 = realFetch(`${base}/api/ai/optimize`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${testToken}` },
          body,
        });
        await Promise.race([
          startedGate,
          req1.then(async (earlyRes) => {
            if (startedTimer) clearTimeout(startedTimer);
            const detail = await earlyRes.text();
            throw new Error(
              `Request returned HTTP ${earlyRes.status} before reaching Gemini: ${detail}`
            );
          }),
        ]);

        const dupRes = await realFetch(`${base}/api/ai/optimize`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${testToken}` },
          body,
        });
        assert.equal(dupRes.status, 429);
        const dupJson = (await dupRes.json()) as { code?: string };
        assert.equal(dupJson.code, 'OPTIMIZE_IN_PROGRESS');

        holdRequests = false;
        flushReleases();
        const res1 = await req1;
        assert.equal(res1.status, 200);

        // Verify client timeout & failure preserves saved drafts
        const existingDrafts = [
          {
            id: 'opt_existing_1',
            status: 'approved',
            optimizedDraft: { title: 'Saved Title', seoTitle: 'Saved SEO Title' },
          },
        ];
        const snapshotBefore = JSON.stringify(existingDrafts);
        let saveCalls = 0;
        const attemptGenerateAndSave = async (targetUrl: string, timeoutMs: number) => {
          const result = await performAuthorizedFetch<{
            optimizedDraft: { title: string; seoTitle: string };
          }>(`${base}/api/ai/optimize`, {
            method: 'POST',
            timeoutMs,
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${testToken}`,
            },
            body: JSON.stringify({
              entityType: 'page',
              targetUrl,
              currentTitle: 'Existing Page',
              currentSeoTitle: 'Existing Meta',
              currentDescription: 'Detailed description '.repeat(12),
            }),
          });
          saveCalls++;
          existingDrafts.push({
            id: `opt_new_${saveCalls}`,
            status: 'pending_review',
            optimizedDraft: result.optimizedDraft,
          });
        };

        // 1) Server returns 504 -> performAuthorizedFetch rejects, draft store untouched
        failUpstream504 = true;
        await assert.rejects(
          () => attemptGenerateAndSave('https://example.com/locked-page', 55_000),
          (err: unknown) => err instanceof ApiRequestError && err.status === 504
        );
        assert.equal(saveCalls, 0);
        assert.equal(JSON.stringify(existingDrafts), snapshotBefore);

        // 2) Client timeoutMs aborts slow server cleanly with 504 ApiRequestError
        failUpstream504 = false;
        holdRequests = true;
        await assert.rejects(
          () => attemptGenerateAndSave('https://example.com/client-timeout-page', 80),
          (err: unknown) =>
            err instanceof ApiRequestError &&
            err.status === 504 &&
            err.message.includes('Your saved data was not modified')
        );
        holdRequests = false;
        flushReleases();
        assert.equal(saveCalls, 0);

        // 3) Check OptimizationCenterView uses 55_000 timeout and generatingRef lock & only calls onCreateOptimization after success
        const viewSource = fs.readFileSync(
          path.resolve('./src/views/OptimizationCenterView.tsx'),
          'utf8'
        );
        assert.ok(viewSource.includes('timeoutMs: 55_000'));
        assert.ok(viewSource.includes('generatingRef.current || generating'));
        assert.equal(JSON.stringify(existingDrafts), snapshotBefore);
      } finally {
        holdRequests = false;
        flushReleases();
        globalThis.fetch = realFetch;
        if (prevApiKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = prevApiKey;
        await closeHttpServer(server);
      }
    });
  });

  it('preserves the four existing Gemini workflows (/keywords, /keyword-map, /keyword-competitor, /recommendations)', async () => {
    await withProductionModels(async () => {
      const realFetch = globalThis.fetch;
      const fbCfg = getFirebaseConfig();
      const { token: testToken } = createTestAuthFixture(fbCfg.projectId, 'uid_compat_tester');
      const prevApiKey = process.env.GEMINI_API_KEY;
      process.env.GEMINI_API_KEY = 'test-sentinel-key-not-logged';

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlStr =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (urlStr.startsWith('https://www.googleapis.com/robot/v1/metadata/x509/')) {
          return new Response(JSON.stringify(testCertRegistry), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=3600' },
          });
        }
        if (urlStr.startsWith('https://firestore.googleapis.com/')) {
          return new Response(JSON.stringify({ name: 'projects/test/documents/mock/1' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (urlStr.includes('generativelanguage.googleapis.com')) {
          const reqBody = typeof init?.body === 'string' ? init.body : '';
          let payload: Record<string, unknown>;
          if (reqBody.includes('keyword discovery')) {
            payload = {
              relatedKeywords: [
                {
                  keyword: 'espresso beans',
                  intent: 'Commercial',
                  competitionEstimate: 'Medium (AI Est.)',
                  opportunityTier: 'AI High Opportunity',
                  rationale: 'Core commercial term',
                },
              ],
              longTailKeywords: [
                {
                  keyword: 'best organic espresso beans',
                  intent: 'Commercial',
                  funnelStage: 'BOFU',
                  competitionEstimate: 'Low (AI Est.)',
                  opportunityTier: 'AI High Opportunity',
                },
              ],
              questionKeywords: [
                {
                  keyword: 'what espresso beans taste less bitter',
                  intent: 'Informational',
                  rationale: 'Buyer question',
                },
              ],
              commercialKeywords: [
                {
                  keyword: 'buy organic espresso beans online',
                  intent: 'Transactional',
                  competitionEstimate: 'Medium (AI Est.)',
                  rationale: 'Direct purchase intent',
                },
              ],
              synonyms: ['espresso coffee beans'],
              clusters: [
                {
                  clusterName: 'Espresso Roast',
                  pillarTopic: 'Organic Espresso',
                  recommendedPrimaryKeyword: 'organic espresso beans',
                  suggestedAssetType: 'product',
                  cannibalizationRisk: 'Low',
                  keywords: ['organic espresso beans'],
                },
              ],
              opportunities: [
                {
                  keyword: 'best organic espresso beans',
                  bucket: 'commercial_buying',
                  intent: 'Commercial',
                  whyItWins: 'High purchase intent',
                  recommendedAssetType: 'product',
                },
              ],
              contentIdeas: [
                {
                  title: 'Best Organic Espresso Beans Guide',
                  format: 'Guide',
                  targetKeyword: 'organic espresso beans',
                  angle: 'Comparison',
                },
              ],
              suggestedTitles: ['Best Organic Espresso Beans'],
            };
          } else if (reqBody.includes('Analyze this inventory')) {
            payload = {
              mappings: [
                {
                  url: 'https://example.com/product/beans',
                  pageType: 'product',
                  primaryKeyword: 'organic espresso beans',
                  longTailKeywords: ['fresh organic espresso beans'],
                  searchIntent: 'Transactional',
                  competitionEstimate: 'Medium',
                  opportunityNote: 'Strong commercial fit',
                },
              ],
              cannibalizationAlerts: [],
            };
          } else {
            payload = {
              recommendations: [
                {
                  category: 'on_page',
                  priority: 'High',
                  affectedPage: '/product/beans',
                  whatIsWrong: 'Meta title is too short',
                  whyItMatters: 'Lower CTR in search results',
                  howToFix: 'Include primary keyword and benefit',
                  expectedBenefit: 'Higher CTR',
                  sourceBasis: 'Site Crawl Audit',
                },
              ],
            };
          }
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: { parts: [{ text: JSON.stringify(payload) }], role: 'model' },
                  finishReason: 'STOP',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (isLocalLoopbackUrl(urlStr)) {
          return realFetch(input, init);
        }
        throw new Error(`Unexpected external fetch blocked in test: ${urlStr}`);
      }) as typeof fetch;

      const app = createApp();
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

      try {
        const addr = server.address();
        assert.ok(addr && typeof addr === 'object');
        const base = `http://127.0.0.1:${addr.port}`;

        // 1. Keyword Discovery
        const kwRes = await realFetch(`${base}/api/ai/keywords`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${testToken}` },
          body: JSON.stringify({ seedKeyword: 'espresso beans', country: 'US', language: 'en' }),
        });
        assert.equal(kwRes.status, 200);
        const kwJson = (await kwRes.json()) as {
          keywordItems?: unknown[];
          clusters?: unknown[];
          opportunities?: unknown[];
        };
        assert.ok(Array.isArray(kwJson.keywordItems) && kwJson.keywordItems.length > 0);
        assert.ok(Array.isArray(kwJson.clusters) && kwJson.clusters.length > 0);
        assert.ok(Array.isArray(kwJson.opportunities) && kwJson.opportunities.length > 0);

        // 2. Keyword Mapping & Clustering
        const mapRes = await realFetch(`${base}/api/ai/keyword-map`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${testToken}` },
          body: JSON.stringify({
            websiteDomain: 'example.com',
            pages: [{ url: 'https://example.com/product/beans', title: 'Espresso', pageType: 'product' }],
          }),
        });
        assert.equal(mapRes.status, 200);
        const mapJson = (await mapRes.json()) as {
          mappings?: unknown[];
          cannibalizationAlerts?: unknown[];
        };
        assert.ok(Array.isArray(mapJson.mappings) && mapJson.mappings.length === 1);
        assert.ok(Array.isArray(mapJson.cannibalizationAlerts));

        // 3. Competitor URL Analysis (auth + SSRF/validation intact)
        const compUnauth = await realFetch(`${base}/api/ai/keyword-competitor`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ urls: ['https://example.com'] }),
        });
        assert.equal(compUnauth.status, 401);

        const compPrivate = await realFetch(`${base}/api/ai/keyword-competitor`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${testToken}` },
          body: JSON.stringify({ urls: ['http://127.0.0.1/internal'] }),
        });
        assert.equal(compPrivate.status, 400);

        // 4. AI SEO Recommendations
        const recRes = await realFetch(`${base}/api/ai/recommendations`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${testToken}` },
          body: JSON.stringify({
            websiteId: 'site_1',
            domain: 'example.com',
            contextSummary: 'Audit score 78',
          }),
        });
        assert.equal(recRes.status, 200);
        const recJson = (await recRes.json()) as { createdCount?: number; createdIds?: string[] };
        assert.equal(recJson.createdCount, 1);
        assert.equal(recJson.createdIds?.length, 1);
      } finally {
        globalThis.fetch = realFetch;
        if (prevApiKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = prevApiKey;
        await closeHttpServer(server);
      }
    });
  });

  it('emits structured correlation telemetry without logging secrets or prompts', () => {
    const geminiLogs = capturedLogs
      .map((entry) => entry.line)
      .filter((line) => line.includes('[Gemini]'));
    assert.ok(geminiLogs.length >= 6);
    for (const line of capturedLogs.map((c) => c.line)) {
      assert.ok(!line.includes('SECRET_PROMPT_SENTINEL'), 'Prompt text must never appear in logs');
      assert.ok(!line.includes('test-sentinel-key-not-logged'), 'API keys must never appear in logs');
      assert.ok(!line.includes('AIza'), 'API keys must never appear in logs');
    }
    const successLog = geminiLogs.find((l) => l.includes('"httpStatus":200'));
    assert.ok(
      successLog &&
        successLog.includes('"correlationId"') &&
        successLog.includes('"promptChars"') &&
        successLog.includes('"outputChars"') &&
        successLog.includes('"durationMs"')
    );
    const deadlineLog = capturedLogs
      .map((entry) => entry.line)
      .find((line) => line.includes('[OptimizeRoute]') && line.includes('endpoint_deadline'));
    assert.ok(deadlineLog && deadlineLog.includes('"correlationId"'));
  });
});
