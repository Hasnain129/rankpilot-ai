const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/**
 * Validates that Firestore rules tests run ONLY against an isolated loopback emulator
 * and a `demo-` Firebase project ID. Fails fast before initializing any client/env.
 */
export function assertIsolatedEmulatorEnv(env: NodeJS.ProcessEnv = process.env): {
  emulatorHost: string;
  projectId: string;
} {
  const emulatorHost = (env.FIRESTORE_EMULATOR_HOST || '').trim();
  if (!emulatorHost) {
    throw new Error(
      'Refusing to run Firestore rules tests without FIRESTORE_EMULATOR_HOST set to a local loopback emulator.'
    );
  }
  if (/[\s/?#@]/.test(emulatorHost)) {
    throw new Error(
      `Refusing to run Firestore rules tests with malformed FIRESTORE_EMULATOR_HOST "${emulatorHost}".`
    );
  }

  let hostPart = '';
  let portPart = '';
  if (emulatorHost.startsWith('[')) {
    const closeIdx = emulatorHost.indexOf(']');
    if (closeIdx < 0 || emulatorHost[closeIdx + 1] !== ':') {
      throw new Error(
        `Refusing to run Firestore rules tests with malformed IPv6 FIRESTORE_EMULATOR_HOST "${emulatorHost}".`
      );
    }
    hostPart = emulatorHost.slice(1, closeIdx);
    portPart = emulatorHost.slice(closeIdx + 2);
  } else {
    const colonIdx = emulatorHost.indexOf(':');
    if (colonIdx <= 0 || emulatorHost.indexOf(':', colonIdx + 1) !== -1) {
      throw new Error(
        `Refusing to run Firestore rules tests with malformed FIRESTORE_EMULATOR_HOST "${emulatorHost}". Expected host:port.`
      );
    }
    hostPart = emulatorHost.slice(0, colonIdx);
    portPart = emulatorHost.slice(colonIdx + 1);
  }

  if (!ALLOWED_LOOPBACK_HOSTS.has(hostPart.toLowerCase())) {
    throw new Error(
      `Refusing to run Firestore rules tests against non-loopback emulator host "${emulatorHost}".`
    );
  }
  if (!/^\d+$/.test(portPart)) {
    throw new Error(
      `Refusing to run Firestore rules tests with invalid port in FIRESTORE_EMULATOR_HOST "${emulatorHost}".`
    );
  }
  const port = Number(portPart);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `Refusing to run Firestore rules tests with out-of-range port in FIRESTORE_EMULATOR_HOST "${emulatorHost}".`
    );
  }

  const projectId = (env.GCLOUD_PROJECT ?? 'demo-rankpilot-rules-test').trim();
  if (!projectId || !projectId.startsWith('demo-') || !/^demo-[a-z0-9-]+$/i.test(projectId)) {
    throw new Error(
      `Refusing to run Firestore rules tests against invalid or non-demo projectId "${projectId}". Must match /^demo-[a-z0-9-]+$/i.`
    );
  }

  return { emulatorHost, projectId };
}
