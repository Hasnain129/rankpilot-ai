// Permanent regression test suite for Phase C.3D:
// Safe Bounded Credential Relocation Tooling, Inventory Classification,
// Dry-Run Default & Strict Freeze/Generation/Target Confirmations,
// v1 Key-Source Preservation vs v2 AAD Collection Re-Binding,
// Idempotency, Corrupt/Conflicting/Orphaned Fail-Closed Handling,
// Exclusive Worker Lease, Concurrent Timestamp/Unfreeze Aborts,
// Bounded Batch Checkpointing/Resumption, and CLI Safeguards.
// Uses ephemeral synthetic keys and mocked Admin Firestore adapter only.
// Run with: npx tsx --test tests/credential-relocation.test.ts
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { getFirebaseConfig } from '../server/firebaseAuth.ts';
import { DEFAULT_FIRESTORE_DATABASE_ID, FirebaseAdminError } from '../server/firebaseAdmin.ts';
import {
  encryptSecretsV1,
  encryptSecretsV2,
  getCiphertextVersion,
} from '../server/cryptoVault.ts';
import {
  CredentialMaintenanceError,
  MAINTENANCE_SERVER_TIMESTAMP_SENTINEL,
  SYSTEM_MAINTENANCE_COLLECTION,
  WP_CREDENTIAL_RELOCATION_COMPLETION_DOC_ID,
  abortCredentialCutoverFreeze,
  inspectDurableMaintenanceState,
  transitionCredentialMaintenanceState,
} from '../server/credentialMaintenance.ts';
import {
  CredentialRelocationError,
  WP_CREDENTIAL_RELOCATION_PROGRESS_DOC_ID,
  renewRelocationLease,
  runCredentialRelocation,
  scanCredentialRelocationInventory,
  validateLegacyWriterShutdownEvidence,
  validateOperatorAuthorizationEvidence,
  verifyRelocationCutoverCompletion,
  type LegacyWriterShutdownVerifier,
  type RelocationFirestoreAdapter,
  type RelocationOperatorAuthBinding,
  type RelocationOperatorAuthorizationVerifier,
  type RelocationRuntimeOptions,
} from '../server/credentialRelocation.ts';
import {
  DELETE_FIELD_SENTINEL,
  SERVER_TIMESTAMP_SENTINEL,
  readAuthorizedConnection,
  type AdminDocSnapshot,
  type AdminTransactionHandle,
  type ExactFirestoreTimestamp,
  type WpCredentialStorageRuntimeOptions,
} from '../server/wpCredentialStore.ts';
import {
  AuthoritativeReadinessError,
  createAuthoritativeReadinessEngine,
  resetDefaultAuthoritativeReadinessForTest,
  validateClientRuleProbeEvidence,
  type RestrictedClientRuleVerifier,
} from '../server/authoritativeReadiness.ts';
import {
  parseRelocationCliArgs,
  runRelocationCli,
  sanitizeRelocationCliError,
} from '../scripts/migrate-wp-credentials.ts';

const FIREBASE_CFG = getFirebaseConfig();
const PROJECT_ID = FIREBASE_CFG.projectId;
const DATABASE_ID = FIREBASE_CFG.firestoreDatabaseId;

const TEST_GEMINI_KEY = 'synthetic-gemini-v1-key-c3d';
const TEST_DEDICATED_KEY = crypto.randomBytes(32).toString('base64');

interface StoredRecord {
  data: Record<string, unknown>;
  updateTime: ExactFirestoreTimestamp | null;
}

function cloneRecord(obj: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(obj)) as Record<string, unknown>;
}

function materializeSentinels(
  incoming: Record<string, unknown>,
  txNow: ExactFirestoreTimestamp
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(incoming)) {
    if (v === SERVER_TIMESTAMP_SENTINEL || v === MAINTENANCE_SERVER_TIMESTAMP_SENTINEL) {
      out[k] = { ...txNow };
    } else if (v === DELETE_FIELD_SENTINEL) {
      continue;
    } else if (v !== undefined) {
      out[k] = JSON.parse(JSON.stringify(v));
    }
  }
  return out;
}

class SyntheticRelocationFirestoreStore implements RelocationFirestoreAdapter {
  readonly projectId: string;
  readonly databaseId: string;
  private collections = new Map<string, Map<string, StoredRecord>>();
  private tickSec = 1_765_800_000;
  private tickNano = 100_000;
  txCount = 0;
  listCalls: Array<{ collection: string; afterDocId: string | null | undefined; limit: number }> = [];

  constructor(projectId = PROJECT_ID, databaseId = DATABASE_ID) {
    this.projectId = projectId;
    this.databaseId = databaseId;
  }

  private getCol(name: string): Map<string, StoredRecord> {
    let m = this.collections.get(name);
    if (!m) {
      m = new Map<string, StoredRecord>();
      this.collections.set(name, m);
    }
    return m;
  }

  nextTimestamp(): ExactFirestoreTimestamp {
    this.tickNano += 1000;
    return { seconds: this.tickSec, nanoseconds: this.tickNano };
  }

  seed(
    collectionPath: string,
    docId: string,
    data: Record<string, unknown>,
    updateTime: ExactFirestoreTimestamp | null = this.nextTimestamp()
  ) {
    this.getCol(collectionPath).set(docId, {
      data: cloneRecord(data),
      updateTime: updateTime ? { ...updateTime } : null,
    });
  }

  readRaw(collectionPath: string, docId: string): StoredRecord | null {
    const rec = this.getCol(collectionPath).get(docId);
    if (!rec) return null;
    return {
      data: cloneRecord(rec.data),
      updateTime: rec.updateTime ? { ...rec.updateTime } : null,
    };
  }

  async getDoc<T = Record<string, unknown>>(
    collectionPath: string,
    docId: string
  ): Promise<AdminDocSnapshot<T>> {
    const rec = this.getCol(collectionPath).get(docId);
    if (!rec) {
      return { exists: false, id: docId, updateTime: null, data: null };
    }
    return {
      exists: true,
      id: docId,
      updateTime: rec.updateTime ? { ...rec.updateTime } : null,
      data: cloneRecord(rec.data) as T,
    };
  }

  async listDocIds(
    collectionPath: string,
    params: { afterDocId?: string | null; limit: number }
  ): Promise<string[]> {
    this.listCalls.push({ collection: collectionPath, afterDocId: params.afterDocId, limit: params.limit });
    const sorted = Array.from(this.getCol(collectionPath).keys()).sort();
    const filtered = params.afterDocId
      ? sorted.filter((id) => id > params.afterDocId!)
      : sorted;
    return filtered.slice(0, params.limit);
  }

  async runTransaction<R>(fn: (tx: AdminTransactionHandle) => Promise<R>): Promise<R> {
    this.txCount += 1;
    const txNow = this.nextTimestamp();
    const pendingWrites: Array<
      | { op: 'set'; col: string; id: string; data: Record<string, unknown> }
      | { op: 'update'; col: string; id: string; data: Record<string, unknown> }
      | { op: 'delete'; col: string; id: string }
    > = [];

    const handle: AdminTransactionHandle = {
      get: async <T = Record<string, unknown>>(collectionPath: string, docId: string) =>
        this.getDoc<T>(collectionPath, docId),
      set: (collectionPath, docId, data) => {
        pendingWrites.push({ op: 'set', col: collectionPath, id: docId, data });
      },
      update: (collectionPath, docId, data) => {
        pendingWrites.push({ op: 'update', col: collectionPath, id: docId, data });
      },
      delete: (collectionPath, docId) => {
        pendingWrites.push({ op: 'delete', col: collectionPath, id: docId });
      },
    };

    const result = await fn(handle);

    const staged = new Map<string, Map<string, StoredRecord>>();
    for (const [k, m] of this.collections.entries()) {
      const cloneMap = new Map<string, StoredRecord>();
      for (const [dk, dv] of m.entries()) {
        cloneMap.set(dk, {
          data: cloneRecord(dv.data),
          updateTime: dv.updateTime ? { ...dv.updateTime } : null,
        });
      }
      staged.set(k, cloneMap);
    }

    for (const w of pendingWrites) {
      let colMap = staged.get(w.col);
      if (!colMap) {
        colMap = new Map<string, StoredRecord>();
        staged.set(w.col, colMap);
      }
      if (w.op === 'delete') {
        colMap.delete(w.id);
      } else if (w.op === 'set') {
        colMap.set(w.id, {
          data: materializeSentinels(w.data, txNow),
          updateTime: { ...txNow },
        });
      } else if (w.op === 'update') {
        const existing = colMap.get(w.id);
        if (!existing) {
          throw new Error(`Cannot update non-existent doc ${w.col}/${w.id}`);
        }
        const merged = cloneRecord(existing.data);
        for (const [k, v] of Object.entries(w.data)) {
          if (v === DELETE_FIELD_SENTINEL) {
            delete merged[k];
          } else if (v === SERVER_TIMESTAMP_SENTINEL || v === MAINTENANCE_SERVER_TIMESTAMP_SENTINEL) {
            merged[k] = { ...txNow };
          } else if (v !== undefined) {
            merged[k] = JSON.parse(JSON.stringify(v));
          }
        }
        colMap.set(w.id, {
          data: merged,
          updateTime: { ...txNow },
        });
      }
    }

    this.collections = staged;
    return result;
  }
}

async function enterCutoverFrozen(store: SyntheticRelocationFirestoreStore): Promise<number> {
  const step1 = await transitionCredentialMaintenanceState({
    adapter: store,
    operatorAuthorized: true,
    operatorId: 'reloc-operator',
    targetState: 'maintenance_read_only',
    expectedGeneration: 0,
    reason: 'Prepare credential relocation',
  });
  const step2 = await transitionCredentialMaintenanceState({
    adapter: store,
    operatorAuthorized: true,
    operatorId: 'reloc-operator',
    targetState: 'cutover_frozen',
    expectedGeneration: step1.generation,
    reason: 'Exclusive cutover window',
  });
  return step2.generation;
}

const TEST_ADMIN_FINGERPRINT = 'c3_test_admin_credential_fingerprint_abc12345';

function makeOperatorAuth(operatorId = 'reloc-ops'): RelocationOperatorAuthBinding {
  return {
    authMethod: 'iam_admin_cli',
    authorizedBy: operatorId,
    credentialFingerprint: TEST_ADMIN_FINGERPRINT,
    verifiedAtMs: Date.now(),
  };
}

function makeAuthExecOptions(extra?: RelocationRuntimeOptions): RelocationRuntimeOptions {
  return {
    storageMode: 'authoritative',
    legacyWritersShutdownVerified: true,
    rulesCutoverVerified: true,
    allowSyntheticOperatorAuthForTest: true,
    isProduction: false,
    ...extra,
  };
}

async function createAuthoritativeReadOpts(
  store: SyntheticRelocationFirestoreStore,
  vaultRuntimeOptions: { geminiKey?: string; dedicatedKey?: string }
): Promise<WpCredentialStorageRuntimeOptions> {
  const engine = createAuthoritativeReadinessEngine({
    ttlMs: 30_000,
    expectedProjectId: PROJECT_ID,
    expectedDatabaseId: DATABASE_ID,
  });
  const verifier: RestrictedClientRuleVerifier = {
    verifierId: 'c3d_test_rule_verifier',
    isConfigured: true,
    isSynthetic: true,
    verifyClientRulesCutover: async ({ projectId, databaseId, attemptId }) => ({
      authContextType: 'verified_non_admin_client',
      projectId,
      databaseId,
      attemptId,
      wpConnectionSecretsDenied: true,
      wpConnectionsClientWriteDenied: true,
      verifierId: 'c3d_test_rule_verifier',
      checkedAtMs: Date.now(),
    }),
  };
  await engine.ensureReady({
    storageMode: 'authoritative',
    adminConfigValid: true,
    adminNamedDatabaseEnforced: true,
    adminErrorCode: 'ok',
    binding: {
      appName: 'rankpilot-synthetic',
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      credentialFingerprint: 'synthetic-c3d',
      emulatorHost: null,
      expectedProjectId: PROJECT_ID,
      expectedDatabaseId: DATABASE_ID,
      isProduction: false,
    },
    connectivityProbe: async () => {},
    clientRuleVerifier: verifier,
    isProduction: false,
  });
  return {
    storageMode: 'authoritative',
    adminStore: store,
    readinessEngine: engine,
    readinessOptions: {
      ttlMs: 30_000,
      expectedProjectId: PROJECT_ID,
      expectedDatabaseId: DATABASE_ID,
      connectivityProbe: async () => {},
      clientRuleVerifier: verifier,
    },
    vaultRuntimeOptions: {
      geminiKey: vaultRuntimeOptions.geminiKey,
      dedicatedKey: vaultRuntimeOptions.dedicatedKey,
    },
    isProduction: false,
  };
}

afterEach(() => {
  resetDefaultAuthoritativeReadinessForTest();
});

describe('Phase C.3D — Safe Credential Relocation Tooling', () => {
  it('1. Defaults to dry-run with zero writes and enforces freeze, generation, operator, project, and named DB gates for live execution', async () => {
    const store = new SyntheticRelocationFirestoreStore();
    const uid = 'user_c3d_1';
    const cipherV1 = encryptSecretsV1(
      { wpUsername: 'u1', wpAppPassword: 'super-secret-password-c3d', wcConsumerKey: '', wcConsumerSecret: '' },
      { geminiKey: TEST_GEMINI_KEY }
    );
    store.seed('websites', 'site_a', { ownerId: uid, url: 'https://a.example' });
    store.seed('wpConnections', 'site_a', {
      ownerId: uid,
      websiteId: 'site_a',
      siteUrl: 'https://a.example',
      wpUsername: 'u1',
      seoPlugin: 'yoast',
      hasWpAppPassword: true,
      hasWcKeys: false,
      encryptedSecrets: cipherV1,
      status: 'connected',
    });

    // Default runCredentialRelocation (dryRun omitted -> defaults true): zero mutations!
    const dryReport = await runCredentialRelocation({
      adapter: store,
      options: { vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY } },
    });
    assert.equal(dryReport.dryRun, true);
    assert.equal(dryReport.executed, false);
    assert.equal(dryReport.mutatedCount, 0);
    assert.equal(dryReport.counts.pending_relocation, 1);
    assert.equal(store.txCount, 0);
    assert.equal(store.readRaw('wpConnectionSecrets', 'site_a'), null);

    // Live execution rejected when not operatorAuthorized
    await assert.rejects(
      () =>
        runCredentialRelocation({
          adapter: store,
          dryRun: false,
          operatorAuthorized: false,
          expectedProjectId: PROJECT_ID,
          expectedDatabaseId: DATABASE_ID,
          expectedMaintenanceGeneration: 1,
        }),
      (err: unknown) =>
        err instanceof CredentialRelocationError &&
        err.code === 'RELOCATION_CONFIRMATION_REQUIRED'
    );

    // Live execution rejected when targeting (default) DB or wrong project
    await assert.rejects(
      () =>
        runCredentialRelocation({
          adapter: store,
          dryRun: false,
          operatorAuthorized: true,
          operatorId: 'ops',
          operatorAuth: makeOperatorAuth('ops'),
          expectedProjectId: PROJECT_ID,
          expectedDatabaseId: DEFAULT_FIRESTORE_DATABASE_ID,
          expectedMaintenanceGeneration: 1,
          options: makeAuthExecOptions(),
        }),
      (err: unknown) =>
        err instanceof CredentialRelocationError && err.code === 'RELOCATION_TARGET_MISMATCH'
    );

    // Default DB adapter always blocked
    const defaultDbStore = new SyntheticRelocationFirestoreStore(PROJECT_ID, DEFAULT_FIRESTORE_DATABASE_ID);
    await assert.rejects(
      () => runCredentialRelocation({ adapter: defaultDbStore }),
      (err: unknown) =>
        err instanceof FirebaseAdminError && err.code === 'ADMIN_DEFAULT_DATABASE_FORBIDDEN'
    );

    // Live execution rejected when maintenance doc missing or in active/read_only state (must be cutover_frozen)
    await assert.rejects(
      () =>
        runCredentialRelocation({
          adapter: store,
          dryRun: false,
          operatorAuthorized: true,
          operatorId: 'ops',
          operatorAuth: makeOperatorAuth('ops'),
          expectedProjectId: PROJECT_ID,
          expectedDatabaseId: DATABASE_ID,
          expectedMaintenanceGeneration: 1,
          options: makeAuthExecOptions(),
        }),
      (err: unknown) =>
        err instanceof CredentialMaintenanceError && err.code === 'MAINTENANCE_STATE_UNAVAILABLE'
    );

    const activeStep = await transitionCredentialMaintenanceState({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'ops',
      targetState: 'active',
      expectedGeneration: 0,
      reason: 'Seed active',
    });
    const roStep = await transitionCredentialMaintenanceState({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'ops',
      targetState: 'maintenance_read_only',
      expectedGeneration: activeStep.generation,
      reason: 'Stage read only',
    });

    await assert.rejects(
      () =>
        runCredentialRelocation({
          adapter: store,
          dryRun: false,
          operatorAuthorized: true,
          operatorId: 'ops',
          operatorAuth: makeOperatorAuth('ops'),
          expectedProjectId: PROJECT_ID,
          expectedDatabaseId: DATABASE_ID,
          expectedMaintenanceGeneration: roStep.generation,
          options: makeAuthExecOptions(),
        }),
      (err: unknown) =>
        err instanceof CredentialRelocationError && err.code === 'RELOCATION_NOT_FROZEN'
    );

    // Wrong generation even while cutover_frozen rejected
    const frozenStep = await transitionCredentialMaintenanceState({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'ops',
      targetState: 'cutover_frozen',
      expectedGeneration: roStep.generation,
      reason: 'Freeze',
    });
    await assert.rejects(
      () =>
        runCredentialRelocation({
          adapter: store,
          dryRun: false,
          operatorAuthorized: true,
          operatorId: 'ops',
          operatorAuth: makeOperatorAuth('ops'),
          expectedProjectId: PROJECT_ID,
          expectedDatabaseId: DATABASE_ID,
          expectedMaintenanceGeneration: frozenStep.generation - 1,
          options: makeAuthExecOptions(),
        }),
      (err: unknown) =>
        err instanceof CredentialRelocationError && err.code === 'RELOCATION_GENERATION_MISMATCH'
    );
  });

  it('2. Accurately classifies all 6 inventory categories and leaks zero plaintext credentials, ciphertexts, or keys in reports', async () => {
    const store = new SyntheticRelocationFirestoreStore();
    const uid = 'owner_inv';
    const rawSecretA = 'ULTRA_SECRET_WP_PASSWORD_12345';
    const cipherPending = encryptSecretsV1(
      { wpUsername: 'admin1', wpAppPassword: rawSecretA, wcConsumerKey: '', wcConsumerSecret: '' },
      { geminiKey: TEST_GEMINI_KEY }
    );
    const cipherCleanSecret = encryptSecretsV2(
      { wpUsername: 'admin2', wpAppPassword: 'p2', wcConsumerKey: '', wcConsumerSecret: '' },
      { projectId: PROJECT_ID, databaseId: DATABASE_ID, collection: 'wpConnectionSecrets', documentId: 'site_clean', ownerId: uid },
      { dedicatedKey: TEST_DEDICATED_KEY }
    );
    const cipherResidueSecret = encryptSecretsV1(
      { wpUsername: 'admin3', wpAppPassword: 'p3', wcConsumerKey: '', wcConsumerSecret: '' },
      { geminiKey: TEST_GEMINI_KEY }
    );
    const cipherResidueLegacy = encryptSecretsV1(
      { wpUsername: 'admin3', wpAppPassword: 'p3', wcConsumerKey: '', wcConsumerSecret: '' },
      { geminiKey: TEST_GEMINI_KEY }
    );
    const cipherConflictA = encryptSecretsV1(
      { wpUsername: 'admin4', wpAppPassword: 'secret-value-A', wcConsumerKey: '', wcConsumerSecret: '' },
      { geminiKey: TEST_GEMINI_KEY }
    );
    const cipherConflictB = encryptSecretsV1(
      { wpUsername: 'admin4', wpAppPassword: 'secret-value-B', wcConsumerKey: '', wcConsumerSecret: '' },
      { geminiKey: TEST_GEMINI_KEY }
    );

    // 1. already_relocated
    store.seed('websites', 'site_clean', { ownerId: uid });
    store.seed('wpConnections', 'site_clean', { ownerId: uid, websiteId: 'site_clean', siteUrl: 'https://clean.example', seoPlugin: 'none', hasWpAppPassword: true, hasWcKeys: false, status: 'connected' });
    store.seed('wpConnectionSecrets', 'site_clean', { ownerId: uid, websiteId: 'site_clean', encryptedSecrets: cipherCleanSecret });

    // 2. pending_relocation
    store.seed('websites', 'site_pending', { ownerId: uid });
    store.seed('wpConnections', 'site_pending', { ownerId: uid, websiteId: 'site_pending', siteUrl: 'https://pending.example', seoPlugin: 'yoast', hasWpAppPassword: true, hasWcKeys: false, encryptedSecrets: cipherPending, status: 'connected' });

    // 3. relocated_with_legacy_residue
    store.seed('websites', 'site_residue', { ownerId: uid });
    store.seed('wpConnections', 'site_residue', { ownerId: uid, websiteId: 'site_residue', siteUrl: 'https://res.example', seoPlugin: 'none', hasWpAppPassword: true, hasWcKeys: false, encryptedSecrets: cipherResidueLegacy, status: 'connected' });
    store.seed('wpConnectionSecrets', 'site_residue', { ownerId: uid, websiteId: 'site_residue', encryptedSecrets: cipherResidueSecret });

    // 4. conflicting (differing payload between secret & legacy)
    store.seed('websites', 'site_conflict', { ownerId: uid });
    store.seed('wpConnections', 'site_conflict', { ownerId: uid, websiteId: 'site_conflict', siteUrl: 'https://conf.example', seoPlugin: 'none', hasWpAppPassword: true, hasWcKeys: false, encryptedSecrets: cipherConflictB, status: 'connected' });
    store.seed('wpConnectionSecrets', 'site_conflict', { ownerId: uid, websiteId: 'site_conflict', encryptedSecrets: cipherConflictA });

    // 5. malformed (corrupt ciphertext in legacy without secret doc)
    store.seed('websites', 'site_malformed', { ownerId: uid });
    store.seed('wpConnections', 'site_malformed', { ownerId: uid, websiteId: 'site_malformed', siteUrl: 'https://mal.example', seoPlugin: 'none', hasWpAppPassword: true, hasWcKeys: false, encryptedSecrets: 'v1:bad:iv:tag', status: 'connected' });

    // 6. orphaned (missing website)
    store.seed('wpConnectionSecrets', 'site_orphan', { ownerId: uid, websiteId: 'site_orphan', encryptedSecrets: cipherResidueSecret });

    const inv = await scanCredentialRelocationInventory({
      adapter: store,
      batchSize: 2,
      options: {
        vaultRuntimeOptions: {
          geminiKey: TEST_GEMINI_KEY,
          dedicatedKey: TEST_DEDICATED_KEY,
        },
      },
    });

    assert.equal(inv.totalScanned, 6);
    assert.equal(inv.counts.already_relocated, 1);
    assert.equal(inv.counts.pending_relocation, 1);
    assert.equal(inv.counts.relocated_with_legacy_residue, 1);
    assert.equal(inv.counts.conflicting, 1);
    assert.equal(inv.counts.malformed, 1);
    assert.equal(inv.counts.orphaned, 1);

    const serialized = JSON.stringify(inv);
    assert.ok(!serialized.includes(rawSecretA));
    assert.ok(!serialized.includes(TEST_GEMINI_KEY));
    assert.ok(!serialized.includes(TEST_DEDICATED_KEY));
    assert.ok(!serialized.includes(cipherPending));
    assert.ok(!serialized.includes(cipherCleanSecret));
  });

  it('3. Relocates legacy v1 preserving exact ciphertext/key source without v2 activation, deletes legacy field, and verifies readAuthorizedConnection works', async () => {
    const store = new SyntheticRelocationFirestoreStore();
    const uid = 'user_v1_reloc';
    const cipherV1 = encryptSecretsV1(
      { wpUsername: 'v1user', wpAppPassword: 'v1-app-password', wcConsumerKey: 'ck_1', wcConsumerSecret: 'cs_1' },
      { geminiKey: TEST_GEMINI_KEY }
    );
    store.seed('websites', 'site_v1', { ownerId: uid });
    store.seed('wpConnections', 'site_v1', {
      ownerId: uid,
      websiteId: 'site_v1',
      siteUrl: 'https://v1.example',
      wpUsername: 'v1user',
      seoPlugin: 'rankmath',
      hasWpAppPassword: true,
      hasWcKeys: true,
      encryptedSecrets: cipherV1,
      status: 'connected',
    });

    const frozenGen = await enterCutoverFrozen(store);
    const report = await runCredentialRelocation({
      adapter: store,
      dryRun: false,
      operatorAuthorized: true,
      operatorId: 'reloc-ops',
      operatorAuth: makeOperatorAuth('reloc-ops'),
      expectedProjectId: PROJECT_ID,
      expectedDatabaseId: DATABASE_ID,
      expectedMaintenanceGeneration: frozenGen,
      options: makeAuthExecOptions({ vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY } }),
    });

    assert.equal(report.executed, true);
    assert.equal(report.mutatedCount, 1);
    assert.equal(report.completed, true);

    const connAfter = store.readRaw('wpConnections', 'site_v1')!;
    assert.equal('encryptedSecrets' in connAfter.data, false);
    const secretAfter = store.readRaw('wpConnectionSecrets', 'site_v1')!;
    assert.equal(secretAfter.data.vaultVersion, 'v1');
    assert.equal(getCiphertextVersion(secretAfter.data.encryptedSecrets as string), 'v1');
    assert.equal(secretAfter.data.encryptedSecrets, cipherV1, 'v1 ciphertext & key source must be preserved cleanly');

    // Verify authoritative dual-read resolves relocated v1 secret cleanly (with only geminiKey configured)
    const authOpts = await createAuthoritativeReadOpts(store, { geminiKey: TEST_GEMINI_KEY });
    const readRes = await readAuthorizedConnection({
      uid,
      websiteId: 'site_v1',
      options: authOpts,
    });
    assert.equal(readRes.source, 'authoritative');
    assert.equal(readRes.version, 'v1');
    assert.equal(readRes.matchedSource, 'gemini_v1');
    assert.equal(readRes.secrets.wpAppPassword, 'v1-app-password');
    assert.equal(readRes.secrets.wcConsumerSecret, 'cs_1');
  });

  it('4. Relocates legacy v2 by decrypting with collection=wpConnections AAD and re-encrypting bound to collection=wpConnectionSecrets AAD (never raw-copying or downgrading)', async () => {
    const store = new SyntheticRelocationFirestoreStore();
    const uid = 'user_v2_reloc';
    const legacyV2Cipher = encryptSecretsV2(
      { wpUsername: 'v2user', wpAppPassword: 'v2-app-password', wcConsumerKey: '', wcConsumerSecret: '' },
      { projectId: PROJECT_ID, databaseId: DATABASE_ID, collection: 'wpConnections', documentId: 'site_v2', ownerId: uid },
      { dedicatedKey: TEST_DEDICATED_KEY }
    );
    store.seed('websites', 'site_v2', { ownerId: uid });
    store.seed('wpConnections', 'site_v2', {
      ownerId: uid,
      websiteId: 'site_v2',
      siteUrl: 'https://v2.example',
      wpUsername: 'v2user',
      seoPlugin: 'yoast',
      hasWpAppPassword: true,
      hasWcKeys: false,
      encryptedSecrets: legacyV2Cipher,
      status: 'connected',
    });

    const frozenGen = await enterCutoverFrozen(store);
    const report = await runCredentialRelocation({
      adapter: store,
      dryRun: false,
      operatorAuthorized: true,
      operatorId: 'reloc-ops',
      operatorAuth: makeOperatorAuth('reloc-ops'),
      expectedProjectId: PROJECT_ID,
      expectedDatabaseId: DATABASE_ID,
      expectedMaintenanceGeneration: frozenGen,
      options: makeAuthExecOptions({ vaultRuntimeOptions: { dedicatedKey: TEST_DEDICATED_KEY } }),
    });

    assert.equal(report.mutatedCount, 1);
    const connAfter = store.readRaw('wpConnections', 'site_v2')!;
    assert.equal('encryptedSecrets' in connAfter.data, false);
    const secretAfter = store.readRaw('wpConnectionSecrets', 'site_v2')!;
    const relocatedCipher = secretAfter.data.encryptedSecrets as string;
    assert.equal(secretAfter.data.vaultVersion, 'v2');
    assert.equal(getCiphertextVersion(relocatedCipher), 'v2');
    assert.notEqual(relocatedCipher, legacyV2Cipher, 'Must NEVER copy raw v2 ciphertext across collections');

    const authOpts = await createAuthoritativeReadOpts(store, { dedicatedKey: TEST_DEDICATED_KEY });
    const readRes = await readAuthorizedConnection({
      uid,
      websiteId: 'site_v2',
      options: authOpts,
    });
    assert.equal(readRes.source, 'authoritative');
    assert.equal(readRes.version, 'v2');
    assert.equal(readRes.secrets.wpAppPassword, 'v2-app-password');
  });

  it('5. Is idempotent on repeated runs and safely cleans verified legacy residue without overwriting wpConnectionSecrets', async () => {
    const store = new SyntheticRelocationFirestoreStore();
    const uid = 'user_idem';
    const cipherV1 = encryptSecretsV1(
      { wpUsername: 'u', wpAppPassword: 'p', wcConsumerKey: '', wcConsumerSecret: '' },
      { geminiKey: TEST_GEMINI_KEY }
    );
    store.seed('websites', 'site_1', { ownerId: uid });
    store.seed('wpConnections', 'site_1', {
      ownerId: uid,
      websiteId: 'site_1',
      siteUrl: 'https://1.example',
      seoPlugin: 'none',
      hasWpAppPassword: true,
      hasWcKeys: false,
      encryptedSecrets: cipherV1,
      status: 'connected',
    });

    const residueSecret = encryptSecretsV2(
      { wpUsername: 'res', wpAppPassword: 'res-pw', wcConsumerKey: '', wcConsumerSecret: '' },
      { projectId: PROJECT_ID, databaseId: DATABASE_ID, collection: 'wpConnectionSecrets', documentId: 'site_2', ownerId: uid },
      { dedicatedKey: TEST_DEDICATED_KEY }
    );
    const residueLegacy = encryptSecretsV1(
      { wpUsername: 'res', wpAppPassword: 'res-pw', wcConsumerKey: '', wcConsumerSecret: '' },
      { geminiKey: TEST_GEMINI_KEY }
    );
    store.seed('websites', 'site_2', { ownerId: uid });
    store.seed('wpConnections', 'site_2', {
      ownerId: uid,
      websiteId: 'site_2',
      siteUrl: 'https://2.example',
      seoPlugin: 'none',
      hasWpAppPassword: true,
      hasWcKeys: false,
      encryptedSecrets: residueLegacy,
      status: 'connected',
    });
    const secretBeforeTs = store.nextTimestamp();
    store.seed('wpConnectionSecrets', 'site_2', {
      ownerId: uid,
      websiteId: 'site_2',
      encryptedSecrets: residueSecret,
    }, secretBeforeTs);

    const frozenGen = await enterCutoverFrozen(store);
    const run1 = await runCredentialRelocation({
      adapter: store,
      dryRun: false,
      operatorAuthorized: true,
      operatorId: 'reloc-ops',
      operatorAuth: makeOperatorAuth('reloc-ops'),
      expectedProjectId: PROJECT_ID,
      expectedDatabaseId: DATABASE_ID,
      expectedMaintenanceGeneration: frozenGen,
      options: makeAuthExecOptions({ vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY, dedicatedKey: TEST_DEDICATED_KEY } }),
    });
    assert.equal(run1.mutatedCount, 1);
    assert.equal(run1.cleanedResidueCount, 1);
    // Secret doc for site_2 was NOT overwritten
    const secret2After = store.readRaw('wpConnectionSecrets', 'site_2')!;
    assert.deepEqual(secret2After.updateTime, secretBeforeTs);
    assert.equal(secret2After.data.encryptedSecrets, residueSecret);
    assert.equal('encryptedSecrets' in store.readRaw('wpConnections', 'site_2')!.data, false);

    // Second run is 100% no-op / already_relocated
    const run2 = await runCredentialRelocation({
      adapter: store,
      dryRun: false,
      operatorAuthorized: true,
      operatorId: 'reloc-ops',
      operatorAuth: makeOperatorAuth('reloc-ops'),
      expectedProjectId: PROJECT_ID,
      expectedDatabaseId: DATABASE_ID,
      expectedMaintenanceGeneration: frozenGen,
      options: makeAuthExecOptions({ vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY, dedicatedKey: TEST_DEDICATED_KEY } }),
    });
    assert.equal(run2.mutatedCount, 0);
    assert.equal(run2.cleanedResidueCount, 0);
    assert.equal(run2.counts.already_relocated, 2);
  });

  it('6. Never falls back, overwrites corrupt/conflicting wpConnectionSecrets, or auto-deletes orphaned records', async () => {
    const store = new SyntheticRelocationFirestoreStore();
    const uid = 'user_safe';
    const validLegacy = encryptSecretsV1(
      { wpUsername: 'u', wpAppPassword: 'legacy-fallback-should-never-win', wcConsumerKey: '', wcConsumerSecret: '' },
      { geminiKey: TEST_GEMINI_KEY }
    );

    // Corrupt secret doc + valid legacy doc -> MUST NOT overwrite secret doc or delete legacy
    store.seed('websites', 'site_corrupt_secret', { ownerId: uid });
    store.seed('wpConnections', 'site_corrupt_secret', {
      ownerId: uid,
      websiteId: 'site_corrupt_secret',
      siteUrl: 'https://corrupt.example',
      seoPlugin: 'none',
      hasWpAppPassword: true,
      hasWcKeys: false,
      encryptedSecrets: validLegacy,
      status: 'connected',
    });
    store.seed('wpConnectionSecrets', 'site_corrupt_secret', {
      ownerId: uid,
      websiteId: 'site_corrupt_secret',
      encryptedSecrets: 'v2:deadbeefdeadbeefdeadbeefdeadbeef:bad:bad:bad',
    });

    // Orphaned secret doc -> MUST NOT delete
    store.seed('wpConnectionSecrets', 'site_orphan', {
      ownerId: uid,
      websiteId: 'site_orphan',
      encryptedSecrets: validLegacy,
    });

    const frozenGen = await enterCutoverFrozen(store);
    const run = await runCredentialRelocation({
      adapter: store,
      dryRun: false,
      operatorAuthorized: true,
      operatorId: 'reloc-ops',
      operatorAuth: makeOperatorAuth('reloc-ops'),
      expectedProjectId: PROJECT_ID,
      expectedDatabaseId: DATABASE_ID,
      expectedMaintenanceGeneration: frozenGen,
      options: makeAuthExecOptions({ vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY } }),
    });

    assert.equal(run.mutatedCount, 0);
    assert.equal(run.cleanedResidueCount, 0);
    assert.equal(run.counts.conflicting, 1);
    assert.equal(run.counts.orphaned, 1);
    assert.equal(
      store.readRaw('wpConnectionSecrets', 'site_corrupt_secret')?.data.encryptedSecrets,
      'v2:deadbeefdeadbeefdeadbeefdeadbeef:bad:bad:bad'
    );
    assert.ok(store.readRaw('wpConnections', 'site_corrupt_secret')?.data.encryptedSecrets);
    assert.ok(store.readRaw('wpConnectionSecrets', 'site_orphan'));
  });

  it('7. Aborts cleanly if maintenance unfrozen/generation changed mid-flight or updateTime modified concurrently', async () => {
    const store = new SyntheticRelocationFirestoreStore();
    const uid = 'user_abort';
    const cipherV1 = encryptSecretsV1(
      { wpUsername: 'u', wpAppPassword: 'pw', wcConsumerKey: '', wcConsumerSecret: '' },
      { geminiKey: TEST_GEMINI_KEY }
    );
    store.seed('websites', 'site_race', { ownerId: uid });
    store.seed('wpConnections', 'site_race', {
      ownerId: uid,
      websiteId: 'site_race',
      siteUrl: 'https://race.example',
      seoPlugin: 'none',
      hasWpAppPassword: true,
      hasWcKeys: false,
      encryptedSecrets: cipherV1,
      status: 'connected',
    });

    const frozenGen = await enterCutoverFrozen(store);
    const fakeNow = 1_765_800_000_000;

    // Concurrent maintenance exit via controlled abort BEFORE doc tx runs -> aborts cleanly
    await assert.rejects(
      () =>
        runCredentialRelocation({
          adapter: store,
          dryRun: false,
          operatorAuthorized: true,
          operatorId: 'reloc-ops',
          operatorAuth: makeOperatorAuth('reloc-ops'),
          expectedProjectId: PROJECT_ID,
          expectedDatabaseId: DATABASE_ID,
          expectedMaintenanceGeneration: frozenGen,
          options: makeAuthExecOptions({
            now: () => fakeNow,
            vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY },
          }),
          onBeforeDocTransaction: async () => {
            await abortCredentialCutoverFreeze({
              adapter: store,
              operatorAuthorized: true,
              operatorId: 'other-ops',
              abortConfirmed: true,
              expectedGeneration: frozenGen,
              abortReason: 'Abort freeze mid-relocation',
              options: { now: () => fakeNow + 120_000 },
            });
          },
        }),
      (err: unknown) =>
        err instanceof CredentialRelocationError && err.code === 'RELOCATION_NOT_FROZEN'
    );
    assert.equal(store.readRaw('wpConnectionSecrets', 'site_race'), null);

    // Re-freeze & simulate concurrent wpConnections updateTime mutation inside tx
    const nextFrozen = await transitionCredentialMaintenanceState({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'reloc-ops',
      targetState: 'cutover_frozen',
      expectedGeneration: frozenGen + 1,
      reason: 'Re-freeze',
    });

    const origRunTx = store.runTransaction.bind(store);
    let tamperCount = 0;
    store.runTransaction = (async (fn) => {
      tamperCount += 1;
      if (tamperCount === 2) {
        store.seed(
          'wpConnections',
          'site_race',
          store.readRaw('wpConnections', 'site_race')!.data,
          store.nextTimestamp()
        );
      }
      return origRunTx(fn);
    }) as typeof store.runTransaction;

    await assert.rejects(
      () =>
        runCredentialRelocation({
          adapter: store,
          dryRun: false,
          operatorAuthorized: true,
          operatorId: 'reloc-ops',
          operatorAuth: makeOperatorAuth('reloc-ops'),
          expectedProjectId: PROJECT_ID,
          expectedDatabaseId: DATABASE_ID,
          expectedMaintenanceGeneration: nextFrozen.generation,
          options: makeAuthExecOptions({ vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY } }),
        }),
      (err: unknown) =>
        err instanceof CredentialMaintenanceError && err.code === 'CONCURRENT_MODIFICATION'
    );
    store.runTransaction = origRunTx;
  });

  it('8. Enforces exclusive worker lease conflict, processes bounded batches, resumes from checkpoint cleanly, and NEVER auto-unfreezes', async () => {
    const store = new SyntheticRelocationFirestoreStore();
    const uid = 'user_batch';
    const cipherV1 = encryptSecretsV1(
      { wpUsername: 'u', wpAppPassword: 'pw', wcConsumerKey: '', wcConsumerSecret: '' },
      { geminiKey: TEST_GEMINI_KEY }
    );

    for (const id of ['site_01', 'site_02', 'site_03', 'site_04']) {
      store.seed('websites', id, { ownerId: uid });
      store.seed('wpConnections', id, {
        ownerId: uid,
        websiteId: id,
        siteUrl: `https://${id}.example`,
        seoPlugin: 'none',
        hasWpAppPassword: true,
        hasWcKeys: false,
        encryptedSecrets: cipherV1,
        status: 'connected',
      });
    }

    const frozenGen = await enterCutoverFrozen(store);

    const fakeNow = 1_765_800_000_000;
    store.seed(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_RELOCATION_PROGRESS_DOC_ID, {
      status: 'running',
      leaseActive: true,
      leaseOwnerWorkerId: 'other-worker-1',
      leaseGeneration: 1,
      leaseToken: 'lease_1_other',
      leaseAcquiredAtMs: fakeNow,
      leaseExpiresAtMs: fakeNow + 30_000,
      lastProcessedDocId: null,
    });

    await assert.rejects(
      () =>
        runCredentialRelocation({
          adapter: store,
          dryRun: false,
          operatorAuthorized: true,
          operatorId: 'reloc-ops',
          operatorAuth: makeOperatorAuth('reloc-ops'),
          expectedProjectId: PROJECT_ID,
          expectedDatabaseId: DATABASE_ID,
          expectedMaintenanceGeneration: frozenGen,
          workerId: 'worker-2',
          options: makeAuthExecOptions({ now: () => fakeNow + 5_000, vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY } }),
        }),
      (err: unknown) =>
        err instanceof CredentialRelocationError && err.code === 'RELOCATION_WORKER_CONFLICT'
    );

    const partial = await runCredentialRelocation({
      adapter: store,
      dryRun: false,
      operatorAuthorized: true,
      operatorId: 'reloc-ops',
      operatorAuth: makeOperatorAuth('reloc-ops'),
      expectedProjectId: PROJECT_ID,
      expectedDatabaseId: DATABASE_ID,
      expectedMaintenanceGeneration: frozenGen,
      batchSize: 2,
      maxBatches: 1,
      workerId: 'worker-2',
      options: makeAuthExecOptions({ now: () => fakeNow + 60_000, vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY } }),
    });

    assert.equal(partial.mutatedCount, 2);
    assert.equal(partial.lastProcessedDocId, 'site_02');
    assert.equal(partial.completed, false);
    assert.ok(partial.migrationId);
    assert.equal(partial.leaseGeneration, 2);
    assert.ok(store.readRaw('wpConnectionSecrets', 'site_01'));
    assert.ok(store.readRaw('wpConnectionSecrets', 'site_02'));
    assert.equal(store.readRaw('wpConnectionSecrets', 'site_03'), null);

    // Resume from checkpoint -> processes site_03 & site_04 cleanly within same maintenance generation & migrationId
    const resumed = await runCredentialRelocation({
      adapter: store,
      dryRun: false,
      operatorAuthorized: true,
      operatorId: 'reloc-ops',
      operatorAuth: makeOperatorAuth('reloc-ops'),
      expectedProjectId: PROJECT_ID,
      expectedDatabaseId: DATABASE_ID,
      expectedMaintenanceGeneration: frozenGen,
      migrationId: partial.migrationId!,
      batchSize: 2,
      resume: true,
      workerId: 'worker-2',
      options: makeAuthExecOptions({ now: () => fakeNow + 61_000, vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY } }),
    });
    assert.equal(resumed.resumedFromDocId, 'site_02');
    assert.equal(resumed.mutatedCount, 2);
    assert.equal(resumed.completed, true);
    assert.equal(resumed.migrationId, partial.migrationId);
    assert.equal(resumed.leaseGeneration, 3);
    assert.ok(store.readRaw('wpConnectionSecrets', 'site_03'));
    assert.ok(store.readRaw('wpConnectionSecrets', 'site_04'));

    assert.ok(store.listCalls.every((c) => c.limit <= 2));

    const maintAfter = await inspectDurableMaintenanceState({
      adapter: store,
      options: { expectedProjectId: PROJECT_ID, expectedDatabaseId: DATABASE_ID },
    });
    assert.equal(maintAfter.state, 'cutover_frozen');
    assert.equal(maintAfter.generation, frozenGen);
  });

  it('9. CLI wrapper defaults safely to --dry-run, rejects missing flags/authoritative confirmation, and executes with valid Admin credential binding', async () => {
    const store = new SyntheticRelocationFirestoreStore();
    const uid = 'user_cli';
    const cipherV1 = encryptSecretsV1(
      { wpUsername: 'cli', wpAppPassword: 'cli-password', wcConsumerKey: '', wcConsumerSecret: '' },
      { geminiKey: TEST_GEMINI_KEY }
    );
    store.seed('websites', 'site_cli', { ownerId: uid });
    store.seed('wpConnections', 'site_cli', {
      ownerId: uid,
      websiteId: 'site_cli',
      siteUrl: 'https://cli.example',
      seoPlugin: 'none',
      hasWpAppPassword: true,
      hasWcKeys: false,
      encryptedSecrets: cipherV1,
      status: 'connected',
    });

    const parsedDefault = parseRelocationCliArgs([]);
    assert.equal(parsedDefault.dryRun, true);
    assert.equal(parsedDefault.execute, false);

    const dryCliReport = (await runRelocationCli({
      argv: [],
      adapter: store,
      options: { vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY } },
    })) as { dryRun: boolean; mutatedCount: number; counts: { pending_relocation: number } };
    assert.equal(dryCliReport.dryRun, true);
    assert.equal(dryCliReport.mutatedCount, 0);
    assert.equal(dryCliReport.counts.pending_relocation, 1);

    await assert.rejects(
      () => runRelocationCli({ argv: ['--execute', '--operator-id', 'ops'], adapter: store }),
      /requires --confirm-project/
    );

    const frozenGen = await enterCutoverFrozen(store);

    // Reject --execute without --confirm-authoritative-storage
    await assert.rejects(
      () =>
        runRelocationCli({
          argv: [
            '--execute',
            '--operator-id',
            'cli-ops',
            '--confirm-project',
            PROJECT_ID,
            '--confirm-database',
            DATABASE_ID,
            '--expected-generation',
            String(frozenGen),
          ],
          adapter: store,
        }),
      /requires --confirm-authoritative-storage/
    );

    // Reject --execute when Firebase Admin credentials are disabled/unconfigured
    await assert.rejects(
      () =>
        runRelocationCli({
          argv: [
            '--execute',
            '--operator-id',
            'cli-ops',
            '--confirm-project',
            PROJECT_ID,
            '--confirm-database',
            DATABASE_ID,
            '--expected-generation',
            String(frozenGen),
            '--confirm-authoritative-storage',
          ],
          adapter: store,
          options: makeAuthExecOptions({
            adminRuntimeOptions: { authMode: 'disabled' },
            vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY },
          }),
        }),
      (err: unknown) => err instanceof FirebaseAdminError
    );

    // Generate valid ephemeral test RSA key for validated Admin credential fingerprint binding
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const saPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const execReport = (await runRelocationCli({
      argv: [
        '--execute',
        '--operator-id',
        'cli-ops',
        '--confirm-project',
        PROJECT_ID,
        '--confirm-database',
        DATABASE_ID,
        '--expected-generation',
        String(frozenGen),
        '--confirm-authoritative-storage',
        '--batch-size',
        '10',
      ],
      adapter: store,
      options: {
        storageMode: 'authoritative',
        legacyWritersShutdownVerified: true,
        rulesCutoverVerified: true,
        isProduction: false,
        adminRuntimeOptions: {
          authMode: 'service_account',
          clientEmail: 'reloc-cli@test-project.iam.gserviceaccount.com',
          privateKey: saPem,
          isProduction: false,
        },
        vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY },
      },
    })) as { executed: boolean; mutatedCount: number };
    assert.equal(execReport.executed, true);
    assert.equal(execReport.mutatedCount, 1);
    assert.ok(store.readRaw('wpConnectionSecrets', 'site_cli'));
  });

  it('10. Worker lease fencing rejects expired leases without contender, blocks expired/superseded workers on checkpoint/renew/release, validates TTL bounds, retry checks, and generation/migrationId resume binding', async () => {
    const store = new SyntheticRelocationFirestoreStore();
    const uid = 'user_lease_fence';
    const cipherV1 = encryptSecretsV1(
      { wpUsername: 'u', wpAppPassword: 'pw', wcConsumerKey: '', wcConsumerSecret: '' },
      { geminiKey: TEST_GEMINI_KEY }
    );
    for (const id of ['site_1', 'site_2']) {
      store.seed('websites', id, { ownerId: uid });
      store.seed('wpConnections', id, {
        ownerId: uid,
        websiteId: id,
        siteUrl: `https://${id}.example`,
        seoPlugin: 'none',
        hasWpAppPassword: true,
        hasWcKeys: false,
        encryptedSecrets: cipherV1,
        status: 'connected',
      });
    }

    const frozenGen = await enterCutoverFrozen(store);
    const frozenSnap = store.readRaw(SYSTEM_MAINTENANCE_COLLECTION, 'wpCredentialCutover')!;
    const freezeToken = frozenSnap.data.freezeToken as string;

    // 1) Reject out-of-bounds leaseTtlMs configurations
    for (const badTtl of [0, -1000, 4999, 300_001, 10_000.5, Number.NaN]) {
      await assert.rejects(
        () =>
          runCredentialRelocation({
            adapter: store,
            dryRun: false,
            operatorAuthorized: true,
            operatorId: 'ops',
            operatorAuth: makeOperatorAuth('ops'),
            expectedProjectId: PROJECT_ID,
            expectedDatabaseId: DATABASE_ID,
            expectedMaintenanceGeneration: frozenGen,
            options: makeAuthExecOptions({
              leaseTtlMs: badTtl,
              vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY },
            }),
          }),
        (err: unknown) =>
          err instanceof CredentialRelocationError && err.code === 'RELOCATION_INVALID_CONFIG'
      );
    }

    // 2) Expired lease MUST reject inside mutation tx even when NO other worker took over!
    let clockMs = 1_765_900_000_000;
    await assert.rejects(
      () =>
        runCredentialRelocation({
          adapter: store,
          dryRun: false,
          operatorAuthorized: true,
          operatorId: 'ops',
          operatorAuth: makeOperatorAuth('ops'),
          expectedProjectId: PROJECT_ID,
          expectedDatabaseId: DATABASE_ID,
          expectedMaintenanceGeneration: frozenGen,
          workerId: 'worker-a',
          options: makeAuthExecOptions({
            leaseTtlMs: 10_000,
            now: () => clockMs,
            vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY },
          }),
          onBeforeDocTransaction: async () => {
            // Advance clock past TTL without any contending worker acquiring the lease
            clockMs += 15_000;
          },
        }),
      (err: unknown) =>
        err instanceof CredentialRelocationError && err.code === 'RELOCATION_LEASE_EXPIRED'
    );
    // site_1 must NOT have been relocated after expiry
    assert.equal(store.readRaw('wpConnectionSecrets', 'site_1'), null);

    // 3) Lease takeover by Worker B preserves Worker B lease even if Worker A attempts late checkpoint, renew, or finally release
    clockMs = 1_765_900_100_000;
    let workerBLeaseGen = 0;
    await assert.rejects(
      () =>
        runCredentialRelocation({
          adapter: store,
          dryRun: false,
          operatorAuthorized: true,
          operatorId: 'ops',
          operatorAuth: makeOperatorAuth('ops'),
          expectedProjectId: PROJECT_ID,
          expectedDatabaseId: DATABASE_ID,
          expectedMaintenanceGeneration: frozenGen,
          workerId: 'worker-a',
          options: makeAuthExecOptions({
            leaseTtlMs: 10_000,
            now: () => clockMs,
            vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY },
          }),
          onBeforeCheckpointTransaction: async (_websiteId, _count, lease) => {
            // Simulate Worker A stalling past TTL and Worker B preempting
            clockMs += 12_000;
            // Worker A cannot renew expired lease
            await assert.rejects(
              () =>
                renewRelocationLease({
                  adapter: store,
                  workerId: lease.workerId,
                  leaseGeneration: lease.leaseGeneration,
                  leaseToken: lease.leaseToken,
                  expectedMaintenanceGeneration: frozenGen,
                  expectedFreezeToken: freezeToken,
                  migrationId: lease.migrationId,
                  now: () => clockMs,
                }),
              (err: unknown) =>
                err instanceof CredentialRelocationError && err.code === 'RELOCATION_LEASE_EXPIRED'
            );

            // Acquire Worker B lease (bounded 1 batch)
            const workerBReport = await runCredentialRelocation({
              adapter: store,
              dryRun: false,
              operatorAuthorized: true,
              operatorId: 'ops',
              operatorAuth: makeOperatorAuth('ops'),
              expectedProjectId: PROJECT_ID,
              expectedDatabaseId: DATABASE_ID,
              expectedMaintenanceGeneration: frozenGen,
              maxBatches: 1,
              batchSize: 1,
              workerId: 'worker-b',
              options: makeAuthExecOptions({
                leaseTtlMs: 20_000,
                now: () => clockMs,
                vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY },
              }),
            });
            workerBLeaseGen = workerBReport.leaseGeneration ?? 0;
          },
        }),
      (err: unknown) =>
        err instanceof CredentialRelocationError && err.code === 'RELOCATION_LEASE_LOST'
    );
    assert.ok(workerBLeaseGen > 1);

    // 4) Superseded Worker A cannot renew or release another worker's active lease
    store.seed(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_RELOCATION_PROGRESS_DOC_ID, {
      status: 'running',
      leaseActive: true,
      leaseOwnerWorkerId: 'worker-b-active',
      leaseGeneration: 5,
      leaseToken: 'lease_5_active_b',
      leaseAcquiredAtMs: clockMs,
      leaseExpiresAtMs: clockMs + 30_000,
      maintenanceGeneration: frozenGen,
      freezeToken,
      migrationId: 'mig_active_b',
    });
    await assert.rejects(
      () =>
        renewRelocationLease({
          adapter: store,
          workerId: 'worker-a',
          leaseGeneration: 4,
          leaseToken: 'lease_4_stale_a',
          expectedMaintenanceGeneration: frozenGen,
          expectedFreezeToken: freezeToken,
          migrationId: 'mig_active_b',
          now: () => clockMs,
        }),
      (err: unknown) =>
        err instanceof CredentialRelocationError && err.code === 'RELOCATION_LEASE_LOST'
    );
    // Active worker-b-active lease untouched
    assert.equal(
      store.readRaw(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_RELOCATION_PROGRESS_DOC_ID)?.data.leaseOwnerWorkerId,
      'worker-b-active'
    );

    // Also maintenance generation mismatch during renew fails closed
    await assert.rejects(
      () =>
        renewRelocationLease({
          adapter: store,
          workerId: 'worker-b-active',
          leaseGeneration: 5,
          leaseToken: 'lease_5_active_b',
          expectedMaintenanceGeneration: frozenGen + 99,
          expectedFreezeToken: freezeToken,
          migrationId: 'mig_active_b',
          now: () => clockMs,
        }),
      (err: unknown) =>
        err instanceof CredentialRelocationError && err.code === 'RELOCATION_GENERATION_MISMATCH'
    );

    // 5) Simulated Firestore transaction retry rechecks lease clock on retry attempt
    store.seed(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_RELOCATION_PROGRESS_DOC_ID, {
      status: 'paused',
      leaseActive: false,
      leaseOwnerWorkerId: 'prev',
      leaseGeneration: 5,
      leaseToken: 'lease_5_prev',
      maintenanceGeneration: frozenGen,
      freezeToken,
      migrationId: 'mig_retry_test',
      lastProcessedDocId: null,
    });
    const baseTx = store.runTransaction.bind(store);
    let txSeq = 0;
    let retryOnce = false;
    store.runTransaction = (async (fn) => {
      txSeq += 1;
      if (txSeq === 2 && !retryOnce) {
        retryOnce = true;
        // First attempt throws transient contention error -> advance clock past TTL before retry attempt!
        try {
          await baseTx(async (tx) => {
            await fn(tx);
            clockMs += 15_000;
            throw new Error('Simulated ABORTED transient retry');
          });
        } catch {
          // Retry attempt now runs with expired clockMs inside tx -> MUST throw RELOCATION_LEASE_EXPIRED
          return baseTx(fn);
        }
      }
      return baseTx(fn);
    }) as typeof store.runTransaction;

    await assert.rejects(
      () =>
        runCredentialRelocation({
          adapter: store,
          dryRun: false,
          operatorAuthorized: true,
          operatorId: 'ops',
          operatorAuth: makeOperatorAuth('ops'),
          expectedProjectId: PROJECT_ID,
          expectedDatabaseId: DATABASE_ID,
          expectedMaintenanceGeneration: frozenGen,
          workerId: 'worker-retry',
          options: makeAuthExecOptions({
            leaseTtlMs: 10_000,
            now: () => clockMs,
            vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY },
          }),
        }),
      (err: unknown) =>
        err instanceof CredentialRelocationError && err.code === 'RELOCATION_LEASE_EXPIRED'
    );
    store.runTransaction = baseTx;

    // 6) Resume rejects mismatched migrationId or different maintenance generation
    await assert.rejects(
      () =>
        runCredentialRelocation({
          adapter: store,
          dryRun: false,
          operatorAuthorized: true,
          operatorId: 'ops',
          operatorAuth: makeOperatorAuth('ops'),
          expectedProjectId: PROJECT_ID,
          expectedDatabaseId: DATABASE_ID,
          expectedMaintenanceGeneration: frozenGen,
          resume: true,
          migrationId: 'wrong_migration_id',
          options: makeAuthExecOptions({ now: () => clockMs + 50_000, vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY } }),
        }),
      (err: unknown) =>
        err instanceof CredentialRelocationError && err.code === 'RELOCATION_GENERATION_MISMATCH'
    );
  });

  it('11. Enforces Stage 1 vs tx checks across websites/secrets, authoritative prerequisites, completion verification unfreeze workflow, and CLI error secret redaction', async () => {
    const store = new SyntheticRelocationFirestoreStore();
    const uid = 'user_safety';
    const cipherV1 = encryptSecretsV1(
      { wpUsername: 'u', wpAppPassword: 'top-secret-password-val', wcConsumerKey: '', wcConsumerSecret: '' },
      { geminiKey: TEST_GEMINI_KEY }
    );
    store.seed('websites', 'site_safe_1', { ownerId: uid });
    store.seed('wpConnections', 'site_safe_1', {
      ownerId: uid,
      websiteId: 'site_safe_1',
      siteUrl: 'https://safe.example',
      seoPlugin: 'none',
      hasWpAppPassword: true,
      hasWcKeys: false,
      encryptedSecrets: cipherV1,
      status: 'connected',
    });

    const frozenGen = await enterCutoverFrozen(store);

    // 1) Missing authoritative prerequisites fail closed
    await assert.rejects(
      () =>
        runCredentialRelocation({
          adapter: store,
          dryRun: false,
          operatorAuthorized: true,
          operatorId: 'ops',
          operatorAuth: makeOperatorAuth('ops'),
          expectedProjectId: PROJECT_ID,
          expectedDatabaseId: DATABASE_ID,
          expectedMaintenanceGeneration: frozenGen,
          options: {
            storageMode: 'legacy',
            legacyWritersShutdownVerified: true,
            rulesCutoverVerified: true,
            allowSyntheticOperatorAuthForTest: true,
            vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY },
          },
        }),
      (err: unknown) =>
        err instanceof CredentialRelocationError && err.code === 'RELOCATION_PREREQUISITES_UNAVAILABLE'
    );

    await assert.rejects(
      () =>
        runCredentialRelocation({
          adapter: store,
          dryRun: false,
          operatorAuthorized: true,
          operatorId: 'ops',
          operatorAuth: makeOperatorAuth('ops'),
          expectedProjectId: PROJECT_ID,
          expectedDatabaseId: DATABASE_ID,
          expectedMaintenanceGeneration: frozenGen,
          options: {
            storageMode: 'authoritative',
            legacyWritersShutdownVerified: true,
            allowSyntheticOperatorAuthForTest: true,
            vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY },
          },
        }),
      (err: unknown) =>
        err instanceof CredentialRelocationError && err.code === 'RELOCATION_PREREQUISITES_UNAVAILABLE'
    );

    // Missing operatorAuth without synthetic escape rejects
    await assert.rejects(
      () =>
        runCredentialRelocation({
          adapter: store,
          dryRun: false,
          operatorAuthorized: true,
          operatorId: 'ops',
          expectedProjectId: PROJECT_ID,
          expectedDatabaseId: DATABASE_ID,
          expectedMaintenanceGeneration: frozenGen,
          options: makeAuthExecOptions(),
        }),
      (err: unknown) =>
        err instanceof CredentialRelocationError && err.code === 'RELOCATION_CONFIRMATION_REQUIRED'
    );

    // 2) Concurrent parent `websites` updateTime change between Stage 1 and tx aborts
    const baseTx = store.runTransaction.bind(store);
    let websiteRaced = false;
    let txCounter = 0;
    store.runTransaction = (async (fn) => {
      txCounter += 1;
      if (txCounter === 2 && !websiteRaced) {
        websiteRaced = true;
        store.seed('websites', 'site_safe_1', { ownerId: 'different_owner' }, store.nextTimestamp());
      }
      return baseTx(fn);
    }) as typeof store.runTransaction;

    await assert.rejects(
      () =>
        runCredentialRelocation({
          adapter: store,
          dryRun: false,
          operatorAuthorized: true,
          operatorId: 'ops',
          operatorAuth: makeOperatorAuth('ops'),
          expectedProjectId: PROJECT_ID,
          expectedDatabaseId: DATABASE_ID,
          expectedMaintenanceGeneration: frozenGen,
          options: makeAuthExecOptions({ vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY } }),
        }),
      (err: unknown) =>
        err instanceof CredentialMaintenanceError && err.code === 'CONCURRENT_MODIFICATION'
    );
    store.runTransaction = baseTx;
    // Restore original owner on website
    store.seed('websites', 'site_safe_1', { ownerId: uid });

    // 3) verifyRelocationCutoverCompletion rejects RELOCATION_INCOMPLETE before relocation,
    // succeeds after full relocation, and enables transition back to 'active'
    await assert.rejects(
      () =>
        verifyRelocationCutoverCompletion({
          adapter: store,
          operatorAuthorized: true,
          operatorId: 'ops',
          operatorAuth: makeOperatorAuth('ops'),
          expectedProjectId: PROJECT_ID,
          expectedDatabaseId: DATABASE_ID,
          expectedMaintenanceGeneration: frozenGen,
          options: makeAuthExecOptions({ vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY } }),
        }),
      (err: unknown) =>
        err instanceof CredentialRelocationError && err.code === 'RELOCATION_INCOMPLETE'
    );

    const execOk = await runCredentialRelocation({
      adapter: store,
      dryRun: false,
      operatorAuthorized: true,
      operatorId: 'ops',
      operatorAuth: makeOperatorAuth('ops'),
      expectedProjectId: PROJECT_ID,
      expectedDatabaseId: DATABASE_ID,
      expectedMaintenanceGeneration: frozenGen,
      options: makeAuthExecOptions({ vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY } }),
    });
    assert.equal(execOk.mutatedCount, 1);

    const verifiedCompletion = await verifyRelocationCutoverCompletion({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'ops',
      operatorAuth: makeOperatorAuth('ops'),
      expectedProjectId: PROJECT_ID,
      expectedDatabaseId: DATABASE_ID,
      expectedMaintenanceGeneration: frozenGen,
      options: makeAuthExecOptions({ vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY } }),
    });
    assert.equal(verifiedCompletion.verified, true);
    assert.equal(verifiedCompletion.verifiedAlreadyRelocatedCount, 1);
    assert.ok(store.readRaw(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_RELOCATION_COMPLETION_DOC_ID)?.data.verified);

    const unfreezed = await transitionCredentialMaintenanceState({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'ops',
      targetState: 'active',
      expectedGeneration: frozenGen,
      reason: 'Completion verified',
    });
    assert.equal(unfreezed.state, 'active');

    // 4) sanitizeRelocationCliError strips private keys, Bearer/JWT tokens, and vault ciphertexts
    const fakePem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQ==\n-----END PRIVATE KEY-----';
    const sanitized = sanitizeRelocationCliError(
      new Error(
        `Failed with Bearer my_secret_bearer_token, key=${TEST_GEMINI_KEY}, jwt=eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sigpart, cipher=${cipherV1}, keyPem=${fakePem}`
      ),
      [TEST_GEMINI_KEY]
    );
    assert.equal(sanitized.ok, false);
    assert.equal(sanitized.error.includes('my_secret_bearer_token'), false);
    assert.equal(sanitized.error.includes(TEST_GEMINI_KEY), false);
    assert.equal(sanitized.error.includes('eyJ'), false);
    assert.equal(sanitized.error.includes('MIIEvQIBADANBg'), false);
    assert.equal(sanitized.error.includes(cipherV1), false);
  });

  it('12. Fails closed on missing/undefined shutdown evidence, unprovisioned defaults, stale/mismatched evidence, and production bypass attempts', async () => {
    const store = new SyntheticRelocationFirestoreStore();
    const uid = 'user_auth_guard';
    const cipherV1 = encryptSecretsV1(
      { wpUsername: 'u', wpAppPassword: 'pw-auth-guard-secret', wcConsumerKey: '', wcConsumerSecret: '' },
      { geminiKey: TEST_GEMINI_KEY }
    );
    store.seed('websites', 'site_guard_1', { ownerId: uid });
    store.seed('wpConnections', 'site_guard_1', {
      ownerId: uid,
      websiteId: 'site_guard_1',
      siteUrl: 'https://guard.example',
      seoPlugin: 'none',
      hasWpAppPassword: true,
      hasWcKeys: false,
      encryptedSecrets: cipherV1,
      status: 'connected',
    });
    const frozenGen = await enterCutoverFrozen(store);
    const frozenDoc = store.readRaw(SYSTEM_MAINTENANCE_COLLECTION, 'wpCredentialCutover');
    const freezeToken = String(frozenDoc?.data.freezeToken || '');
    assert.ok(freezeToken.length > 0);

    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const saPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const adminOpts = {
      authMode: 'service_account' as const,
      clientEmail: 'reloc-guard@test-project.iam.gserviceaccount.com',
      privateKey: saPem,
      isProduction: false,
    };
    const { validateFirebaseAdminConfig } = await import('../server/firebaseAdmin.ts');
    const realFingerprint = validateFirebaseAdminConfig({
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      ...adminOpts,
    }).credentialFingerprint;

    let clockMs = 1_766_000_000_000;

    const makeValidShutdownVerifier = (): LegacyWriterShutdownVerifier => ({
      verifierId: 'shutdown_verifier_v1',
      isConfigured: true,
      isSynthetic: false,
      verifyLegacyWritersShutdown: async ({ projectId, databaseId, maintenanceGeneration, freezeToken: ft, attemptId }) => ({
        verified: true,
        verifierId: 'shutdown_verifier_v1',
        projectId,
        databaseId,
        maintenanceState: 'cutover_frozen',
        maintenanceGeneration,
        freezeToken: ft,
        attemptId,
        legacyWritersStopped: true,
        checkedAtMs: clockMs,
        expiresAtMs: clockMs + 60_000,
      }),
    });

    const makeValidOpAuthVerifier = (): RelocationOperatorAuthorizationVerifier => ({
      verifierId: 'operator_auth_verifier_v1',
      isConfigured: true,
      isSynthetic: false,
      verifyOperatorAuthorization: async ({ operatorId, projectId, databaseId, maintenanceGeneration, freezeToken: ft, attemptId }) => ({
        authorized: true,
        verifierId: 'operator_auth_verifier_v1',
        authMethod: 'iam_admin_cli',
        operatorId,
        projectId,
        databaseId,
        maintenanceGeneration,
        freezeToken: ft,
        attemptId,
        signatureOrAssertionVerified: true,
        issuedAtMs: clockMs,
        expiresAtMs: clockMs + 60_000,
      }),
    });

    const makeValidClientVerifier = (overrides?: {
      isSynthetic?: boolean;
      checkedAtMs?: number;
      attemptId?: string;
      projectId?: string;
      databaseId?: string;
      systemMaintenanceDenied?: boolean | undefined;
    }): RestrictedClientRuleVerifier => ({
      verifierId: 'hardened_client_verifier_v1',
      isConfigured: true,
      isSynthetic: overrides?.isSynthetic ?? false,
      verifyClientRulesCutover: async ({ projectId, databaseId, attemptId }) => ({
        authContextType: 'verified_non_admin_client',
        projectId: overrides?.projectId ?? projectId,
        databaseId: overrides?.databaseId ?? databaseId,
        attemptId: overrides?.attemptId ?? attemptId,
        wpConnectionSecretsDenied: true,
        wpConnectionsClientWriteDenied: true,
        ...(overrides && 'systemMaintenanceDenied' in overrides
          ? overrides.systemMaintenanceDenied !== undefined
            ? { systemMaintenanceDenied: overrides.systemMaintenanceDenied }
            : {}
          : { systemMaintenanceDenied: true }),
        verifierId: 'hardened_client_verifier_v1',
        checkedAtMs: overrides?.checkedAtMs ?? clockMs,
      }),
    });

    // 1) Missing/undefined AND explicit false legacyWritersShutdownVerified MUST fail closed
    for (const val of [undefined, false] as const) {
      await assert.rejects(
        () =>
          runCredentialRelocation({
            adapter: store,
            dryRun: false,
            operatorAuthorized: true,
            operatorId: 'ops-1',
            operatorAuth: {
              authMethod: 'iam_admin_cli',
              authorizedBy: 'ops-1',
              credentialFingerprint: realFingerprint,
            },
            expectedProjectId: PROJECT_ID,
            expectedDatabaseId: DATABASE_ID,
            expectedMaintenanceGeneration: frozenGen,
            options: {
              storageMode: 'authoritative',
              legacyWritersShutdownVerified: val,
              isProduction: true,
              adminRuntimeOptions: { ...adminOpts, isProduction: true },
              vaultRuntimeOptions: { dedicatedKey: TEST_DEDICATED_KEY, isProduction: true },
            },
          }),
        (err: unknown) =>
          err instanceof CredentialRelocationError && err.code === 'RELOCATION_PREREQUISITES_UNAVAILABLE'
      );
    }

    // 2) Unprovisioned default behavior: CLI flags + valid Admin SA fingerprint + storageMode='authoritative'
    // + legacyWritersShutdownVerified=true are NOT sufficient without genuine shutdown, auth, and client verifiers!
    await assert.rejects(
      () =>
        runRelocationCli({
          argv: [
            '--execute',
            '--operator-id',
            'ops-cli',
            '--confirm-project',
            PROJECT_ID,
            '--confirm-database',
            DATABASE_ID,
            '--expected-generation',
            String(frozenGen),
            '--confirm-authoritative-storage',
          ],
          adapter: store,
          options: {
            storageMode: 'authoritative',
            legacyWritersShutdownVerified: true,
            adminRuntimeOptions: adminOpts,
            vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY },
            now: () => clockMs,
          },
        }),
      (err: unknown) =>
        err instanceof CredentialRelocationError && err.code === 'RELOCATION_PREREQUISITES_UNAVAILABLE'
    );

    // Same for verifyRelocationCutoverCompletion when providers are unprovisioned
    await assert.rejects(
      () =>
        runRelocationCli({
          argv: [
            '--verify-completion',
            '--operator-id',
            'ops-cli',
            '--confirm-project',
            PROJECT_ID,
            '--confirm-database',
            DATABASE_ID,
            '--expected-generation',
            String(frozenGen),
            '--confirm-authoritative-storage',
          ],
          adapter: store,
          options: {
            storageMode: 'authoritative',
            legacyWritersShutdownVerified: true,
            isProduction: true,
            adminRuntimeOptions: { ...adminOpts, isProduction: true },
            vaultRuntimeOptions: { dedicatedKey: TEST_DEDICATED_KEY, isProduction: true },
            now: () => clockMs,
          },
        }),
      (err: unknown) =>
        err instanceof CredentialRelocationError && err.code === 'RELOCATION_PREREQUISITES_UNAVAILABLE'
    );

    // 3) Production bypass attempts via allowSyntheticOperatorAuthForTest / rulesCutoverVerified / synthetic verifiers fail closed
    const prodBypassCases: Array<Partial<RelocationRuntimeOptions>> = [
      { allowSyntheticOperatorAuthForTest: true },
      { rulesCutoverVerified: true },
      { operatorAuthorizationVerifier: { ...makeValidOpAuthVerifier(), isSynthetic: true } },
      { legacyWriterShutdownVerifier: { ...makeValidShutdownVerifier(), isSynthetic: true } },
      { clientRuleVerifier: makeValidClientVerifier({ isSynthetic: true }) },
    ];
    for (const bypassOpt of prodBypassCases) {
      await assert.rejects(
        () =>
          runCredentialRelocation({
            adapter: store,
            dryRun: false,
            operatorAuthorized: true,
            operatorId: 'ops-1',
            operatorAuth: {
              authMethod: 'iam_admin_cli',
              authorizedBy: 'ops-1',
              credentialFingerprint: realFingerprint,
            },
            expectedProjectId: PROJECT_ID,
            expectedDatabaseId: DATABASE_ID,
            expectedMaintenanceGeneration: frozenGen,
            options: {
              storageMode: 'authoritative',
              legacyWritersShutdownVerified: true,
              isProduction: true,
              adminRuntimeOptions: { ...adminOpts, isProduction: true },
              vaultRuntimeOptions: { dedicatedKey: TEST_DEDICATED_KEY, isProduction: true },
              operatorAuthorizationVerifier: makeValidOpAuthVerifier(),
              legacyWriterShutdownVerifier: makeValidShutdownVerifier(),
              clientRuleVerifier: makeValidClientVerifier(),
              now: () => clockMs,
              ...bypassOpt,
            },
          }),
        (err: unknown) =>
          err instanceof CredentialRelocationError && err.code === 'RELOCATION_PREREQUISITES_UNAVAILABLE'
      );
    }

    // 4) Stale, expired, and target-mismatched evidence fail closed for both shutdown & operator authorization
    assert.throws(
      () =>
        validateLegacyWriterShutdownEvidence(
          {
            verified: true,
            verifierId: 'v1',
            projectId: PROJECT_ID,
            databaseId: DATABASE_ID,
            maintenanceState: 'cutover_frozen',
            maintenanceGeneration: frozenGen,
            freezeToken,
            attemptId: 'att_1',
            legacyWritersStopped: true,
            checkedAtMs: clockMs - 5_000,
            expiresAtMs: clockMs + 60_000,
          },
          {
            expectedVerifierId: 'v1',
            projectId: PROJECT_ID,
            databaseId: DATABASE_ID,
            maintenanceGeneration: frozenGen,
            freezeToken,
            attemptId: 'att_1',
            attemptStartedAtMs: clockMs,
            nowMs: clockMs,
            maxAgeMs: 60_000,
          }
        ),
      (err: unknown) =>
        err instanceof CredentialRelocationError && err.code === 'RELOCATION_PREREQUISITES_UNAVAILABLE'
    );

    assert.throws(
      () =>
        validateOperatorAuthorizationEvidence(
          {
            authorized: true,
            verifierId: 'v1',
            authMethod: 'iam_admin_cli',
            operatorId: 'ops-1',
            projectId: 'wrong-project-id',
            databaseId: DATABASE_ID,
            maintenanceGeneration: frozenGen,
            freezeToken,
            attemptId: 'att_2',
            signatureOrAssertionVerified: true,
            issuedAtMs: clockMs,
            expiresAtMs: clockMs + 60_000,
          },
          {
            expectedVerifierId: 'v1',
            operatorId: 'ops-1',
            projectId: PROJECT_ID,
            databaseId: DATABASE_ID,
            maintenanceGeneration: frozenGen,
            freezeToken,
            attemptId: 'att_2',
            attemptStartedAtMs: clockMs,
            nowMs: clockMs,
            maxAgeMs: 60_000,
          }
        ),
      (err: unknown) =>
        err instanceof CredentialRelocationError && err.code === 'RELOCATION_TARGET_MISMATCH'
    );

    // Mismatched database / freezeToken / expired op-auth via runCredentialRelocation rejects cleanly
    await assert.rejects(
      () =>
        runCredentialRelocation({
          adapter: store,
          dryRun: false,
          operatorAuthorized: true,
          operatorId: 'ops-1',
          operatorAuth: {
            authMethod: 'iam_admin_cli',
            authorizedBy: 'ops-1',
            credentialFingerprint: realFingerprint,
          },
          expectedProjectId: PROJECT_ID,
          expectedDatabaseId: DATABASE_ID,
          expectedMaintenanceGeneration: frozenGen,
          options: {
            storageMode: 'authoritative',
            legacyWritersShutdownVerified: true,
            isProduction: true,
            adminRuntimeOptions: { ...adminOpts, isProduction: true },
            vaultRuntimeOptions: { dedicatedKey: TEST_DEDICATED_KEY, isProduction: true },
            legacyWriterShutdownVerifier: {
              verifierId: 'shutdown_verifier_v1',
              isConfigured: true,
              verifyLegacyWritersShutdown: async ({ attemptId }) => ({
                verified: true,
                verifierId: 'shutdown_verifier_v1',
                projectId: PROJECT_ID,
                databaseId: DEFAULT_FIRESTORE_DATABASE_ID,
                maintenanceState: 'cutover_frozen',
                maintenanceGeneration: frozenGen,
                freezeToken,
                attemptId,
                legacyWritersStopped: true,
                checkedAtMs: clockMs,
                expiresAtMs: clockMs + 60_000,
              }),
            },
            operatorAuthorizationVerifier: makeValidOpAuthVerifier(),
            clientRuleVerifier: makeValidClientVerifier(),
            now: () => clockMs,
          },
        }),
      (err: unknown) =>
        err instanceof CredentialRelocationError && err.code === 'RELOCATION_TARGET_MISMATCH'
    );

    // Expired operator authorization evidence rejected
    await assert.rejects(
      () =>
        runCredentialRelocation({
          adapter: store,
          dryRun: false,
          operatorAuthorized: true,
          operatorId: 'ops-1',
          operatorAuth: {
            authMethod: 'iam_admin_cli',
            authorizedBy: 'ops-1',
            credentialFingerprint: realFingerprint,
          },
          expectedProjectId: PROJECT_ID,
          expectedDatabaseId: DATABASE_ID,
          expectedMaintenanceGeneration: frozenGen,
          options: {
            storageMode: 'authoritative',
            legacyWritersShutdownVerified: true,
            isProduction: true,
            adminRuntimeOptions: { ...adminOpts, isProduction: true },
            vaultRuntimeOptions: { dedicatedKey: TEST_DEDICATED_KEY, isProduction: true },
            legacyWriterShutdownVerifier: makeValidShutdownVerifier(),
            operatorAuthorizationVerifier: {
              verifierId: 'operator_auth_verifier_v1',
              isConfigured: true,
              verifyOperatorAuthorization: async ({ operatorId, projectId, databaseId, maintenanceGeneration, freezeToken: ft, attemptId }) => ({
                authorized: true,
                verifierId: 'operator_auth_verifier_v1',
                authMethod: 'iam_admin_cli',
                operatorId,
                projectId,
                databaseId,
                maintenanceGeneration,
                freezeToken: ft,
                attemptId,
                signatureOrAssertionVerified: true,
                issuedAtMs: clockMs,
                expiresAtMs: clockMs, // Already expired at nowMs === expiresAtMs
              }),
            },
            clientRuleVerifier: makeValidClientVerifier(),
            now: () => clockMs,
          },
        }),
      (err: unknown) =>
        err instanceof CredentialRelocationError && err.code === 'RELOCATION_CONFIRMATION_REQUIRED'
    );

    // 5) Genuine provisioned verifiers (isProduction: true simulation with fresh, target-bound evidence) execute & verify completion
    const prodSimEngine = createAuthoritativeReadinessEngine({
      ttlMs: 60_000,
      now: () => clockMs,
      expectedProjectId: PROJECT_ID,
      expectedDatabaseId: DATABASE_ID,
    });
    const execReport = await runCredentialRelocation({
      adapter: store,
      dryRun: false,
      operatorAuthorized: true,
      operatorId: 'ops-1',
      operatorAuth: {
        authMethod: 'iam_admin_cli',
        authorizedBy: 'ops-1',
        credentialFingerprint: realFingerprint,
      },
      expectedProjectId: PROJECT_ID,
      expectedDatabaseId: DATABASE_ID,
      expectedMaintenanceGeneration: frozenGen,
      options: {
        storageMode: 'authoritative',
        legacyWritersShutdownVerified: true,
        isProduction: true,
        adminRuntimeOptions: { ...adminOpts, isProduction: true },
        vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY, isProduction: true },
        legacyWriterShutdownVerifier: makeValidShutdownVerifier(),
        operatorAuthorizationVerifier: makeValidOpAuthVerifier(),
        readinessEngine: prodSimEngine,
        clientRuleVerifier: makeValidClientVerifier(),
        now: () => clockMs,
      },
    });
    assert.equal(execReport.executed, true);
    assert.equal(execReport.mutatedCount, 1);

    const compReport = await verifyRelocationCutoverCompletion({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'ops-1',
      operatorAuth: {
        authMethod: 'iam_admin_cli',
        authorizedBy: 'ops-1',
        credentialFingerprint: realFingerprint,
      },
      expectedProjectId: PROJECT_ID,
      expectedDatabaseId: DATABASE_ID,
      expectedMaintenanceGeneration: frozenGen,
      options: {
        storageMode: 'authoritative',
        legacyWritersShutdownVerified: true,
        isProduction: true,
        adminRuntimeOptions: { ...adminOpts, isProduction: true },
        vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY, isProduction: true },
        legacyWriterShutdownVerifier: makeValidShutdownVerifier(),
        operatorAuthorizationVerifier: makeValidOpAuthVerifier(),
        readinessEngine: prodSimEngine,
        clientRuleVerifier: makeValidClientVerifier(),
        now: () => clockMs,
      },
    });
    assert.equal(compReport.verified, true);
    assert.equal(compReport.verifiedAlreadyRelocatedCount, 1);
  });

  it('13. Routes restricted client verification exclusively through AuthoritativeReadinessEngine without direct bypass for timestamps, attemptId, target binding, timeouts, replay, or mandatory systemMaintenance denial', async () => {
    const store = new SyntheticRelocationFirestoreStore();
    const uid = 'user_client_route';
    const cipherV1 = encryptSecretsV1(
      { wpUsername: 'u', wpAppPassword: 'pw-client-route', wcConsumerKey: '', wcConsumerSecret: '' },
      { geminiKey: TEST_GEMINI_KEY }
    );
    store.seed('websites', 'site_route_1', { ownerId: uid });
    store.seed('wpConnections', 'site_route_1', {
      ownerId: uid,
      websiteId: 'site_route_1',
      siteUrl: 'https://route.example',
      seoPlugin: 'none',
      hasWpAppPassword: true,
      hasWcKeys: false,
      encryptedSecrets: cipherV1,
      status: 'connected',
    });
    const frozenGen = await enterCutoverFrozen(store);

    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const saPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const adminOpts = {
      authMode: 'service_account' as const,
      clientEmail: 'reloc-route@test-project.iam.gserviceaccount.com',
      privateKey: saPem,
      isProduction: false,
    };
    const { validateFirebaseAdminConfig } = await import('../server/firebaseAdmin.ts');
    const realFingerprint = validateFirebaseAdminConfig({
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      ...adminOpts,
    }).credentialFingerprint;

    let clockMs = 1_766_100_000_000;

    const validShutdown: LegacyWriterShutdownVerifier = {
      verifierId: 'shutdown_route_v1',
      isConfigured: true,
      verifyLegacyWritersShutdown: async ({ projectId, databaseId, maintenanceGeneration, freezeToken, attemptId }) => ({
        verified: true,
        verifierId: 'shutdown_route_v1',
        projectId,
        databaseId,
        maintenanceState: 'cutover_frozen',
        maintenanceGeneration,
        freezeToken,
        attemptId,
        legacyWritersStopped: true,
        checkedAtMs: clockMs,
        expiresAtMs: clockMs + 60_000,
      }),
    };
    const validOpAuth: RelocationOperatorAuthorizationVerifier = {
      verifierId: 'opauth_route_v1',
      isConfigured: true,
      verifyOperatorAuthorization: async ({ operatorId, projectId, databaseId, maintenanceGeneration, freezeToken, attemptId }) => ({
        authorized: true,
        verifierId: 'opauth_route_v1',
        authMethod: 'iam_admin_cli',
        operatorId,
        projectId,
        databaseId,
        maintenanceGeneration,
        freezeToken,
        attemptId,
        signatureOrAssertionVerified: true,
        issuedAtMs: clockMs,
        expiresAtMs: clockMs + 60_000,
      }),
    };

    const runWithClientVerifier = async (
      verifier: RestrictedClientRuleVerifier,
      extraOpts?: Partial<RelocationRuntimeOptions>
    ) =>
      runCredentialRelocation({
        adapter: store,
        dryRun: false,
        operatorAuthorized: true,
        operatorId: 'ops-route',
        operatorAuth: {
          authMethod: 'iam_admin_cli',
          authorizedBy: 'ops-route',
          credentialFingerprint: realFingerprint,
        },
        expectedProjectId: PROJECT_ID,
        expectedDatabaseId: DATABASE_ID,
        expectedMaintenanceGeneration: frozenGen,
        options: {
          storageMode: 'authoritative',
          legacyWritersShutdownVerified: true,
          isProduction: true,
          adminRuntimeOptions: { ...adminOpts, isProduction: true },
          vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY, isProduction: true },
          legacyWriterShutdownVerifier: validShutdown,
          operatorAuthorizationVerifier: validOpAuth,
          clientRuleVerifier: verifier,
          now: () => clockMs,
          ...extraOpts,
        },
      });

    // Notice: readinessEngine is NOT passed directly in all of the below;
    // credentialRelocation MUST still enforce every AuthoritativeReadinessEngine guard!

    // 1) Omitted systemMaintenanceDenied (undefined) OR false MUST reject
    for (const maintFlag of [undefined, false] as const) {
      resetDefaultAuthoritativeReadinessForTest();
      const missingMaintVerifier: RestrictedClientRuleVerifier = {
        verifierId: 'route_v1',
        isConfigured: true,
        verifyClientRulesCutover: async ({ projectId, databaseId, attemptId }) => ({
          authContextType: 'verified_non_admin_client',
          projectId,
          databaseId,
          attemptId,
          wpConnectionSecretsDenied: true,
          wpConnectionsClientWriteDenied: true,
          ...(maintFlag !== undefined ? { systemMaintenanceDenied: maintFlag } : {}),
          verifierId: 'route_v1',
          checkedAtMs: clockMs,
        }),
      };
      await assert.rejects(
        () => runWithClientVerifier(missingMaintVerifier),
        (err: unknown) =>
          err instanceof CredentialRelocationError &&
          err.code === 'RELOCATION_PREREQUISITES_UNAVAILABLE' &&
          err.message.includes('WP_RULES_CUTOVER_UNVERIFIED')
      );
    }

    // 2) Stale timestamp rejected via readinessEngine validator
    resetDefaultAuthoritativeReadinessForTest();
    const staleVerifier: RestrictedClientRuleVerifier = {
      verifierId: 'route_v1',
      isConfigured: true,
      verifyClientRulesCutover: async ({ projectId, databaseId, attemptId }) => ({
        authContextType: 'verified_non_admin_client',
        projectId,
        databaseId,
        attemptId,
        wpConnectionSecretsDenied: true,
        wpConnectionsClientWriteDenied: true,
        systemMaintenanceDenied: true,
        verifierId: 'route_v1',
        checkedAtMs: clockMs - 5_000,
      }),
    };
    await assert.rejects(
      () => runWithClientVerifier(staleVerifier),
      (err: unknown) =>
        err instanceof CredentialRelocationError &&
        err.code === 'RELOCATION_PREREQUISITES_UNAVAILABLE' &&
        err.message.includes('WP_RULES_CUTOVER_UNVERIFIED')
    );

    // 3) Mismatched attemptId rejected via readinessEngine validator
    resetDefaultAuthoritativeReadinessForTest();
    const badAttemptVerifier: RestrictedClientRuleVerifier = {
      verifierId: 'route_v1',
      isConfigured: true,
      verifyClientRulesCutover: async ({ projectId, databaseId }) => ({
        authContextType: 'verified_non_admin_client',
        projectId,
        databaseId,
        attemptId: 'spoofed_attempt_id',
        wpConnectionSecretsDenied: true,
        wpConnectionsClientWriteDenied: true,
        systemMaintenanceDenied: true,
        verifierId: 'route_v1',
        checkedAtMs: clockMs,
      }),
    };
    await assert.rejects(
      () => runWithClientVerifier(badAttemptVerifier),
      (err: unknown) =>
        err instanceof CredentialRelocationError &&
        err.code === 'RELOCATION_PREREQUISITES_UNAVAILABLE' &&
        err.message.includes('WP_RULES_CUTOVER_UNVERIFIED')
    );

    // 4) Target mismatch rejected via readinessEngine validator
    resetDefaultAuthoritativeReadinessForTest();
    const badTargetVerifier: RestrictedClientRuleVerifier = {
      verifierId: 'route_v1',
      isConfigured: true,
      verifyClientRulesCutover: async ({ attemptId }) => ({
        authContextType: 'verified_non_admin_client',
        projectId: 'other-project',
        databaseId: DATABASE_ID,
        attemptId,
        wpConnectionSecretsDenied: true,
        wpConnectionsClientWriteDenied: true,
        systemMaintenanceDenied: true,
        verifierId: 'route_v1',
        checkedAtMs: clockMs,
      }),
    };
    await assert.rejects(
      () => runWithClientVerifier(badTargetVerifier),
      (err: unknown) =>
        err instanceof CredentialRelocationError &&
        err.code === 'RELOCATION_PREREQUISITES_UNAVAILABLE' &&
        err.message.includes('WP_RULES_CUTOVER_UNVERIFIED')
    );

    // 5) Hanging verifier aborts at bounded probeTimeoutMs AND enforces backoff on immediate retry
    resetDefaultAuthoritativeReadinessForTest();
    let sawAbort = false;
    const timeoutVerifier: RestrictedClientRuleVerifier = {
      verifierId: 'route_v1',
      isConfigured: true,
      verifyClientRulesCutover: ({ signal }) =>
        new Promise((_resolve) => {
          signal.addEventListener('abort', () => {
            sawAbort = true;
          });
        }),
    };
    await assert.rejects(
      () => runWithClientVerifier(timeoutVerifier, { probeTimeoutMs: 250 }),
      (err: unknown) =>
        err instanceof CredentialRelocationError &&
        err.code === 'RELOCATION_PREREQUISITES_UNAVAILABLE' &&
        err.message.includes('WP_READINESS_TIMEOUT')
    );
    assert.equal(sawAbort, true);

    // Immediate retry without advancing clock triggers readiness backoff cooldown!
    await assert.rejects(
      () => runWithClientVerifier(timeoutVerifier, { probeTimeoutMs: 250 }),
      (err: unknown) =>
        err instanceof CredentialRelocationError &&
        err.code === 'RELOCATION_PREREQUISITES_UNAVAILABLE' &&
        err.message.includes('WP_READINESS_BACKOFF')
    );

    // 6) Cached readinessEngine from an older probe that lacked systemMaintenanceDenied cannot pass relocation
    const partialEngine = createAuthoritativeReadinessEngine({
      ttlMs: 60_000,
      now: () => clockMs,
      expectedProjectId: PROJECT_ID,
      expectedDatabaseId: DATABASE_ID,
    });
    await partialEngine.verifyClientRules({
      binding: {
        projectId: PROJECT_ID,
        databaseId: DATABASE_ID,
        expectedProjectId: PROJECT_ID,
        expectedDatabaseId: DATABASE_ID,
        isProduction: false,
      },
      verifier: {
        verifierId: 'legacy_partial_verifier',
        isConfigured: true,
        verifyClientRulesCutover: async ({ projectId, databaseId, attemptId }) => ({
          authContextType: 'verified_non_admin_client',
          projectId,
          databaseId,
          attemptId,
          wpConnectionSecretsDenied: true,
          wpConnectionsClientWriteDenied: true,
          verifierId: 'legacy_partial_verifier',
          checkedAtMs: clockMs,
        }),
      },
      isProduction: false,
    });
    assert.throws(
      () =>
        validateClientRuleProbeEvidence(
          {
            authContextType: 'verified_non_admin_client',
            projectId: PROJECT_ID,
            databaseId: DATABASE_ID,
            attemptId: 'att_req',
            wpConnectionSecretsDenied: true,
            wpConnectionsClientWriteDenied: true,
            verifierId: 'legacy_partial_verifier',
            checkedAtMs: clockMs,
          },
          {
            expectedVerifierId: 'legacy_partial_verifier',
            projectId: PROJECT_ID,
            databaseId: DATABASE_ID,
            attemptId: 'att_req',
            requireSystemMaintenanceDenied: true,
          }
        ),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError && err.code === 'WP_RULES_CUTOVER_UNVERIFIED'
    );
    await assert.rejects(
      () =>
        runCredentialRelocation({
          adapter: store,
          dryRun: false,
          operatorAuthorized: true,
          operatorId: 'ops-route',
          operatorAuth: {
            authMethod: 'iam_admin_cli',
            authorizedBy: 'ops-route',
            credentialFingerprint: realFingerprint,
          },
          expectedProjectId: PROJECT_ID,
          expectedDatabaseId: DATABASE_ID,
          expectedMaintenanceGeneration: frozenGen,
          options: {
            storageMode: 'authoritative',
            legacyWritersShutdownVerified: true,
            isProduction: true,
            adminRuntimeOptions: { ...adminOpts, isProduction: true },
            vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY, isProduction: true },
            legacyWriterShutdownVerifier: validShutdown,
            operatorAuthorizationVerifier: validOpAuth,
            readinessEngine: partialEngine,
            now: () => clockMs,
          },
        }),
      (err: unknown) =>
        err instanceof CredentialRelocationError && err.code === 'RELOCATION_PREREQUISITES_UNAVAILABLE'
    );
  });
});
