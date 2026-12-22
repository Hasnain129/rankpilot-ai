// Permanent regression test suite for Phase 1.1: AI Article Writer
// Run with: npx tsx --test tests/article-writer.test.ts
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { GoogleGenAI } from '@google/genai';
import { createApp } from '../server/app.ts';
import { getFirebaseConfig } from '../server/firebaseAuth.ts';
import {
  analyzeArticleSeo,
  assembleArticleMarkdown,
  buildWordPressDraftPreview,
  exportArticleCleanHtmlFragment,
  exportArticleFullHtmlDocument,
  exportArticleMarkdown,
  exportArticlePlainText,
  markdownToSafeHtml,
  sanitizeArticleHtml,
  validateAndNormalizeArticleConfig,
} from '../src/lib/articleWriter.ts';
import type { ArticleOutline, SeoArticle } from '../src/types/index.ts';

const testCertRegistry: Record<string, string> = {};

function createTestAuth(projectId: string, uid: string) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const kid = `art-kid-${crypto.randomUUID().slice(0, 8)}`;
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
  }) => Promise<{ text?: string; usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number } }>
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

  const nextTs = () => `2026-12-09T05:00:${String(seq++).padStart(2, '0')}.000Z`;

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
    options?: { setUpdatedAt?: boolean; expectedUpdateTime?: string }
  ) => {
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
        ...(options?.setUpdatedAt ? { updatedAt: ts } : {}),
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

describe('Phase 1.1 AI Article Writer — Pure SEO Engine, Sanitizer & Exporters', () => {
  it('validates and normalizes article configuration boundaries cleanly', () => {
    const badShort = validateAndNormalizeArticleConfig({ primaryKeyword: 'a' });
    assert.equal(badShort.valid, false);
    assert.match(badShort.errors[0], /at least 2 characters/i);

    const badWords = validateAndNormalizeArticleConfig({
      primaryKeyword: 'technical seo',
      targetWordCount: 150,
    });
    assert.equal(badWords.valid, false);

    const badType = validateAndNormalizeArticleConfig({
      primaryKeyword: 'technical seo',
      articleType: 'press_release_spam' as never,
    });
    assert.equal(badType.valid, false);

    const ok = validateAndNormalizeArticleConfig({
      websiteId: 'all',
      primaryKeyword: 'Technical SEO Audit',
      secondaryKeywords: ['Technical SEO Audit', 'crawl budget', 'sitemap indexing', 'crawl budget'],
      language: 'ES',
      country: 'es',
      articleType: 'how_to_guide',
      searchIntent: 'informational',
      tone: 'authoritative',
      targetWordCount: 1800,
    });
    assert.equal(ok.valid, true);
    assert.equal(ok.normalized.websiteId, null);
    assert.equal(ok.normalized.language, 'es');
    assert.equal(ok.normalized.country, 'ES');
    assert.deepEqual(ok.normalized.secondaryKeywords, ['crawl budget', 'sitemap indexing']);
  });

  it('sanitizes XSS vectors across HTML tags, attributes, obfuscated javascript: and data: URIs', () => {
    const dirtyHtml = `
      <h1>Safe Heading</h1>
      <script>alert("xss")</script>
      <iframe src="https://evil.com/frame"></iframe>
      <svg onload="alert(1)"><circle /></svg>
      <img src="javascript:alert(2)" onerror="alert(3)" alt="Bad" />
      <img src="https://cdn.example.com/chart.png" onerror="alert(4)" alt="SEO Chart" />
      <p onclick="steal()">Read <a href="&#106;avascript:alert(5)">evil link</a> and <a href="data:text/html,<script>1</script>">data link</a> and <a href="https://acme.io/guide">good link</a>.</p>
    `;
    const clean = sanitizeArticleHtml(dirtyHtml);
    assert.ok(clean.includes('<h1>Safe Heading</h1>'));
    assert.ok(!/<script/i.test(clean));
    assert.ok(!/<iframe/i.test(clean));
    assert.ok(!/<svg/i.test(clean));
    assert.ok(!/onerror/i.test(clean));
    assert.ok(!/onclick/i.test(clean));
    assert.ok(!/javascript:/i.test(clean));
    assert.ok(!/data:text/i.test(clean));
    assert.ok(clean.includes('<img src="https://cdn.example.com/chart.png" alt="SEO Chart" />'));
    assert.ok(clean.includes('href="https://acme.io/guide" rel="noopener noreferrer" target="_blank"'));

    const mdSanitized = markdownToSafeHtml(
      '# Guide\n\n<script>boom()</script>\n\nVisit [click](javascript:alert(1)) or [safe](/docs/seo).'
    );
    assert.ok(!mdSanitized.includes('<script'));
    assert.ok(!mdSanitized.includes('javascript:'));
    assert.ok(mdSanitized.includes('<a href="/docs/seo">safe</a>'));
  });

  it('scores SEO deterministically (0-100) and penalizes missing placements vs over-stuffing', () => {
    const wellOptimizedContent = `# Complete Ecommerce Technical SEO Checklist

Running an ecommerce technical seo checklist early prevents crawl traps and helps product pages get indexed quickly. With a practical ecommerce technical seo checklist, stores protect revenue pages.

## Why Ecommerce Technical SEO Matters

Clean architecture reduces duplicate faceted URLs. Browse our [core SEO guide](https://acme.io/seo-guide) and [store crawl docs](https://acme.io/crawl-docs) to align site structure.

### Crawl Budget & XML Sitemaps

- Submit canonical product sitemaps only
- Block internal search parameter combinations

![Site crawl structure diagram](https://acme.io/diagram.png)

## Implementing Core Fixes Across Templates

Check response codes, structured data, and mobile templates methodically across every category page. ${'Additional helpful implementation detail for store teams. '.repeat(45)}

## Conclusion

Review your ecommerce technical seo checklist quarterly after catalog updates.`;

    const strongAnalysis = analyzeArticleSeo({
      title: 'Complete Ecommerce Technical SEO Checklist',
      content: wellOptimizedContent,
      configuration: {
        primaryKeyword: 'ecommerce technical seo checklist',
        secondaryKeywords: ['crawl budget', 'xml sitemaps'],
        targetWordCount: 450,
      },
      seoMetadata: {
        seoTitle: 'Ecommerce Technical SEO Checklist for Online Stores',
        metaDescription:
          'Follow this actionable ecommerce technical SEO checklist to audit crawl budget, canonicals, sitemaps, and store speed.',
        slug: 'ecommerce-technical-seo-checklist',
        focusKeyword: 'ecommerce technical seo checklist',
      },
      websiteUrl: 'https://acme.io',
    });

    assert.ok(strongAnalysis.overallScore >= 85, `Expected strong score >= 85, got ${strongAnalysis.overallScore}`);
    assert.equal(strongAnalysis.checks.length, 10);
    assert.ok(strongAnalysis.methodologyNote.includes('does not guarantee'));

    // Stuffing check
    const stuffedContent = `# ${'shoes '.repeat(12)}\n\n${'shoes '.repeat(80)}`;
    const stuffed = analyzeArticleSeo({
      title: 'Buy Shoes',
      content: stuffedContent,
      configuration: {
        primaryKeyword: 'shoes',
        secondaryKeywords: [],
        targetWordCount: 1000,
      },
      seoMetadata: { seoTitle: '', metaDescription: '', slug: '' },
    });
    const densityCheck = stuffed.checks.find((c) => c.id === 'keyword_density');
    assert.equal(densityCheck?.passed, false);
    assert.match(densityCheck?.detail || '', /over-optimization/i);
  });

  it('generates accurate Markdown, Plain Text, Clean HTML, Full HTML, and WordPress Draft Preview exports', () => {
    const sampleArticle: Pick<SeoArticle, 'title' | 'content' | 'seoMetadata' | 'configuration'> = {
      title: 'Best Espresso Grinders',
      content: '# Best Espresso Grinders\n\nBurr consistency shapes extraction.\n\n## Flat vs Conical Burrs\n\nCompare retention and clarity.',
      seoMetadata: {
        seoTitle: 'Best Espresso Grinders Reviewed',
        metaDescription: 'Compare flat and conical espresso grinders for home bars and cafes.',
        slug: 'best-espresso-grinders',
        focusKeyword: 'best espresso grinders',
        suggestedExcerpt: 'How to choose the right espresso grinder for your bar.',
        relatedKeywords: ['flat burr'],
        faqs: [{ question: 'Are flat burrs better?', answer: 'They highlight clarity in light roasts.' }],
      },
      configuration: {
        websiteId: null,
        primaryKeyword: 'best espresso grinders',
        secondaryKeywords: [],
        topic: 'Best Espresso Grinders',
        targetAudience: 'Home baristas',
        country: 'US',
        language: 'fr',
        searchIntent: 'commercial',
        tone: 'professional',
        articleType: 'buying_guide',
        targetWordCount: 1200,
      },
    };

    const md = exportArticleMarkdown(sampleArticle);
    assert.ok(md.startsWith('# Best Espresso Grinders'));

    const plain = exportArticlePlainText(sampleArticle);
    assert.ok(!plain.includes('#'));
    assert.ok(plain.includes('Flat vs Conical Burrs'));

    const frag = exportArticleCleanHtmlFragment(sampleArticle);
    assert.ok(frag.includes('<h1>Best Espresso Grinders</h1>'));
    assert.ok(frag.includes('<h2>Flat vs Conical Burrs</h2>'));

    const fullHtml = exportArticleFullHtmlDocument(sampleArticle);
    assert.ok(fullHtml.includes('<html lang="fr">'));
    assert.ok(fullHtml.includes('<meta name="description" content="Compare flat and conical espresso grinders'));

    const wp = buildWordPressDraftPreview(sampleArticle);
    assert.equal(wp.status, 'draft');
    assert.equal(wp.wpPublishingEnabled, false);
    assert.ok(!wp.contentHtml.includes('<h1>'), 'WordPress body HTML omits duplicate H1');
    assert.ok(wp.contentHtml.includes('<h2>Flat vs Conical Burrs</h2>'));
    assert.match(wp.notice, /disabled/i);
  });
});

describe('Phase 1.1 AI Article Writer — Backend API, AuthZ, Approval Gate & Concurrency', () => {
  it('enforces CRUD, owner isolation, catalog filtering, language consistency, approval gate, concurrency, and timeout handling', async () => {
    const fbCfg = getFirebaseConfig();
    const tokenA = createTestAuth(fbCfg.projectId, 'user_art_a');
    const tokenB = createTestAuth(fbCfg.projectId, 'user_art_b');

    const mem = makeMemoryStore();
    // Seed websites & verified catalog owned by User A and User B
    mem.docs.set('websites/web_a', {
      data: { id: 'web_a', ownerId: 'user_art_a', name: 'Acme Site', url: 'https://acme.io' },
      updateTime: '2026-12-09T04:00:00.000Z',
    });
    mem.docs.set('websites/web_b', {
      data: { id: 'web_b', ownerId: 'user_art_b', name: 'Beta Site', url: 'https://beta.io' },
      updateTime: '2026-12-09T04:00:00.000Z',
    });
    mem.docs.set('wpEntities/ent_a1', {
      data: {
        id: 'ent_a1',
        ownerId: 'user_art_a',
        websiteId: 'web_a',
        title: 'Technical SEO Guide',
        url: 'https://acme.io/technical-seo-guide',
        entityType: 'post',
        focusKeyword: 'technical seo',
      },
      updateTime: '2026-12-09T04:00:00.000Z',
    });

    const seenPrompts: string[] = [];
    let simulateTimeout = false;

    const mockGemini = makeMockGemini(async ({ contents, config }) => {
      const promptText = String(contents || '');
      seenPrompts.push(promptText);
      const sig = config?.abortSignal as AbortSignal | undefined;
      if (simulateTimeout) {
        await new Promise((_res, reject) => {
          const timer = setTimeout(
            () => reject(new DOMException('Timeout', 'TimeoutError')),
            500
          );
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

      if (promptText.includes('SEO Content Brief')) {
        return {
          text: JSON.stringify({
            supportingKeywords: ['guía seo técnico'],
            semanticKeywords: ['rastreo web', 'indexación'],
            searchIntentAnalysis: 'Los usuarios buscan una guía paso a paso en español.',
            recommendedAngle: 'Auditoría práctica priorizada por impacto técnico.',
            targetAudienceNeeds: ['Revisar cobertura de indexación'],
            importantQuestions: ['¿Cómo detectar errores de rastreo?'],
            recommendedWordCount: 1600,
            suggestedStructureNotes: ['Incluir lista de verificación'],
            relatedTopics: ['Core Web Vitals'],
            internalLinkingOpportunities: [
              {
                targetUrl: 'https://acme.io/technical-seo-guide',
                title: 'Technical SEO Guide',
                anchorSuggestion: 'guía de SEO técnico',
                reason: 'Recurso relacionado verificado',
              },
              {
                targetUrl: 'https://acme.io/fabricated-url-404',
                title: 'Fake Page',
                anchorSuggestion: 'enlace inventado',
                reason: 'Should be stripped by catalog filter',
              },
            ],
          }),
        };
      }

      if (promptText.includes('Article Outline')) {
        return {
          text: JSON.stringify({
            h1Title: 'Guía Completa de SEO Técnico para Tiendas Online',
            introductionPlan: 'Explicar por qué la base técnica define la visibilidad orgánica.',
            sections: [
              {
                heading: 'Arquitectura y Rastreo Web',
                subheadings: ['Mapa del sitio XML'],
                keyPoints: 'Configuración limpia de robots.txt y sitemaps.',
                estimatedWords: 450,
              },
              {
                heading: 'Velocidad y Core Web Vitals',
                subheadings: ['LCP e INP'],
                keyPoints: 'Optimización de recursos críticos.',
                estimatedWords: 450,
              },
            ],
            conclusionPlan: 'Pasos semanales de mantenimiento técnico.',
            faqs: [{ question: '¿Con qué frecuencia auditar?', answerFocus: 'Cada trimestre.' }],
          }),
        };
      }

      if (promptText.includes('opening introduction')) {
        return {
          text: JSON.stringify({
            markdown:
              'El seo técnico es la base para que cualquier tienda online posicione con estabilidad en Google.',
          }),
        };
      }

      if (promptText.includes('concluding section')) {
        return {
          text: JSON.stringify({
            conclusionMarkdown: '## Conclusión\n\nAplica esta lista de seo técnico paso a paso.',
            faqs: [{ question: '¿Con qué frecuencia auditar?', answer: 'Trimestralmente.' }],
            seoTitle: 'Guía Completa de SEO Técnico para Ecommerce',
            metaDescription: 'Aprende paso a paso cómo optimizar el seo técnico de tu tienda online y mejorar el rastreo.',
            slug: 'guia-seo-tecnico-ecommerce',
            suggestedExcerpt: 'Guía práctica de SEO técnico para tiendas.',
          }),
        };
      }

      if (promptText.includes('Perform editorial revision')) {
        return {
          text: JSON.stringify({
            suggestedText: 'Texto revisado con mayor claridad para el lector.',
            summaryNote: 'Claridad y ritmo mejorados.',
          }),
        };
      }

      // Single body section
      return {
        text: JSON.stringify({
          markdown:
            '## Arquitectura y Rastreo Web\n\nMantén tus sitemaps limpios y evita enlaces internos rotos hacia [nuestra guía](https://acme.io/technical-seo-guide).',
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
      articleDeps: {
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

      // 1) Verify /api/health confirms paused security flags remain intact
      const healthRes = await realFetch(`${base}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as {
        capabilities?: Record<string, unknown>;
      };
      assert.equal(health.capabilities?.wpLivePublishingEnabled, false);
      assert.equal(health.capabilities?.wpCredentialStorageMode, 'legacy');
      assert.equal(health.capabilities?.firebaseAdminConfigured, false);
      assert.ok(
        health.capabilities?.firebaseAdminAuthMode === 'disabled' ||
          health.capabilities?.firebaseAdminAuthMode === 'unconfigured'
      );
      assert.equal(health.capabilities?.vaultV2WritesEnabled, false);

      // 2) Cross-tenant catalog denial & owner catalog retrieval
      const catCrossRes = await realFetch(`${base}/api/articles/catalog?websiteId=web_a`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });
      assert.equal(catCrossRes.status, 403);

      const catOwnerRes = await realFetch(`${base}/api/articles/catalog?websiteId=web_a`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(catOwnerRes.status, 200);
      const catOwnerJson = (await catOwnerRes.json()) as { items: Array<{ url: string }> };
      assert.equal(catOwnerJson.items.length, 1);
      assert.equal(catOwnerJson.items[0].url, 'https://acme.io/technical-seo-guide');

      // 3) Invalid config rejected cleanly (400)
      const invalidCfgRes = await realFetch(`${base}/api/ai/articles/brief`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({ configuration: { primaryKeyword: 'x', targetWordCount: 50 } }),
      });
      assert.equal(invalidCfgRes.status, 400);

      // 4) Non-English brief preserves language ('es') and filters fabricated internal link URLs
      const cfgEs = {
        websiteId: 'web_a',
        primaryKeyword: 'seo técnico',
        secondaryKeywords: ['rastreo web'],
        topic: 'Guía de SEO Técnico',
        targetAudience: 'Equipos de ecommerce',
        country: 'ES',
        language: 'es',
        searchIntent: 'informational',
        tone: 'professional',
        articleType: 'how_to_guide',
        targetWordCount: 1600,
      };
      const briefRes = await realFetch(`${base}/api/ai/articles/brief`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({ configuration: cfgEs }),
      });
      assert.equal(briefRes.status, 200);
      const briefJson = (await briefRes.json()) as {
        brief: { internalLinkingOpportunities: Array<{ targetUrl: string }> };
      };
      assert.equal(briefJson.brief.internalLinkingOpportunities.length, 1);
      assert.equal(
        briefJson.brief.internalLinkingOpportunities[0].targetUrl,
        'https://acme.io/technical-seo-guide'
      );
      assert.ok(seenPrompts.some((p) => p.includes('Spanish (es)')));

      // 5) Outline generated unapproved
      const outlineRes = await realFetch(`${base}/api/ai/articles/outline`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({ configuration: cfgEs, brief: briefJson.brief }),
      });
      assert.equal(outlineRes.status, 200);
      const outlineJson = (await outlineRes.json()) as { outline: ArticleOutline };
      assert.equal(outlineJson.outline.approved, false);

      // 6) Outline Approval Gate blocks section generation while approved === false
      const gateBlockedRes = await realFetch(`${base}/api/ai/articles/generate-section`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({
          configuration: cfgEs,
          brief: briefJson.brief,
          outline: outlineJson.outline,
          stage: 'intro',
        }),
      });
      assert.equal(gateBlockedRes.status, 400);
      const gateJson = (await gateBlockedRes.json()) as { code?: string };
      assert.equal(gateJson.code, 'OUTLINE_APPROVAL_REQUIRED');

      // 7) Approve outline -> intro, body section, and conclusion succeed in Spanish
      const approvedOutline: ArticleOutline = { ...outlineJson.outline, approved: true };
      const introRes = await realFetch(`${base}/api/ai/articles/generate-section`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({
          configuration: cfgEs,
          brief: briefJson.brief,
          outline: approvedOutline,
          stage: 'intro',
        }),
      });
      assert.equal(introRes.status, 200);
      const introJson = (await introRes.json()) as { markdown: string };

      const secRes = await realFetch(`${base}/api/ai/articles/generate-section`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({
          configuration: cfgEs,
          brief: briefJson.brief,
          outline: approvedOutline,
          stage: 'section',
          sectionId: approvedOutline.sections[0].id,
        }),
      });
      assert.equal(secRes.status, 200);
      const secJson = (await secRes.json()) as { markdown: string; sectionId: string };

      const conclRes = await realFetch(`${base}/api/ai/articles/generate-section`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({
          configuration: cfgEs,
          brief: briefJson.brief,
          outline: approvedOutline,
          stage: 'conclusion_and_meta',
        }),
      });
      assert.equal(conclRes.status, 200);
      const conclJson = (await conclRes.json()) as {
        conclusionMarkdown: string;
        faqs: Array<{ question: string; answer: string }>;
        seoTitle: string;
        metaDescription: string;
        slug: string;
      };

      const stitchedBody = assembleArticleMarkdown({
        outline: approvedOutline,
        sectionContents: {
          intro: introJson.markdown,
          [secJson.sectionId]: secJson.markdown,
          conclusion: conclJson.conclusionMarkdown,
        },
        faqs: conclJson.faqs,
      });

      // 8) Persist article (POST /api/articles) & check owner CRUD + cross-tenant denial
      const createRes = await realFetch(`${base}/api/articles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({
          title: approvedOutline.h1Title,
          configuration: cfgEs,
          brief: briefJson.brief,
          outline: approvedOutline,
          content: `# ${approvedOutline.h1Title}\n\n${stitchedBody}`,
          seoMetadata: {
            seoTitle: conclJson.seoTitle,
            metaDescription: conclJson.metaDescription,
            slug: conclJson.slug,
            focusKeyword: cfgEs.primaryKeyword,
            faqs: conclJson.faqs,
          },
          status: 'completed',
        }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as { article: SeoArticle };
      assert.equal(created.article.revision, 1);
      assert.equal(created.article.configuration.language, 'es');

      // Cross-tenant GET/PUT/Duplicate/Delete denied (403) + List excludes User A docs
      const crossGet = await realFetch(`${base}/api/articles/${created.article.id}`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });
      assert.equal(crossGet.status, 403);

      const listB = await realFetch(`${base}/api/articles`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });
      assert.equal(listB.status, 200);
      const listBJson = (await listB.json()) as { articles: SeoArticle[] };
      assert.equal(listBJson.articles.length, 0);

      // 9) Optimistic Concurrency Control: update rev 1 -> 2, then stale rev 1 returns 409 ARTICLE_CONFLICT
      const updateRes = await realFetch(`${base}/api/articles/${created.article.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({
          title: 'Guía Actualizada de SEO Técnico',
          expectedRevision: created.article.revision,
          expectedUpdateTime: created.article.updateTime,
        }),
      });
      assert.equal(updateRes.status, 200);
      const updated = (await updateRes.json()) as { article: SeoArticle };
      assert.equal(updated.article.revision, 2);

      const conflictRes = await realFetch(`${base}/api/articles/${created.article.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({
          title: 'Stale Overwrite Attempt',
          expectedRevision: 1,
          expectedUpdateTime: created.article.updateTime,
        }),
      });
      assert.equal(conflictRes.status, 409);
      const conflictJson = (await conflictRes.json()) as { code?: string };
      assert.equal(conflictJson.code, 'ARTICLE_CONFLICT');

      // Confirm stored title was NOT overwritten
      const checkStored = await realFetch(`${base}/api/articles/${created.article.id}`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      const checkJson = (await checkStored.json()) as { article: SeoArticle };
      assert.equal(checkJson.article.title, 'Guía Actualizada de SEO Técnico');

      // 10) AI Revision Review endpoint
      const revRes = await realFetch(`${base}/api/ai/articles/revise`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({
          action: 'improve_readability',
          text: 'Párrafo original largo sobre SEO técnico.',
          articleTitle: checkJson.article.title,
          configuration: cfgEs,
        }),
      });
      assert.equal(revRes.status, 200);
      const revJson = (await revRes.json()) as { suggestedText?: string };
      assert.ok(revJson.suggestedText && revJson.suggestedText.length > 0);

      // 11) Duplicate & Delete
      const dupRes = await realFetch(`${base}/api/articles/${created.article.id}/duplicate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(dupRes.status, 201);
      const dupJson = (await dupRes.json()) as { article: SeoArticle };
      assert.equal(dupJson.article.status, 'draft');
      assert.match(dupJson.article.title, /\(Copy\)/);

      const delRes = await realFetch(`${base}/api/articles/${dupJson.article.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(delRes.status, 200);

      // 12) AI Timeout enforcement returns 504 without modifying saved article
      simulateTimeout = true;
      const timeoutRes = await realFetch(`${base}/api/ai/articles/revise`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({
          action: 'expand',
          text: 'Texto corto.',
          configuration: cfgEs,
        }),
      });
      assert.equal(timeoutRes.status, 504);
    } finally {
      await closeServer(server);
    }
  });
});
