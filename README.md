# RankPilot AI

SEO workspace and content automation platform built with React, Vite, Express, TypeScript, Firebase, and Gemini.

## Architecture & Hosting

- **Intended production platform**: **Vercel** (`vercel.json` routes `/api/(.*)` to `api/index.ts`, which exports the Express app from `server/app.ts`; static assets build to `dist/`).
- **Standalone runtime-only installation** (`bun run start` using `tsx server.ts`) is **not** currently the intended production deployment path, so `tsx` intentionally remains in `devDependencies`.

## Requirements

- **Bun** (canonical package manager — `bun.lock` is the single source of truth; do not generate `package-lock.json`).
- **Node.js `24.x`** (configured in `package.json` and `tools/firebase-emulator/package.json` `engines`).
- **Java `21+` (recommended `25`)** — required by isolated `firebase-tools@15.39.0` for the local Firestore emulator (`MIN_SUPPORTED_JAVA_MAJOR_VERSION = 21`; Java `< 25` triggers a deprecation notice ahead of `firebase-tools@16`).
- **Firebase CLI (isolated)**: exact-pinned at `firebase-tools@15.39.0` inside `tools/firebase-emulator/` with its own `bun.lock`, completely separated from the root application dependency tree.

## Setup

```bash
bun install --frozen-lockfile
bun install --frozen-lockfile --cwd tools/firebase-emulator
cp .env.example .env
```

Configure server-side environment variables in `.env` (never prefix private keys with `VITE_`). For `CREDENTIALS_ENCRYPTION_KEY`, provide the canonical Base64 encoding of exactly 32 random bytes (44 characters, no whitespace), for example:

```bash
openssl rand -base64 32
```

## Development & Build

```bash
bun run dev        # Start Express + Vite dev server on port 3000
bun run build      # Build frontend bundle to dist/
bun run typecheck  # Run TypeScript check (tsc --noEmit)
bun run lint       # Alias for tsc --noEmit
```

## Full Reproducible Verification Procedure (Node 24 + Bun + Java 21+)

Execute all 10 steps in order using an isolated demo project (`demo-rankpilot-rules-test`) — never against a production Firebase project:

```bash
bun install --frozen-lockfile                               # 1. App dependencies (frozen)
bun install --frozen-lockfile --cwd tools/firebase-emulator # 2. Isolated emulator CLI (frozen)
bun run typecheck                                           # 3. TypeScript check
bun run build                                               # 4. Production Vite build
bun run test                                                # 5. Application regression suite
bun run test:rules                                          # 6. Active firestore.rules emulator tests
bun run test:rules:candidate                                # 7. Candidate authoritative rules emulator tests
bun run audit:prod                                          # 8. App production dependency audit
bun run audit:app                                           # 9. App full dependency audit
bun run audit:emulator                                      # 10. Isolated emulator tooling audit
```

A verification-only workflow template is also available at `.github/workflows/verify.yml` (does not deploy, access secrets, or touch production Firebase).

> Firestore rules tests always execute the root `firebase.json` config against the loopback emulator (`127.0.0.1:8080`) with project ID `demo-rankpilot-rules-test` and fail fast if redirected outside loopback or a `demo-*` project ID.

## Security Release Assessment

See [`SECURITY_RELEASE_POLICY.md`](./SECURITY_RELEASE_POLICY.md) for remaining dependency advisories, runtime parser mitigations and limits, distributed rate-limiting limitations, release blockers, and candidate temporary risk exceptions.
