import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import {
  createRateLimiter,
  pruneRateBuckets,
  resolveClientIp,
  resolveTrustProxySetting,
} from '../server/app.ts';

function createMockRes() {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let body: unknown = null;
  const res = {
    setHeader(name: string, val: string) {
      headers[name.toLowerCase()] = String(val);
    },
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(payload: unknown) {
      body = payload;
      return res;
    },
  } as unknown as express.Response;
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => body,
    getHeader: (k: string) => headers[k.toLowerCase()],
  };
}

async function withExpressServer(
  trustProxy: number | false,
  limit: number,
  windowMs: number,
  fn: (baseUrl: string) => Promise<void>
) {
  const app = express();
  app.set('trust proxy', trustProxy);
  const limiter = createRateLimiter(limit, windowMs, 'http_test');
  app.get('/api/ping', limiter, (req, res) => {
    res.json({ ok: true, ip: resolveClientIp(req) });
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  try {
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('Phase 4.2/4.3 Hardened Rate Limiter & Proxy IP Handling', () => {
  it('prunes expired buckets first and evicts only oldest entries instead of clearing all active buckets', () => {
    const now = 1_000_000;
    const buckets = new Map<string, { timestamps: number[]; expiresAt: number }>();
    const limiter = createRateLimiter(2, 60_000, 'test', {
      buckets,
      maxBuckets: 5,
      nowFn: () => now,
    });

    const invoke = (uid: string) => {
      const req = {
        path: '/api/ai/keywords',
        ip: '203.0.113.10',
        headers: {},
        socket: { remoteAddress: '203.0.113.10' },
        firebaseAuth: { uid },
      } as unknown as express.Request;
      const mock = createMockRes();
      let calledNext = false;
      limiter(req, mock.res, () => {
        calledNext = true;
      });
      return { calledNext, ...mock };
    };

    assert.equal(invoke('active_attacker').calledNext, true);
    assert.equal(invoke('active_attacker').calledNext, true);
    const blocked1 = invoke('active_attacker');
    assert.equal(blocked1.calledNext, false);
    assert.equal(blocked1.getStatus(), 429);
    assert.equal((blocked1.getBody() as { code?: string })?.code, 'APP_RATE_LIMITED');
    assert.ok(Number(blocked1.getHeader('retry-after')) >= 1);

    buckets.set('test:/api/ai/keywords:expired_1', {
      timestamps: [now - 120_000],
      expiresAt: now - 60_000,
    });
    buckets.set('test:/api/ai/keywords:expired_2', {
      timestamps: [now - 120_000],
      expiresAt: now - 60_000,
    });

    for (const uid of ['u1', 'u2', 'u3', 'u4']) {
      assert.equal(invoke(uid).calledNext, true);
    }

    assert.ok(buckets.size <= 5);
    assert.equal(buckets.has('test:/api/ai/keywords:expired_1'), false);
    assert.equal(buckets.has('test:/api/ai/keywords:expired_2'), false);
    const blockedAfterChurn = invoke('active_attacker');
    assert.equal(blockedAfterChurn.calledNext, false);
    assert.equal(blockedAfterChurn.getStatus(), 429);
  });

  it('anchors sliding-window expiresAt to the newest timestamp so pruning never drops still-valid entries', () => {
    let now = 100_000;
    const windowMs = 60_000;
    const buckets = new Map<string, { timestamps: number[]; expiresAt: number }>();
    const limiter = createRateLimiter(2, windowMs, 'slide', {
      buckets,
      maxBuckets: 2,
      nowFn: () => now,
    });

    const hit = (uid: string) => {
      const req = {
        path: '/api/ai/keywords',
        ip: '203.0.113.20',
        headers: {},
        socket: { remoteAddress: '203.0.113.20' },
        firebaseAuth: { uid },
      } as unknown as express.Request;
      const mock = createMockRes();
      let calledNext = false;
      limiter(req, mock.res, () => {
        calledNext = true;
      });
      return { calledNext, ...mock };
    };

    // Hit user_a at t=100_000 and again at t=150_000 (window=60_000).
    assert.equal(hit('user_a').calledNext, true);
    now = 150_000;
    assert.equal(hit('user_a').calledNext, true);

    // At t=165_000, t=100_000 expired, but t=150_000 is STILL valid until t=210_000!
    now = 165_000;
    const entryBeforePrune = buckets.get('slide:/api/ai/keywords:user_a');
    assert.equal(entryBeforePrune?.expiresAt, 210_000);
    pruneRateBuckets(buckets, now, 0);
    assert.equal(buckets.has('slide:/api/ai/keywords:user_a'), false); // LRU cap=0 drops active

    // Re-check with maxBuckets=2 and 1 other entry so pruning only removes genuinely expired entries:
    const b2 = new Map<string, { timestamps: number[]; expiresAt: number }>();
    const l2 = createRateLimiter(2, windowMs, 'slide', {
      buckets: b2,
      maxBuckets: 2,
      nowFn: () => now,
    });
    const hit2 = (uid: string) => {
      const req = {
        path: '/api/ai/keywords',
        ip: '203.0.113.20',
        headers: {},
        socket: { remoteAddress: '203.0.113.20' },
        firebaseAuth: { uid },
      } as unknown as express.Request;
      const mock = createMockRes();
      let next = false;
      l2(req, mock.res, () => {
        next = true;
      });
      return { next, ...mock };
    };

    now = 100_000;
    assert.equal(hit2('user_a').next, true);
    now = 150_000;
    assert.equal(hit2('user_a').next, true);
    now = 165_000;
    b2.set('slide:/api/ai/keywords:old_expired', {
      timestamps: [90_000],
      expiresAt: 150_000,
    });
    // Triggers pruneRateBuckets with size 3 > maxBuckets 2 -> must drop old_expired, NOT user_a!
    assert.equal(hit2('user_b').next, true);
    assert.equal(b2.has('slide:/api/ai/keywords:old_expired'), false);
    assert.equal(b2.has('slide:/api/ai/keywords:user_a'), true);
    // And user_a still has 1 valid timestamp (150_000), so 1 request passes and the next blocks (429):
    assert.equal(hit2('user_a').next, true);
    const blocked = hit2('user_a');
    assert.equal(blocked.next, false);
    assert.equal(blocked.getStatus(), 429);
    // Retry-After is anchored to oldest valid timestamp (150_000 + 60_000 - 165_000 = 45s):
    assert.equal(blocked.getHeader('retry-after'), '45');
  });

  it('pruneRateBuckets drops oldest live entries when all entries are active above maxBuckets', () => {
    const now = 2_000_000;
    const buckets = new Map<string, { timestamps: number[]; expiresAt: number }>([
      ['k1', { timestamps: [now], expiresAt: now + 60_000 }],
      ['k2', { timestamps: [now], expiresAt: now + 60_000 }],
      ['k3', { timestamps: [now], expiresAt: now + 60_000 }],
      ['k4', { timestamps: [now], expiresAt: now + 60_000 }],
    ]);
    pruneRateBuckets(buckets, now, 2);
    assert.deepEqual([...buckets.keys()], ['k3', 'k4']);
  });

  it('strictly validates TRUST_PROXY_HOPS and ignores spoofed leftmost X-Forwarded-For', () => {
    const reqSpoofed = {
      ip: '198.51.100.42',
      headers: { 'x-forwarded-for': '1.2.3.4, 198.51.100.42' },
      socket: { remoteAddress: '10.0.0.1' },
    } as unknown as express.Request;
    assert.equal(resolveClientIp(reqSpoofed), '198.51.100.42');

    const reqFallback = {
      ip: '',
      headers: { 'x-forwarded-for': '9.9.9.9' },
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as express.Request;
    assert.equal(resolveClientIp(reqFallback), '127.0.0.1');

    assert.equal(resolveTrustProxySetting({}), false);
    assert.equal(resolveTrustProxySetting({ VERCEL: '1' }), 1);
    assert.equal(resolveTrustProxySetting({ TRUST_PROXY_HOPS: '2' }), 2);
    assert.equal(resolveTrustProxySetting({ TRUST_PROXY_HOPS: '0', VERCEL: '1' }), false);
    // Strict rejection of malformed / trailing-junk / out-of-range values:
    for (const invalid of ['2abc', '1.5', '+2', '-1', '6', '99', 'true', '01']) {
      assert.equal(
        resolveTrustProxySetting({ TRUST_PROXY_HOPS: invalid, VERCEL: '1' }),
        false,
        `expected TRUST_PROXY_HOPS="${invalid}" to be rejected`
      );
    }
  });

  it('enforces Express trust proxy=false over HTTP even when client rotates X-Forwarded-For', async () => {
    await withExpressServer(false, 2, 60_000, async (baseUrl) => {
      const r1 = await fetch(`${baseUrl}/api/ping`, {
        headers: { 'x-forwarded-for': '198.51.100.1' },
      });
      const r2 = await fetch(`${baseUrl}/api/ping`, {
        headers: { 'x-forwarded-for': '198.51.100.2' },
      });
      const r3 = await fetch(`${baseUrl}/api/ping`, {
        headers: { 'x-forwarded-for': '198.51.100.3' },
      });
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r3.status, 429);
      assert.ok(Number(r3.headers.get('retry-after')) >= 1);
      const body1 = (await r1.json()) as { ip: string };
      assert.equal(body1.ip, '127.0.0.1');
    });
  });

  it('uses rightmost trusted hop over HTTP when Express trust proxy=1 so spoofed leftmost X-Forwarded-For cannot bypass limits', async () => {
    await withExpressServer(1, 2, 60_000, async (baseUrl) => {
      // Simulate proxy appending real client IP 203.0.113.50 while attacker rotates leftmost entry:
      const r1 = await fetch(`${baseUrl}/api/ping`, {
        headers: { 'x-forwarded-for': '10.0.0.1, 203.0.113.50' },
      });
      const r2 = await fetch(`${baseUrl}/api/ping`, {
        headers: { 'x-forwarded-for': '10.0.0.2, 203.0.113.50' },
      });
      const r3 = await fetch(`${baseUrl}/api/ping`, {
        headers: { 'x-forwarded-for': '10.0.0.3, 203.0.113.50' },
      });
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r3.status, 429);
      const body1 = (await r1.json()) as { ip: string };
      assert.equal(body1.ip, '203.0.113.50');

      // Different real client IP appended by proxy gets its own bucket:
      const rOther = await fetch(`${baseUrl}/api/ping`, {
        headers: { 'x-forwarded-for': '10.0.0.1, 198.51.100.77' },
      });
      assert.equal(rOther.status, 200);
    });
  });
});
