import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DOM_LIMITS,
  DomComplexityError,
  HTML_PARSE_MAX_BYTES,
  InvalidResponseBodyError,
  RESPONSE_LIMITS,
  ResponseTimeoutError,
  ResponseTooLargeError,
  loadSafeHtml,
  readResponseTextWithLimit,
} from '../server/safeHtml.ts';
import {
  createPinnedPublicLookup,
  isPrivateIp,
  safePublicFetchWithTrace,
  validatePublicHttpUrl,
} from '../server/crawler.ts';
import { verifyWordPressConnection } from '../server/wordpress.ts';
import { stripHtmlToText } from '../server/app.ts';
import { assertIsolatedEmulatorEnv } from '../scripts/emulatorGuard.ts';

function makeStreamResponse(
  chunks: Uint8Array[],
  opts?: { headers?: Record<string, string>; onCancel?: () => void; stallAfter?: number }
): Response {
  let idx = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (opts?.stallAfter !== undefined && idx >= opts.stallAfter) {
        // Leave stream open to simulate a stalled body consumption.
        return;
      }
      if (idx < chunks.length) {
        controller.enqueue(chunks[idx++]);
      } else {
        controller.close();
      }
    },
    cancel() {
      opts?.onCancel?.();
    },
  });
  return new Response(stream, { status: 200, headers: opts?.headers });
}

describe('Phase 4.3.1 Bounded External Response Reader & Safe HTML Parser', () => {
  it('rejects oversized streamed HTML, XML, and JSON responses and cancels the stream immediately', async () => {
    const enc = new TextEncoder();
    for (const label of ['HTML page', 'sitemap XML', 'JSON response']) {
      let cancelled = false;
      const chunks = [
        enc.encode('a'.repeat(60)),
        enc.encode('b'.repeat(60)),
        enc.encode('c'.repeat(60)),
      ];
      const res = makeStreamResponse(chunks, {
        onCancel: () => {
          cancelled = true;
        },
      });
      await assert.rejects(
        () => readResponseTextWithLimit(res, { maxBytes: 100, label }),
        (err: unknown) =>
          err instanceof ResponseTooLargeError &&
          err.code === 'RESPONSE_TOO_LARGE' &&
          err.status === 413 &&
          err.limitBytes === 100 &&
          err.receivedBytes > 100
      );
      assert.equal(cancelled, true, `${label} stream should be cancelled on overflow`);
    }
  });

  it('fast-fails declared oversized Content-Length and still catches missing or misleading smaller Content-Length', async () => {
    const enc = new TextEncoder();

    // Declared oversized Content-Length cancels immediately
    let declaredCancelled = false;
    const resDeclared = makeStreamResponse([enc.encode('small')], {
      headers: { 'content-length': '5000' },
      onCancel: () => {
        declaredCancelled = true;
      },
    });
    await assert.rejects(
      () => readResponseTextWithLimit(resDeclared, { maxBytes: 100, label: 'declared' }),
      ResponseTooLargeError
    );
    assert.equal(declaredCancelled, true);

    // Misleadingly small Content-Length (10 bytes) with 150 actual bytes
    let misleadingCancelled = false;
    const resMisleading = makeStreamResponse([enc.encode('x'.repeat(150))], {
      headers: { 'content-length': '10' },
      onCancel: () => {
        misleadingCancelled = true;
      },
    });
    await assert.rejects(
      () => readResponseTextWithLimit(resMisleading, { maxBytes: 100, label: 'misleading' }),
      ResponseTooLargeError
    );
    assert.equal(misleadingCancelled, true);

    // Missing Content-Length within limit succeeds
    const resOk = makeStreamResponse([enc.encode('hello '), enc.encode('world')]);
    const text = await readResponseTextWithLimit(resOk, { maxBytes: 100, label: 'ok' });
    assert.equal(text, 'hello world');
  });

  it('enforces timeout during stalled response body consumption and cancels the stream', async () => {
    const enc = new TextEncoder();
    let cancelled = false;
    const stalled = makeStreamResponse([enc.encode('partial')], {
      stallAfter: 1,
      onCancel: () => {
        cancelled = true;
      },
    });
    await assert.rejects(
      () =>
        readResponseTextWithLimit(stalled, {
          maxBytes: 1000,
          timeoutMs: 60,
          label: 'stalled body',
        }),
      (err: unknown) => err instanceof ResponseTimeoutError && err.status === 504
    );
    assert.equal(cancelled, true);
  });

  it('accounts for multibyte UTF-8 byte lengths accurately rather than string length', async () => {
    const enc = new TextEncoder();
    // 30 emoji = 30 code points (60 UTF-16 code units), 120 UTF-8 bytes!
    const emoji = '🚀'.repeat(30);
    assert.equal(Buffer.byteLength(emoji, 'utf8'), 120);

    const res = makeStreamResponse([enc.encode(emoji)]);
    await assert.rejects(
      () => readResponseTextWithLimit(res, { maxBytes: 100, label: 'emoji' }),
      (err: unknown) =>
        err instanceof ResponseTooLargeError && err.receivedBytes === 120
    );

    // Pre-parse check in loadSafeHtml also uses UTF-8 bytes
    assert.throws(
      () => loadSafeHtml(`<p>${emoji}</p>`, { maxBytes: 100, label: 'emoji html' }),
      ResponseTooLargeError
    );
  });

  it('preserves htmlparser2-backed extraction accuracy for HTML, malformed tags, JSON-LD, images, Unicode, lone surrogates, and XML', () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>RankPilot — 日本語 SEO Guide</title>
          <meta name="description" content="Complete technical guide 🚀" />
          <meta name="robots" content="index,follow" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <link rel="canonical" href="https://example.com/guide" />
          <script type="application/ld+json">{"@context":"https://schema.org","@type":"Article"}</script>
        </head>
        <body>
          <h1>Main Heading
          <p>Unclosed paragraph <b>bold &amp; clear</b> \uD800 lone surrogate</p>
          <h2>Section A</h2>
          <a href="/pricing">Pricing Plans</a>
          <img src="/a.png" alt="Hero image" />
          <img src="/b.png" />
          <script>alert('hidden')</script>
          <style>.x{color:red}</style>
        </body>
      </html>`;

    const $ = loadSafeHtml(html, { maxBytes: HTML_PARSE_MAX_BYTES.pageHtml });
    assert.equal($('title').first().text().trim(), 'RankPilot — 日本語 SEO Guide');
    assert.equal($('meta[name="description"]').attr('content'), 'Complete technical guide 🚀');
    assert.equal($('link[rel="canonical"]').attr('href'), 'https://example.com/guide');
    assert.equal($('meta[name="viewport"]').length, 1);
    assert.ok($('h1').first().text().includes('Main Heading'));
    assert.equal($('h2').length, 1);
    assert.equal($('a[href]').first().attr('href'), '/pricing');
    assert.equal($('img').length, 2);
    assert.equal($('img').eq(0).attr('alt'), 'Hero image');
    assert.equal($('img').eq(1).attr('alt'), undefined);
    const jsonLd = JSON.parse($('script[type="application/ld+json"]').first().text()) as { '@type': string };
    assert.equal(jsonLd['@type'], 'Article');

    // XML sitemap compatibility
    const xml = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.com/one</loc></url></urlset>`;
    const $xml = loadSafeHtml(xml, { xmlMode: true, maxBytes: RESPONSE_LIMITS.sitemapXml });
    assert.equal($xml('url > loc').first().text().trim(), 'https://example.com/one');

    // stripHtmlToText strips scripts/styles and caps output cleanly even on oversized markup
    const stripped = stripHtmlToText('<div>Hello <script>bad()</script><b>World</b></div>', 100);
    assert.equal(stripped, 'Hello World');
    const oversizedStripped = stripHtmlToText(`<p>${'x'.repeat(300_000)}</p>`, 50);
    assert.equal(oversizedStripped.length, 50);
  });

  it('preserves SSRF blocking for loopback, private, metadata, and non-HTTP schemes', async () => {
    assert.equal(isPrivateIp('127.0.0.1'), true);
    assert.equal(isPrivateIp('10.0.0.5'), true);
    assert.equal(isPrivateIp('169.254.169.254'), true);
    assert.equal(isPrivateIp('192.168.1.10'), true);
    assert.equal(isPrivateIp('::1'), true);
    assert.equal(isPrivateIp('93.184.216.34'), false);

    for (const bad of [
      'http://127.0.0.1:3000/admin',
      'http://localhost/secret',
      'http://169.254.169.254/latest/meta-data/',
      'file:///etc/passwd',
      'javascript:alert(1)',
    ]) {
      await assert.rejects(() => validatePublicHttpUrl(bad));
    }
  });

  it('strictly validates Firestore emulator loopback host, port, and demo project ID', () => {
    assert.deepEqual(
      assertIsolatedEmulatorEnv({
        FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
        GCLOUD_PROJECT: 'demo-rankpilot-rules-test',
      }),
      { emulatorHost: '127.0.0.1:8080', projectId: 'demo-rankpilot-rules-test' }
    );
    assert.deepEqual(
      assertIsolatedEmulatorEnv({
        FIRESTORE_EMULATOR_HOST: 'localhost:8080',
        GCLOUD_PROJECT: 'demo-test-2',
      }),
      { emulatorHost: 'localhost:8080', projectId: 'demo-test-2' }
    );
    assert.deepEqual(
      assertIsolatedEmulatorEnv({
        FIRESTORE_EMULATOR_HOST: '[::1]:8080',
        GCLOUD_PROJECT: 'demo-ipv6',
      }),
      { emulatorHost: '[::1]:8080', projectId: 'demo-ipv6' }
    );

    for (const badEnv of [
      {},
      { FIRESTORE_EMULATOR_HOST: '' },
      { FIRESTORE_EMULATOR_HOST: 'evil.com:8080' },
      { FIRESTORE_EMULATOR_HOST: '127.0.0.1' },
      { FIRESTORE_EMULATOR_HOST: '127.0.0.1:abc' },
      { FIRESTORE_EMULATOR_HOST: '127.0.0.1:0' },
      { FIRESTORE_EMULATOR_HOST: '127.0.0.1:99999' },
      { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080/path' },
      { FIRESTORE_EMULATOR_HOST: '[::1]8080' },
      { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', GCLOUD_PROJECT: 'prod-rankpilot' },
      { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', GCLOUD_PROJECT: 'demo-' },
      { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', GCLOUD_PROJECT: 'demo-bad project' },
      { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', GCLOUD_PROJECT: '' },
    ]) {
      assert.throws(
        () => assertIsolatedEmulatorEnv(badEnv),
        `expected emulator guard to reject ${JSON.stringify(badEnv)}`
      );
    }
  });

  it('removes registered abort event listeners on normal completion, overflow, timeout, and pre-aborted paths', async () => {
    const enc = new TextEncoder();

    const makeTrackedController = () => {
      const controller = new AbortController();
      let added = 0;
      let removed = 0;
      const origAdd = controller.signal.addEventListener.bind(controller.signal);
      const origRemove = controller.signal.removeEventListener.bind(controller.signal);
      controller.signal.addEventListener = ((...args: Parameters<AbortSignal['addEventListener']>) => {
        added += 1;
        return origAdd(...args);
      }) as AbortSignal['addEventListener'];
      controller.signal.removeEventListener = ((...args: Parameters<AbortSignal['removeEventListener']>) => {
        removed += 1;
        return origRemove(...args);
      }) as AbortSignal['removeEventListener'];
      return { controller, getCounts: () => ({ added, removed }) };
    };

    // 1. Normal completion
    const okCtrl = makeTrackedController();
    const okRes = makeStreamResponse([enc.encode('ok')]);
    const okText = await readResponseTextWithLimit(okRes, {
      maxBytes: 100,
      timeoutMs: 500,
      signal: okCtrl.controller.signal,
      label: 'listener ok',
    });
    assert.equal(okText, 'ok');
    assert.equal(okCtrl.getCounts().added, 1);
    assert.equal(okCtrl.getCounts().removed, 1);

    // 2. Overflow error
    const bigCtrl = makeTrackedController();
    const bigRes = makeStreamResponse([enc.encode('x'.repeat(200))]);
    await assert.rejects(
      () =>
        readResponseTextWithLimit(bigRes, {
          maxBytes: 50,
          timeoutMs: 500,
          signal: bigCtrl.controller.signal,
          label: 'listener overflow',
        }),
      ResponseTooLargeError
    );
    assert.equal(bigCtrl.getCounts().added, 1);
    assert.equal(bigCtrl.getCounts().removed, 1);

    // 3. Timeout error
    const slowCtrl = makeTrackedController();
    const slowRes = makeStreamResponse([enc.encode('partial')], { stallAfter: 1 });
    await assert.rejects(
      () =>
        readResponseTextWithLimit(slowRes, {
          maxBytes: 1000,
          timeoutMs: 40,
          signal: slowCtrl.controller.signal,
          label: 'listener timeout',
        }),
      ResponseTimeoutError
    );
    assert.equal(slowCtrl.getCounts().added, 1);
    assert.equal(slowCtrl.getCounts().removed, 1);

    // 4. Pre-aborted signal registers zero listeners
    const preCtrl = makeTrackedController();
    preCtrl.controller.abort();
    const preRes = makeStreamResponse([enc.encode('never')]);
    await assert.rejects(
      () =>
        readResponseTextWithLimit(preRes, {
          maxBytes: 100,
          signal: preCtrl.controller.signal,
          label: 'listener pre-aborted',
        }),
      ResponseTimeoutError
    );
    assert.equal(preCtrl.getCounts().added, 0);
    assert.equal(preCtrl.getCounts().removed, 0);
  });

  it('does not hang when stream cancel() never settles and invokes cancel() only once', async () => {
    const enc = new TextEncoder();

    // Oversized stream whose cancel() never resolves
    let overflowCancels = 0;
    const hangingOverflowStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(enc.encode('a'.repeat(120)));
      },
      cancel() {
        overflowCancels += 1;
        return new Promise<void>(() => {});
      },
    });
    const overflowRes = new Response(hangingOverflowStream, { status: 200 });
    const t0 = Date.now();
    await assert.rejects(
      () => readResponseTextWithLimit(overflowRes, { maxBytes: 50, label: 'stalled cancel overflow' }),
      ResponseTooLargeError
    );
    assert.equal(overflowCancels, 1);
    assert.ok(Date.now() - t0 < 1000, 'overflow rejection must not block indefinitely on stalled cancel()');

    // Stalled stream whose cancel() never resolves on timeout
    let timeoutCancels = 0;
    const hangingTimeoutStream = new ReadableStream<Uint8Array>({
      pull() {
        // leave open to trigger timeout
      },
      cancel() {
        timeoutCancels += 1;
        return new Promise<void>(() => {});
      },
    });
    const timeoutRes = new Response(hangingTimeoutStream, { status: 200 });
    const t1 = Date.now();
    await assert.rejects(
      () =>
        readResponseTextWithLimit(timeoutRes, {
          maxBytes: 1000,
          timeoutMs: 40,
          label: 'stalled cancel timeout',
        }),
      ResponseTimeoutError
    );
    assert.equal(timeoutCancels, 1);
    assert.ok(Date.now() - t1 < 1000, 'timeout rejection must not block indefinitely on stalled cancel()');
  });

  it('rejects invalid maxBytes and timeoutMs configuration values', async () => {
    const enc = new TextEncoder();
    for (const badLimit of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      const res = makeStreamResponse([enc.encode('hi')]);
      await assert.rejects(
        () => readResponseTextWithLimit(res, { maxBytes: badLimit, label: 'bad limit' }),
        RangeError
      );
      await res.body?.cancel?.().catch(() => {});

      assert.throws(
        () => loadSafeHtml('<p>hi</p>', { maxBytes: badLimit, label: 'bad parse limit' }),
        RangeError
      );
    }

    for (const badTimeout of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      const res = makeStreamResponse([enc.encode('hi')]);
      await assert.rejects(
        () =>
          readResponseTextWithLimit(res, {
            maxBytes: 100,
            timeoutMs: badTimeout,
            label: 'bad timeout',
          }),
        RangeError
      );
      await res.body?.cancel?.().catch(() => {});
    }
  });

  it('fails safely without invoking res.text() when response has no ReadableStream body', async () => {
    let textCalled = false;
    const nonStreamingMock = {
      headers: new Headers(),
      body: null,
      text: async () => {
        textCalled = true;
        return 'should-never-be-read';
      },
    } as unknown as Response;

    await assert.rejects(
      () => readResponseTextWithLimit(nonStreamingMock, { maxBytes: 100, label: 'no stream' }),
      (err: unknown) =>
        err instanceof InvalidResponseBodyError &&
        err.code === 'INVALID_RESPONSE_BODY' &&
        err.status === 502
    );
    assert.equal(textCalled, false);
  });
});

describe('Post-Phase-4.5 SSRF/DNS Pinning, WordPress Credential Guards, DOM Caps & Linear Text Stripping', () => {
  it('blocks restricted IPv4, IPv6, IPv4-mapped IPv6, NAT64, Teredo, 6to4, and zone-ID addresses', () => {
    const blockedIps = [
      // IPv4 restricted / special-purpose
      '0.0.0.0',
      '10.255.255.1',
      '100.64.0.1',
      '100.127.255.254',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.0.0.1',
      '192.0.2.1',
      '192.168.0.1',
      '198.18.0.1',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
      // IPv6 restricted / embedded IPv4
      '::',
      '::1',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1',
      'fe80::1%eth0',
      'fec0::1',
      'ff02::1',
      '2001:db8::1',
      '2001::1',
      '2001:2::1',
      '2001:3::1',
      '2001:4:112::1',
      '2001:10::1',
      '2001:20::1',
      '2001:30::1',
      '2001:1ff::1',
      '2002:7f00:1::',
      '2620:4f:8000::1',
      '3fff::1',
      '3fff:0fff:ffff:ffff:ffff:ffff:ffff:ffff',
      '4000::1',
      '5f00::1',
      '6000::1',
      '8000::1',
      '100::1',
      '64:ff9b::127.0.0.1',
      '64:ff9b:1::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:93.184.216.34',
      '0:0:0:0:0:ffff:169.254.169.254',
      '::127.0.0.1',
      'not-an-ip',
    ];
    for (const ip of blockedIps) {
      assert.equal(isPrivateIp(ip), true, `expected ${ip} to be blocked`);
    }

    for (const publicIp of [
      '93.184.216.34',
      '1.1.1.1',
      '8.8.8.8',
      '2001:200::1',
      '2001:4860:4860::8888',
      '2606:2800:220:1:248:1893:25c8:1946',
      '2606:4700:4700::1111',
      '2a00:1450:4001:80b::200e',
      '3fff:1000::1',
    ]) {
      assert.equal(isPrivateIp(publicIp), false, `expected ${publicIp} to be allowed`);
    }
  });

  it('rejects embedded URL credentials and fails closed on DNS errors, empty results, and restricted resolutions', async () => {
    await assert.rejects(
      () => validatePublicHttpUrl('https://user:pass@example.com/secret'),
      /embedded credentials/i
    );
    await assert.rejects(
      () => validatePublicHttpUrl('https://user@example.com/secret'),
      /embedded credentials/i
    );

    const dnsErr = Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
    await assert.rejects(() =>
      validatePublicHttpUrl('https://public-site.test/', {
        lookupFn: async () => {
          throw dnsErr;
        },
      })
    );
    await assert.rejects(() =>
      validatePublicHttpUrl('https://public-site.test/', {
        lookupFn: async () => [],
      })
    );
    await assert.rejects(() =>
      validatePublicHttpUrl('https://public-site.test/', {
        lookupFn: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ],
      })
    );

    const valid = await validatePublicHttpUrl('https://public-site.test/path', {
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    assert.equal(valid.hostname, 'public-site.test');
  });

  it('prevents DNS rebinding in createPinnedPublicLookup by re-validating at socket connect time', async () => {
    let callCount = 0;
    const invokeLookup = (
      lookup: ReturnType<typeof createPinnedPublicLookup>,
      host: string,
      all = false
    ) =>
      new Promise<{ address: string | Array<{ address: string; family: number }>; family?: number }>(
        (resolve, reject) => {
          lookup(host, { all }, (err, address, family) => {
            if (err) reject(err);
            else resolve({ address, family });
          });
        }
      );

    const lookup = createPinnedPublicLookup(async () => {
      callCount += 1;
      if (callCount === 1) return [{ address: '93.184.216.34', family: 4 }];
      if (callCount === 2) return [{ address: '127.0.0.1', family: 4 }];
      if (callCount === 3) return [{ address: '169.254.169.254', family: 4 }];
      return [];
    });

    const first = await invokeLookup(lookup, 'rebind.test', false);
    assert.equal(first.address, '93.184.216.34');
    assert.equal(first.family, 4);

    await assert.rejects(() => invokeLookup(lookup, 'rebind.test', false));
    await assert.rejects(() => invokeLookup(lookup, 'rebind.test', true));
    await assert.rejects(() => invokeLookup(lookup, 'rebind.test', false));
  });

  it('requires HTTPS for credentialed requests and rejects cross-origin redirects carrying credentials or mutation payloads', async () => {
    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

    // verifyWordPressConnection must reject plain HTTP
    await assert.rejects(
      () =>
        verifyWordPressConnection({
          siteUrl: 'http://shop.example.org',
          secrets: {
            wpUsername: 'admin',
            wpAppPassword: 'app-password',
            wcConsumerKey: '',
            wcConsumerSecret: '',
          },
        }),
      /HTTPS is required/i
    );

    // safePublicFetchWithTrace rejects HTTP when Authorization header is present
    await assert.rejects(
      () =>
        safePublicFetchWithTrace(
          new URL('http://shop.example.org/wp-json'),
          { headers: { Authorization: 'Basic abc' } },
          2,
          {
            lookupFn: publicLookup,
            fetchFn: async () => new Response('nope', { status: 200 }),
          }
        ),
      /HTTPS is required/i
    );

    // Reject cross-origin redirect with Authorization / Cookie / POST body
    const blockedRedirectInits: Array<Omit<RequestInit, 'redirect'>> = [
      { method: 'GET', headers: { Authorization: 'Bearer secret' } },
      { method: 'GET', headers: { Cookie: 'session=secret' } },
      { method: 'POST', body: JSON.stringify({ title: 'mutation' }) },
    ];
    for (const init of blockedRedirectInits) {
      let hops = 0;
      await assert.rejects(
        () =>
          safePublicFetchWithTrace(new URL('https://origin-a.test/start'), init, 3, {
            lookupFn: publicLookup,
            fetchFn: async () => {
              hops += 1;
              return new Response('', {
                status: 302,
                headers: { location: 'https://origin-b.test/leak' },
              });
            },
          }),
        /cross-origin redirect/i
      );
      assert.equal(hops, 1, 'should not follow forbidden cross-origin redirect');
    }

    // Same-origin HTTPS redirect with Authorization is allowed
    const seenSameOrigin: string[] = [];
    const sameOriginResult = await safePublicFetchWithTrace(
      new URL('https://origin-a.test/start'),
      { method: 'GET', headers: { Authorization: 'Bearer ok' } },
      3,
      {
        lookupFn: publicLookup,
        fetchFn: async (input) => {
          const u = String(input);
          seenSameOrigin.push(u);
          if (seenSameOrigin.length === 1) {
            return new Response('', {
              status: 302,
              headers: { location: 'https://origin-a.test/final' },
            });
          }
          return new Response('ok', { status: 200 });
        },
      }
    );
    assert.equal(sameOriginResult.res.status, 200);
    assert.deepEqual(seenSameOrigin, [
      'https://origin-a.test/start',
      'https://origin-a.test/final',
    ]);

    // Public uncredentialed GET cross-origin redirect is allowed
    const seenPublic: string[] = [];
    const publicRedirectResult = await safePublicFetchWithTrace(
      new URL('https://origin-a.test/public'),
      { method: 'GET' },
      3,
      {
        lookupFn: publicLookup,
        fetchFn: async (input) => {
          const u = String(input);
          seenPublic.push(u);
          if (seenPublic.length === 1) {
            return new Response('', {
              status: 301,
              headers: { location: 'https://origin-b.test/dest' },
            });
          }
          return new Response('public ok', { status: 200 });
        },
      }
    );
    assert.equal(publicRedirectResult.res.status, 200);
    assert.deepEqual(seenPublic, [
      'https://origin-a.test/public',
      'https://origin-b.test/dest',
    ]);
  });

  it('enforces iterative DOM complexity caps for depth, HTML node count, and XML node count', () => {
    const tooDeepHtml = `${'<div>'.repeat(DOM_LIMITS.maxDepth + 10)}x${'</div>'.repeat(DOM_LIMITS.maxDepth + 10)}`;
    assert.throws(
      () => loadSafeHtml(tooDeepHtml, { label: 'deep html' }),
      (err: unknown) =>
        err instanceof DomComplexityError &&
        err.code === 'DOM_TOO_COMPLEX' &&
        err.status === 413 &&
        err.reason === 'max_depth'
    );

    const tooManyHtmlNodes = `<div>${'<span></span>'.repeat(DOM_LIMITS.maxHtmlNodes + 10)}</div>`;
    assert.throws(
      () => loadSafeHtml(tooManyHtmlNodes, { label: 'wide html' }),
      (err: unknown) =>
        err instanceof DomComplexityError &&
        err.code === 'DOM_TOO_COMPLEX' &&
        err.status === 413 &&
        err.reason === 'max_nodes'
    );

    const tooManyXmlNodes = `<root>${'<u/>'.repeat(DOM_LIMITS.maxXmlNodes + 10)}</root>`;
    assert.throws(
      () =>
        loadSafeHtml(tooManyXmlNodes, {
          xmlMode: true,
          maxBytes: 2_000_000,
          label: 'wide xml',
        }),
      (err: unknown) =>
        err instanceof DomComplexityError &&
        err.code === 'DOM_TOO_COMPLEX' &&
        err.status === 413 &&
        err.reason === 'max_nodes'
    );
  });

  it('strips deeply nested and unclosed angle brackets linearly without backtracking hangs', () => {
    const t0 = Date.now();
    const deepNested = `${'<div>'.repeat(100)}safe text${'</div>'.repeat(100)}`;
    assert.equal(stripHtmlToText(deepNested, 100), 'safe text');

    const unclosed = `${'<'.repeat(10_000)}visible`;
    const result = stripHtmlToText(unclosed, 100);
    assert.equal(typeof result, 'string');
    assert.ok(Date.now() - t0 < 1000, 'stripHtmlToText must complete linearly on adversarial markup');
  });
});


