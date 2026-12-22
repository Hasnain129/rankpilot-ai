# RankPilot AI — Security Release Policy & Assessment (Phase 4.3.2)

> **Status: Assessment only — NOT production-approved.**
> This document records remaining security exposure, implemented mitigations, limitations, recommended release blockers, and candidate temporary risk exceptions. No risk exception is automatically approved, and this document does not declare RankPilot AI production-ready.

## 1. Remaining Production Dependency Advisories

As of the Phase 4.3.2 root application audit (`bun audit --prod` and `bun audit`, both identical with zero root dev-only advisories):

| Package | Installed Version | Dependency Path | Advisory | Severity | Fixed Range |
| --- | --- | --- | --- | --- | --- |
| `parse5` | `7.3.0` | `cheerio@1.2.0 > parse5` | `GHSA-wp8c-jm64-5g84` (denial of service via incorrect low-surrogate pairing) | High | `>= 8.1.1` |
| `css-what` | `6.2.2` | `cheerio@1.2.0 > cheerio-select > css-what` | `GHSA-4x64-245j-54h4` (scope-escape / raw delimiter re-emission) | Moderate | `>= 8.1.0` |
| `css-what` | `6.2.2` | `cheerio@1.2.0 > cheerio-select > css-what` | `GHSA-2xp8-p559-r942` (deeply nested selector parser stack overflow) | Moderate | `>= 8.1.0` |
| `css-what` | `6.2.2` | `cheerio@1.2.0 > cheerio-select > css-what` | `GHSA-9j36-46c5-8qff` (deeply nested selector AST serialization stack overflow) | Moderate | `>= 8.1.0` |

**Total root application advisories:** 4 (1 high, 3 moderate). `parse5@7.3.0` and `css-what@6.2.2` remain declared in root `bun.lock` until an upstream `cheerio` release migrates to `parse5 >= 8.1.1` and `css-what >= 8.1.0`. No incompatible major overrides are applied.

## 2. Runtime Parser Mitigation & Limitations

- **Implemented mitigation**: All server-side HTML and XML parsing routes through `loadSafeHtml` in `server/safeHtml.ts`, which imports Cheerio's documented public `cheerio/slim` entry point. `cheerio/slim` binds `htmlparser2` + `dom-serializer` exclusively for both HTML and XML and never imports `parse5` or `parse5-adapter` at runtime, without relying on the internal `_useHtmlParser2` flag.
- **Response bounds**: All external HTTP response reads in crawler, sitemap, robots, WordPress, and Search Console paths use `readResponseTextWithLimit` (`server/safeHtml.ts`), which enforces strict finite config validation, fast-fails oversized `Content-Length` headers, requires a streaming `ReadableStream` body (no unbounded `res.text()` fallback), counts decompressed UTF-8 chunk byte lengths, performs at most one time-bounded stream cancellation, and removes all abort event listeners on every completion and error path.
- **Explicit limitations**:
  1. `parse5@7.3.0` is **not** removed from `bun.lock` — runtime bypass is a defense-in-depth mitigation, not a package patch.
  2. Synchronous HTML/XML parsing inside a single JavaScript isolate cannot be preempted by a Promise timeout; byte limits bound input size linearly but do not provide hard CPU isolation against pathological inputs.
  3. All callers passing markup to `loadSafeHtml` must continue to route through `server/safeHtml.ts` to keep `parse5` unreachable.

## 3. Static CSS Selector Exposure (`css-what@6.2.2`)

- A codebase scan across `server/` confirms every Cheerio selector argument (`$(...)`) is a hardcoded static literal (e.g., `'img'`, `'a[href]'`, `'script[type="application/ld+json"]'`, `'meta[name="description"]'`, `'sitemap > loc'`, `'url > loc'`, `'script, style, noscript, svg'`).
- No untrusted user input or external response content is interpolated into CSS selector strings.
- Residual exposure is therefore low at runtime, though `css-what@6.2.2` remains flagged until upstream `cheerio` / `cheerio-select` / `css-select` upgrade past `8.1.0`.

## 4. Isolated Development Tooling Vulnerabilities

`firebase-tools@15.39.0` has been isolated from root `package.json` / `bun.lock` into `tools/firebase-emulator/` (with its own `package.json` and `bun.lock`). It is never installed or deployed with the Vercel production bundle.

Tooling advisories are **not concealed** and are audited separately via `bun run audit:emulator` (`bun audit --cwd tools/firebase-emulator`). The Phase 4.3.2 isolated tooling audit reports **27 vulnerabilities (21 high, 6 moderate)**: `tar@7.5.24, 8.1.12` (21 high, 1 moderate), `minimatch@3.1.5, 5.1.9, 6.2.3, 9.0.9, 11.0.21` (2 moderate), `glob@10.5.0, 14.0.9` (1 moderate), `@opentelemetry/core@1.30.1` (1 moderate), and `uuid@9.0.1` (1 moderate).

- **Exposure profile**: Runs only locally or in CI against `firebase.json` and `demo-rankpilot-rules-test` (`127.0.0.1:8080`). Never exposed to untrusted public traffic or untrusted tar archives at runtime.
- **Guardrail**: Both Firestore rules test suites execute `scripts/emulatorGuard.ts` (`assertIsolatedEmulatorEnv`), rejecting any non-loopback emulator host or non-`demo-*` project ID.

## 5. Distributed Rate-Limiting Limitations

- Current Express rate limiters (`server/app.ts`) use per-process in-memory sliding-window `Map` buckets with bounded oldest/LRU eviction (`MAX_RATE_BUCKETS = 3000`), strict `TRUST_PROXY_HOPS` validation (`/^[0-5]$/`), and safe client IP resolution.
- **Limitation**: On Vercel serverless functions, cold starts and horizontal scaling create independent memory spaces, so in-memory rate limits are **best-effort per warm isolate only** and do **not** enforce a globally consistent quota across concurrent instances or regions.
- Before high-traffic or public production launch, enforce distributed rate limiting at the edge (e.g., Vercel Firewall/WAF or a shared atomic store such as Redis/KV).

## 6. Recommended Release Blockers vs. Candidate Temporary Risk Exceptions

### Recommended Release Blockers (Must Complete Before Production)
1. **Node.js `24.x` + Java `21+` Firestore Rules Emulator Verification**: Execute `bun run test:rules` and `bun run test:rules:candidate` cleanly against `demo-rankpilot-rules-test` (currently blocked in this container due to missing Java and Node `22.24.0` vs target `24.x`).
2. **Staging Acceptance Testing**: End-to-end verification in a non-production staging environment covering live auth, light/dark responsive UI, live Gemini calls, GSC OAuth & GA4 read paths, WordPress read-only sync, and Vercel runtime behavior on Node `24.x`.
3. **Distributed Rate Limiting Decision**: Configure edge/WAF rate limiting or a shared distributed store, or formally document reduced abuse-protection scope for controlled beta.
4. **Deferred Security Controls & Rules Promotion**: Keep candidate authoritative rules, Admin SDK hardening, and credential migration gated until explicitly reviewed and approved post-emulator verification.

### Candidate Temporary Risk Exceptions (Require Explicit Sign-Off — NOT Auto-Approved)
1. **`parse5@7.3.0` (`GHSA-wp8c-jm64-5g84`)**: Candidate time-bounded exception *only* while `cheerio/slim` remains the sole parser entry point (runtime bypass verified), all untrusted parsing stays bounded by `server/safeHtml.ts`, and an upstream `cheerio` upgrade watch is active. Re-evaluate on every `cheerio` release.
2. **`css-what@6.2.2` (`GHSA-4x64-245j-54h4`, `GHSA-2xp8-p559-r942`, `GHSA-9j36-46c5-8qff`)**: Candidate time-bounded exception *only* while all Cheerio selectors remain hardcoded literals with zero untrusted selector input.
3. **Isolated `tools/firebase-emulator/` advisories (`firebase-tools@15.39.0`)**: Candidate dev/CI-only exception *only* while tooling stays excluded from production installs/deploys, runs strictly in local/CI loopback emulator tests, and never processes untrusted archives. Track upstream `firebase-tools@16+` migration once Java `25` is standardized.
