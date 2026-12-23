# RankPilot AI — Security Release Policy & Assessment (Post-Phase 4.5)

> **Status: Assessment only — NOT production-approved.**
> This document records remaining security exposure, implemented defense-in-depth runtime mitigations, limitations, recommended release blockers, and candidate temporary risk exceptions. No risk exception is automatically approved, and this document does not declare RankPilot AI production-ready.

## 1. Remaining Production Dependency Advisories

As of the root application audit (`bun audit --prod` and `bun audit`, both identical with zero root dev-only advisories), **10 vulnerabilities (3 high, 7 moderate)** remain in transitive dependencies under `cheerio@1.2.0`:

| Package | Installed Version | Dependency Path | Advisory | Severity | Fixed Range |
| --- | --- | --- | --- | --- | --- |
| `parse5` | `7.3.0` | `cheerio@1.2.0 > parse5` | `GHSA-wp8c-jm64-5g84` (denial of service via incorrect low-surrogate pairing) | High | `>= 8.1.1` |
| `domutils` | `3.2.2` | `cheerio@1.2.0 > domutils` | `GHSA-42h4-gpjh-8xhf` (`removeSubsets()` quadratic/DoS issue) | High | `> 4.0.2` (upstream) |
| `domutils` | `3.2.2` | `cheerio@1.2.0 > domutils` | `GHSA-67qx-9g9r-35qr` (`getFeed()` DoS issue) | High | `> 4.0.2` (upstream) |
| `domutils` | `3.2.2` | `cheerio@1.2.0 > domutils` | `GHSA-qx47-vpjg-465w` (`find()`/`findAll()` traversal issue) | Moderate | `> 4.0.2` (upstream) |
| `domutils` | `3.2.2` | `cheerio@1.2.0 > domutils` | `GHSA-f3vc-4w2g-4762` (text extraction stack overflow) | Moderate | `> 4.0.2` (upstream) |
| `domutils` | `3.2.2` | `cheerio@1.2.0 > domutils` | `GHSA-5pwf-qwq7-cwxj` (`findOne()`/`existsOne()`/`getElementById()` stack overflow) | Moderate | `> 4.0.2` (upstream) |
| `domutils` | `3.2.2` | `cheerio@1.2.0 > domutils` | `GHSA-pvqx-4ghw-x6gp` (comparing positions issue) | Moderate | `> 4.0.2` (upstream) |
| `css-what` | `6.2.2` | `cheerio@1.2.0 > cheerio-select > css-what` | `GHSA-4x64-245j-54h4` (scope-escape / raw delimiter re-emission) | Moderate | `>= 8.1.0` |
| `css-what` | `6.2.2` | `cheerio@1.2.0 > cheerio-select > css-what` | `GHSA-2xp8-p559-r942` (deeply nested selector parser stack overflow) | Moderate | `>= 8.1.0` |
| `css-what` | `6.2.2` | `cheerio@1.2.0 > cheerio-select > css-what` | `GHSA-9j36-46c5-8qff` (deeply nested selector AST serialization stack overflow) | Moderate | `>= 8.1.0` |

**Total root application advisories:** **10 (3 high, 7 moderate)**. `parse5@7.3.0`, `domutils@3.2.2`, and `css-what@6.2.2` remain declared in root `bun.lock` until upstream `cheerio` releases migrate to patched versions. No incompatible major overrides are applied. `undici` is declared directly at exact version `7.30.2` (matching the existing `bun.lock` resolution without upgrading).

## 2. Runtime Defense-in-Depth Mitigations (NOT Dependency Patches)

The following controls reduce practical exploitability at runtime but **do not patch or remove** the flagged transitive packages from `bun.lock`:

### A. HTML/XML Parsing & DOM Complexity (`server/safeHtml.ts`, `server/app.ts`)
- All server-side HTML and XML parsing routes through `loadSafeHtml` using Cheerio's documented public `cheerio/slim` entry point (`htmlparser2` + `dom-serializer`), keeping `parse5` and `parse5-adapter` unreachable at runtime.
- Iterative post-parse DOM complexity caps (`enforceDomComplexityLimits`, throwing `DomComplexityError` / HTTP `413` `DOM_TOO_COMPLEX`) bound trees to `maxDepth <= 64`, `maxHtmlNodes <= 50,000`, and `maxXmlNodes <= 100,000` before downstream traversal.
- `readResponseTextWithLimit` enforces strict config validation, fast-fails oversized `Content-Length`, requires streaming `ReadableStream` bodies (no unbounded `res.text()` fallback), counts UTF-8 byte lengths, bounds stream cancellation to one timed attempt, and cleans up abort event listeners on every path.
- `stripHtmlToText` (`server/app.ts`) uses an `O(n)` single-pass angle-bracket state-machine fallback (`stripAngleBracketTagsLinear`) instead of backtracking regexes when parsing fails or exceeds DOM caps.

### B. SSRF & Socket-Connect DNS Pinning (`server/crawler.ts`)
- `isPrivateIp` blocks restricted IPv4/IPv6 ranges (RFC 1918, loopback, CGNAT, link-local/metadata, multicast, reserved, documentation, benchmarking, unspecified, ULA, site-local, NAT64, Teredo, 6to4, IPv4-compatible, IPv4-mapped IPv6 including hex and dotted-quad forms, zone IDs, and unparseable strings).
- `validatePublicHttpUrl` rejects embedded URL credentials (`username`/`password`), forbidden hostnames, and fails closed on DNS errors, empty results, or any restricted resolved address.
- `safePublicFetchWithTrace` uses Undici `Agent` with `createPinnedPublicLookup` to re-validate DNS at socket-connect time and pass only validated public IP addresses to the connector, defending against DNS rebinding (TOCTOU).

### C. WordPress Credential & Redirect Protection (`server/crawler.ts`, `server/wordpress.ts`)
- WordPress requests enforce `{ requireHttps: true }` across validation and fetch paths.
- `safePublicFetchWithTrace` enforces HTTPS for any request carrying `Authorization`, `Proxy-Authorization`, or `Cookie` headers and refuses cross-origin redirects carrying credentials, cookies, or mutation methods/bodies while permitting safe same-origin HTTPS and uncredentialed public `GET`/`HEAD` redirects.
- WordPress mutations and live publishing remain disabled.

### D. Static CSS Selector Usage
- Codebase inspection across `server/` confirms Cheerio selector calls use hardcoded static literals rather than untrusted user input or external response content.

### Explicit Limitations
1. `parse5@7.3.0`, `domutils@3.2.2`, and `css-what@6.2.2` remain present in `bun.lock` until upstream `cheerio` upgrades them.
2. Synchronous HTML/XML parsing inside a single JavaScript isolate cannot be preempted by a Promise timeout; byte and node/depth limits bound work but do not provide hard CPU isolation.
3. All untrusted markup parsing must continue routing exclusively through `server/safeHtml.ts`.

## 3. Isolated Development Tooling Vulnerabilities

`firebase-tools@15.39.0` is isolated from root `package.json` / `bun.lock` into `tools/firebase-emulator/` (with its own `package.json` and `bun.lock`). It is never installed or deployed with the Vercel production bundle.

Tooling advisories are **not concealed** and are audited separately via `bun run audit:emulator` (`bun audit --cwd tools/firebase-emulator`). The isolated tooling audit reports **27 vulnerabilities (21 high, 6 moderate)**: `tar@7.5.24, 8.1.12` (21 high, 1 moderate), `minimatch@3.1.5, 5.1.9, 6.2.3, 9.0.9, 11.0.21` (2 moderate), `glob@10.5.0, 14.0.9` (1 moderate), `@opentelemetry/core@1.30.1` (1 moderate), and `uuid@9.0.1` (1 moderate).

- **Exposure profile**: Runs only locally or in CI against `firebase.json` and `demo-rankpilot-rules-test` (`127.0.0.1:8080`). Never exposed to untrusted public traffic or untrusted tar archives at runtime.
- **Guardrail**: Both Firestore rules test suites execute `scripts/emulatorGuard.ts` (`assertIsolatedEmulatorEnv`), rejecting any non-loopback emulator host or non-`demo-*` project ID.

## 4. Distributed Rate-Limiting Limitations

- Current Express rate limiters (`server/app.ts`) use per-process in-memory sliding-window `Map` buckets with bounded eviction (`MAX_RATE_BUCKETS = 3000`), strict `TRUST_PROXY_HOPS` validation (`/^[0-5]$/`), and safe client IP resolution.
- **Limitation**: On Vercel serverless functions, cold starts and horizontal scaling create independent memory spaces, so in-memory rate limits are **best-effort per warm isolate only** and do **not** enforce a globally consistent quota across concurrent instances or regions.
- Before high-traffic or public production launch, enforce distributed rate limiting at the edge (e.g., Vercel Firewall/WAF or a shared atomic store such as Redis/KV).

## 5. Recommended Release Blockers vs. Candidate Temporary Risk Exceptions

### Recommended Release Blockers (Must Complete Before Production)
1. **Firestore Rules Emulator Verification**: The exact received active and candidate rules files independently passed all 33 and 39 groups, respectively, against `demo-rankpilot-rules-test` using Node 24.24.0 and Java 21 on December 23, 2026. This is emulator-only evidence, not production approval; live staging acceptance remains pending.
2. **Staging & Live Browser Acceptance Testing**: End-to-end verification in a non-production staging environment on Node `24.x` covering live auth, `/dashboard` rendering (confirming Phase 4.5 React hook-order fix in-browser), light/dark responsive UI, live Gemini calls, GSC OAuth & GA4 read paths, and WordPress read-only sync.
3. **Distributed Rate Limiting Decision**: Configure edge/WAF rate limiting or a shared distributed store, or formally document reduced abuse-protection scope for controlled beta.
4. **Deferred Security Controls & Rules Promotion**: Keep candidate authoritative rules, deferred Firebase Admin SDK secrets (`FIREBASE_ADMIN_AUTH_MODE="disabled"`), credential migration (`WP_CREDENTIAL_STORAGE_MODE="legacy"`, `VAULT_V2_WRITES_ENABLED="false"`), and live WordPress publishing gated until explicitly reviewed and approved.

### Candidate Temporary Risk Exceptions (Require Explicit Sign-Off — NOT Auto-Approved)
1. **`parse5@7.3.0` (`GHSA-wp8c-jm64-5g84`)**: Candidate time-bounded exception *only* while `cheerio/slim` remains the sole parser entry point and an upstream `cheerio` upgrade watch is active.
2. **`domutils@3.2.2` (2 high, 4 moderate — `GHSA-42h4-gpjh-8xhf`, `GHSA-67qx-9g9r-35qr`, `GHSA-qx47-vpjg-465w`, `GHSA-f3vc-4w2g-4762`, `GHSA-5pwf-qwq7-cwxj`, `GHSA-pvqx-4ghw-x6gp`)**: Candidate time-bounded exception *only* while byte limits and iterative DOM complexity caps (`maxDepth <= 64`, `maxHtmlNodes <= 50,000`, `maxXmlNodes <= 100,000`) remain enforced in `server/safeHtml.ts` and callers avoid vulnerable helpers (`getFeed`, `removeSubsets`) on untrusted input.
3. **`css-what@6.2.2` (`GHSA-4x64-245j-54h4`, `GHSA-2xp8-p559-r942`, `GHSA-9j36-46c5-8qff`)**: Candidate time-bounded exception *only* while all Cheerio selectors remain hardcoded literals with zero untrusted selector input.
4. **Isolated `tools/firebase-emulator/` advisories (`firebase-tools@15.39.0`)**: Candidate dev/CI-only exception *only* while tooling stays excluded from production installs/deploys, runs strictly in local/CI loopback emulator tests, and never processes untrusted archives.


## Staging-only overlay checkpoint — December 23, 2026

- The four later user-supplied files (active rules, candidate rules, crawler, and security hardening tests) are copied byte-for-byte into this overlay. The IPv6 classifier now permits only 2000::/3 minus conservative special-purpose ranges; the targeted security tests passed 17/17. Both strict rules emulator suites passed (33 and 39 groups); 12 affected-module tests and TypeScript passed.
- This branch targets Firebase project `rankpilot-ai-staging`, database `(default)`. Web app configuration and Vercel auth proxy point to the staging Firebase domain. The Vercel production build guard rejects the staging project configuration; restore the original production configuration and rewrite before any eventual release.
- This is a staging upload overlay, not a production merge candidate. The production project, production named database, production environment variables, and deployed application must remain unchanged. A browser-based staging test with a verified email/password test user is still required.
- Earlier application regression result: 227/227. Real Gemini, GSC, GA4 and WordPress integration still require separately scoped staging credentials and acceptance tests; do not reuse production secrets or activate Admin, vault v2, credential migration, or WordPress live publishing.
- Residual dependency advisories and distributed rate limiting remain release blockers. Some revision fields' explicit integer-type guard parity still requires final review before production. The production-relevant rules files are unchanged from the independently tested version; only this document is updated to describe the observed results.

- Staging uses a separate default database and cannot satisfy production-binding authoritative credential fixture assertions directly. A stage-only `scripts/run-staging-tests.mjs` supplies synthetic canonical binding identifiers and a deliberately invalid API key to the test subprocess only, removing configured Admin key paths. With that isolation, all 227 regression assertions passed. No assertion was weakened; default-database authoritative-mode protections remain intact. Restore the normal production test command when the staging-specific configuration is removed.
