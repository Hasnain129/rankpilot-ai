import * as cheerio from 'cheerio/slim';

/**
 * Documented streaming byte limits for external HTTP responses.
 * Fetch (undici) transparently decompresses gzip/deflate/br before exposing `res.body`,
 * so counting chunk byte lengths directly bounds the **decompressed** payload size.
 */
export const RESPONSE_LIMITS = {
  /** Typical SEO HTML pages are 50-400 KB uncompressed; 2 MB rejects bloated/abusive pages. */
  html: 2_000_000,
  /** RFC 9309 recommends supporting at least 500 KiB for robots.txt. */
  robotsTxt: 512_000,
  /** Large XML sitemaps/indexes can reach a few MB; 5 MB caps memory safely. */
  sitemapXml: 5_000_000,
  /** WordPress / WooCommerce REST JSON pages (per_page=25) fit comfortably under 5 MB. */
  wpApiJson: 5_000_000,
  /** External REST JSON APIs (e.g. Google Search Console). */
  externalJson: 5_000_000,
} as const;

/**
 * Documented pre-parse UTF-8 byte limits enforced before calling Cheerio / htmlparser2.
 */
export const HTML_PARSE_MAX_BYTES = {
  pageHtml: 2_000_000,
  sitemapXml: 5_000_000,
  fragmentHtml: 250_000,
} as const;

/**
 * Documented post-parse iterative DOM structural limits enforced before downstream traversal.
 * Mitigates pathological nesting/width exposure in `domutils@3.2.2` without claiming to
 * patch the lockfile dependency.
 */
export const DOM_LIMITS = {
  maxDepth: 64,
  maxHtmlNodes: 50_000,
  maxXmlNodes: 100_000,
} as const;

const DEFAULT_CANCEL_TIMEOUT_MS = 250;

export class ResponseTooLargeError extends Error {
  readonly code = 'RESPONSE_TOO_LARGE';
  readonly status = 413;
  readonly limitBytes: number;
  readonly receivedBytes: number;
  readonly label: string;

  constructor(label: string, limitBytes: number, receivedBytes: number) {
    super(`${label} exceeded maximum allowed size of ${limitBytes} bytes.`);
    this.name = 'ResponseTooLargeError';
    this.limitBytes = limitBytes;
    this.receivedBytes = receivedBytes;
    this.label = label;
  }
}

export class DomComplexityError extends Error {
  readonly code = 'DOM_TOO_COMPLEX';
  readonly status = 413;
  readonly label: string;
  readonly reason: 'max_depth' | 'max_nodes';
  readonly limit: number;

  constructor(label: string, reason: 'max_depth' | 'max_nodes', limit: number) {
    super(
      reason === 'max_depth'
        ? `${label} exceeded maximum allowed DOM nesting depth of ${limit}.`
        : `${label} exceeded maximum allowed DOM node count of ${limit}.`
    );
    this.name = 'DomComplexityError';
    this.label = label;
    this.reason = reason;
    this.limit = limit;
  }
}

export class ResponseTimeoutError extends Error {
  readonly code = 'RESPONSE_TIMEOUT';
  readonly status = 504;
  readonly label: string;

  constructor(label: string) {
    super(`${label} timed out while reading response body.`);
    this.name = 'ResponseTimeoutError';
    this.label = label;
  }
}

export class InvalidResponseBodyError extends Error {
  readonly code = 'INVALID_RESPONSE_BODY';
  readonly status = 502;
  readonly label: string;

  constructor(label: string) {
    super(`${label} did not expose a readable streaming body.`);
    this.name = 'InvalidResponseBodyError';
    this.label = label;
  }
}

function assertValidMaxBytes(value: number, name = 'maxBytes'): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a finite positive integer.`);
  }
  return value;
}

function assertValidTimeoutMs(value: number, name = 'timeoutMs'): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a finite positive number.`);
  }
  return value;
}

function makeAbortError(label: string): Error {
  return new ResponseTimeoutError(label);
}

/**
 * Cancels a stream or reader without allowing a stalled cancel() promise
 * to block timeout or oversized-response error propagation indefinitely.
 */
async function cancelWithTimeout(
  target: { cancel?: (reason?: unknown) => Promise<unknown> } | null | undefined,
  reason?: unknown,
  timeoutMs = DEFAULT_CANCEL_TIMEOUT_MS
): Promise<void> {
  if (!target || typeof target.cancel !== 'function') return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    let cancelPromise: Promise<unknown>;
    try {
      cancelPromise = Promise.resolve(target.cancel(reason)).catch(() => {});
    } catch {
      return;
    }
    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    await Promise.race([cancelPromise, timeoutPromise]);
  } finally {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }
}

/**
 * Safely reads an external `Response` body as UTF-8 text while enforcing:
 * 1. Strict validation of `maxBytes` and `timeoutMs` configuration values.
 * 2. Fast-fail rejection if a valid Content-Length header exceeds `maxBytes` (never trusts smaller/missing values).
 * 3. Mandatory streaming `ReadableStream` body (no unbounded `res.text()` fallback).
 * 4. Incremental streaming byte accounting over decompressed chunks (accurate for multibyte UTF-8).
 * 5. Single, time-bounded stream cancellation (`reader.cancel()`) on overflow, abort, or error.
 * 6. Explicit removal of all registered abort event listeners on every completion and failure path.
 * 7. Active abort/timeout enforcement throughout body consumption (not only until headers arrive).
 * Never silently truncates responses, preventing inaccurate SEO/sitemap/robots/JSON results.
 */
export async function readResponseTextWithLimit(
  res: Response,
  options: {
    maxBytes: number;
    signal?: AbortSignal;
    timeoutMs?: number;
    label?: string;
  }
): Promise<string> {
  const maxBytes = assertValidMaxBytes(options.maxBytes, 'maxBytes');
  const timeoutMs =
    options.timeoutMs !== undefined ? assertValidTimeoutMs(options.timeoutMs, 'timeoutMs') : undefined;
  const label = options.label || 'External response';

  const contentLengthHeader = res.headers?.get?.('content-length');
  if (contentLengthHeader) {
    const trimmed = contentLengthHeader.trim();
    if (/^\d+$/.test(trimmed)) {
      const declared = Number(trimmed);
      if (Number.isFinite(declared) && declared > maxBytes) {
        await cancelWithTimeout(res.body, new ResponseTooLargeError(label, maxBytes, declared));
        throw new ResponseTooLargeError(label, maxBytes, declared);
      }
    }
  }

  let internalController: AbortController | null = null;
  let internalTimer: ReturnType<typeof setTimeout> | null = null;
  const signals: AbortSignal[] = [];

  if (options.signal) {
    signals.push(options.signal);
  }
  if (timeoutMs !== undefined) {
    internalController = new AbortController();
    internalTimer = setTimeout(() => internalController?.abort(), timeoutMs);
    signals.push(internalController.signal);
  }

  const isAborted = () => signals.some((s) => s.aborted);

  const registeredListeners: Array<{ signal: AbortSignal; listener: () => void }> = [];
  const cleanupAbortListeners = () => {
    for (const { signal, listener } of registeredListeners) {
      signal.removeEventListener('abort', listener);
    }
    registeredListeners.length = 0;
  };
  const cleanupTimer = () => {
    if (internalTimer) {
      clearTimeout(internalTimer);
      internalTimer = null;
    }
  };
  const cleanupAll = () => {
    cleanupTimer();
    cleanupAbortListeners();
  };

  if (isAborted()) {
    cleanupAll();
    const err = makeAbortError(label);
    await cancelWithTimeout(res.body, err);
    throw err;
  }

  if (!res.body || typeof res.body.getReader !== 'function') {
    cleanupAll();
    throw new InvalidResponseBodyError(label);
  }

  const waitForAbort = new Promise<never>((_resolve, reject) => {
    if (signals.length === 0) return;
    const onAbort = () => {
      cleanupAbortListeners();
      reject(makeAbortError(label));
    };
    for (const sig of signals) {
      if (sig.aborted) {
        onAbort();
        return;
      }
      sig.addEventListener('abort', onAbort, { once: true });
      registeredListeners.push({ signal: sig, listener: onAbort });
    }
  });
  // Prevent unhandled rejection if reading settles before abort fires.
  waitForAbort.catch(() => {});

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const parts: string[] = [];
  let totalBytes = 0;
  let cancelInitiated = false;

  const cancelReaderOnce = async (reason?: unknown) => {
    if (cancelInitiated) return;
    cancelInitiated = true;
    await cancelWithTimeout(reader, reason);
  };

  try {
    while (true) {
      if (isAborted()) {
        const err = makeAbortError(label);
        await cancelReaderOnce(err);
        throw err;
      }

      const readPromise = reader.read();
      // Prevent unhandled rejection if abort/timeout wins the race before read settles.
      readPromise.catch(() => {});

      const { done, value } = await (signals.length > 0
        ? Promise.race([readPromise, waitForAbort])
        : readPromise);

      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          const err = new ResponseTooLargeError(label, maxBytes, totalBytes);
          await cancelReaderOnce(err);
          throw err;
        }
        parts.push(decoder.decode(value, { stream: true }));
      }
    }
    parts.push(decoder.decode());
    return parts.join('');
  } catch (err) {
    await cancelReaderOnce(err);
    throw err;
  } finally {
    cleanupAll();
    try {
      reader.releaseLock();
    } catch {
      // ignore if already released or still locked by an uncancelled pending read
    }
  }
}

/**
 * Iteratively validates parsed DOM depth and node count to block pathological trees
 * before any downstream selector or `domutils` traversal runs.
 */
function enforceDomComplexityLimits(
  root: unknown,
  options: { maxDepth: number; maxNodes: number; label: string }
): void {
  const { maxDepth, maxNodes, label } = options;
  if (!root || typeof root !== 'object') return;

  const stack: Array<{ node: { children?: unknown[] }; depth: number }> = [
    { node: root as { children?: unknown[] }, depth: 0 },
  ];
  let nodeCount = 0;

  while (stack.length > 0) {
    const current = stack.pop()!;
    const children = current.node.children;
    if (!Array.isArray(children) || children.length === 0) continue;

    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      nodeCount += 1;
      if (nodeCount > maxNodes) {
        throw new DomComplexityError(label, 'max_nodes', maxNodes);
      }
      const nextDepth = current.depth + 1;
      if (nextDepth > maxDepth) {
        throw new DomComplexityError(label, 'max_depth', maxDepth);
      }
      if (child && typeof child === 'object') {
        const childObj = child as { children?: unknown[] };
        if (Array.isArray(childObj.children) && childObj.children.length > 0) {
          stack.push({ node: childObj, depth: nextDepth });
        }
      }
    }
  }
}

/**
 * Loads HTML or XML into Cheerio using the documented public `cheerio/slim` entry point:
 * 1. Mandatory validation and pre-parse UTF-8 byte-size enforcement (`Buffer.byteLength`).
 * 2. Exclusively uses `htmlparser2` + `dom-serializer` for BOTH HTML and XML — `parse5`
 *    and `parse5-adapter` are never imported or invoked at runtime, and no internal
 *    `_useHtmlParser2` option is required.
 * 3. Iterative post-parse DOM complexity caps (depth <= 64, HTML nodes <= 50,000, XML nodes <= 100,000)
 *    before returning the handle for downstream traversal.
 *
 * LIMITATIONS:
 * - `parse5@7.3.0`, `css-what@6.2.2`, and `domutils@3.2.2` remain declared in `bun.lock`
 *   until upstream Cheerio updates those packages.
 * - These limits are defense-in-depth runtime mitigations, not complete dependency vulnerability patches.
 * - Synchronous parsing inside the same JS isolate cannot be preempted by a Promise timeout.
 */
export function loadSafeHtml(
  markup: string,
  options?: {
    maxBytes?: number;
    maxDepth?: number;
    maxNodes?: number;
    xmlMode?: boolean;
    label?: string;
  }
): cheerio.CheerioAPI {
  const safeInput = typeof markup === 'string' ? markup : String(markup ?? '');
  const xmlMode = Boolean(options?.xmlMode);
  const maxBytes =
    options?.maxBytes !== undefined
      ? assertValidMaxBytes(options.maxBytes, 'maxBytes')
      : xmlMode
        ? HTML_PARSE_MAX_BYTES.sitemapXml
        : HTML_PARSE_MAX_BYTES.pageHtml;
  const maxDepth =
    options?.maxDepth !== undefined
      ? assertValidMaxBytes(options.maxDepth, 'maxDepth')
      : DOM_LIMITS.maxDepth;
  const maxNodes =
    options?.maxNodes !== undefined
      ? assertValidMaxBytes(options.maxNodes, 'maxNodes')
      : xmlMode
        ? DOM_LIMITS.maxXmlNodes
        : DOM_LIMITS.maxHtmlNodes;
  const label = options?.label || (xmlMode ? 'XML document' : 'HTML document');

  const byteLength = Buffer.byteLength(safeInput, 'utf8');
  if (byteLength > maxBytes) {
    throw new ResponseTooLargeError(label, maxBytes, byteLength);
  }

  const $ = cheerio.load(
    safeInput,
    xmlMode ? { xml: { xmlMode: true, decodeEntities: true } } : { xml: false }
  );

  enforceDomComplexityLimits($.root().get(0), { maxDepth, maxNodes, label });
  return $;
}
