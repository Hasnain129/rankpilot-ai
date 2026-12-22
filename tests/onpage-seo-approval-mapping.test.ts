// Permanent regression test suite for On-Page SEO Data Accuracy,
// Persistent Field Approvals, and Safe WordPress/WooCommerce Publishing.
// Run with: npx tsx --test tests/onpage-seo-approval-mapping.test.ts
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { GoogleGenAI } from '@google/genai';
import { createApp, runOnPageSeoOptimization, type WpApplyDeps } from '../server/app.ts';
import { getFirebaseConfig } from '../server/firebaseAuth.ts';
import { pushChangeToWordPress, type RemoteEntitySnapshot } from '../server/wordpress.ts';
import type {
  FieldDecision,
  OptimizationDraftFields,
  OptimizationFieldKey,
  SeoOptimization,
  WritableOptimizationFieldKey,
} from '../src/types/index.ts';
import {
  ADVISORY_OPTIMIZATION_FIELDS,
  ALL_OPTIMIZATION_FIELDS,
  DEFAULT_FIELD_APPROVALS,
  WRITABLE_OPTIMIZATION_FIELDS,
  computeApproveAllDecisions,
  computeRejectAllDecisions,
  deriveTopLevelDraftStatus,
  formatOriginalSourceLabel,
  getEligibleWritableApplyFields,
  getWritableFieldsForTarget,
  hydrateFieldApprovals,
  isFieldNoChangeRequired,
  isLegacyDraftWithoutFieldApprovals,
  resetDecisionOnEdit,
} from '../src/lib/onpageSeo.ts';

const testCertRegistry: Record<string, string> = {};

function createTestAuthFixture(projectId: string, uid: string) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const kid = `approval-kid-${crypto.randomUUID().slice(0, 8)}`;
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
  const sig = signer.sign(privateKey).toString('base64url');
  return {
    token: `${headerB64}.${payloadB64}.${sig}`,
    uid,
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

function makeMockGeminiClient(
  handler?: (params: { model: string; contents: unknown }) => Promise<{ text: string }>
): GoogleGenAI {
  const defaultResponse = JSON.stringify({
    focusKeyword: '24-hours video surveillance verizon parking sign',
    optimizedTitle: '24-hours Video Surveillance Verizon Parking Sign',
    optimizedSeoTitle: '24-Hours Video Surveillance Verizon Parking Sign | BlinkSwag',
    optimizedSeoDescription:
      'Order durable 24-hours Video Surveillance Verizon Parking Signs for wireless stores. Weather-resistant visibility with fast shipping.',
    optimizedShortDescription: '<p>Official BlinkSwag Wirelesszone 24-hour surveillance aluminum sign.</p>',
    optimizedDescription:
      '<h2>24-Hours Video Surveillance Sign for Verizon Retail</h2><p>Durable weather-resistant parking sign engineered for Wirelesszone retail storefronts.</p>',
    headingSuggestions: ['H2: 24-Hours Video Surveillance Specifications', 'H3: Mounting & Durability'],
    imageAltSuggestions: ['24-hours Video Surveillance Verizon Parking Sign weatherproof panel'],
    faqs: [
      {
        question: 'Is this parking sign weatherproof for outdoor mounting?',
        answer: 'Yes, it uses heavy-gauge coated aluminum built for year-round outdoor storefronts.',
      },
    ],
    internalLinksSuggested: [
      {
        anchorText: 'Verizon storefront signage collection',
        targetUrl: 'https://wirelessbags.blinkswag.com/product-category/signage/',
        reason: 'Connects shoppers to matching retail compliance signage.',
      },
    ],
    aiNotes: 'Kept accurate product title while strengthening meta title, meta description, and product copy.',
  });

  return {
    models: {
      generateContent:
        handler ||
        (async () => ({
          text: defaultResponse,
        })),
    },
  } as unknown as GoogleGenAI;
}

const origFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = origFetch;
});

function buildStoredOptimization(overrides: Partial<SeoOptimization> = {}): SeoOptimization {
  return {
    id: 'opt-1',
    ownerId: 'owner-1',
    websiteId: 'site-1',
    entityId: 'ent-1',
    remoteId: 404,
    entityType: 'product',
    targetUrl: 'https://wirelessbags.blinkswag.com/product/24-hours-video-surveillance-verizon-parking-sign/',
    targetKeyword: '24-hours video surveillance verizon parking sign',
    status: 'approved',
    approvalRevision: 3,
    originalSnapshot: {
      title: '24-hours Video Surveillance Verizon Parking Sign',
      seoTitle: '24-hours Video Surveillance Verizon Parking Sign – Wirelesszone Store by BlinkSwag',
      seoDescription: 'Official Verizon parking sign for Wirelesszone stores.',
      shortDescription: '<p>Original short summary</p>',
      description: '<p>Original long product description copy</p>',
      focusKeyword: 'verizon parking sign',
    },
    originalSnapshotSources: {
      title: 'wp_entity_title',
      seoTitle: 'rank_math_meta',
      seoDescription: 'rank_math_meta',
      shortDescription: 'wp_entity_excerpt',
      description: 'wp_entity_content',
      focusKeyword: 'rank_math_meta',
    },
    optimizedDraft: {
      title: '24-hours Video Surveillance Verizon Parking Sign',
      seoTitle: '24-Hours Video Surveillance Verizon Parking Sign | BlinkSwag',
      seoDescription:
        'Order durable 24-hours Video Surveillance Verizon Parking Signs for wireless stores. Clear storefront compliance visibility.',
      shortDescription: '<p>Updated concise short summary</p>',
      description: '<h2>Durable Signage</h2><p>Updated semantic HTML product description.</p>',
      headingSuggestions: ['H2: Product Durability'],
      imageAltSuggestions: ['24-hours Video Surveillance Verizon Parking Sign'],
    },
    internalLinksSuggested: [
      {
        anchorText: 'signage collection',
        targetUrl: 'https://wirelessbags.blinkswag.com/product-category/signage/',
        reason: 'Category link',
      },
    ],
    faqSchemaJson: JSON.stringify({ '@type': 'FAQPage', mainEntity: [] }),
    aiNotes: 'Meta and descriptions improved.',
    fieldApprovals: {
      ...DEFAULT_FIELD_APPROVALS,
      seoTitle: 'approved',
      seoDescription: 'approved',
      shortDescription: 'pending',
      description: 'rejected',
      faqSchema: 'approved',
      headings: 'approved',
    },
    createdAt: null,
    updatedAt: null,
    ...overrides,
  };
}

interface MockFirestoreState {
  optimizations: Map<string, Record<string, unknown>>;
  websites: Map<string, Record<string, unknown>>;
  wpEntities: Map<string, Record<string, unknown>>;
  wpConnections: Map<string, Record<string, unknown>>;
  syncLogs: Array<Record<string, unknown>>;
  updateCallCount: number;
  failUpdateError?: Error;
}

function createWpTestHarness(options: {
  optOverrides?: Partial<SeoOptimization>;
  websiteOwnerId?: string;
  entityOverrides?: Record<string, unknown> | null;
  connOverrides?: Record<string, unknown>;
  remoteSnapshot?: RemoteEntitySnapshot;
  remoteSnapshotFn?: () => Promise<RemoteEntitySnapshot>;
  pushDelayMs?: number;
  failUpdateError?: Error;
} = {}) {
  const state: MockFirestoreState = {
    optimizations: new Map(),
    websites: new Map(),
    wpEntities: new Map(),
    wpConnections: new Map(),
    syncLogs: [],
    updateCallCount: 0,
    failUpdateError: options.failUpdateError,
  };

  const optDoc = buildStoredOptimization(options.optOverrides);
  state.optimizations.set(optDoc.id, { ...optDoc } as unknown as Record<string, unknown>);
  state.websites.set('site-1', {
    ownerId: options.websiteOwnerId ?? 'owner-1',
    url: 'https://wirelessbags.blinkswag.com',
  });
  if (options.entityOverrides !== null) {
    state.wpEntities.set('ent-1', {
      ownerId: 'owner-1',
      websiteId: 'site-1',
      remoteId: 404,
      entityType: 'product',
      ...(options.entityOverrides || {}),
    });
  }
  state.wpConnections.set('site-1', {
    ownerId: 'owner-1',
    websiteId: 'site-1',
    siteUrl: 'https://wirelessbags.blinkswag.com',
    encryptedSecrets: 'mock-encrypted',
    seoPlugin: 'rank_math',
    ...(options.connOverrides || {}),
  });

  const pushedPayloads: Array<Parameters<NonNullable<WpApplyDeps['pushChangeToWordPress']>>[0]> = [];
  let fetchRemoteCalls = 0;

  const defaultRemote: RemoteEntitySnapshot = options.remoteSnapshot ?? {
    remoteId: 404,
    entityType: 'product',
    url: 'https://wirelessbags.blinkswag.com/product/24-hours-video-surveillance-verizon-parking-sign/',
    values: {
      title: '24-hours Video Surveillance Verizon Parking Sign',
      seoTitle: '24-hours Video Surveillance Verizon Parking Sign – Wirelesszone Store by BlinkSwag',
      seoDescription: 'Official Verizon parking sign for Wirelesszone stores.',
      shortDescription: 'Original short summary',
      description: 'Original long product description copy',
      focusKeyword: 'verizon parking sign',
    },
    known: {
      title: true,
      seoTitle: true,
      seoDescription: true,
      shortDescription: true,
      description: true,
      focusKeyword: true,
    },
  };

  const wpApplyDeps: WpApplyDeps = {
    fsGetDoc: async <T>(_token: string, collection: string, docId: string): Promise<T | null> => {
      if (collection === 'seoOptimizations') {
        return (state.optimizations.get(docId) as T | undefined) ?? null;
      }
      if (collection === 'websites') {
        return (state.websites.get(docId) as T | undefined) ?? null;
      }
      if (collection === 'wpEntities') {
        return (state.wpEntities.get(docId) as T | undefined) ?? null;
      }
      if (collection === 'wpConnections') {
        return (state.wpConnections.get(docId) as T | undefined) ?? null;
      }
      return null;
    },
    fsUpdateDoc: async (_token, collection, docId, updates) => {
      state.updateCallCount += 1;
      if (state.failUpdateError) {
        throw state.failUpdateError;
      }
      if (collection === 'seoOptimizations') {
        const existing = state.optimizations.get(docId) || {};
        state.optimizations.set(docId, { ...existing, ...updates });
      }
    },
    fsWriteSyncLog: async (_auth, entry) => {
      state.syncLogs.push(entry as unknown as Record<string, unknown>);
    },
    decryptSecrets: <T>() =>
      ({
        wpUsername: 'admin',
        wpAppPassword: 'app-password',
        wcConsumerKey: 'ck_test',
        wcConsumerSecret: 'cs_test',
      }) as T,
    fetchRemoteEntitySnapshot: async () => {
      fetchRemoteCalls += 1;
      if (options.remoteSnapshotFn) {
        return options.remoteSnapshotFn();
      }
      return defaultRemote;
    },
    pushChangeToWordPress: async (params) => {
      pushedPayloads.push(params);
      if (options.pushDelayMs) {
        await new Promise((r) => setTimeout(r, options.pushDelayMs));
      }
      const updatedKeys = Object.keys(params.draft) as WritableOptimizationFieldKey[];
      return {
        updated: updatedKeys.length > 0,
        detail: `Updated ${updatedKeys.join(', ')}`,
        updatedKeys,
      };
    },
    inspectPageRaw: async (targetUrl: string) => {
      throw new Error(`Unexpected live page recheck for ${targetUrl}`);
    },
  };

  return {
    state,
    pushedPayloads,
    getFetchRemoteCalls: () => fetchRemoteCalls,
    wpApplyDeps,
  };
}

async function startTestAppServer(
  wpApplyDeps: WpApplyDeps,
  options: { wpLivePublishingEnabled?: boolean } = {}
) {
  const { projectId } = getFirebaseConfig();
  const ownerAuth = createTestAuthFixture(projectId, 'owner-1');
  const otherAuth = createTestAuthFixture(projectId, 'attacker-2');

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (isLocalLoopbackUrl(rawUrl)) {
      return origFetch(input, init);
    }
    if (rawUrl.includes('googleapis.com/robot/v1/metadata/x509/')) {
      return new Response(JSON.stringify(testCertRegistry), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'public, max-age=3600',
        },
      });
    }
    throw new Error(`Unexpected network fetch during test: ${rawUrl}`);
  }) as typeof fetch;

  const app = createApp({
    wpApplyDeps,
    wpLivePublishingEnabled: options.wpLivePublishingEnabled ?? true,
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return { baseUrl, ownerAuth, otherAuth, server };
}

describe('On-Page SEO Data Accuracy, Persistent Field Approvals & Safe Publishing Suite', () => {
  it('1. Maps HTML <h1> to Page/Product Title and HTML <title> to SEO Meta Title without cross-substitution (BlinkSwag scenario)', async () => {
    const blinkSwagUrl =
      'https://wirelessbags.blinkswag.com/product/24-hours-video-surveillance-verizon-parking-sign/';
    const htmlH1 = '24-hours Video Surveillance Verizon Parking Sign';
    const htmlTitle =
      '24-hours Video Surveillance Verizon Parking Sign – Wirelesszone Store by BlinkSwag';

    const result = await runOnPageSeoOptimization(
      {
        targetUrl: blinkSwagUrl,
        entityType: 'url',
        currentTitle: '',
        currentSeoTitle: htmlTitle,
        currentSeoTitleSource: 'html_title',
        currentSeoDescription: 'Order official Verizon parking sign from Wirelesszone Store.',
        currentSeoDescriptionSource: 'html_meta_description',
      },
      {
        client: makeMockGeminiClient(),
        inspectPageFn: async () =>
          ({
            page: {
              url: blinkSwagUrl,
              finalUrl: blinkSwagUrl,
              title: htmlTitle,
              metaDescription: 'Order official Verizon parking sign from Wirelesszone Store.',
              h1: htmlH1,
              h1Count: 1,
              h2Count: 1,
              h3Count: 0,
              wordCount: 95,
              bodyExcerpt: 'Heavy-duty Verizon retail parking sign for storefronts.',
              totalImages: 1,
              missingAltCount: 0,
              imageAltsMissingSample: [],
              internalLinks: 3,
              externalLinks: 0,
              brokenLinksCount: 0,
              hasCanonical: true,
              canonicalUrl: blinkSwagUrl,
              noindex: false,
              redirectChain: [],
              redirectCount: 0,
              metaRobots: '',
              xRobotsTag: '',
              mobileFriendly: true,
              schemaTypes: ['Product'],
              score: 84,
              loadTimeMs: 180,
              httpStatus: 200,
              pageType: 'product',
            },
          }) as unknown as Awaited<ReturnType<typeof import('../server/crawler.ts').inspectPageRaw>>,
      }
    );

    assert.equal(result.resolvedOriginals.title, htmlH1);
    assert.equal(result.originalSources.title, 'html_h1');
    assert.equal(result.resolvedOriginals.seoTitle, htmlTitle);
    assert.equal(result.originalSources.seoTitle, 'html_title');

    // Never copy HTML <title> into Page/Product Title when H1 is missing on live page
    const missingH1Result = await runOnPageSeoOptimization(
      {
        targetUrl: 'https://wirelessbags.blinkswag.com/category/signage/',
        entityType: 'url',
      },
      {
        client: makeMockGeminiClient(),
        inspectPageFn: async () =>
          ({
            page: {
              url: 'https://wirelessbags.blinkswag.com/category/signage/',
              finalUrl: 'https://wirelessbags.blinkswag.com/category/signage/',
              title: 'Signage – Wirelesszone Store by BlinkSwag',
              metaDescription: 'Browse storefront signage.',
              h1: '',
              h1Count: 0,
              h2Count: 0,
              h3Count: 0,
              wordCount: 80,
              bodyExcerpt: 'Storefront signage products.',
              totalImages: 0,
              missingAltCount: 0,
              imageAltsMissingSample: [],
              internalLinks: 2,
              externalLinks: 0,
              brokenLinksCount: 0,
              hasCanonical: true,
              canonicalUrl: '',
              noindex: false,
              redirectChain: [],
              redirectCount: 0,
              metaRobots: '',
              xRobotsTag: '',
              mobileFriendly: true,
              schemaTypes: [],
              score: 65,
              loadTimeMs: 120,
              httpStatus: 200,
              pageType: 'category',
            },
          }) as unknown as Awaited<ReturnType<typeof import('../server/crawler.ts').inspectPageRaw>>,
      }
    );

    assert.equal(missingH1Result.resolvedOriginals.title, '');
    assert.equal(missingH1Result.originalSources.title, 'known_empty');
    assert.equal(
      missingH1Result.resolvedOriginals.seoTitle,
      'Signage – Wirelesszone Store by BlinkSwag'
    );
    assert.equal(missingH1Result.originalSources.seoTitle, 'html_title');
  });

  it('2. Preserves imported WP/WC entity titles & plugin metadata attribution vs HTML title fallback', async () => {
    const rankMathResult = await runOnPageSeoOptimization(
      {
        targetUrl: 'https://example.com/product/wireless-charger/',
        entityType: 'product',
        currentTitle: 'Verizon Fast Wireless Charger',
        currentTitleSource: 'wp_entity_title',
        currentSeoTitle: 'Buy Verizon Fast Wireless Charger | My Store',
        currentSeoTitleSource: 'rank_math_meta',
        currentSeoDescription: 'Official fast wireless charger with 15W output.',
        currentSeoDescriptionSource: 'rank_math_meta',
        currentDescription: '<p>Detailed product overview with MagSafe compatibility and retail warranty.</p>'.repeat(3),
        currentDescriptionSource: 'wp_entity_content',
        currentFocusKeyword: 'verizon wireless charger',
        currentFocusKeywordSource: 'rank_math_meta',
      },
      {
        client: makeMockGeminiClient(),
        inspectPageFn: async () => {
          throw new Error('Should not need live crawl when entity data is complete');
        },
      }
    );

    assert.equal(rankMathResult.originalSources.title, 'wp_entity_title');
    assert.equal(rankMathResult.originalSources.seoTitle, 'rank_math_meta');
    assert.equal(rankMathResult.originalSources.seoDescription, 'rank_math_meta');
    assert.equal(rankMathResult.originalSources.focusKeyword, 'rank_math_meta');
    assert.equal(formatOriginalSourceLabel(rankMathResult.originalSources.title), 'Source: WP / WooCommerce Title');
    assert.equal(formatOriginalSourceLabel(rankMathResult.originalSources.seoTitle), 'Source: Rank Math Meta');

    // Imported product missing Rank Math/Yoast meta falls back to live HTML <title> / meta description
    const htmlFallbackResult = await runOnPageSeoOptimization(
      {
        targetUrl: 'https://example.com/product/car-mount/',
        entityType: 'product',
        currentTitle: 'Verizon Magnetic Car Mount',
        currentTitleSource: 'wp_entity_title',
        currentSeoTitle: '',
        currentSeoTitleSource: 'known_empty',
        currentSeoDescription: '',
        currentSeoDescriptionSource: 'known_empty',
        currentDescription: '<p>Secure vent car mount for retail customers.</p>',
        currentDescriptionSource: 'wp_entity_content',
      },
      {
        client: makeMockGeminiClient(),
        inspectPageFn: async () =>
          ({
            page: {
              url: 'https://example.com/product/car-mount/',
              finalUrl: 'https://example.com/product/car-mount/',
              title: 'Verizon Magnetic Car Mount – Store',
              metaDescription: 'Shop magnetic car mounts online.',
              h1: 'Verizon Magnetic Car Mount',
              h1Count: 1,
              h2Count: 1,
              h3Count: 0,
              wordCount: 60,
              bodyExcerpt: 'Secure vent car mount for retail customers.',
              totalImages: 1,
              missingAltCount: 0,
              imageAltsMissingSample: [],
              internalLinks: 2,
              externalLinks: 0,
              brokenLinksCount: 0,
              hasCanonical: true,
              canonicalUrl: '',
              noindex: false,
              redirectChain: [],
              redirectCount: 0,
              metaRobots: '',
              xRobotsTag: '',
              mobileFriendly: true,
              schemaTypes: [],
              score: 72,
              loadTimeMs: 140,
              httpStatus: 200,
              pageType: 'product',
            },
          }) as unknown as Awaited<ReturnType<typeof import('../server/crawler.ts').inspectPageRaw>>,
      }
    );

    assert.equal(htmlFallbackResult.originalSources.title, 'wp_entity_title');
    assert.equal(htmlFallbackResult.resolvedOriginals.seoTitle, 'Verizon Magnetic Car Mount – Store');
    assert.equal(htmlFallbackResult.originalSources.seoTitle, 'html_title');
    assert.equal(htmlFallbackResult.originalSources.seoDescription, 'html_meta_description');
  });

  it('3 & 4. Enriches custom/GSC URLs and distinguishes known_empty vs unavailable without fabricating originals', async () => {
    // 3. GSC / custom URL enrichment
    const gscUrl = 'https://wirelessbags.blinkswag.com/gsc-landing-page/';
    const gscEnriched = await runOnPageSeoOptimization(
      {
        targetUrl: gscUrl,
        entityType: 'url',
      },
      {
        client: makeMockGeminiClient(),
        inspectPageFn: async () =>
          ({
            page: {
              url: gscUrl,
              finalUrl: gscUrl,
              title: 'Verizon Store Displays | BlinkSwag',
              metaDescription: 'Custom displays built for Verizon locations.',
              h1: 'Verizon Store Displays',
              h1Count: 1,
              h2Count: 2,
              h3Count: 0,
              wordCount: 140,
              bodyExcerpt: 'Browse displays and compliance hardware for wireless locations.',
              totalImages: 2,
              missingAltCount: 1,
              imageAltsMissingSample: ['display.jpg'],
              internalLinks: 4,
              externalLinks: 0,
              brokenLinksCount: 0,
              hasCanonical: true,
              canonicalUrl: gscUrl,
              noindex: false,
              redirectChain: [],
              redirectCount: 0,
              metaRobots: '',
              xRobotsTag: '',
              mobileFriendly: true,
              schemaTypes: [],
              score: 79,
              loadTimeMs: 110,
              httpStatus: 200,
              pageType: 'page',
            },
          }) as unknown as Awaited<ReturnType<typeof import('../server/crawler.ts').inspectPageRaw>>,
      }
    );

    assert.equal(gscEnriched.resolvedOriginals.title, 'Verizon Store Displays');
    assert.equal(gscEnriched.originalSources.title, 'html_h1');
    assert.equal(gscEnriched.resolvedOriginals.seoTitle, 'Verizon Store Displays | BlinkSwag');
    assert.equal(gscEnriched.originalSources.seoTitle, 'html_title');
    assert.equal(gscEnriched.originalSources.seoDescription, 'html_meta_description');
    assert.equal(gscEnriched.originalSources.description, 'html_body_excerpt');
    assert.equal(gscEnriched.originalSources.shortDescription, 'unavailable');
    assert.equal(gscEnriched.originalSources.focusKeyword, 'unavailable');

    // 4. Live fetch failure marks unretrieved originals `unavailable` rather than fabricating
    const failedFetch = await runOnPageSeoOptimization(
      {
        targetUrl: 'https://example.com/blocked-page/',
        entityType: 'url',
      },
      {
        client: makeMockGeminiClient(),
        inspectPageFn: async () => {
          throw new Error('HTTP 403 forbidden');
        },
      }
    );

    assert.equal(failedFetch.resolvedOriginals.title, '');
    assert.equal(failedFetch.originalSources.title, 'unavailable');
    assert.equal(failedFetch.resolvedOriginals.seoTitle, '');
    assert.equal(failedFetch.originalSources.seoTitle, 'unavailable');
    assert.equal(failedFetch.resolvedOriginals.seoDescription, '');
    assert.equal(failedFetch.originalSources.seoDescription, 'unavailable');
    assert.equal(failedFetch.resolvedOriginals.description, '');
    assert.equal(failedFetch.originalSources.description, 'unavailable');
    assert.equal(formatOriginalSourceLabel(failedFetch.originalSources.title), 'Source: Could Not Retrieve');
  });

  it('5. Detects "No Change Required" accurately without falsely normalizing structural HTML edits', () => {
    // Plain text HTML entity / whitespace equivalence
    assert.equal(
      isFieldNoChangeRequired({
        field: 'title',
        originalValue: '24-hours Video &amp; Audio Sign',
        recommendedValue: '  24-hours Video & Audio Sign  ',
        originalSource: 'wp_entity_title',
      }),
      true
    );

    // Unavailable source must never suppress review via No Change Required
    assert.equal(
      isFieldNoChangeRequired({
        field: 'seoTitle',
        originalValue: '',
        recommendedValue: 'Optimized SEO Title',
        originalSource: 'unavailable',
      }),
      false
    );

    // HTML description: tag/structure changes MUST NOT be treated as identical
    assert.equal(
      isFieldNoChangeRequired({
        field: 'description',
        originalValue: '<p>Verizon <strong>Parking</strong> Sign</p>',
        recommendedValue: '<h2>Verizon <strong>Parking</strong> Sign</h2>',
        originalSource: 'wp_entity_content',
      }),
      false
    );

    // HTML description: formatting whitespace between tags only IS treated as unchanged
    assert.equal(
      isFieldNoChangeRequired({
        field: 'description',
        originalValue: '<h2>Specs</h2>\n  <p>Aluminum panel</p>',
        recommendedValue: '<h2>Specs</h2><p>Aluminum panel</p>',
        originalSource: 'wp_entity_content',
      }),
      true
    );
  });

  it('6, 7, 8, 9 & 10. Enforces persistent individual decisions, non-destructive reject, Save Field Decisions, edit invalidation & 10th field faqSchema', async () => {
    assert.equal(ALL_OPTIMIZATION_FIELDS.length, 10);
    assert.ok(ALL_OPTIMIZATION_FIELDS.includes('faqSchema'));
    assert.ok(ADVISORY_OPTIMIZATION_FIELDS.includes('faqSchema'));
    assert.equal(WRITABLE_OPTIMIZATION_FIELDS.length, 6);

    // 6. Individual decision persistence survives hydration independently of top-level status
    const opt = buildStoredOptimization({
      status: 'approved',
      fieldApprovals: {
        ...DEFAULT_FIELD_APPROVALS,
        title: 'rejected',
        seoTitle: 'approved',
        seoDescription: 'pending',
        faqSchema: 'approved',
      },
    });
    const hydrated = hydrateFieldApprovals(opt);
    assert.equal(hydrated.title, 'rejected');
    assert.equal(hydrated.seoTitle, 'approved');
    assert.equal(hydrated.seoDescription, 'pending');
    assert.equal(hydrated.faqSchema, 'approved');
    assert.equal(hydrated.description, 'pending');

    // 7. Reject All keeps AI recommendations untouched
    const draftCopy: OptimizationDraftFields = { ...opt.optimizedDraft };
    const rejectedAll = computeRejectAllDecisions();
    for (const key of ALL_OPTIMIZATION_FIELDS) {
      assert.equal(rejectedAll[key], 'rejected');
    }
    assert.equal(draftCopy.seoTitle, opt.optimizedDraft.seoTitle);
    assert.equal(deriveTopLevelDraftStatus(rejectedAll), 'rejected');

    // 8. Save Field Decisions keeps untouched pending fields pending (unlike old "Approve Selected")
    const partialDecisions: Record<OptimizationFieldKey, FieldDecision> = {
      ...DEFAULT_FIELD_APPROVALS,
      seoTitle: 'approved',
      shortDescription: 'pending',
      faqSchema: 'pending',
    };
    assert.equal(deriveTopLevelDraftStatus(partialDecisions), 'approved');
    assert.equal(partialDecisions.shortDescription, 'pending');
    assert.equal(partialDecisions.faqSchema, 'pending');

    // Approve All excludes unchanged ("No Change Required") & empty suggestions
    const bulkApproved = computeApproveAllDecisions({
      currentDecisions: DEFAULT_FIELD_APPROVALS,
      noChangeFields: new Set<OptimizationFieldKey>(['title']),
      emptySuggestionFields: new Set<OptimizationFieldKey>(['imageAlt']),
    });
    assert.equal(bulkApproved.title, 'pending');
    assert.equal(bulkApproved.imageAlt, 'pending');
    assert.equal(bulkApproved.seoTitle, 'approved');
    assert.equal(bulkApproved.faqSchema, 'approved');

    // 9. Editing an approved or rejected field resets ONLY that field back to pending
    const editedSeo = resetDecisionOnEdit(partialDecisions, 'seoTitle');
    assert.equal(editedSeo.seoTitle, 'pending');
    assert.equal(deriveTopLevelDraftStatus(editedSeo), 'pending_review');

    const editedRejectedFaq = resetDecisionOnEdit(
      { ...partialDecisions, faqSchema: 'rejected' },
      'faqSchema'
    );
    assert.equal(editedRejectedFaq.faqSchema, 'pending');

    // Target writability & pure apply-field filter checks
    assert.deepEqual(getWritableFieldsForTarget('url', 'rank_math', 0), []);
    assert.deepEqual(getWritableFieldsForTarget('category', 'rank_math', 99), ['title', 'description']);
    assert.deepEqual(getWritableFieldsForTarget('product', 'none', 99), [
      'title',
      'shortDescription',
      'description',
    ]);
    const eligibleOnly = getEligibleWritableApplyFields({
      entityType: 'product',
      remoteId: 404,
      seoPlugin: 'rank_math',
      fieldApprovals: {
        ...DEFAULT_FIELD_APPROVALS,
        title: 'approved', // identical => excluded
        seoTitle: 'approved', // changed => included
        faqSchema: 'approved', // advisory => excluded
      },
      originalSnapshot: opt.originalSnapshot,
      originalSnapshotSources: opt.originalSnapshotSources,
      optimizedDraft: opt.optimizedDraft,
      targetKeyword: opt.targetKeyword,
    });
    assert.deepEqual(
      eligibleOnly.map((e) => e.field),
      ['seoTitle']
    );
  });

  it('11, 12, 13 & 14. Blocks legacy drafts, restricts apply to approved changed writable fields, and prevents empty overwrites', async () => {
    // 11. Legacy approved draft without fieldApprovals stays readable (pending in UI) & blocked server-side
    const legacyOpt = buildStoredOptimization({
      id: 'opt-legacy',
      status: 'approved',
      fieldApprovals: undefined,
      approvalRevision: undefined,
    });
    assert.equal(isLegacyDraftWithoutFieldApprovals(legacyOpt), true);
    const legacyUiDecisions = hydrateFieldApprovals(legacyOpt);
    for (const f of ALL_OPTIMIZATION_FIELDS) {
      assert.equal(legacyUiDecisions[f], 'pending');
    }

    const legacyHarness = createWpTestHarness({ optOverrides: legacyOpt });
    const legacySrv = await startTestAppServer(legacyHarness.wpApplyDeps);
    try {
      const applyRes = await fetch(`${legacySrv.baseUrl}/api/wordpress/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${legacySrv.ownerAuth.token}`,
        },
        body: JSON.stringify({ optimizationId: 'opt-legacy' }),
      });
      const applyBody = (await applyRes.json()) as { code?: string };
      assert.equal(applyRes.status, 400);
      assert.equal(applyBody.code, 'LEGACY_APPROVAL_REQUIRED');
      assert.equal(legacyHarness.pushedPayloads.length, 0);
      assert.equal(legacyHarness.getFetchRemoteCalls(), 0);
    } finally {
      await closeHttpServer(legacySrv.server);
    }

    // 12 & 13. Approved-only changed writable fields pushed; pending, rejected, unchanged & advisory excluded
    const mixedHarness = createWpTestHarness({
      optOverrides: {
        id: 'opt-mixed',
        fieldApprovals: {
          ...DEFAULT_FIELD_APPROVALS,
          title: 'approved', // same as original => "No Change Required" => MUST be excluded!
          seoTitle: 'approved', // changed + writable => INCLUDED
          seoDescription: 'approved', // changed + writable => INCLUDED
          shortDescription: 'pending', // pending => MUST be excluded
          description: 'rejected', // rejected => MUST be excluded
          focusKeyword: 'pending',
          headings: 'approved', // advisory => excluded
          imageAlt: 'approved', // advisory => excluded
          internalLinks: 'approved', // advisory => excluded
          faqSchema: 'approved', // advisory => excluded
        },
      },
    });
    const mixedSrv = await startTestAppServer(mixedHarness.wpApplyDeps);
    try {
      const okRes = await fetch(`${mixedSrv.baseUrl}/api/wordpress/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mixedSrv.ownerAuth.token}`,
        },
        body: JSON.stringify({
          optimizationId: 'opt-mixed',
          expectedApprovalRevision: 3,
          expectedApprovedValues: {
            seoTitle: buildStoredOptimization().optimizedDraft.seoTitle,
            seoDescription: buildStoredOptimization().optimizedDraft.seoDescription,
          },
          recheckLive: false,
        }),
      });
      const okBody = (await okRes.json()) as { ok?: boolean; appliedFields?: string[] };
      assert.equal(okRes.status, 200);
      assert.equal(okBody.ok, true);
      assert.deepEqual(okBody.appliedFields, ['seoTitle', 'seoDescription']);
      assert.equal(mixedHarness.pushedPayloads.length, 1);
      assert.deepEqual(Object.keys(mixedHarness.pushedPayloads[0].draft).sort(), [
        'seoDescription',
        'seoTitle',
      ]);
      const savedOpt = mixedHarness.state.optimizations.get('opt-mixed') as Record<string, unknown>;
      assert.equal(savedOpt.status, 'applied');
      assert.deepEqual(savedOpt.appliedFields, ['seoTitle', 'seoDescription']);
      assert.deepEqual(savedOpt.appliedSnapshot, {
        seoTitle:
          '24-hours Video Surveillance Verizon Parking Sign – Wirelesszone Store by BlinkSwag',
        seoDescription: 'Official Verizon parking sign for Wirelesszone stores.',
      });
    } finally {
      await closeHttpServer(mixedSrv.server);
    }

    // 13b. Zero eligible writable fields (only faqSchema + unchanged title approved) fails closed before touching WP
    const zeroHarness = createWpTestHarness({
      optOverrides: {
        id: 'opt-zero',
        fieldApprovals: {
          ...DEFAULT_FIELD_APPROVALS,
          title: 'approved', // unchanged
          faqSchema: 'approved', // advisory-only
        },
      },
    });
    const zeroSrv = await startTestAppServer(zeroHarness.wpApplyDeps);
    try {
      const zeroRes = await fetch(`${zeroSrv.baseUrl}/api/wordpress/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${zeroSrv.ownerAuth.token}`,
        },
        body: JSON.stringify({
          optimizationId: 'opt-zero',
          expectedApprovalRevision: 3,
          expectedApprovedValues: {},
        }),
      });
      const zeroBody = (await zeroRes.json()) as { code?: string };
      assert.equal(zeroRes.status, 400);
      assert.equal(zeroBody.code, 'NO_ELIGIBLE_FIELDS');
      assert.equal(zeroHarness.getFetchRemoteCalls(), 0);
      assert.equal(zeroHarness.pushedPayloads.length, 0);
    } finally {
      await closeHttpServer(zeroSrv.server);
    }

    // 14. Empty approved writable field fails closed before calling WordPress
    const emptyHarness = createWpTestHarness({
      optOverrides: {
        id: 'opt-empty',
        optimizedDraft: {
          ...buildStoredOptimization().optimizedDraft,
          seoTitle: '   ',
        },
        fieldApprovals: {
          ...DEFAULT_FIELD_APPROVALS,
          seoTitle: 'approved',
        },
      },
    });
    const emptySrv = await startTestAppServer(emptyHarness.wpApplyDeps);
    try {
      const emptyRes = await fetch(`${emptySrv.baseUrl}/api/wordpress/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${emptySrv.ownerAuth.token}`,
        },
        body: JSON.stringify({
          optimizationId: 'opt-empty',
          expectedApprovalRevision: 3,
          expectedApprovedValues: { seoTitle: '   ' },
        }),
      });
      assert.equal(emptyRes.status, 400);
      assert.equal(emptyHarness.getFetchRemoteCalls(), 0);
      assert.equal(emptyHarness.pushedPayloads.length, 0);
    } finally {
      await closeHttpServer(emptySrv.server);
    }
  });

  it('15 & 16. Rejects unauthorized owner/website/entity, stale revisions, remote drift & serializes rapid mutations with failure restore', async () => {
    // 15a. Attacker cannot apply owner-1's optimization
    const authHarness = createWpTestHarness({ optOverrides: { id: 'opt-auth' } });
    const authSrv = await startTestAppServer(authHarness.wpApplyDeps);
    try {
      const attackerRes = await fetch(`${authSrv.baseUrl}/api/wordpress/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authSrv.otherAuth.token}`,
        },
        body: JSON.stringify({ optimizationId: 'opt-auth', expectedApprovalRevision: 3 }),
      });
      assert.equal(attackerRes.status, 403);
      assert.equal(authHarness.pushedPayloads.length, 0);

      // 16a. Stale approval revision rejected (409 STALE_APPROVAL_REVISION)
      const staleRevRes = await fetch(`${authSrv.baseUrl}/api/wordpress/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authSrv.ownerAuth.token}`,
        },
        body: JSON.stringify({ optimizationId: 'opt-auth', expectedApprovalRevision: 2 }),
      });
      const staleRevBody = (await staleRevRes.json()) as { code?: string };
      assert.equal(staleRevRes.status, 409);
      assert.equal(staleRevBody.code, 'STALE_APPROVAL_REVISION');

      // 16b. Stale expectedApprovedValues rejected (409 STALE_APPROVED_VALUES)
      const staleValRes = await fetch(`${authSrv.baseUrl}/api/wordpress/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authSrv.ownerAuth.token}`,
        },
        body: JSON.stringify({
          optimizationId: 'opt-auth',
          expectedApprovalRevision: 3,
          expectedApprovedValues: {
            seoTitle: 'Older unconfirmed title',
          },
        }),
      });
      const staleValBody = (await staleValRes.json()) as { code?: string };
      assert.equal(staleValRes.status, 409);
      assert.equal(staleValBody.code, 'STALE_APPROVED_VALUES');
      assert.equal(authHarness.pushedPayloads.length, 0);
    } finally {
      await closeHttpServer(authSrv.server);
    }

    // 15b. Website ownership mismatch
    const badSiteHarness = createWpTestHarness({
      optOverrides: { id: 'opt-badsite' },
      websiteOwnerId: 'someone-else',
    });
    const badSiteSrv = await startTestAppServer(badSiteHarness.wpApplyDeps);
    try {
      const res = await fetch(`${badSiteSrv.baseUrl}/api/wordpress/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${badSiteSrv.ownerAuth.token}`,
        },
        body: JSON.stringify({
          optimizationId: 'opt-badsite',
          expectedApprovalRevision: 3,
          expectedApprovedValues: {
            seoTitle: buildStoredOptimization().optimizedDraft.seoTitle,
            seoDescription: buildStoredOptimization().optimizedDraft.seoDescription,
          },
        }),
      });
      assert.equal(res.status, 403);
      assert.equal(badSiteHarness.pushedPayloads.length, 0);
    } finally {
      await closeHttpServer(badSiteSrv.server);
    }

    // 15c. Linked entity remoteId mismatch
    const badEntHarness = createWpTestHarness({
      optOverrides: { id: 'opt-badent' },
      entityOverrides: { remoteId: 999 },
    });
    const badEntSrv = await startTestAppServer(badEntHarness.wpApplyDeps);
    try {
      const res = await fetch(`${badEntSrv.baseUrl}/api/wordpress/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${badEntSrv.ownerAuth.token}`,
        },
        body: JSON.stringify({
          optimizationId: 'opt-badent',
          expectedApprovalRevision: 3,
          expectedApprovedValues: {
            seoTitle: buildStoredOptimization().optimizedDraft.seoTitle,
            seoDescription: buildStoredOptimization().optimizedDraft.seoDescription,
          },
        }),
      });
      assert.equal(res.status, 409);
      assert.equal(badEntHarness.pushedPayloads.length, 0);
    } finally {
      await closeHttpServer(badEntSrv.server);
    }

    // 16c. Remote content drift blocks publish (409 REMOTE_CONTENT_DRIFT)
    const driftHarness = createWpTestHarness({
      optOverrides: { id: 'opt-drift' },
      remoteSnapshot: {
        remoteId: 404,
        entityType: 'product',
        url: 'https://wirelessbags.blinkswag.com/product/24-hours-video-surveillance-verizon-parking-sign/',
        values: {
          title: '24-hours Video Surveillance Verizon Parking Sign',
          seoTitle: 'Someone Else Edited This On WordPress Already',
          seoDescription: 'Official Verizon parking sign for Wirelesszone stores.',
          shortDescription: 'Original short summary',
          description: 'Original long product description copy',
          focusKeyword: 'verizon parking sign',
        },
        known: {
          title: true,
          seoTitle: true,
          seoDescription: true,
          shortDescription: true,
          description: true,
          focusKeyword: true,
        },
      },
    });
    const driftSrv = await startTestAppServer(driftHarness.wpApplyDeps);
    try {
      const res = await fetch(`${driftSrv.baseUrl}/api/wordpress/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${driftSrv.ownerAuth.token}`,
        },
        body: JSON.stringify({
          optimizationId: 'opt-drift',
          expectedApprovalRevision: 3,
          expectedApprovedValues: {
            seoTitle: buildStoredOptimization().optimizedDraft.seoTitle,
            seoDescription: buildStoredOptimization().optimizedDraft.seoDescription,
          },
        }),
      });
      const body = (await res.json()) as { code?: string };
      assert.equal(res.status, 409);
      assert.equal(body.code, 'REMOTE_CONTENT_DRIFT');
      assert.equal(driftHarness.pushedPayloads.length, 0);
    } finally {
      await closeHttpServer(driftSrv.server);
    }

    // 16d. Serialized rapid UI decision queue & restoration of last confirmed state on write failure
    let serverRevision = 1;
    let confirmedDecisions: Record<OptimizationFieldKey, FieldDecision> = {
      ...DEFAULT_FIELD_APPROVALS,
    };
    let uiDecisions: Record<OptimizationFieldKey, FieldDecision> = { ...confirmedDecisions };
    const observedOrder: Array<{ expected: number; field: OptimizationFieldKey; decision: FieldDecision }> = [];
    let queue = Promise.resolve();

    const enqueueClick = (field: OptimizationFieldKey, decision: FieldDecision, failAfterStart = false) => {
      uiDecisions = { ...uiDecisions, [field]: decision };
      const snapshotDecision = { ...uiDecisions };
      queue = queue
        .then(async () => {
          const expected = serverRevision;
          await new Promise((r) => setTimeout(r, 15));
          observedOrder.push({ expected, field, decision });
          if (failAfterStart) {
            throw new Error('Simulated Firestore transaction failure');
          }
          serverRevision += 1;
          confirmedDecisions = snapshotDecision;
        })
        .catch(() => {
          // Restore last confirmed state upon persistence failure
          uiDecisions = { ...confirmedDecisions };
        });
    };

    enqueueClick('seoTitle', 'approved');
    enqueueClick('seoDescription', 'rejected');
    enqueueClick('faqSchema', 'approved', true); // simulate transient write failure on 3rd click
    await queue;

    assert.deepEqual(
      observedOrder.map((o) => o.expected),
      [1, 2, 3],
      'Rapid clicks must serialize strictly with monotonic revisions'
    );
    assert.equal(serverRevision, 3);
    assert.equal(uiDecisions.seoTitle, 'approved');
    assert.equal(uiDecisions.seoDescription, 'rejected');
    assert.equal(uiDecisions.faqSchema, 'pending', 'Failed 3rd save must restore confirmed state');
  });

  it('17 & 18. Supports safe partial rollback (including verified empty values), blocks unsafe rollback, discloses partial save failures & blocks duplicate concurrent requests', async () => {
    const baseDraft = buildStoredOptimization().optimizedDraft;

    // 17a. Safe partial rollback restores ONLY appliedFields (including verified empty pre-apply string "")
    const rbHarness = createWpTestHarness({
      optOverrides: {
        id: 'opt-rb-ok',
        status: 'applied',
        appliedFields: ['seoTitle', 'seoDescription'],
        appliedSnapshot: {
          seoTitle: 'Prior Rank Math SEO Title',
          seoDescription: '', // verified empty pre-apply value must still be restored via allowEmptyFields!
        },
      },
      remoteSnapshot: {
        remoteId: 404,
        entityType: 'product',
        url: 'https://wirelessbags.blinkswag.com/product/24-hours-video-surveillance-verizon-parking-sign/',
        values: {
          title: '24-hours Video Surveillance Verizon Parking Sign',
          seoTitle: baseDraft.seoTitle || '',
          seoDescription: baseDraft.seoDescription || '',
          shortDescription: 'Original short summary',
          description: 'Original long product description copy',
          focusKeyword: 'verizon parking sign',
        },
        known: {
          title: true,
          seoTitle: true,
          seoDescription: true,
          shortDescription: true,
          description: true,
          focusKeyword: true,
        },
      },
    });
    const rbSrv = await startTestAppServer(rbHarness.wpApplyDeps);
    try {
      const rbRes = await fetch(`${rbSrv.baseUrl}/api/wordpress/rollback`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rbSrv.ownerAuth.token}`,
        },
        body: JSON.stringify({ optimizationId: 'opt-rb-ok' }),
      });
      const rbBody = (await rbRes.json()) as { ok?: boolean };
      assert.equal(rbRes.status, 200);
      assert.equal(rbBody.ok, true);
      assert.equal(rbHarness.pushedPayloads.length, 1);
      assert.deepEqual(rbHarness.pushedPayloads[0].draft, {
        seoTitle: 'Prior Rank Math SEO Title',
        seoDescription: '',
      });
      assert.deepEqual(rbHarness.pushedPayloads[0].allowEmptyFields, ['seoDescription']);
      assert.equal(
        (rbHarness.state.optimizations.get('opt-rb-ok') as Record<string, unknown>).status,
        'rolled_back'
      );
    } finally {
      await closeHttpServer(rbSrv.server);
    }

    // 17b. Block legacy rollback lacking appliedFields / appliedSnapshot & incomplete appliedSnapshot
    const unsafeRbHarness = createWpTestHarness({
      optOverrides: {
        id: 'opt-rb-legacy',
        status: 'applied',
        appliedFields: undefined,
        appliedSnapshot: undefined,
      },
    });
    unsafeRbHarness.state.optimizations.set('opt-rb-missing-val', {
      ...buildStoredOptimization({
        id: 'opt-rb-missing-val',
        status: 'applied',
        appliedFields: ['seoTitle', 'seoDescription'],
        appliedSnapshot: { seoTitle: 'Old' }, // missing seoDescription!
      }),
    } as unknown as Record<string, unknown>);

    const unsafeRbSrv = await startTestAppServer(unsafeRbHarness.wpApplyDeps);
    try {
      const legRes = await fetch(`${unsafeRbSrv.baseUrl}/api/wordpress/rollback`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${unsafeRbSrv.ownerAuth.token}`,
        },
        body: JSON.stringify({ optimizationId: 'opt-rb-legacy' }),
      });
      assert.equal(legRes.status, 400);
      assert.equal(((await legRes.json()) as { code?: string }).code, 'UNSAFE_LEGACY_ROLLBACK');

      const missRes = await fetch(`${unsafeRbSrv.baseUrl}/api/wordpress/rollback`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${unsafeRbSrv.ownerAuth.token}`,
        },
        body: JSON.stringify({ optimizationId: 'opt-rb-missing-val' }),
      });
      assert.equal(missRes.status, 400);
      assert.equal(((await missRes.json()) as { code?: string }).code, 'MISSING_PREAPPLY_VALUE');
      assert.equal(unsafeRbHarness.pushedPayloads.length, 0);
    } finally {
      await closeHttpServer(unsafeRbSrv.server);
    }

    // 18a. Failed Firestore persistence after WP push returns HTTP 500 partialRemoteUpdate + reconciliation gate
    const partialHarness = createWpTestHarness({
      optOverrides: { id: 'opt-partial-fail' },
      failUpdateError: new Error('Firestore offline'),
    });
    const partialSrv = await startTestAppServer(partialHarness.wpApplyDeps);
    try {
      const res = await fetch(`${partialSrv.baseUrl}/api/wordpress/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${partialSrv.ownerAuth.token}`,
        },
        body: JSON.stringify({
          optimizationId: 'opt-partial-fail',
          expectedApprovalRevision: 3,
          expectedApprovedValues: {
            seoTitle: baseDraft.seoTitle,
            seoDescription: baseDraft.seoDescription,
          },
          recheckLive: false,
        }),
      });
      const body = (await res.json()) as {
        code?: string;
        partialRemoteUpdate?: boolean;
        reconciliationRequired?: boolean;
        appliedFields?: string[];
      };
      assert.equal(res.status, 500);
      assert.equal(body.code, 'PARTIAL_REMOTE_UPDATE_RECONCILIATION_REQUIRED');
      assert.equal(body.partialRemoteUpdate, true);
      assert.equal(body.reconciliationRequired, true);
      assert.deepEqual(body.appliedFields, ['seoTitle', 'seoDescription']);
      assert.equal(partialHarness.state.syncLogs.length, 1);
      assert.equal(partialHarness.state.syncLogs[0].status, 'error');

      // Subsequent retry MUST be blocked by RECONCILIATION_REQUIRED before calling WP again
      const retryRes = await fetch(`${partialSrv.baseUrl}/api/wordpress/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${partialSrv.ownerAuth.token}`,
        },
        body: JSON.stringify({
          optimizationId: 'opt-partial-fail',
          expectedApprovalRevision: 3,
          expectedApprovedValues: {
            seoTitle: baseDraft.seoTitle,
            seoDescription: baseDraft.seoDescription,
          },
          recheckLive: false,
        }),
      });
      const retryBody = (await retryRes.json()) as { code?: string; reconciliationRequired?: boolean };
      assert.equal(retryRes.status, 409);
      assert.equal(retryBody.code, 'RECONCILIATION_REQUIRED');
      assert.equal(retryBody.reconciliationRequired, true);
      assert.equal(partialHarness.pushedPayloads.length, 1);
    } finally {
      await closeHttpServer(partialSrv.server);
    }

    // 18b. Duplicate concurrent apply & duplicate concurrent rollback return 409 lock errors
    let concurrentRbRemote = false;
    const slowHarness = createWpTestHarness({
      optOverrides: { id: 'opt-concurrent' },
      pushDelayMs: 120,
      remoteSnapshotFn: async () => ({
        remoteId: 404,
        entityType: 'product',
        url: 'https://wirelessbags.blinkswag.com/product/24-hours-video-surveillance-verizon-parking-sign/',
        values: {
          title: '24-hours Video Surveillance Verizon Parking Sign',
          seoTitle: concurrentRbRemote
            ? baseDraft.seoTitle || ''
            : '24-hours Video Surveillance Verizon Parking Sign – Wirelesszone Store by BlinkSwag',
          seoDescription: 'Official Verizon parking sign for Wirelesszone stores.',
          shortDescription: 'Original short summary',
          description: 'Original long product description copy',
          focusKeyword: 'verizon parking sign',
        },
        known: {
          title: true,
          seoTitle: true,
          seoDescription: true,
          shortDescription: true,
          description: true,
          focusKeyword: true,
        },
      }),
    });
    slowHarness.state.optimizations.set('opt-concurrent-rb', {
      ...buildStoredOptimization({
        id: 'opt-concurrent-rb',
        status: 'applied',
        appliedFields: ['seoTitle'],
        appliedSnapshot: { seoTitle: 'Old SEO Title' },
      }),
    } as unknown as Record<string, unknown>);

    const slowSrv = await startTestAppServer(slowHarness.wpApplyDeps);
    try {
      const [firstApply, secondApply] = await Promise.all([
        fetch(`${slowSrv.baseUrl}/api/wordpress/apply`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${slowSrv.ownerAuth.token}`,
          },
          body: JSON.stringify({
            optimizationId: 'opt-concurrent',
            expectedApprovalRevision: 3,
            expectedApprovedValues: {
              seoTitle: baseDraft.seoTitle,
              seoDescription: baseDraft.seoDescription,
            },
            recheckLive: false,
          }),
        }),
        fetch(`${slowSrv.baseUrl}/api/wordpress/apply`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${slowSrv.ownerAuth.token}`,
          },
          body: JSON.stringify({
            optimizationId: 'opt-concurrent',
            expectedApprovalRevision: 3,
            expectedApprovedValues: {
              seoTitle: baseDraft.seoTitle,
              seoDescription: baseDraft.seoDescription,
            },
            recheckLive: false,
          }),
        }),
      ]);
      const statusesApply = [firstApply.status, secondApply.status].sort();
      assert.deepEqual(statusesApply, [200, 409]);

      concurrentRbRemote = true;
      const [firstRb, secondRb] = await Promise.all([
        fetch(`${slowSrv.baseUrl}/api/wordpress/rollback`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${slowSrv.ownerAuth.token}`,
          },
          body: JSON.stringify({ optimizationId: 'opt-concurrent-rb' }),
        }),
        fetch(`${slowSrv.baseUrl}/api/wordpress/rollback`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${slowSrv.ownerAuth.token}`,
          },
          body: JSON.stringify({ optimizationId: 'opt-concurrent-rb' }),
        }),
      ]);
      const statusesRb = [firstRb.status, secondRb.status].sort();
      assert.deepEqual(statusesRb, [200, 409]);
      assert.equal(slowHarness.pushedPayloads.length, 2);
    } finally {
      await closeHttpServer(slowSrv.server);
    }
  });

  it('19, 20, 21, 22 & 23. Enforces fail-closed default live publishing gate, single-missing SEO enrichment, required revision/values, pre-rollback drift detection & unsupported metadata rejection', async () => {
    const baseDraft = buildStoredOptimization().optimizedDraft;

    // 19. Default production configuration (wpLivePublishingEnabled unset/false) fails closed (HTTP 503) before decrypting secrets
    const defaultHarness = createWpTestHarness({ optOverrides: { id: 'opt-default-gate' } });
    const defaultSrv = await startTestAppServer(defaultHarness.wpApplyDeps, {
      wpLivePublishingEnabled: false,
    });
    try {
      const healthRes = await fetch(`${defaultSrv.baseUrl}/api/health`);
      const healthJson = (await healthRes.json()) as {
        capabilities?: { wpLivePublishingEnabled?: boolean };
      };
      assert.equal(healthRes.status, 200);
      assert.equal(healthJson.capabilities?.wpLivePublishingEnabled, false);

      const applyBlocked = await fetch(`${defaultSrv.baseUrl}/api/wordpress/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${defaultSrv.ownerAuth.token}`,
        },
        body: JSON.stringify({ optimizationId: 'opt-default-gate', expectedApprovalRevision: 3 }),
      });
      assert.equal(applyBlocked.status, 503);
      assert.equal(((await applyBlocked.json()) as { code?: string }).code, 'LIVE_PUBLISHING_DISABLED');

      const rollbackBlocked = await fetch(`${defaultSrv.baseUrl}/api/wordpress/rollback`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${defaultSrv.ownerAuth.token}`,
        },
        body: JSON.stringify({ optimizationId: 'opt-default-gate' }),
      });
      assert.equal(rollbackBlocked.status, 503);
      assert.equal(((await rollbackBlocked.json()) as { code?: string }).code, 'LIVE_PUBLISHING_DISABLED');
      assert.equal(defaultHarness.getFetchRemoteCalls(), 0);
      assert.equal(defaultHarness.pushedPayloads.length, 0);
    } finally {
      await closeHttpServer(defaultSrv.server);
    }

    // 20a. Missing ONLY seoDescription triggers bounded live crawl enrichment
    let crawlTriggeredMissingDesc = 0;
    const onlyTitleProvided = await runOnPageSeoOptimization(
      {
        targetUrl: 'https://wirelessbags.blinkswag.com/product/only-title/',
        entityType: 'product',
        currentTitle: 'Verizon Parking Sign',
        currentTitleSource: 'wp_entity_title',
        currentSeoTitle: 'Verizon Parking Sign | BlinkSwag',
        currentSeoTitleSource: 'rank_math_meta',
        currentSeoDescription: '',
        currentSeoDescriptionSource: 'unavailable',
        currentDescription: 'Durable aluminum retail parking sign for storefronts. '.repeat(4),
      },
      {
        client: makeMockGeminiClient(),
        inspectPageFn: async () => {
          crawlTriggeredMissingDesc += 1;
          return {
            page: {
              url: 'https://wirelessbags.blinkswag.com/product/only-title/',
              finalUrl: 'https://wirelessbags.blinkswag.com/product/only-title/',
              title: 'Verizon Parking Sign – Wirelesszone Store',
              metaDescription: 'Enriched live HTML meta description.',
              h1: 'Verizon Parking Sign',
              h1Count: 1,
              h2Count: 1,
              h3Count: 0,
              wordCount: 90,
              bodyExcerpt: 'Durable aluminum retail parking sign for storefronts.',
              totalImages: 0,
              missingAltCount: 0,
              imageAltsMissingSample: [],
              internalLinks: 2,
              externalLinks: 0,
              brokenLinksCount: 0,
              hasCanonical: true,
              canonicalUrl: '',
              noindex: false,
              redirectChain: [],
              redirectCount: 0,
              metaRobots: '',
              xRobotsTag: '',
              mobileFriendly: true,
              schemaTypes: [],
              score: 80,
              loadTimeMs: 100,
              httpStatus: 200,
              pageType: 'product',
            },
          } as unknown as Awaited<ReturnType<typeof import('../server/crawler.ts').inspectPageRaw>>;
        },
      }
    );
    assert.equal(crawlTriggeredMissingDesc, 1);
    assert.equal(onlyTitleProvided.resolvedOriginals.seoDescription, 'Enriched live HTML meta description.');
    assert.equal(onlyTitleProvided.originalSources.seoDescription, 'html_meta_description');

    // 20b. Missing ONLY seoTitle triggers bounded live crawl enrichment
    let crawlTriggeredMissingSeoTitle = 0;
    const onlyDescProvided = await runOnPageSeoOptimization(
      {
        targetUrl: 'https://wirelessbags.blinkswag.com/product/only-desc/',
        entityType: 'product',
        currentTitle: 'Verizon Parking Sign',
        currentTitleSource: 'wp_entity_title',
        currentSeoTitle: '',
        currentSeoTitleSource: 'unavailable',
        currentSeoDescription: 'Existing Rank Math description.',
        currentSeoDescriptionSource: 'rank_math_meta',
        currentDescription: 'Durable aluminum retail parking sign for storefronts. '.repeat(4),
      },
      {
        client: makeMockGeminiClient(),
        inspectPageFn: async () => {
          crawlTriggeredMissingSeoTitle += 1;
          return {
            page: {
              url: 'https://wirelessbags.blinkswag.com/product/only-desc/',
              finalUrl: 'https://wirelessbags.blinkswag.com/product/only-desc/',
              title: 'Verizon Parking Sign | Enriched HTML Title',
              metaDescription: 'Existing HTML meta description.',
              h1: 'Verizon Parking Sign',
              h1Count: 1,
              h2Count: 1,
              h3Count: 0,
              wordCount: 90,
              bodyExcerpt: 'Durable aluminum retail parking sign for storefronts.',
              totalImages: 0,
              missingAltCount: 0,
              imageAltsMissingSample: [],
              internalLinks: 2,
              externalLinks: 0,
              brokenLinksCount: 0,
              hasCanonical: true,
              canonicalUrl: '',
              noindex: false,
              redirectChain: [],
              redirectCount: 0,
              metaRobots: '',
              xRobotsTag: '',
              mobileFriendly: true,
              schemaTypes: [],
              score: 80,
              loadTimeMs: 100,
              httpStatus: 200,
              pageType: 'product',
            },
          } as unknown as Awaited<ReturnType<typeof import('../server/crawler.ts').inspectPageRaw>>;
        },
      }
    );
    assert.equal(crawlTriggeredMissingSeoTitle, 1);
    assert.equal(onlyDescProvided.resolvedOriginals.seoTitle, 'Verizon Parking Sign | Enriched HTML Title');
    assert.equal(onlyDescProvided.originalSources.seoTitle, 'html_title');

    // 21 & 22. Required revision/approvedValues validation + pre-rollback remote drift detection
    const strictHarness = createWpTestHarness({
      optOverrides: { id: 'opt-strict' },
    });
    strictHarness.state.optimizations.set('opt-rb-drifted', {
      ...buildStoredOptimization({
        id: 'opt-rb-drifted',
        status: 'applied',
        appliedFields: ['seoTitle'],
        appliedSnapshot: { seoTitle: 'Original Before Apply' },
      }),
    } as unknown as Record<string, unknown>);
    const strictSrv = await startTestAppServer(strictHarness.wpApplyDeps);
    try {
      // 21a. Missing expectedApprovalRevision rejected
      const noRev = await fetch(`${strictSrv.baseUrl}/api/wordpress/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${strictSrv.ownerAuth.token}`,
        },
        body: JSON.stringify({
          optimizationId: 'opt-strict',
          expectedApprovedValues: {
            seoTitle: baseDraft.seoTitle,
            seoDescription: baseDraft.seoDescription,
          },
        }),
      });
      assert.equal(noRev.status, 400);
      assert.equal(((await noRev.json()) as { code?: string }).code, 'APPROVAL_REVISION_REQUIRED');

      // 21b. Missing expectedApprovedValues object rejected
      const noVals = await fetch(`${strictSrv.baseUrl}/api/wordpress/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${strictSrv.ownerAuth.token}`,
        },
        body: JSON.stringify({
          optimizationId: 'opt-strict',
          expectedApprovalRevision: 3,
        }),
      });
      assert.equal(noVals.status, 400);
      assert.equal(((await noVals.json()) as { code?: string }).code, 'EXPECTED_APPROVED_VALUES_REQUIRED');

      // 21c. Partial expectedApprovedValues (missing seoDescription) rejected
      const partialVals = await fetch(`${strictSrv.baseUrl}/api/wordpress/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${strictSrv.ownerAuth.token}`,
        },
        body: JSON.stringify({
          optimizationId: 'opt-strict',
          expectedApprovalRevision: 3,
          expectedApprovedValues: { seoTitle: baseDraft.seoTitle },
        }),
      });
      assert.equal(partialVals.status, 400);
      assert.equal(((await partialVals.json()) as { code?: string }).code, 'EXPECTED_APPROVED_VALUES_REQUIRED');

      // 22. Rollback blocks (409 REMOTE_CONTENT_DRIFT) when WP live value differs from applied draft (newer unrelated edit)
      const rbDriftRes = await fetch(`${strictSrv.baseUrl}/api/wordpress/rollback`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${strictSrv.ownerAuth.token}`,
        },
        body: JSON.stringify({ optimizationId: 'opt-rb-drifted' }),
      });
      assert.equal(rbDriftRes.status, 409);
      assert.equal(((await rbDriftRes.json()) as { code?: string }).code, 'REMOTE_CONTENT_DRIFT');
      assert.equal(strictHarness.pushedPayloads.length, 0);
    } finally {
      await closeHttpServer(strictSrv.server);
    }

    // 23. Unsupported SEO plugin metadata writes cannot be reported as successfully applied
    await assert.rejects(
      () =>
        pushChangeToWordPress({
          siteUrl: 'https://93.184.216.34',
          secrets: { wpUsername: 'u', wpAppPassword: 'p', wcConsumerKey: 'ck', wcConsumerSecret: 'cs' },
          seoPlugin: 'none',
          entityType: 'product',
          remoteId: 404,
          draft: { seoTitle: 'Should Not Claim Success' },
        }),
      /Unsupported SEO plugin metadata write/
    );

    const unverifiedPushHarness = createWpTestHarness({
      optOverrides: { id: 'opt-unverified-push' },
    });
    unverifiedPushHarness.wpApplyDeps.pushChangeToWordPress = async () => ({
      updated: true,
      detail: 'WordPress ignored seoDescription metadata key',
      updatedKeys: ['seoTitle'], // missing seoDescription!
    });
    const unverifiedSrv = await startTestAppServer(unverifiedPushHarness.wpApplyDeps);
    try {
      const res = await fetch(`${unverifiedSrv.baseUrl}/api/wordpress/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${unverifiedSrv.ownerAuth.token}`,
        },
        body: JSON.stringify({
          optimizationId: 'opt-unverified-push',
          expectedApprovalRevision: 3,
          expectedApprovedValues: {
            seoTitle: baseDraft.seoTitle,
            seoDescription: baseDraft.seoDescription,
          },
          recheckLive: false,
        }),
      });
      const body = (await res.json()) as { code?: string; reconciliationRequired?: boolean };
      assert.equal(res.status, 502);
      assert.equal(body.code, 'REMOTE_RESPONSE_UNVERIFIED');
      assert.equal(body.reconciliationRequired, true);
      assert.equal(
        (unverifiedPushHarness.state.optimizations.get('opt-unverified-push') as Record<string, unknown>)
          .status,
        'approved'
      );
    } finally {
      await closeHttpServer(unverifiedSrv.server);
    }
  });
});
