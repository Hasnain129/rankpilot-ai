import crypto from 'node:crypto';
import {
  deleteApp,
  getApps,
  initializeApp,
  cert,
  type App,
} from 'firebase-admin/app';
import {
  initializeFirestore,
  type Firestore,
} from 'firebase-admin/firestore';
import { getFirebaseConfig } from './firebaseAuth.ts';
import {
  AuthoritativeReadinessError,
  getDefaultAuthoritativeReadinessEngine,
  type AuthoritativeReadinessConfig,
  type AuthoritativeReadinessEngine,
} from './authoritativeReadiness.ts';

export const RANKPILOT_ADMIN_APP_NAME = 'rankpilot-admin';
export const DEFAULT_FIRESTORE_DATABASE_ID = '(default)';
export const PRODUCTION_FIREBASE_PROJECT_ID = 'gen-lang-client-0459883385';
export const PRODUCTION_FIREBASE_DATABASE_ID =
  'ai-studio-2b954cbc-9b3e-4ce8-a9f5-4602e7604441';

/**
 * Supported authentication modes for `FIREBASE_ADMIN_AUTH_MODE`:
 * - `disabled`: Explicitly disables Admin SDK initialization (normal user-token mode).
 * - `service_account`: Strictly validated service-account JSON or split env credentials
 *   (intended for isolated synthetic tests / controlled staging only; never browser-exposed).
 * - `wif_vercel_oidc`: Reserved mode for Vercel OIDC + Google Cloud Workload Identity
 *   Federation (pending Phase C.2B/C.3 implementation; fails closed in Phase C.2A).
 */
export type FirebaseAdminAuthMode = 'disabled' | 'service_account' | 'wif_vercel_oidc';

export type FirebaseAdminStatusAuthMode =
  | FirebaseAdminAuthMode
  | 'unconfigured'
  | 'invalid';

export type FirebaseAdminErrorCode =
  | 'ADMIN_NOT_CONFIGURED'
  | 'ADMIN_INVALID_CONFIG'
  | 'ADMIN_MISSING_PROJECT_ID'
  | 'ADMIN_MISSING_DATABASE_ID'
  | 'ADMIN_DEFAULT_DATABASE_FORBIDDEN'
  | 'ADMIN_PLACEHOLDER_CONFIG'
  | 'ADMIN_AUTH_MODE_REQUIRED'
  | 'ADMIN_INVALID_AUTH_MODE'
  | 'ADMIN_AUTH_MODE_NOT_IMPLEMENTED'
  | 'ADMIN_CONFLICTING_CREDENTIALS'
  | 'ADMIN_INVALID_CREDENTIALS'
  | 'ADMIN_PROJECT_MISMATCH'
  | 'ADMIN_DATABASE_MISMATCH'
  | 'ADMIN_INCOMPATIBLE_EXISTING_APP'
  | 'ADMIN_UNEXPECTED_EMULATOR'
  | 'ADMIN_INITIALIZATION_FAILED'
  | 'ADMIN_CONNECTIVITY_FAILED';

export class FirebaseAdminError extends Error {
  readonly code: FirebaseAdminErrorCode;
  readonly status: number;

  constructor(code: FirebaseAdminErrorCode, message: string, status = 500) {
    super(message);
    this.name = 'FirebaseAdminError';
    this.code = code;
    this.status = status;
  }
}

export interface FirebaseAdminRuntimeOptions {
  projectId?: string;
  databaseId?: string;
  authMode?: string;
  serviceAccountJson?: string;
  clientEmail?: string;
  privateKey?: string;
  credentialProjectId?: string;
  wifProvider?: string;
  wifServiceAccountEmail?: string;
  emulatorHost?: string;
  authEmulatorHost?: string;
  allowEmulatorForTest?: boolean;
  isProduction?: boolean;
  appName?: string;
  readinessEngine?: AuthoritativeReadinessEngine;
  readinessConfig?: AuthoritativeReadinessConfig;
}

export interface ValidatedAdminConfig {
  appName: string;
  projectId: string;
  databaseId: string;
  authMode: 'service_account';
  serviceAccount: {
    projectId: string;
    clientEmail: string;
    privateKey: string;
  };
  credentialFingerprint: string;
  emulatorHost: string | null;
  authEmulatorHost: string | null;
  isProduction: boolean;
}

export interface FirebaseAdminHealthStatus {
  configured: boolean;
  configValid: boolean;
  authMode: FirebaseAdminStatusAuthMode;
  connectivityVerified: boolean;
  namedDatabaseEnforced: boolean;
  appName: string;
  statusCode: 'ok' | FirebaseAdminErrorCode;
}

export interface FirebaseAdminBinding {
  app: App;
  db: Firestore;
  projectId: string;
  databaseId: string;
  credentialFingerprint: string;
  emulatorHost: string | null;
}

const ADMIN_BINDINGS_SYMBOL = Symbol.for('rankpilot.firebaseAdmin.bindings');
const gGlobal = globalThis as typeof globalThis & {
  [ADMIN_BINDINGS_SYMBOL]?: WeakMap<App, FirebaseAdminBinding>;
};

function getBindingRegistry(): WeakMap<App, FirebaseAdminBinding> {
  if (!gGlobal[ADMIN_BINDINGS_SYMBOL]) {
    gGlobal[ADMIN_BINDINGS_SYMBOL] = new WeakMap<App, FirebaseAdminBinding>();
  }
  return gGlobal[ADMIN_BINDINGS_SYMBOL];
}

function getEngineForOptions(
  options?: FirebaseAdminRuntimeOptions
): AuthoritativeReadinessEngine {
  return options?.readinessEngine ?? getDefaultAuthoritativeReadinessEngine();
}

const PLACEHOLDER_PROJECT_IDS = new Set([
  'remixed-project-id',
  'your-project-id',
  'example-project-id',
  'my-project-id',
  'project-id',
  'placeholder',
  'undefined',
  'null',
]);

const PLACEHOLDER_DATABASE_IDS = new Set([
  'remixed-firestore-database-id',
  'your-database-id',
  'example-database-id',
  'my-database-id',
  'database-id',
  'placeholder',
  'undefined',
  'null',
]);

const PROJECT_ID_RE = /^[a-z][a-z0-9-]{2,62}[a-z0-9]$/;
const DATABASE_ID_RE = /^[a-z][a-z0-9-]{1,62}[a-z0-9]$/;
const SERVICE_ACCOUNT_EMAIL_RE = /^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
const LOOPBACK_HOST_PORT_RE = /^(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/;

function resolveIsProduction(options?: FirebaseAdminRuntimeOptions): boolean {
  if (typeof options?.isProduction === 'boolean') {
    return options.isProduction;
  }
  return (
    process.env.NODE_ENV === 'production' ||
    process.env.VERCEL_ENV === 'production'
  );
}

function validateProjectId(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new FirebaseAdminError(
      'ADMIN_MISSING_PROJECT_ID',
      'Firebase Admin requires an explicit non-empty projectId.',
      500
    );
  }
  const trimmed = raw.trim();
  if (trimmed !== raw) {
    throw new FirebaseAdminError(
      'ADMIN_INVALID_CONFIG',
      'Firebase projectId must not contain leading or trailing whitespace.',
      500
    );
  }
  if (PLACEHOLDER_PROJECT_IDS.has(trimmed.toLowerCase())) {
    throw new FirebaseAdminError(
      'ADMIN_PLACEHOLDER_CONFIG',
      'Placeholder Firebase projectId is not permitted.',
      500
    );
  }
  if (!PROJECT_ID_RE.test(trimmed)) {
    throw new FirebaseAdminError(
      'ADMIN_INVALID_CONFIG',
      'Configured Firebase projectId is malformed.',
      500
    );
  }
  return trimmed;
}

function validateDatabaseId(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new FirebaseAdminError(
      'ADMIN_MISSING_DATABASE_ID',
      'Firebase Admin requires an explicit non-empty named firestoreDatabaseId.',
      500
    );
  }
  const trimmed = raw.trim();
  if (trimmed !== raw) {
    throw new FirebaseAdminError(
      'ADMIN_INVALID_CONFIG',
      'Configured firestoreDatabaseId must not contain leading or trailing whitespace.',
      500
    );
  }
  const lower = trimmed.toLowerCase();
  if (lower === DEFAULT_FIRESTORE_DATABASE_ID || lower === 'default') {
    throw new FirebaseAdminError(
      'ADMIN_DEFAULT_DATABASE_FORBIDDEN',
      'Default Firestore database selection is forbidden; a named database ID is required.',
      500
    );
  }
  if (PLACEHOLDER_DATABASE_IDS.has(lower)) {
    throw new FirebaseAdminError(
      'ADMIN_PLACEHOLDER_CONFIG',
      'Placeholder Firestore databaseId is not permitted.',
      500
    );
  }
  if (!DATABASE_ID_RE.test(trimmed)) {
    throw new FirebaseAdminError(
      'ADMIN_INVALID_CONFIG',
      'Configured firestoreDatabaseId is malformed.',
      500
    );
  }
  return trimmed;
}

function validateEmulatorHostValue(raw: string): string {
  const trimmed = raw.trim();
  const match = LOOPBACK_HOST_PORT_RE.exec(trimmed);
  if (!match) {
    throw new FirebaseAdminError(
      'ADMIN_INVALID_CONFIG',
      'Emulator host must specify a valid loopback host:port.',
      500
    );
  }
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new FirebaseAdminError(
      'ADMIN_INVALID_CONFIG',
      'Emulator port must be between 1 and 65535.',
      500
    );
  }
  return trimmed;
}

function normalizePemPrivateKey(rawKey: string): string {
  const normalized = rawKey.replace(/\\n/g, '\n').trim();
  if (
    !normalized.includes('-----BEGIN PRIVATE KEY-----') ||
    !normalized.includes('-----END PRIVATE KEY-----')
  ) {
    if (
      !normalized.includes('-----BEGIN RSA PRIVATE KEY-----') ||
      !normalized.includes('-----END RSA PRIVATE KEY-----')
    ) {
      throw new FirebaseAdminError(
        'ADMIN_INVALID_CREDENTIALS',
        'Firebase Admin private key must be a valid PEM-encoded private key.',
        500
      );
    }
  }
  try {
    const keyObj = crypto.createPrivateKey({ key: normalized, format: 'pem' });
    if (keyObj.type !== 'private') {
      throw new Error('Not a private key');
    }
  } catch {
    throw new FirebaseAdminError(
      'ADMIN_INVALID_CREDENTIALS',
      'Firebase Admin private key could not be parsed as a valid cryptographic private key.',
      500
    );
  }
  return normalized;
}

function resolveProjectAndDatabase(options?: FirebaseAdminRuntimeOptions): {
  projectId: string;
  databaseId: string;
} {
  const hasExplicitProject = options !== undefined && Object.prototype.hasOwnProperty.call(options, 'projectId');
  const hasExplicitDatabase = options !== undefined && Object.prototype.hasOwnProperty.call(options, 'databaseId');

  let baseProjectId: unknown = options?.projectId;
  let baseDatabaseId: unknown = options?.databaseId;

  if (!hasExplicitProject || !hasExplicitDatabase) {
    try {
      const cfg = getFirebaseConfig();
      if (!hasExplicitProject) {
        baseProjectId = cfg.projectId;
      }
      if (!hasExplicitDatabase) {
        baseDatabaseId = cfg.firestoreDatabaseId;
      }
    } catch {
      throw new FirebaseAdminError(
        'ADMIN_INVALID_CONFIG',
        'Firebase configuration is missing or unreadable.',
        500
      );
    }
  }

  return {
    projectId: validateProjectId(baseProjectId),
    databaseId: validateDatabaseId(baseDatabaseId),
  };
}

function readRawAuthInputs(options?: FirebaseAdminRuntimeOptions) {
  const hasOpt = <K extends keyof FirebaseAdminRuntimeOptions>(k: K) =>
    options !== undefined && Object.prototype.hasOwnProperty.call(options, k);

  const rawAuthMode = (
    hasOpt('authMode') ? options?.authMode ?? '' : process.env.FIREBASE_ADMIN_AUTH_MODE ?? ''
  ).trim();

  const serviceAccountJson = (
    hasOpt('serviceAccountJson')
      ? options?.serviceAccountJson ?? ''
      : process.env.FIREBASE_SERVICE_ACCOUNT_JSON ?? ''
  ).trim();

  const clientEmail = (
    hasOpt('clientEmail')
      ? options?.clientEmail ?? ''
      : process.env.FIREBASE_ADMIN_CLIENT_EMAIL ?? ''
  ).trim();

  const privateKey = (
    hasOpt('privateKey')
      ? options?.privateKey ?? ''
      : process.env.FIREBASE_ADMIN_PRIVATE_KEY ?? ''
  ).trim();

  const credentialProjectId = (
    hasOpt('credentialProjectId')
      ? options?.credentialProjectId ?? ''
      : process.env.FIREBASE_ADMIN_PROJECT_ID ?? ''
  ).trim();

  const wifProvider = (
    hasOpt('wifProvider')
      ? options?.wifProvider ?? ''
      : process.env.GCP_WIF_PROVIDER ?? ''
  ).trim();

  const wifServiceAccountEmail = (
    hasOpt('wifServiceAccountEmail')
      ? options?.wifServiceAccountEmail ?? ''
      : process.env.FIREBASE_ADMIN_SERVICE_ACCOUNT_EMAIL ?? ''
  ).trim();

  const emulatorHost = (
    hasOpt('emulatorHost')
      ? options?.emulatorHost ?? ''
      : process.env.FIRESTORE_EMULATOR_HOST ?? ''
  ).trim();

  const authEmulatorHost = (
    hasOpt('authEmulatorHost')
      ? options?.authEmulatorHost ?? ''
      : process.env.FIREBASE_AUTH_EMULATOR_HOST ?? ''
  ).trim();

  return {
    rawAuthMode,
    serviceAccountJson,
    clientEmail,
    privateKey,
    credentialProjectId,
    wifProvider,
    wifServiceAccountEmail,
    emulatorHost,
    authEmulatorHost,
  };
}

export function validateFirebaseAdminConfig(
  options?: FirebaseAdminRuntimeOptions
): ValidatedAdminConfig {
  const isProduction = resolveIsProduction(options);
  const rawAppName = (options?.appName ?? RANKPILOT_ADMIN_APP_NAME).trim();
  if (!rawAppName || rawAppName === '[DEFAULT]') {
    throw new FirebaseAdminError(
      'ADMIN_INVALID_CONFIG',
      'Firebase Admin must use a dedicated non-default application name.',
      500
    );
  }

  const { projectId, databaseId } = resolveProjectAndDatabase(options);
  const inputs = readRawAuthInputs(options);

  // Fail closed on unexpected emulator configuration, especially in production.
  const hasEmulatorEnv = Boolean(inputs.emulatorHost || inputs.authEmulatorHost);
  if (hasEmulatorEnv || options?.allowEmulatorForTest === true) {
    if (isProduction) {
      throw new FirebaseAdminError(
        'ADMIN_UNEXPECTED_EMULATOR',
        'Firebase emulator configuration is strictly forbidden in production.',
        500
      );
    }
    if (options?.allowEmulatorForTest !== true) {
      throw new FirebaseAdminError(
        'ADMIN_UNEXPECTED_EMULATOR',
        'Emulator configuration requires explicit isolated test authorization.',
        500
      );
    }
    if (projectId === PRODUCTION_FIREBASE_PROJECT_ID) {
      throw new FirebaseAdminError(
        'ADMIN_UNEXPECTED_EMULATOR',
        'Isolated emulator configuration must not target the production Firebase project.',
        500
      );
    }
  }

  const validatedEmulatorHost = inputs.emulatorHost
    ? validateEmulatorHostValue(inputs.emulatorHost)
    : null;
  const validatedAuthEmulatorHost = inputs.authEmulatorHost
    ? validateEmulatorHostValue(inputs.authEmulatorHost)
    : null;

  const hasServiceAccountJson = Boolean(inputs.serviceAccountJson);
  const hasSplitServiceAccount = Boolean(inputs.clientEmail || inputs.privateKey);
  const hasWifVars = Boolean(inputs.wifProvider || inputs.wifServiceAccountEmail);
  const hasAnyCredentialMaterial =
    hasServiceAccountJson ||
    hasSplitServiceAccount ||
    Boolean(inputs.credentialProjectId) ||
    hasWifVars;

  if (!inputs.rawAuthMode) {
    if (hasAnyCredentialMaterial) {
      throw new FirebaseAdminError(
        'ADMIN_AUTH_MODE_REQUIRED',
        'FIREBASE_ADMIN_AUTH_MODE must be explicitly configured when credential settings are present.',
        500
      );
    }
    throw new FirebaseAdminError(
      'ADMIN_NOT_CONFIGURED',
      'Firebase Admin SDK is not configured.',
      503
    );
  }

  if (inputs.rawAuthMode === 'disabled') {
    if (hasAnyCredentialMaterial) {
      throw new FirebaseAdminError(
        'ADMIN_CONFLICTING_CREDENTIALS',
        'Admin credentials must not be configured when FIREBASE_ADMIN_AUTH_MODE is disabled.',
        500
      );
    }
    throw new FirebaseAdminError(
      'ADMIN_NOT_CONFIGURED',
      'Firebase Admin SDK is explicitly disabled.',
      503
    );
  }

  if (inputs.rawAuthMode === 'wif_vercel_oidc') {
    if (hasServiceAccountJson || hasSplitServiceAccount || Boolean(inputs.credentialProjectId)) {
      throw new FirebaseAdminError(
        'ADMIN_CONFLICTING_CREDENTIALS',
        'Service-account credentials conflict with wif_vercel_oidc authentication mode.',
        500
      );
    }
    throw new FirebaseAdminError(
      'ADMIN_AUTH_MODE_NOT_IMPLEMENTED',
      'Vercel OIDC Workload Identity Federation authentication mode is pending implementation.',
      503
    );
  }

  if (inputs.rawAuthMode !== 'service_account') {
    throw new FirebaseAdminError(
      'ADMIN_INVALID_AUTH_MODE',
      'Unsupported FIREBASE_ADMIN_AUTH_MODE value.',
      500
    );
  }

  // service_account mode validation
  if (hasWifVars) {
    throw new FirebaseAdminError(
      'ADMIN_CONFLICTING_CREDENTIALS',
      'Workload Identity Federation settings conflict with service_account authentication mode.',
      500
    );
  }
  if (hasServiceAccountJson && hasSplitServiceAccount) {
    throw new FirebaseAdminError(
      'ADMIN_CONFLICTING_CREDENTIALS',
      'Conflicting service-account credential sources: provide either JSON or split credentials, not both.',
      500
    );
  }
  if (!hasServiceAccountJson && !hasSplitServiceAccount) {
    throw new FirebaseAdminError(
      'ADMIN_NOT_CONFIGURED',
      'Firebase Admin service_account mode is selected, but required credentials are missing.',
      503
    );
  }

  let resolvedSaProjectId = '';
  let resolvedClientEmail = '';
  let resolvedPrivateKey = '';

  if (hasServiceAccountJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(inputs.serviceAccountJson);
    } catch {
      throw new FirebaseAdminError(
        'ADMIN_INVALID_CREDENTIALS',
        'Firebase Admin service-account JSON could not be parsed.',
        500
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new FirebaseAdminError(
        'ADMIN_INVALID_CREDENTIALS',
        'Firebase Admin service-account JSON must be a JSON object.',
        500
      );
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.type !== undefined && obj.type !== 'service_account') {
      throw new FirebaseAdminError(
        'ADMIN_INVALID_CREDENTIALS',
        'Firebase Admin credential JSON must have type "service_account".',
        500
      );
    }
    if (
      typeof obj.project_id !== 'string' ||
      !obj.project_id.trim() ||
      typeof obj.client_email !== 'string' ||
      !obj.client_email.trim() ||
      typeof obj.private_key !== 'string' ||
      !obj.private_key.trim()
    ) {
      throw new FirebaseAdminError(
        'ADMIN_INVALID_CREDENTIALS',
        'Firebase Admin service-account JSON is missing required fields.',
        500
      );
    }
    resolvedSaProjectId = obj.project_id.trim();
    resolvedClientEmail = obj.client_email.trim();
    resolvedPrivateKey = normalizePemPrivateKey(obj.private_key);

    if (inputs.credentialProjectId && inputs.credentialProjectId !== resolvedSaProjectId) {
      throw new FirebaseAdminError(
        'ADMIN_CONFLICTING_CREDENTIALS',
        'Configured FIREBASE_ADMIN_PROJECT_ID conflicts with service-account JSON project_id.',
        500
      );
    }
  } else {
    if (!inputs.clientEmail || !inputs.privateKey) {
      throw new FirebaseAdminError(
        'ADMIN_INVALID_CREDENTIALS',
        'Both client email and private key are required for split service-account credentials.',
        500
      );
    }
    resolvedSaProjectId = inputs.credentialProjectId || projectId;
    resolvedClientEmail = inputs.clientEmail;
    resolvedPrivateKey = normalizePemPrivateKey(inputs.privateKey);
  }

  if (resolvedSaProjectId !== projectId) {
    throw new FirebaseAdminError(
      'ADMIN_PROJECT_MISMATCH',
      'Service-account project ID does not match the configured Firebase project.',
      500
    );
  }
  if (!SERVICE_ACCOUNT_EMAIL_RE.test(resolvedClientEmail)) {
    throw new FirebaseAdminError(
      'ADMIN_INVALID_CREDENTIALS',
      'Firebase Admin client email format is invalid.',
      500
    );
  }

  const credentialFingerprint = crypto
    .createHash('sha256')
    .update(`${resolvedSaProjectId}\0${resolvedClientEmail}\0${resolvedPrivateKey}`, 'utf8')
    .digest('hex');

  return {
    appName: rawAppName,
    projectId,
    databaseId,
    authMode: 'service_account',
    serviceAccount: {
      projectId: resolvedSaProjectId,
      clientEmail: resolvedClientEmail,
      privateKey: resolvedPrivateKey,
    },
    credentialFingerprint,
    emulatorHost: validatedEmulatorHost,
    authEmulatorHost: validatedAuthEmulatorHost,
    isProduction,
  };
}

export function getFirebaseAdminStatus(
  options?: FirebaseAdminRuntimeOptions
): FirebaseAdminHealthStatus {
  const rawAppName = (options?.appName ?? RANKPILOT_ADMIN_APP_NAME).trim() || RANKPILOT_ADMIN_APP_NAME;
  const inputs = readRawAuthInputs(options);
  const rawMode = inputs.rawAuthMode;
  const hasAnyCreds = Boolean(
    inputs.serviceAccountJson ||
      inputs.clientEmail ||
      inputs.privateKey ||
      inputs.credentialProjectId ||
      inputs.wifProvider ||
      inputs.wifServiceAccountEmail
  );

  let derivedAuthMode: FirebaseAdminStatusAuthMode = 'invalid';
  if (!rawMode) {
    derivedAuthMode = hasAnyCreds ? 'invalid' : 'unconfigured';
  } else if (
    rawMode === 'disabled' ||
    rawMode === 'service_account' ||
    rawMode === 'wif_vercel_oidc'
  ) {
    derivedAuthMode = rawMode;
  }

  try {
    const validated = validateFirebaseAdminConfig(options);
    const snap = getEngineForOptions(options).getSnapshot({
      storageMode: 'authoritative',
      adminConfigValid: true,
      adminNamedDatabaseEnforced: true,
      isProduction: validated.isProduction,
      binding: {
        appName: validated.appName,
        projectId: validated.projectId,
        databaseId: validated.databaseId,
        credentialFingerprint: validated.credentialFingerprint,
        emulatorHost: validated.emulatorHost,
        expectedProjectId: validated.isProduction
          ? PRODUCTION_FIREBASE_PROJECT_ID
          : validated.projectId,
        expectedDatabaseId: validated.isProduction
          ? PRODUCTION_FIREBASE_DATABASE_ID
          : validated.databaseId,
        isProduction: validated.isProduction,
      },
      runtimeConfig: options?.readinessConfig,
    });
    return {
      configured: true,
      configValid: true,
      authMode: 'service_account',
      connectivityVerified: snap.connectivity.verified,
      namedDatabaseEnforced: true,
      appName: rawAppName,
      statusCode: 'ok',
    };
  } catch (err) {
    const code: FirebaseAdminErrorCode =
      err instanceof FirebaseAdminError ? err.code : 'ADMIN_INVALID_CONFIG';
    const configured =
      code === 'ADMIN_NOT_CONFIGURED'
        ? false
        : hasAnyCreds || Boolean(rawMode && rawMode !== 'disabled');

    let namedDatabaseEnforced = false;
    try {
      resolveProjectAndDatabase(options);
      namedDatabaseEnforced = true;
    } catch {
      namedDatabaseEnforced = false;
    }

    return {
      configured,
      configValid: false,
      authMode: derivedAuthMode,
      connectivityVerified: false,
      namedDatabaseEnforced,
      appName: rawAppName,
      statusCode: code,
    };
  }
}

export function getFirebaseAdminBinding(
  options?: FirebaseAdminRuntimeOptions
): FirebaseAdminBinding {
  const validated = validateFirebaseAdminConfig(options);
  const registry = getBindingRegistry();

  const existingNamedApp = getApps().find((a) => a.name === validated.appName);
  if (existingNamedApp) {
    if (existingNamedApp.options.projectId !== validated.projectId) {
      throw new FirebaseAdminError(
        'ADMIN_INCOMPATIBLE_EXISTING_APP',
        'Existing Firebase Admin application project ID does not match expected configuration.',
        500
      );
    }
    const existingBinding = registry.get(existingNamedApp);
    if (!existingBinding) {
      throw new FirebaseAdminError(
        'ADMIN_INCOMPATIBLE_EXISTING_APP',
        'Existing Firebase Admin application was initialized outside validated RankPilot bindings.',
        500
      );
    }
    if (
      existingBinding.projectId !== validated.projectId ||
      existingBinding.databaseId !== validated.databaseId ||
      existingBinding.credentialFingerprint !== validated.credentialFingerprint ||
      existingBinding.emulatorHost !== validated.emulatorHost
    ) {
      throw new FirebaseAdminError(
        'ADMIN_INCOMPATIBLE_EXISTING_APP',
        'Existing Firebase Admin application configuration conflicts with expected project, database, or credentials.',
        500
      );
    }
    if (existingBinding.db.databaseId !== validated.databaseId) {
      throw new FirebaseAdminError(
        'ADMIN_DATABASE_MISMATCH',
        'Existing Firestore instance databaseId does not match expected named database.',
        500
      );
    }
    return existingBinding;
  }

  let app: App;
  try {
    app = initializeApp(
      {
        credential: cert({
          projectId: validated.serviceAccount.projectId,
          clientEmail: validated.serviceAccount.clientEmail,
          privateKey: validated.serviceAccount.privateKey,
        }),
        projectId: validated.projectId,
      },
      validated.appName
    );
  } catch {
    throw new FirebaseAdminError(
      'ADMIN_INITIALIZATION_FAILED',
      'Failed to initialize dedicated Firebase Admin application.',
      500
    );
  }

  let db: Firestore;
  try {
    db = initializeFirestore(app, { preferRest: true }, validated.databaseId);
    if (validated.emulatorHost) {
      db.settings({ host: validated.emulatorHost, ssl: false });
    }
  } catch (err) {
    void deleteApp(app).catch(() => {});
    if (err instanceof FirebaseAdminError) {
      throw err;
    }
    throw new FirebaseAdminError(
      'ADMIN_INITIALIZATION_FAILED',
      'Failed to initialize named Cloud Firestore Admin client.',
      500
    );
  }

  if (
    !db.databaseId ||
    db.databaseId !== validated.databaseId ||
    db.databaseId === DEFAULT_FIRESTORE_DATABASE_ID
  ) {
    void deleteApp(app).catch(() => {});
    throw new FirebaseAdminError(
      'ADMIN_DATABASE_MISMATCH',
      'Initialized Firestore Admin instance did not bind to the required named database.',
      500
    );
  }

  const binding: FirebaseAdminBinding = {
    app,
    db,
    projectId: validated.projectId,
    databaseId: validated.databaseId,
    credentialFingerprint: validated.credentialFingerprint,
    emulatorHost: validated.emulatorHost,
  };
  registry.set(app, binding);
  return binding;
}

export function getFirebaseAdminApp(options?: FirebaseAdminRuntimeOptions): App {
  return getFirebaseAdminBinding(options).app;
}

export function getFirebaseAdminFirestore(
  options?: FirebaseAdminRuntimeOptions
): Firestore {
  return getFirebaseAdminBinding(options).db;
}

export async function verifyFirebaseAdminConnectivity(
  options?: FirebaseAdminRuntimeOptions,
  probeFn?: (binding: FirebaseAdminBinding) => Promise<void>
): Promise<{
  verified: true;
  projectId: string;
  databaseId: string;
  verifiedAt: string;
  expiresAt: string;
}> {
  const validated = validateFirebaseAdminConfig(options);
  const binding = getFirebaseAdminBinding(options);
  if (
    !binding.databaseId ||
    binding.databaseId === DEFAULT_FIRESTORE_DATABASE_ID ||
    binding.db.databaseId !== binding.databaseId
  ) {
    throw new FirebaseAdminError(
      'ADMIN_DATABASE_MISMATCH',
      'Refusing Admin connectivity probe against unverified or default Firestore database.',
      500
    );
  }
  if (
    validated.isProduction &&
    (binding.projectId !== PRODUCTION_FIREBASE_PROJECT_ID ||
      binding.databaseId !== PRODUCTION_FIREBASE_DATABASE_ID)
  ) {
    throw new FirebaseAdminError(
      'ADMIN_PROJECT_MISMATCH',
      'Production Admin connectivity probe must bind exclusively to the configured named database.',
      500
    );
  }

  if (validated.isProduction && probeFn) {
    throw new FirebaseAdminError(
      'ADMIN_INVALID_CONFIG',
      'Custom Admin connectivity probe callbacks are strictly forbidden in production.',
      500
    );
  }

  const engine = getEngineForOptions(options);
  try {
    const dim = await engine.verifyConnectivity({
      binding: {
        appName: validated.appName,
        projectId: validated.projectId,
        databaseId: validated.databaseId,
        credentialFingerprint: validated.credentialFingerprint,
        emulatorHost: validated.emulatorHost,
        expectedProjectId: validated.isProduction
          ? PRODUCTION_FIREBASE_PROJECT_ID
          : validated.projectId,
        expectedDatabaseId: validated.isProduction
          ? PRODUCTION_FIREBASE_DATABASE_ID
          : validated.databaseId,
        isProduction: validated.isProduction,
      },
      runtimeConfig: options?.readinessConfig,
      bypassBackoffForTestProbe: Boolean(
        probeFn && !options?.readinessConfig && !validated.isProduction
      ),
      probe: async () => {
        if (probeFn) {
          await probeFn(binding);
        } else {
          await binding.db
            .collection('_rankpilot_health')
            .doc('connectivity_probe')
            .get();
        }
      },
    });
    return {
      verified: true,
      projectId: binding.projectId,
      databaseId: binding.databaseId,
      verifiedAt: dim.verifiedAt ?? new Date().toISOString(),
      expiresAt: dim.expiresAt ?? new Date(Date.now() + 60_000).toISOString(),
    };
  } catch (err) {
    if (err instanceof FirebaseAdminError) {
      throw err;
    }
    if (err instanceof AuthoritativeReadinessError) {
      if (
        err.code === 'ADMIN_DATABASE_MISMATCH' ||
        err.code === 'ADMIN_DEFAULT_DATABASE_FORBIDDEN'
      ) {
        throw new FirebaseAdminError('ADMIN_DATABASE_MISMATCH', err.message, err.status);
      }
      if (err.code === 'ADMIN_PROJECT_MISMATCH') {
        throw new FirebaseAdminError('ADMIN_PROJECT_MISMATCH', err.message, err.status);
      }
      throw new FirebaseAdminError('ADMIN_CONNECTIVITY_FAILED', err.message, err.status);
    }
    throw new FirebaseAdminError(
      'ADMIN_CONNECTIVITY_FAILED',
      'Firebase Admin connectivity probe failed.',
      503
    );
  }
}

export function resetFirebaseAdminConnectivityForTest(): void {
  getDefaultAuthoritativeReadinessEngine().invalidateAll('ADMIN_CONNECTIVITY_FAILED');
  getDefaultAuthoritativeReadinessEngine().resetForTest();
}

export async function deleteFirebaseAdminAppForTest(
  appName = RANKPILOT_ADMIN_APP_NAME
): Promise<void> {
  getDefaultAuthoritativeReadinessEngine().invalidateAll('ADMIN_CONNECTIVITY_FAILED');
  getDefaultAuthoritativeReadinessEngine().resetForTest();
  const existing = getApps().find((a) => a.name === appName);
  if (existing) {
    getBindingRegistry().delete(existing);
    await deleteApp(existing);
  }
}
