import crypto from 'node:crypto';
import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import net from 'node:net';
import type { CheerioAPI } from 'cheerio/slim';
import { Agent, fetch as undiciFetch, type Dispatcher } from 'undici';
import {
  RESPONSE_LIMITS,
  loadSafeHtml,
  readResponseTextWithLimit,
} from './safeHtml.ts';
import {
  type RawCrawledLinkPage,
  type RawObservedLinkEdge,
  isNonHtmlAssetUrl,
  isSameInternalSiteHost,
  normalizeInternalUrl,
  sanitizeInternalLinkSingleLine,
} from '../src/lib/internalLinking.ts';

export type CrawledPageType = 'product' | 'category' | 'blog' | 'landing' | 'other';

export interface CrawledPageReport {
  url: string;
  pageType: CrawledPageType;
  httpStatus: number;
  loadTimeMs: number;
  title: string;
  metaDescription: string;
  h1: string;
  h1Count: number;
  h2Count: number;
  h3Count: number;
  canonicalUrl: string;
  hasCanonical: boolean;
  noindex: boolean;
  wordCount: number;
  totalImages: number;
  missingAltCount: number;
  internalLinks: number;
  externalLinks: number;
  brokenLinksCount: number;
  schemaTypes: string[];
  mobileFriendly: boolean;
  redirectChain: string[];
  redirectCount: number;
  metaRobots: string;
  xRobotsTag: string;
  score: number;
  issuesCount: number;
  contentHash: string;
  bodyExcerpt: string;
  imageAltsMissingSample: string[];
}

export interface SiteCrawlResult {
  rootUrl: string;
  domain: string;
  pagesCrawled: number;
  overallScore: number;
  robotsTxtFound: boolean;
  robotsBlockingAll: boolean;
  sitemapFound: boolean;
  sitemapUrlsCount: number;
  duplicateTitlesCount: number;
  duplicateMetaCount: number;
  noindexCount: number;
  brokenLinksCount: number;
  pages: Array<{
    url: string;
    pageType: CrawledPageType;
    httpStatus: number;
    loadTimeMs: number;
    title: string;
    metaDescription: string;
    h1: string;
    h1Count: number;
    h2Count: number;
    canonicalUrl: string;
    noindex: boolean;
    redirectChain: string[];
    redirectCount: number;
    metaRobots: string;
    xRobotsTag: string;
    wordCount: number;
    missingAltCount: number;
    brokenLinksCount: number;
    schemaTypes: string[];
    score: number;
    issuesCount: number;
  }>;
  siteIssues: Array<{
    severity: 'critical' | 'warning' | 'passed';
    category: string;
    title: string;
    detail: string;
    affectedCount: number;
  }>;
  summary: string;
}

export type DnsLookupAllFn = (host: string) => Promise<LookupAddress[]>;

export interface ValidatePublicUrlOptions {
  requireHttps?: boolean;
  lookupFn?: DnsLookupAllFn;
}

export interface SafePublicFetchOptions {
  requireHttps?: boolean;
  lookupFn?: DnsLookupAllFn;
  fetchFn?: typeof fetch;
  dispatcher?: Dispatcher;
}

function isRestrictedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (
    !Number.isInteger(a) || !Number.isInteger(b) || !Number.isInteger(c) || !Number.isInteger(d) ||
    a < 0 || a > 255 || b < 0 || b > 255 || c < 0 || c > 255 || d < 0 || d > 255
  ) {
    return true;
  }
  if (a === 0 || a === 10 || a === 127) return true; // "this", RFC1918, loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 6to4 relay anycast (deprecated)
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast (224-239), reserved (240-255), broadcast
  return false;
}

function parseIpv6Hextets(rawIp: string): number[] | null {
  let addr = rawIp.trim().toLowerCase();
  if (!addr || addr.includes('%')) return null;

  // Handle dotted-quad IPv4 suffix (e.g., ::ffff:127.0.0.1)
  const lastColon = addr.lastIndexOf(':');
  let tail: number[] = [];
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const ipv4Part = addr.slice(lastColon + 1);
    if (!net.isIPv4(ipv4Part)) return null;
    const octets = ipv4Part.split('.').map(Number);
    tail = [((octets[0] << 8) | octets[1]) >>> 0, ((octets[2] << 8) | octets[3]) >>> 0];
    addr = addr.slice(0, lastColon);
    if (addr.endsWith(':')) addr += ':';
    else if (!addr.includes('::')) addr += ':';
  }

  const parts = addr.split('::');
  if (parts.length > 2) return null;

  const parseGroup = (segment: string): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(':').filter((t) => t.length > 0);
    const out: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(parseInt(tok, 16));
    }
    return out;
  };

  const left = parseGroup(parts[0]);
  if (!left) return null;

  if (parts.length === 1) {
    const full = [...left, ...tail];
    return full.length === 8 ? full : null;
  }

  const right = parseGroup(parts[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length + tail.length);
  if (missing < 0) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right, ...tail];
}

function matchesIpv6Cidr(
  hextets: number[],
  prefix: readonly [number, number, number, number, number, number, number, number],
  prefixBits: number
): boolean {
  const fullHextets = Math.floor(prefixBits / 16);
  for (let i = 0; i < fullHextets; i++) {
    if (hextets[i] !== prefix[i]) return false;
  }
  const remBits = prefixBits % 16;
  if (remBits === 0) return true;
  const mask = (0xffff << (16 - remBits)) & 0xffff;
  return (hextets[fullHextets] & mask) === (prefix[fullHextets] & mask);
}

/**
 * Conservative IPv6 non-global / special-purpose CIDR exclusions within 2000::/3
 * (IANA IPv6 Special-Purpose Address Registry: RFC 6890, RFC 3056, RFC 3849,
 * RFC 5180, RFC 7526, RFC 7534, RFC 9637).
 */
const RESTRICTED_GLOBAL_IPV6_CIDRS: ReadonlyArray<{
  label: string;
  prefix: readonly [number, number, number, number, number, number, number, number];
  bits: number;
}> = [
  // IETF Protocol Assignments (includes 2001::/32 Teredo, 2001:2::/48 Benchmarking,
  // 2001:3::/32 AMT, 2001:4:112::/48 AS112-v6, 2001:10::/28 ORCHID, 2001:20::/28 ORCHIDv2, 2001:30::/28 DRID)
  { label: '2001::/23', prefix: [0x2001, 0x0000, 0, 0, 0, 0, 0, 0], bits: 23 },
  // Documentation prefix (RFC 3849)
  { label: '2001:db8::/32', prefix: [0x2001, 0x0db8, 0, 0, 0, 0, 0, 0], bits: 32 },
  // 6to4 transition prefix (RFC 3056 / deprecated relay RFC 7526)
  { label: '2002::/16', prefix: [0x2002, 0x0000, 0, 0, 0, 0, 0, 0], bits: 16 },
  // Direct Delegation AS112 Service (RFC 7534)
  { label: '2620:4f:8000::/48', prefix: [0x2620, 0x004f, 0x8000, 0, 0, 0, 0, 0], bits: 48 },
  // Documentation prefix (RFC 9637)
  { label: '3fff::/20', prefix: [0x3fff, 0x0000, 0, 0, 0, 0, 0, 0], bits: 20 },
];

export function isPrivateIp(ip: string): boolean {
  const cleaned = String(ip || '').trim().replace(/^\[|\]$/g, '');
  if (!cleaned || cleaned.includes('%')) return true;

  if (net.isIPv4(cleaned)) {
    const [a, b, c, d] = cleaned.split('.').map(Number);
    return isRestrictedIpv4Octets(a, b, c, d);
  }

  if (!net.isIPv6(cleaned)) {
    return true; // Fail closed on unparseable IP strings
  }

  const h = parseIpv6Hextets(cleaned);
  if (!h) return true;

  // Conservative public IPv6 policy: ONLY allow IANA Global Unicast (2000::/3).
  // Automatically rejects ::, ::1, ::/96, ::ffff:0:0/96, 64:ff9b::/96, 64:ff9b:1::/48,
  // 100::/64, 4000::/2, 5f00::/16, fc00::/7, fe80::/10, fec0::/10, ff00::/8, etc.
  if (!matchesIpv6Cidr(h, [0x2000, 0, 0, 0, 0, 0, 0, 0], 3)) {
    return true;
  }

  for (const cidr of RESTRICTED_GLOBAL_IPV6_CIDRS) {
    if (matchesIpv6Cidr(h, cidr.prefix, cidr.bits)) {
      return true;
    }
  }

  return false;
}

const defaultDnsLookupAll: DnsLookupAllFn = (host: string) =>
  dns.lookup(host, { all: true, verbatim: true });

function isForbiddenHostname(host: string): boolean {
  const normalized = host.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
  if (!normalized || normalized.includes('%')) return true;
  return (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized === '0.0.0.0' ||
    normalized === '::1' ||
    normalized.endsWith('.local') ||
    normalized.endsWith('.internal') ||
    normalized.endsWith('.arpa')
  );
}

/**
 * Resolves a hostname and verifies every returned address is globally routable.
 * Fails closed on DNS errors, empty results, or any restricted address.
 */
async function resolveAndValidatePublicAddresses(
  hostname: string,
  lookupFn: DnsLookupAllFn = defaultDnsLookupAll
): Promise<LookupAddress[]> {
  const normalized = hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
  if (!normalized || isForbiddenHostname(normalized)) {
    throw new Error('Private or loopback network URLs cannot be crawled.');
  }

  if (net.isIP(normalized)) {
    if (isPrivateIp(normalized)) {
      throw new Error('Private or loopback network URLs cannot be crawled.');
    }
    return [{ address: normalized, family: net.isIP(normalized) }];
  }

  let resolved: LookupAddress[];
  try {
    resolved = await lookupFn(normalized);
  } catch {
    throw new Error('Target domain DNS resolution failed.');
  }

  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new Error('Target domain did not resolve to any IP address.');
  }

  for (const addr of resolved) {
    if (!addr || typeof addr.address !== 'string' || isPrivateIp(addr.address)) {
      throw new Error('Target domain resolves to a restricted internal network address.');
    }
  }

  return resolved;
}

/**
 * Custom socket-connect DNS lookup passed to Undici `Agent` to validate DNS at
 * connect time and pass ONLY validated IP addresses to the socket connector,
 * preventing DNS rebinding (TOCTOU) attacks.
 */
export function createPinnedPublicLookup(lookupFn: DnsLookupAllFn = defaultDnsLookupAll) {
  return (
    hostname: string,
    options: { all?: boolean },
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number
    ) => void
  ): void => {
    void resolveAndValidatePublicAddresses(hostname, lookupFn)
      .then((addresses) => {
        if (options && options.all) {
          callback(null, addresses);
        } else {
          callback(null, addresses[0].address, addresses[0].family);
        }
      })
      .catch((err) => {
        const error = (err instanceof Error ? err : new Error(String(err))) as NodeJS.ErrnoException;
        error.code = error.code || 'EACCES';
        callback(error, options?.all ? [] : '');
      });
  };
}

export function createPinnedPublicDispatcher(lookupFn: DnsLookupAllFn = defaultDnsLookupAll): Agent {
  return new Agent({
    connect: {
      lookup: createPinnedPublicLookup(lookupFn),
    },
  });
}

const defaultPinnedPublicDispatcher = createPinnedPublicDispatcher();

export async function validatePublicHttpUrl(
  inputUrl: string,
  options?: ValidatePublicUrlOptions
): Promise<URL> {
  const trimmed = inputUrl.trim();
  const hasExplicitScheme =
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ||
    /^(?:javascript|data|vbscript|file|mailto|tel):/i.test(trimmed);
  const normalized = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : hasExplicitScheme
      ? trimmed
      : `https://${trimmed}`;
  const parsed = new URL(normalized);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http and https URLs are supported.');
  }
  if (options?.requireHttps && parsed.protocol !== 'https:') {
    throw new Error('HTTPS is required for credentialed requests.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs containing embedded credentials are not allowed.');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isForbiddenHostname(host) || (net.isIP(host) && isPrivateIp(host))) {
    throw new Error('Private or loopback network URLs cannot be crawled.');
  }

  await resolveAndValidatePublicAddresses(host, options?.lookupFn ?? defaultDnsLookupAll);
  return parsed;
}

function hasSensitiveHeaders(headersInit?: HeadersInit): boolean {
  if (!headersInit) return false;
  const headers = new Headers(headersInit);
  return (
    headers.has('authorization') ||
    headers.has('proxy-authorization') ||
    headers.has('cookie')
  );
}

function isMutationMethod(method?: string): boolean {
  const upper = (method || 'GET').toUpperCase();
  return upper !== 'GET' && upper !== 'HEAD' && upper !== 'OPTIONS';
}

export async function safePublicFetchWithTrace(
  initialUrl: URL,
  init: Omit<RequestInit, 'redirect'>,
  maxRedirects = 4,
  options?: SafePublicFetchOptions
): Promise<{ res: Response; redirectChain: string[] }> {
  const carriesCredentials = hasSensitiveHeaders(init.headers);
  const carriesMutation = isMutationMethod(init.method) || init.body !== undefined;
  const requireHttps = Boolean(options?.requireHttps || carriesCredentials);
  const lookupFn = options?.lookupFn ?? defaultDnsLookupAll;
  const customDispatcher =
    options?.dispatcher ?? (options?.lookupFn ? createPinnedPublicDispatcher(lookupFn) : defaultPinnedPublicDispatcher);
  const ownsDispatcher = !options?.dispatcher && Boolean(options?.lookupFn);
  const fetchImpl = options?.fetchFn ?? (undiciFetch as unknown as typeof fetch);

  let currentUrl = await validatePublicHttpUrl(initialUrl.toString(), { requireHttps, lookupFn });
  const trace: string[] = [currentUrl.toString()];

  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const fetchInit: RequestInit & { dispatcher?: Dispatcher } = {
        ...init,
        redirect: 'manual',
        ...(options?.fetchFn ? {} : { dispatcher: customDispatcher }),
      };
      const res = await fetchImpl(currentUrl.toString(), fetchInit);
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location || hop === maxRedirects) {
          return { res, redirectChain: trace.length > 1 ? trace : [] };
        }
        await res.body?.cancel?.().catch(() => {});
        const nextRaw = new URL(location, currentUrl.toString()).toString();
        const nextUrl = await validatePublicHttpUrl(nextRaw, { requireHttps, lookupFn });
        if (nextUrl.origin !== currentUrl.origin && (carriesCredentials || carriesMutation)) {
          throw new Error(
            'Refusing to follow cross-origin redirect carrying credentials or a mutation payload.'
          );
        }
        currentUrl = nextUrl;
        trace.push(currentUrl.toString());
        continue;
      }
      return { res, redirectChain: trace.length > 1 ? trace : [] };
    }
    throw new Error('Too many redirects.');
  } finally {
    if (ownsDispatcher && 'close' in customDispatcher && typeof customDispatcher.close === 'function') {
      await customDispatcher.close().catch(() => {});
    }
  }
}

export async function safePublicFetch(
  initialUrl: URL,
  init: Omit<RequestInit, 'redirect'>,
  maxRedirects = 4,
  options?: SafePublicFetchOptions
): Promise<Response> {
  const { res } = await safePublicFetchWithTrace(initialUrl, init, maxRedirects, options);
  return res;
}

export async function checkLinkStatus(targetUrl: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3200);
  try {
    const validatedUrl = await validatePublicHttpUrl(targetUrl);
    let res = await safePublicFetch(validatedUrl, {
      method: 'HEAD',
      signal: controller.signal,
      headers: { 'User-Agent': 'RankPilotBot/1.0 (+https://rankpilot.app)' },
    });
    if (res.status === 405 || res.status === 403) {
      res = await safePublicFetch(validatedUrl, {
        method: 'GET',
        signal: controller.signal,
        headers: { 'User-Agent': 'RankPilotBot/1.0 (+https://rankpilot.app)' },
      });
    }
    return res.status < 400;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function classifyUrlPageType(rawUrl: string, schemaTypes: string[] = []): CrawledPageType {
  const lowerSchemas = schemaTypes.map((s) => s.toLowerCase());
  if (lowerSchemas.some((s) => s.includes('product'))) return 'product';
  if (lowerSchemas.some((s) => s.includes('blogposting') || s.includes('article') || s.includes('newsarticle'))) {
    return 'blog';
  }
  if (lowerSchemas.some((s) => s.includes('collectionpage') || s.includes('itemlist'))) {
    return 'category';
  }

  let pathname = '/';
  try {
    pathname = new URL(rawUrl).pathname.toLowerCase();
  } catch {
    pathname = rawUrl.toLowerCase();
  }
  if (pathname === '/' || pathname === '') return 'landing';
  if (/\/(product|products|shop\/[^/]+|item|p\/|sku)/i.test(pathname)) return 'product';
  if (/\/(product-category|category|categories|collection|collections|shop\/?$|catalog|tag\/)/i.test(pathname)) {
    return 'category';
  }
  if (/\/(blog|post|posts|article|articles|news|guide|guides|insights|resources|journal)\b/i.test(pathname)) {
    return 'blog';
  }
  if (/\/(pricing|features|solutions|about|contact|demo|services|landing|compare)/i.test(pathname)) {
    return 'landing';
  }
  return 'other';
}

function extractSchemaTypes($: CheerioAPI): string[] {
  const types = new Set<string>();
  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).html();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw);
      const visit = (node: unknown) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
          node.forEach(visit);
          return;
        }
        const obj = node as Record<string, unknown>;
        if (typeof obj['@type'] === 'string') {
          types.add(obj['@type']);
        } else if (Array.isArray(obj['@type'])) {
          obj['@type'].forEach((t) => {
            if (typeof t === 'string') types.add(t);
          });
        }
        if (Array.isArray(obj['@graph'])) {
          obj['@graph'].forEach(visit);
        }
      };
      visit(parsed);
    } catch {
      // ignore invalid JSON-LD
    }
  });
  return Array.from(types).slice(0, 12);
}

export async function inspectPageRaw(
  targetUrl: string,
  probeLinksLimit = 4,
  timeoutMs = 9000
): Promise<{
  page: CrawledPageReport;
  discoveredInternalLinks: string[];
}> {
  const parsedUrl = await validatePublicHttpUrl(targetUrl);
  const startTime = Date.now();
  const effectiveTimeoutMs = Math.max(1000, Math.min(30_000, Math.round(timeoutMs || 9000)));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);

  let html = '';
  let httpStatus = 0;
  let loadTimeMs = 0;
  let redirectChain: string[] = [];
  let xRobotsTag = '';

  try {
    const traced = await safePublicFetchWithTrace(parsedUrl, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; RankPilotSEO/2.0)',
        Accept: 'text/html,application/xhtml+xml',
      },
    });
    const res = traced.res;
    redirectChain = traced.redirectChain.slice(0, 10);
    xRobotsTag = (res.headers.get('x-robots-tag') || '').trim().slice(0, 200);
    httpStatus = res.status;
    html = await readResponseTextWithLimit(res, {
      maxBytes: RESPONSE_LIMITS.html,
      signal: controller.signal,
      label: 'HTML page',
    });
    loadTimeMs = Date.now() - startTime;
  } finally {
    clearTimeout(timer);
  }

  const $ = loadSafeHtml(html, {
    maxBytes: RESPONSE_LIMITS.html,
    label: 'HTML page',
  });
  const title = $('title').first().text().trim().slice(0, 300);
  const metaDescription = ($('meta[name="description"]').attr('content') || '').trim().slice(0, 600);
  const h1 = $('h1').first().text().replace(/\s+/g, ' ').trim().slice(0, 200);
  const h1Count = $('h1').length;
  const h2Count = $('h2').length;
  const h3Count = $('h3').length;

  const canonicalUrl = ($('link[rel="canonical"]').attr('href') || '').trim().slice(0, 500);
  const hasCanonical = canonicalUrl.length > 0;
  const metaRobots = ($('meta[name="robots"]').attr('content') || '').trim().slice(0, 200);
  const robotsMetaLower = `${metaRobots} ${xRobotsTag}`.toLowerCase();
  const noindex = robotsMetaLower.includes('noindex');
  const redirectCount = redirectChain.length > 1 ? redirectChain.length - 1 : 0;
  const hasViewport = $('meta[name="viewport"]').length > 0;
  const mobileFriendly = hasViewport;
  const schemaTypes = extractSchemaTypes($);

  const bodyClone = $('body').clone();
  bodyClone.find('script, style, noscript, svg').remove();
  const bodyText = bodyClone.text().replace(/\s+/g, ' ').trim();
  const wordCount = bodyText ? bodyText.split(' ').length : 0;
  const contentHash = crypto
    .createHash('sha1')
    .update(bodyText.toLowerCase().slice(0, 4000))
    .digest('hex')
    .slice(0, 12);

  const images = $('img');
  const totalImages = images.length;
  let missingAltCount = 0;
  const imageAltsMissingSample: string[] = [];
  images.each((_, el) => {
    const alt = $(el).attr('alt');
    if (!alt || alt.trim().length === 0) {
      missingAltCount++;
      if (imageAltsMissingSample.length < 5) {
        const src = $(el).attr('src') || $(el).attr('data-src') || 'unnamed-image';
        imageAltsMissingSample.push(src.slice(0, 140));
      }
    }
  });

  let internalLinks = 0;
  let externalLinks = 0;
  const discoveredInternalLinks: string[] = [];
  const linksToProbe: string[] = [];
  const baseHost = parsedUrl.hostname.replace(/^www\./, '').toLowerCase();

  $('a[href]').each((_, el) => {
    const href = ($(el).attr('href') || '').trim();
    if (
      !href ||
      href.startsWith('#') ||
      href.startsWith('mailto:') ||
      href.startsWith('tel:') ||
      href.startsWith('javascript:')
    ) {
      return;
    }
    try {
      const resolved = new URL(href, parsedUrl.toString());
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return;
      resolved.hash = '';
      const resolvedHost = resolved.hostname.replace(/^www\./, '').toLowerCase();
      if (resolvedHost === baseHost) {
        internalLinks++;
        const clean = resolved.toString();
        if (
          !clean.match(/\.(jpg|jpeg|png|gif|webp|svg|pdf|zip|css|js|xml|ico)(\?|$)/i) &&
          !discoveredInternalLinks.includes(clean)
        ) {
          discoveredInternalLinks.push(clean);
        }
      } else {
        externalLinks++;
      }
      if (linksToProbe.length < probeLinksLimit && !linksToProbe.includes(resolved.toString())) {
        linksToProbe.push(resolved.toString());
      }
    } catch {
      // ignore invalid href
    }
  });

  let brokenLinksCount = 0;
  if (linksToProbe.length > 0) {
    const statuses = await Promise.all(linksToProbe.map((u) => checkLinkStatus(u)));
    brokenLinksCount = statuses.filter((ok) => !ok).length;
  }

  let score = 100;
  let issuesCount = 0;
  if (httpStatus >= 400 || httpStatus === 0) {
    score -= 35;
    issuesCount++;
  }
  if (!title) {
    score -= 15;
    issuesCount++;
  } else if (title.length < 20 || title.length > 65) {
    score -= 6;
    issuesCount++;
  }
  if (!metaDescription) {
    score -= 12;
    issuesCount++;
  } else if (metaDescription.length < 70 || metaDescription.length > 165) {
    score -= 5;
    issuesCount++;
  }
  if (h1Count !== 1) {
    score -= h1Count === 0 ? 12 : 5;
    issuesCount++;
  }
  if (missingAltCount > 0) {
    score -= Math.min(10, missingAltCount * 2);
    issuesCount++;
  }
  if (!hasViewport) {
    score -= 10;
    issuesCount++;
  }
  if (!hasCanonical) {
    score -= 5;
    issuesCount++;
  }
  if (noindex) {
    score -= 15;
    issuesCount++;
  }
  if (wordCount < 120) {
    score -= 6;
    issuesCount++;
  }
  if (brokenLinksCount > 0) {
    score -= Math.min(12, brokenLinksCount * 5);
    issuesCount++;
  }
  if (loadTimeMs > 2500) {
    score -= 8;
    issuesCount++;
  }

  score = Math.max(0, Math.min(100, score));
  const pageType = classifyUrlPageType(parsedUrl.toString(), schemaTypes);

  return {
    page: {
      url: parsedUrl.toString(),
      pageType,
      httpStatus,
      loadTimeMs,
      title,
      metaDescription,
      h1,
      h1Count,
      h2Count,
      h3Count,
      canonicalUrl,
      hasCanonical,
      noindex,
      wordCount,
      totalImages,
      missingAltCount,
      internalLinks,
      externalLinks,
      brokenLinksCount,
      schemaTypes,
      mobileFriendly,
      redirectChain,
      redirectCount,
      metaRobots,
      xRobotsTag,
      score,
      issuesCount,
      contentHash,
      bodyExcerpt: bodyText.slice(0, 1200),
      imageAltsMissingSample,
    },
    discoveredInternalLinks,
  };
}

export async function inspectRobotsAndSitemap(originUrl: URL): Promise<{
  robotsTxtFound: boolean;
  robotsBlockingAll: boolean;
  sitemapFound: boolean;
  sitemapUrls: string[];
  incomplete?: boolean;
}> {
  let robotsTxtFound = false;
  let robotsBlockingAll = false;
  let robotsCheckIncomplete = false;
  let sitemapCheckIncomplete = false;
  const sitemapCandidates: string[] = [];

  try {
    const robotsUrl = new URL('/robots.txt', originUrl.origin);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4500);
    try {
      const res = await safePublicFetch(robotsUrl, {
        method: 'GET',
        signal: ctrl.signal,
        headers: { 'User-Agent': 'RankPilotBot/1.0' },
      });
      if (res.ok) {
        const text = await readResponseTextWithLimit(res, {
          maxBytes: RESPONSE_LIMITS.robotsTxt,
          signal: ctrl.signal,
          label: 'robots.txt',
        });
        if (text && !text.trim().startsWith('<')) {
          robotsTxtFound = true;
          const lines = text.split(/\r?\n/);
          let inGlobalStar = false;
          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line || line.startsWith('#')) continue;
            if (/^user-agent:\s*\*/i.test(line)) {
              inGlobalStar = true;
            } else if (/^user-agent:/i.test(line)) {
              inGlobalStar = false;
            } else if (inGlobalStar && /^disallow:\s*\/\s*$/i.test(line)) {
              robotsBlockingAll = true;
            } else if (/^sitemap:\s*(https?:\/\/\S+)/i.test(line)) {
              const sm = line.replace(/^sitemap:\s*/i, '').trim();
              if (!sitemapCandidates.includes(sm)) sitemapCandidates.push(sm);
            }
          }
        }
      } else if (res.status >= 500 || res.status === 429 || res.status === 408) {
        robotsCheckIncomplete = true;
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    robotsCheckIncomplete = true;
  }

  if (sitemapCandidates.length === 0) {
    sitemapCandidates.push(new URL('/sitemap.xml', originUrl.origin).toString());
    sitemapCandidates.push(new URL('/sitemap_index.xml', originUrl.origin).toString());
  }

  let sitemapFound = false;
  const discoveredUrls: string[] = [];
  const baseHost = originUrl.hostname.replace(/^www\./, '').toLowerCase();

  const parseSitemapXml = async (smUrl: string, depth: number) => {
    if (depth > 1 || discoveredUrls.length >= 200) return;
    try {
      const validated = await validatePublicHttpUrl(smUrl);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4500);
      try {
        const res = await safePublicFetch(validated, {
          method: 'GET',
          signal: ctrl.signal,
          headers: { 'User-Agent': 'RankPilotBot/1.0' },
        });
        if (!res.ok) {
          if (res.status >= 500 || res.status === 429 || res.status === 408) {
            sitemapCheckIncomplete = true;
          }
          return;
        }
        const xml = await readResponseTextWithLimit(res, {
          maxBytes: RESPONSE_LIMITS.sitemapXml,
          signal: ctrl.signal,
          label: 'sitemap XML',
        });
        if (!xml.includes('<urlset') && !xml.includes('<sitemapindex')) return;
        sitemapFound = true;
        const $ = loadSafeHtml(xml, {
          maxBytes: RESPONSE_LIMITS.sitemapXml,
          xmlMode: true,
          label: 'sitemap XML',
        });
        const childSitemaps: string[] = [];
        $('sitemap > loc').each((_, el) => {
          const loc = $(el).text().trim();
          if (loc && childSitemaps.length < 3) childSitemaps.push(loc);
        });
        $('url > loc').each((_, el) => {
          const loc = $(el).text().trim();
          try {
            const u = new URL(loc);
            if (u.hostname.replace(/^www\./, '').toLowerCase() === baseHost) {
              if (!discoveredUrls.includes(u.toString()) && discoveredUrls.length < 200) {
                discoveredUrls.push(u.toString());
              }
            }
          } catch {
            // ignore
          }
        });
        for (const child of childSitemaps) {
          await parseSitemapXml(child, depth + 1);
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      sitemapCheckIncomplete = true;
    }
  };

  for (const sm of sitemapCandidates.slice(0, 3)) {
    await parseSitemapXml(sm, 0);
    if (sitemapFound && discoveredUrls.length > 0) break;
  }

  return {
    robotsTxtFound,
    robotsBlockingAll,
    sitemapFound,
    sitemapUrls: discoveredUrls,
    incomplete: robotsCheckIncomplete || (!sitemapFound && sitemapCheckIncomplete),
  };
}

export async function crawlEntireSite(params: {
  rootUrl: string;
  maxPages?: number;
}): Promise<SiteCrawlResult> {
  const maxPages = Math.max(1, Math.min(25, Number(params.maxPages) || 15));
  const parsedRoot = await validatePublicHttpUrl(params.rootUrl);

  const robotsAndSitemap = await inspectRobotsAndSitemap(parsedRoot);

  const queue: string[] = [parsedRoot.toString()];
  // Seed diverse URLs from sitemap (products, categories, blog, landing)
  for (const smUrl of robotsAndSitemap.sitemapUrls) {
    if (!queue.includes(smUrl)) {
      queue.push(smUrl);
    }
    if (queue.length >= maxPages * 3) break;
  }

  const visited = new Set<string>();
  const crawledPages: CrawledPageReport[] = [];

  while (queue.length > 0 && crawledPages.length < maxPages) {
    const batchSize = Math.min(4, maxPages - crawledPages.length, queue.length);
    const batch: string[] = [];
    while (batch.length < batchSize && queue.length > 0) {
      const next = queue.shift()!;
      const norm = next.replace(/\/$/, '');
      if (!visited.has(norm)) {
        visited.add(norm);
        batch.push(next);
      }
    }
    if (batch.length === 0) break;

    const results = await Promise.allSettled(
      batch.map((target) => inspectPageRaw(target, 3))
    );

    for (const r of results) {
      if (r.status === 'fulfilled') {
        crawledPages.push(r.value.page);
        for (const link of r.value.discoveredInternalLinks) {
          const normLink = link.replace(/\/$/, '');
          if (!visited.has(normLink) && !queue.includes(link) && queue.length < 150) {
            queue.push(link);
          }
        }
      }
    }
  }

  if (crawledPages.length === 0) {
    throw new Error(`Could not reach ${parsedRoot.hostname} to perform site crawl.`);
  }

  // Cross-page duplicate detection
  const titleMap = new Map<string, number>();
  const metaMap = new Map<string, number>();
  let noindexCount = 0;
  let brokenLinksCount = 0;
  let missingTitles = 0;
  let missingMetas = 0;
  let missingH1 = 0;
  let missingCanonical = 0;
  let missingAltPages = 0;
  let noSchemaPages = 0;
  let redirectingPages = 0;

  for (const p of crawledPages) {
    const cleanTitle = p.title.trim().toLowerCase();
    if (cleanTitle) titleMap.set(cleanTitle, (titleMap.get(cleanTitle) || 0) + 1);
    else missingTitles++;

    const cleanMeta = p.metaDescription.trim().toLowerCase();
    if (cleanMeta) metaMap.set(cleanMeta, (metaMap.get(cleanMeta) || 0) + 1);
    else missingMetas++;

    if (p.noindex) noindexCount++;
    if (p.h1Count === 0) missingH1++;
    if (!p.hasCanonical) missingCanonical++;
    if (p.missingAltCount > 0) missingAltPages++;
    if (p.schemaTypes.length === 0) noSchemaPages++;
    if (p.redirectCount > 0) redirectingPages++;
    brokenLinksCount += p.brokenLinksCount;
  }

  let duplicateTitlesCount = 0;
  for (const count of titleMap.values()) {
    if (count > 1) duplicateTitlesCount += count - 1;
  }
  let duplicateMetaCount = 0;
  for (const count of metaMap.values()) {
    if (count > 1) duplicateMetaCount += count - 1;
  }

  const siteIssues: SiteCrawlResult['siteIssues'] = [];
  if (robotsAndSitemap.robotsBlockingAll) {
    siteIssues.push({
      severity: 'critical',
      category: 'Indexing',
      title: 'robots.txt blocks entire site (Disallow: /)',
      detail: 'Search engines are instructed not to crawl your pages. Update robots.txt immediately.',
      affectedCount: crawledPages.length,
    });
  } else {
    siteIssues.push({
      severity: robotsAndSitemap.robotsTxtFound ? 'passed' : 'warning',
      category: 'Indexing',
      title: robotsAndSitemap.robotsTxtFound ? 'robots.txt found and crawlable' : 'No robots.txt file detected',
      detail: robotsAndSitemap.robotsTxtFound
        ? 'Crawlers are permitted to access site paths.'
        : 'Publish a /robots.txt file referencing your XML sitemap.',
      affectedCount: 1,
    });
  }

  if (!robotsAndSitemap.sitemapFound) {
    siteIssues.push({
      severity: 'warning',
      category: 'Crawlability',
      title: 'XML Sitemap not found',
      detail: 'Add /sitemap.xml (or Yoast/Rank Math sitemap index) so Google discovers product and blog URLs faster.',
      affectedCount: 1,
    });
  } else {
    siteIssues.push({
      severity: 'passed',
      category: 'Crawlability',
      title: `XML Sitemap active (${robotsAndSitemap.sitemapUrls.length} URLs sampled)`,
      detail: 'Valid XML sitemap discovered and parsed.',
      affectedCount: robotsAndSitemap.sitemapUrls.length,
    });
  }

  if (noindexCount > 0) {
    siteIssues.push({
      severity: 'critical',
      category: 'Indexing',
      title: `${noindexCount} crawled page(s) carry meta robots noindex`,
      detail: 'Verify no important product, category, or landing page accidentally blocks search indexing.',
      affectedCount: noindexCount,
    });
  }

  if (duplicateTitlesCount > 0) {
    siteIssues.push({
      severity: 'critical',
      category: 'Duplicates',
      title: `${duplicateTitlesCount} duplicate page title(s) across crawled URLs`,
      detail: 'Unique titles per URL prevent keyword cannibalization and improve SERP CTR.',
      affectedCount: duplicateTitlesCount,
    });
  }

  if (duplicateMetaCount > 0) {
    siteIssues.push({
      severity: 'warning',
      category: 'Duplicates',
      title: `${duplicateMetaCount} duplicate meta description(s)`,
      detail: 'Write unique conversion-oriented descriptions tailored to each product or page.',
      affectedCount: duplicateMetaCount,
    });
  }

  if (missingTitles > 0 || missingMetas > 0) {
    siteIssues.push({
      severity: 'critical',
      category: 'On-Page Metadata',
      title: `${missingTitles} missing <title>, ${missingMetas} missing meta description(s)`,
      detail: 'Use RankPilot Optimization Center to draft and apply missing metadata.',
      affectedCount: Math.max(missingTitles, missingMetas),
    });
  }

  if (missingH1 > 0) {
    siteIssues.push({
      severity: 'warning',
      category: 'Heading Structure',
      title: `${missingH1} page(s) missing an H1 heading`,
      detail: 'Ensure every indexable page renders one clear H1 containing its primary target topic.',
      affectedCount: missingH1,
    });
  }

  if (missingCanonical > 0) {
    siteIssues.push({
      severity: 'warning',
      category: 'Technical SEO',
      title: `${missingCanonical} page(s) lack rel="canonical"`,
      detail: 'Explicit canonical URLs consolidate link equity across filter/UTM parameter variants.',
      affectedCount: missingCanonical,
    });
  }

  if (missingAltPages > 0) {
    siteIssues.push({
      severity: 'warning',
      category: 'Accessibility & Image SEO',
      title: `${missingAltPages} page(s) contain images missing alt text`,
      detail: 'Add descriptive alt tags to product and editorial images.',
      affectedCount: missingAltPages,
    });
  }

  if (brokenLinksCount > 0) {
    siteIssues.push({
      severity: 'critical',
      category: 'Broken Links',
      title: `${brokenLinksCount} broken sampled link(s) discovered`,
      detail: 'Fix or redirect dead links hurting crawl budget and shopper trust.',
      affectedCount: brokenLinksCount,
    });
  }

  if (noSchemaPages > 0) {
    siteIssues.push({
      severity: 'warning',
      category: 'Structured Data',
      title: `${noSchemaPages} page(s) have no JSON-LD Schema markup`,
      detail: 'Add Product, FAQPage, or Article structured data to qualify for rich results.',
      affectedCount: noSchemaPages,
    });
  }

  if (redirectingPages > 0) {
    siteIssues.push({
      severity: 'warning',
      category: 'Technical SEO',
      title: `${redirectingPages} page(s) resolved through HTTP redirects`,
      detail: 'Update internal links to point directly to final canonical URLs and eliminate redirect chains.',
      affectedCount: redirectingPages,
    });
  }

  const avgPageScore = Math.round(
    crawledPages.reduce((sum, p) => sum + p.score, 0) / crawledPages.length
  );
  const sitePenalty =
    (robotsAndSitemap.robotsBlockingAll ? 25 : 0) +
    Math.min(12, duplicateTitlesCount * 4) +
    Math.min(10, duplicateMetaCount * 3);
  const overallScore = Math.max(0, Math.min(100, avgPageScore - sitePenalty));

  const compactPages = crawledPages.slice(0, 25).map((p) => ({
    url: p.url.slice(0, 500),
    pageType: p.pageType,
    httpStatus: p.httpStatus,
    loadTimeMs: p.loadTimeMs,
    title: p.title.slice(0, 300),
    metaDescription: p.metaDescription.slice(0, 600),
    h1: p.h1.slice(0, 200),
    h1Count: p.h1Count,
    h2Count: p.h2Count,
    canonicalUrl: p.canonicalUrl.slice(0, 500),
    noindex: p.noindex,
    redirectChain: p.redirectChain.slice(0, 10),
    redirectCount: p.redirectCount,
    metaRobots: p.metaRobots.slice(0, 200),
    xRobotsTag: p.xRobotsTag.slice(0, 200),
    wordCount: p.wordCount,
    missingAltCount: p.missingAltCount,
    brokenLinksCount: p.brokenLinksCount,
    schemaTypes: p.schemaTypes,
    score: p.score,
    issuesCount: p.issuesCount,
  }));

  return {
    rootUrl: parsedRoot.toString(),
    domain: parsedRoot.hostname,
    pagesCrawled: crawledPages.length,
    overallScore,
    robotsTxtFound: robotsAndSitemap.robotsTxtFound,
    robotsBlockingAll: robotsAndSitemap.robotsBlockingAll,
    sitemapFound: robotsAndSitemap.sitemapFound,
    sitemapUrlsCount: robotsAndSitemap.sitemapUrls.length,
    duplicateTitlesCount,
    duplicateMetaCount,
    noindexCount,
    brokenLinksCount,
    pages: compactPages,
    siteIssues: siteIssues.slice(0, 30),
    summary: `Crawled ${crawledPages.length} page(s) across ${parsedRoot.hostname} with an overall SEO health score of ${overallScore}/100 (${duplicateTitlesCount} duplicate titles, ${duplicateMetaCount} duplicate metas, ${brokenLinksCount} broken links).`,
  };
}

export async function inspectLinksAndAnchors(
  rootUrl: string,
  maxPages = 8
): Promise<{
  targetDomain: string;
  internalLinksAnalyzed: number;
  externalOutboundDomainsCount: number;
  anchorTextDistribution: Array<{ anchorText: string; count: number; targetType: 'internal' | 'external' }>;
  orphanRiskPages: string[];
  brokenOutboundLinks: string[];
}> {
  const parsedRoot = await validatePublicHttpUrl(rootUrl);
  const baseHost = parsedRoot.hostname.replace(/^www\./, '').toLowerCase();
  const limit = Math.max(1, Math.min(12, maxPages));

  const queue: string[] = [parsedRoot.toString()];
  const visited = new Set<string>();
  const crawledUrls: string[] = [];
  const inboundCount = new Map<string, number>();
  const externalDomains = new Set<string>();
  const externalSamples: string[] = [];
  const anchorMap = new Map<string, { anchorText: string; count: number; targetType: 'internal' | 'external' }>();
  let internalLinksAnalyzed = 0;

  while (queue.length > 0 && crawledUrls.length < limit) {
    const nextUrl = queue.shift()!;
    const normKey = nextUrl.replace(/\/$/, '').toLowerCase();
    if (visited.has(normKey)) continue;
    visited.add(normKey);

    try {
      const validated = await validatePublicHttpUrl(nextUrl);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 7500);
      let html = '';
      try {
        const res = await safePublicFetch(validated, {
          method: 'GET',
          signal: ctrl.signal,
          headers: { 'User-Agent': 'RankPilotBot/2.0', Accept: 'text/html' },
        });
        if (!res.ok) continue;
        html = await readResponseTextWithLimit(res, {
          maxBytes: RESPONSE_LIMITS.html,
          signal: ctrl.signal,
          label: 'HTML page',
        });
      } finally {
        clearTimeout(timer);
      }

      crawledUrls.push(validated.toString());
      const $ = loadSafeHtml(html, {
        maxBytes: RESPONSE_LIMITS.html,
        label: 'HTML page',
      });

      $('a[href]').each((_, el) => {
        const href = ($(el).attr('href') || '').trim();
        if (
          !href ||
          href.startsWith('#') ||
          href.startsWith('mailto:') ||
          href.startsWith('tel:') ||
          href.startsWith('javascript:')
        ) {
          return;
        }
        try {
          const resolved = new URL(href, validated.toString());
          if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return;
          resolved.hash = '';
          const host = resolved.hostname.replace(/^www\./, '').toLowerCase();
          const targetType: 'internal' | 'external' = host === baseHost ? 'internal' : 'external';
          const rawAnchor = $(el).text().replace(/\s+/g, ' ').trim();
          const anchorText = (rawAnchor || ($(el).find('img').attr('alt') || '[image/unlabeled]').trim()).slice(0, 80);

          const anchorKey = `${targetType}:${anchorText.toLowerCase()}`;
          const prevAnchor = anchorMap.get(anchorKey);
          if (prevAnchor) {
            prevAnchor.count++;
          } else if (anchorMap.size < 160) {
            anchorMap.set(anchorKey, { anchorText, count: 1, targetType });
          }

          if (targetType === 'internal') {
            internalLinksAnalyzed++;
            const cleanTarget = resolved.toString().replace(/\/$/, '').toLowerCase();
            if (cleanTarget !== normKey) {
              inboundCount.set(cleanTarget, (inboundCount.get(cleanTarget) || 0) + 1);
            }
            if (
              !resolved.pathname.match(/\.(jpg|jpeg|png|gif|webp|svg|pdf|zip|css|js|xml|ico)$/i) &&
              !visited.has(cleanTarget) &&
              queue.length < 40
            ) {
              queue.push(resolved.toString());
            }
          } else {
            externalDomains.add(host);
            if (externalSamples.length < 12 && !externalSamples.includes(resolved.toString())) {
              externalSamples.push(resolved.toString());
            }
          }
        } catch {
          // ignore malformed href
        }
      });
    } catch {
      // skip unreachable page
    }
  }

  const brokenOutboundLinks: string[] = [];
  if (externalSamples.length > 0) {
    const probes = await Promise.all(
      externalSamples.map(async (u) => ({ u, ok: await checkLinkStatus(u) }))
    );
    for (const p of probes) {
      if (!p.ok) brokenOutboundLinks.push(p.u.slice(0, 300));
    }
  }

  const orphanRiskPages = crawledUrls
    .slice(1)
    .filter((u) => (inboundCount.get(u.replace(/\/$/, '').toLowerCase()) || 0) <= 1)
    .slice(0, 30);

  const anchorTextDistribution = Array.from(anchorMap.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, 40);

  return {
    targetDomain: parsedRoot.hostname,
    internalLinksAnalyzed,
    externalOutboundDomainsCount: externalDomains.size,
    anchorTextDistribution,
    orphanRiskPages,
    brokenOutboundLinks,
  };
}

export async function extractSiteLinkGraph(params: {
  rootUrl: string;
  maxPages?: number;
  seedUrls?: string[];
  deadlineMs?: number;
}): Promise<{
  crawledPages: RawCrawledLinkPage[];
  observedEdges: RawObservedLinkEdge[];
  crawledIsFullSite: boolean;
  sitemapUrlsCount: number;
  warnings: string[];
}> {
  const maxPages = Math.max(1, Math.min(20, Number(params.maxPages) || 12));
  const startMs = Date.now();
  const hardDeadlineMs =
    startMs + Math.max(1000, Math.min(25000, Number(params.deadlineMs) || 18000));
  const parsedRoot = await validatePublicHttpUrl(params.rootUrl);
  const rootStr = parsedRoot.toString();
  const rootNorm = normalizeInternalUrl(rootStr) || rootStr;
  const warnings: string[] = [];

  let sitemapUrlsCount = 0;
  const queue: string[] = [rootNorm];

  if (Array.isArray(params.seedUrls)) {
    for (const s of params.seedUrls) {
      const norm = normalizeInternalUrl(s, rootNorm);
      if (norm && isSameInternalSiteHost(norm, rootNorm) && !queue.includes(norm)) {
        queue.push(norm);
      }
      if (queue.length >= maxPages * 2) break;
    }
  }

  try {
    const robotsAndSitemap = await inspectRobotsAndSitemap(parsedRoot);
    sitemapUrlsCount = robotsAndSitemap.sitemapUrls.length;
    for (const smUrl of robotsAndSitemap.sitemapUrls) {
      const norm = normalizeInternalUrl(smUrl, rootNorm);
      if (norm && isSameInternalSiteHost(norm, rootNorm) && !queue.includes(norm)) {
        queue.push(norm);
      }
      if (queue.length >= maxPages * 3) break;
    }
    if (robotsAndSitemap.incomplete) {
      warnings.push('Sitemap or robots.txt check was partially incomplete; crawl coverage may be partial.');
    }
  } catch {
    warnings.push('Unable to inspect robots.txt/sitemap; link crawl seeded from root URL and workspace catalog.');
  }

  const visitedNorm = new Set<string>();
  const crawledPages: RawCrawledLinkPage[] = [];
  const rawEdges: RawObservedLinkEdge[] = [];
  const canonicalByNorm = new Map<string, string>();
  const targetStatusCache = new Map<
    string,
    { httpStatus: number; redirectChain: string[]; redirectCount: number }
  >();

  while (queue.length > 0 && crawledPages.length < maxPages && Date.now() < hardDeadlineMs) {
    const batch: string[] = [];
    while (batch.length < 4 && queue.length > 0 && crawledPages.length + batch.length < maxPages) {
      const next = queue.shift()!;
      const norm = normalizeInternalUrl(next, rootNorm);
      if (!norm || visitedNorm.has(norm) || isNonHtmlAssetUrl(norm)) continue;
      visitedNorm.add(norm);
      batch.push(next);
    }
    if (batch.length === 0) break;

    const results = await Promise.allSettled(
      batch.map(async (targetUrl): Promise<{ page: RawCrawledLinkPage; edges: RawObservedLinkEdge[] } | null> => {
        const validated = await validatePublicHttpUrl(targetUrl);
        const norm = normalizeInternalUrl(validated.toString(), rootNorm) || validated.toString();
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 6500);
        try {
          const traced = await safePublicFetchWithTrace(
            validated,
            {
              method: 'GET',
              signal: ctrl.signal,
              headers: {
                'User-Agent': 'RankPilotBot/2.0 (Internal-Linking)',
                Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
              },
            },
            4
          );
          const { res, redirectChain } = traced;
          const redirectCount = redirectChain.length > 1 ? redirectChain.length - 1 : 0;
          const finalUrl = redirectChain.length > 0 ? redirectChain[redirectChain.length - 1] : validated.toString();

          targetStatusCache.set(norm, {
            httpStatus: res.status,
            redirectChain: redirectChain.slice(0, 10),
            redirectCount,
          });

          const contentType = (res.headers.get('content-type') || '').toLowerCase();
          if (
            res.status >= 400 ||
            (contentType && !contentType.includes('html') && !contentType.includes('xml'))
          ) {
            return {
              page: {
                url: validated.toString(),
                canonicalUrl: null,
                title: validated.toString(),
                httpStatus: res.status,
                redirectChain: redirectChain.slice(0, 10),
                redirectCount,
                wordCount: 0,
                entityType: classifyUrlPageType(validated.toString()),
                crawlObserved: true,
              },
              edges: [],
            };
          }

          const html = await readResponseTextWithLimit(res, {
            maxBytes: RESPONSE_LIMITS.html,
            signal: ctrl.signal,
            label: 'HTML page',
          });
          const $ = loadSafeHtml(html, {
            maxBytes: RESPONSE_LIMITS.html,
            label: 'HTML page',
          });
          const title =
            sanitizeInternalLinkSingleLine($('title').first().text(), 240) || validated.toString();
          const canonicalRaw = $('link[rel="canonical"]').first().attr('href')?.trim() || null;
          const normCanon = canonicalRaw ? normalizeInternalUrl(canonicalRaw, finalUrl) || canonicalRaw : null;
          if (normCanon) {
            canonicalByNorm.set(norm, normCanon);
          }

          const bodyClone = $('body').clone();
          bodyClone.find('script, style, noscript, svg').remove();
          const textExcerpt = bodyClone.text().replace(/\s+/g, ' ').trim();
          const wordCount = textExcerpt ? textExcerpt.split(/\s+/).filter(Boolean).length : 0;

          const pageEdges: RawObservedLinkEdge[] = [];
          $('a[href]').each((_, el) => {
            const rawHref = ($(el).attr('href') || '').trim();
            const destNorm = normalizeInternalUrl(rawHref, finalUrl);
            if (!destNorm || !isSameInternalSiteHost(destNorm, rootNorm) || isNonHtmlAssetUrl(destNorm)) {
              return;
            }
            const rel = ($(el).attr('rel') || '').toLowerCase().trim();
            const rawText = $(el).text().replace(/\s+/g, ' ').trim();
            const imgAlt = $(el).find('img').attr('alt')?.trim() || '';
            const isImageLink = $(el).find('img').length > 0 && !rawText;
            const anchorText =
              sanitizeInternalLinkSingleLine(rawText || imgAlt || (isImageLink ? '[Image Link]' : ''), 140) ||
              '[unlabeled link]';

            let positionContext: RawObservedLinkEdge['positionContext'] = 'body';
            if ($(el).closest('nav').length > 0) positionContext = 'nav';
            else if ($(el).closest('header').length > 0) positionContext = 'header';
            else if ($(el).closest('footer').length > 0) positionContext = 'footer';
            else if ($(el).closest('aside').length > 0) positionContext = 'sidebar';

            pageEdges.push({
              sourceUrl: norm,
              destinationUrl: destNorm,
              rawHref: rawHref.slice(0, 400),
              anchorText,
              positionContext,
              rel: rel.slice(0, 80),
              isImageLink,
              observedVia: 'live_crawl',
            });

            if (!visitedNorm.has(destNorm) && !queue.includes(destNorm) && queue.length < 120) {
              queue.push(destNorm);
            }
          });

          return {
            page: {
              url: norm,
              canonicalUrl: normCanon,
              title,
              httpStatus: res.status,
              redirectChain: redirectChain.slice(0, 10),
              redirectCount,
              wordCount,
              entityType: classifyUrlPageType(validated.toString()),
              bodyExcerpt: textExcerpt.slice(0, 2400),
              crawlObserved: true,
            },
            edges: pageEdges.slice(0, 250),
          };
        } finally {
          clearTimeout(timer);
        }
      })
    );

    for (const r of results) {
      if (r.status === 'fulfilled' && r.value) {
        crawledPages.push(r.value.page);
        rawEdges.push(...r.value.edges);
      }
    }
  }

  // Probe up to 12 unvisited internal link targets for broken/redirecting HTTP status
  const unvisitedTargets = new Map<string, string>();
  for (const edge of rawEdges) {
    if (!targetStatusCache.has(edge.destinationUrl) && !unvisitedTargets.has(edge.destinationUrl)) {
      unvisitedTargets.set(edge.destinationUrl, edge.destinationUrl);
    }
  }
  const probeTargets = Array.from(unvisitedTargets.entries()).slice(0, 12);
  if (probeTargets.length > 0 && Date.now() < hardDeadlineMs) {
    await Promise.allSettled(
      probeTargets.map(async ([norm, url]) => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 3800);
        try {
          const validated = await validatePublicHttpUrl(url);
          let traced = await safePublicFetchWithTrace(
            validated,
            {
              method: 'HEAD',
              signal: ctrl.signal,
              headers: { 'User-Agent': 'RankPilotBot/2.0 (Link-Status)' },
            },
            4
          );
          if (traced.res.status === 405 || traced.res.status === 403) {
            traced = await safePublicFetchWithTrace(
              validated,
              {
                method: 'GET',
                signal: ctrl.signal,
                headers: { 'User-Agent': 'RankPilotBot/2.0 (Link-Status)' },
              },
              4
            );
          }
          const rCount = traced.redirectChain.length > 1 ? traced.redirectChain.length - 1 : 0;
          targetStatusCache.set(norm, {
            httpStatus: traced.res.status,
            redirectChain: traced.redirectChain.slice(0, 10),
            redirectCount: rCount,
          });
        } catch {
          targetStatusCache.set(norm, {
            httpStatus: 0,
            redirectChain: [],
            redirectCount: 0,
          });
        } finally {
          clearTimeout(timer);
        }
      })
    );
  }

  for (const edge of rawEdges) {
    const info = targetStatusCache.get(edge.destinationUrl);
    if (info) {
      edge.targetHttpStatus = info.httpStatus;
      edge.redirectHops = info.redirectCount;
      edge.redirectTargetUrl =
        info.redirectCount > 0 && info.redirectChain.length > 0
          ? info.redirectChain[info.redirectChain.length - 1]
          : null;
    }
    const knownCanon = canonicalByNorm.get(edge.destinationUrl);
    if (knownCanon) {
      edge.canonicalDestinationUrl = knownCanon;
    }
  }

  if (Date.now() >= hardDeadlineMs && queue.length > 0) {
    warnings.push('Bounded link graph scan time budget reached; coverage is partial.');
  }

  const crawledIsFullSite =
    queue.length === 0 && crawledPages.length > 0 && warnings.length === 0 && crawledPages.length < maxPages;

  return {
    crawledPages,
    observedEdges: rawEdges,
    crawledIsFullSite,
    sitemapUrlsCount,
    warnings,
  };
}

