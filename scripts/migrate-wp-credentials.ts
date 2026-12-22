import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_RELOCATION_BATCH_SIZE,
  createRealRelocationFirestoreAdapter,
  runCredentialRelocation,
  verifyRelocationCutoverCompletion,
  type RelocationCompletionVerificationReport,
  type RelocationFirestoreAdapter,
  type RelocationOperatorAuthBinding,
  type RelocationRunReport,
  type RelocationRuntimeOptions,
} from '../server/credentialRelocation.ts';
import { validateFirebaseAdminConfig } from '../server/firebaseAdmin.ts';

export interface ParsedRelocationCliArgs {
  dryRun: boolean;
  execute: boolean;
  verifyCompletion: boolean;
  resume: boolean;
  batchSize: number;
  maxBatches?: number;
  leaseTtlMs?: number;
  operatorId?: string;
  confirmProject?: string;
  confirmDatabase?: string;
  expectedGeneration?: number;
  confirmFreezeToken?: string;
  migrationId?: string;
  workerId?: string;
  confirmAuthoritativeStorage: boolean;
}

export function sanitizeRelocationCliError(
  err: unknown,
  extraSecrets: Array<string | undefined> = []
): { ok: false; code: string; error: string } {
  const code =
    err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : 'CLI_ERROR';
  let msg = err instanceof Error ? err.message : 'Credential relocation CLI failed.';

  msg = msg
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, '[REDACTED_JWT]')
    .replace(/\bv[12]:[A-Za-z0-9+/=_-]{4,}:[A-Za-z0-9+/=_-]{4,}:[A-Za-z0-9+/=_-]{4,}/g, '[REDACTED_CIPHERTEXT]')
    .replace(/((?:key|token|secret|password|private_key|client_secret)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]');

  const envSecrets = [
    ...extraSecrets,
    process.env.CREDENTIALS_ENCRYPTION_KEY,
    process.env.GEMINI_API_KEY,
    process.env.FIREBASE_ADMIN_SERVICE_ACCOUNT_JSON,
    process.env.FIREBASE_ADMIN_PRIVATE_KEY,
  ];
  for (const secret of envSecrets) {
    if (secret && secret.length >= 6 && msg.includes(secret)) {
      msg = msg.split(secret).join('[REDACTED]');
    }
  }

  return {
    ok: false,
    code,
    error: msg.slice(0, 320),
  };
}

export function parseRelocationCliArgs(argv: string[]): ParsedRelocationCliArgs {
  let dryRun = true;
  let execute = false;
  let verifyCompletion = false;
  let resume = false;
  let batchSize = DEFAULT_RELOCATION_BATCH_SIZE;
  let maxBatches: number | undefined;
  let leaseTtlMs: number | undefined;
  let operatorId: string | undefined;
  let confirmProject: string | undefined;
  let confirmDatabase: string | undefined;
  let expectedGeneration: number | undefined;
  let confirmFreezeToken: string | undefined;
  let migrationId: string | undefined;
  let workerId: string | undefined;
  let confirmAuthoritativeStorage = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
      execute = false;
      verifyCompletion = false;
    } else if (arg === '--execute') {
      execute = true;
      dryRun = false;
    } else if (arg === '--verify-completion') {
      verifyCompletion = true;
      dryRun = false;
    } else if (arg === '--resume') {
      resume = true;
    } else if (arg === '--confirm-authoritative-storage') {
      confirmAuthoritativeStorage = true;
    } else if (arg === '--batch-size') {
      const next = argv[i + 1];
      if (!next) throw new Error('--batch-size requires an integer argument.');
      batchSize = Number(next);
      i += 1;
    } else if (arg === '--max-batches') {
      const next = argv[i + 1];
      if (!next) throw new Error('--max-batches requires an integer argument.');
      maxBatches = Number(next);
      i += 1;
    } else if (arg === '--lease-ttl-ms') {
      const next = argv[i + 1];
      if (!next) throw new Error('--lease-ttl-ms requires an integer argument.');
      leaseTtlMs = Number(next);
      i += 1;
    } else if (arg === '--operator-id') {
      operatorId = argv[i + 1];
      i += 1;
    } else if (arg === '--confirm-project') {
      confirmProject = argv[i + 1];
      i += 1;
    } else if (arg === '--confirm-database') {
      confirmDatabase = argv[i + 1];
      i += 1;
    } else if (arg === '--expected-generation') {
      const next = argv[i + 1];
      if (!next) throw new Error('--expected-generation requires a positive integer.');
      expectedGeneration = Number(next);
      i += 1;
    } else if (arg === '--confirm-freeze-token') {
      confirmFreezeToken = argv[i + 1];
      i += 1;
    } else if (arg === '--migration-id') {
      migrationId = argv[i + 1];
      i += 1;
    } else if (arg === '--worker-id') {
      workerId = argv[i + 1];
      i += 1;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  return {
    dryRun,
    execute,
    verifyCompletion,
    resume,
    batchSize,
    maxBatches,
    leaseTtlMs,
    operatorId,
    confirmProject,
    confirmDatabase,
    expectedGeneration,
    confirmFreezeToken,
    migrationId,
    workerId,
    confirmAuthoritativeStorage,
  };
}

export async function runRelocationCli(params: {
  argv: string[];
  adapter?: RelocationFirestoreAdapter;
  options?: RelocationRuntimeOptions;
  operatorAuthOverride?: RelocationOperatorAuthBinding;
}): Promise<RelocationRunReport | RelocationCompletionVerificationReport> {
  const parsed = parseRelocationCliArgs(params.argv);
  const adapter =
    params.adapter ?? createRealRelocationFirestoreAdapter(params.options);

  if (parsed.dryRun) {
    return runCredentialRelocation({
      adapter,
      dryRun: true,
      batchSize: parsed.batchSize,
      maxBatches: parsed.maxBatches,
      options: params.options,
    });
  }

  if (!parsed.operatorId?.trim()) {
    throw new Error('--execute / --verify-completion requires --operator-id <id>.');
  }
  if (!parsed.confirmProject?.trim() || !parsed.confirmDatabase?.trim()) {
    throw new Error('--execute requires --confirm-project <projectId> and --confirm-database <databaseId>.');
  }
  if (
    parsed.expectedGeneration === undefined ||
    !Number.isInteger(parsed.expectedGeneration) ||
    parsed.expectedGeneration < 1
  ) {
    throw new Error('--execute requires --expected-generation <positiveInteger>.');
  }
  if (!parsed.confirmAuthoritativeStorage) {
    throw new Error(
      '--execute / --verify-completion requires --confirm-authoritative-storage (operator CLI safety acknowledgement; does not substitute for server config, shutdown verification, or operator authorization providers).'
    );
  }

  let operatorAuth: RelocationOperatorAuthBinding;
  if (params.operatorAuthOverride) {
    operatorAuth = params.operatorAuthOverride;
  } else {
    const validatedAdmin = validateFirebaseAdminConfig({
      projectId: adapter.projectId,
      databaseId: adapter.databaseId,
      ...(params.options?.adminRuntimeOptions || {}),
    });
    operatorAuth = {
      authMethod: 'iam_admin_cli',
      authorizedBy: parsed.operatorId.trim(),
      credentialFingerprint: validatedAdmin.credentialFingerprint,
    };
  }

  const runtimeOptions: RelocationRuntimeOptions = {
    ...(params.options || {}),
    ...(parsed.leaseTtlMs !== undefined ? { leaseTtlMs: parsed.leaseTtlMs } : {}),
  };

  if (parsed.verifyCompletion) {
    return verifyRelocationCutoverCompletion({
      adapter,
      operatorAuthorized: true,
      operatorId: parsed.operatorId,
      operatorAuth,
      expectedProjectId: parsed.confirmProject,
      expectedDatabaseId: parsed.confirmDatabase,
      expectedMaintenanceGeneration: parsed.expectedGeneration,
      expectedFreezeToken: parsed.confirmFreezeToken,
      batchSize: parsed.batchSize,
      options: runtimeOptions,
    });
  }

  return runCredentialRelocation({
    adapter,
    dryRun: false,
    operatorAuthorized: true,
    operatorId: parsed.operatorId,
    operatorAuth,
    expectedProjectId: parsed.confirmProject,
    expectedDatabaseId: parsed.confirmDatabase,
    expectedMaintenanceGeneration: parsed.expectedGeneration,
    expectedFreezeToken: parsed.confirmFreezeToken,
    migrationId: parsed.migrationId,
    workerId: parsed.workerId,
    batchSize: parsed.batchSize,
    maxBatches: parsed.maxBatches,
    resume: parsed.resume,
    options: runtimeOptions,
  });
}

const isMainModule =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  runRelocationCli({ argv: process.argv.slice(2) })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
    })
    .catch((err) => {
      console.error(JSON.stringify(sanitizeRelocationCliError(err)));
      process.exitCode = 1;
    });
}
