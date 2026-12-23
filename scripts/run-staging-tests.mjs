// Stage-only test runner. Production-binding security suites intentionally test the
// canonical production project/named DB in synthetic mocks. Never use this fixture
// for a running app, deployment, rules publish, or real Firebase requests.
import { spawnSync } from 'node:child_process';
const env = { ...process.env };
for (const key of [
  'FIREBASE_SERVICE_ACCOUNT_JSON', 'FIREBASE_ADMIN_CLIENT_EMAIL',
  'FIREBASE_ADMIN_PRIVATE_KEY', 'FIREBASE_ADMIN_PROJECT_ID',
  'GOOGLE_APPLICATION_CREDENTIALS'
]) delete env[key];
env.FIREBASE_PROJECT_ID = 'gen-lang-client-0459883385';
env.FIREBASE_DATABASE_ID = 'ai-studio-2b954cbc-9b3e-4ce8-a9f5-4602e7604441';
env.FIREBASE_API_KEY = 'synthetic-test-fixture-not-a-real-key';
const tests = process.argv.slice(2);
const args = ['--import', 'tsx', '--test', '--test-concurrency=2', '--test-reporter=spec', ...(tests.length ? tests : ['tests/*.test.ts'])];
const result = spawnSync(process.execPath, args, { env, stdio: 'inherit' });
if (result.error) {
  console.error('Unable to start staging synthetic test runner:', result.error.message);
  process.exitCode = 1;
} else {
  process.exitCode = result.status ?? 1;
}
