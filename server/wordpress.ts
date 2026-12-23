import { safePublicFetch, validatePublicHttpUrl } from './crawler.ts';
import {
  HTML_PARSE_MAX_BYTES,
  RESPONSE_LIMITS,
  ResponseTooLargeError,
  loadSafeHtml,
  readResponseTextWithLimit,
} from './safeHtml.ts';
import type { WritableOptimizationFieldKey } from '../src/types/index.ts';

export type DetectedSeoPlugin = 'rank_math' | 'yoast' | 'none';
export type WpEntityType = 'product' | 'category' | 'page' | 'post';

export interface WpSecrets {
  wpUsername: string;
  wpAppPassword: string;
  wcConsumerKey: string;
  wcConsumerSecret: string;
}

export interface ImportedWpEntity {
  remoteId: number;
  entityType: WpEntityType;
  title: string;
  slug: string;
  url: string;
  status: string;
  description: string;
  shortDescription: string;
  seoTitle: string;
  seoDescription: string;
  focusKeyword: string;
  seoPlugin: DetectedSeoPlugin;
  imagesCount: number;
  missingAltCount: number;
}

export interface RemoteEntitySnapshot {
  remoteId: number;
  entityType: WpEntityType;
  url: string;
  values: Partial<Record<WritableOptimizationFieldKey, string>>;
  known: Record<WritableOptimizationFieldKey, boolean>;
}

function basicAuthHeader(user: string, pass: string): string {
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

function stripHtmlSummary(html: string, maxLen = 25000): string {
  return (html || '').trim().slice(0, maxLen);
}

function countHtmlMissingAlts(html: string): { total: number; missing: number } {
  if (!html) return { total: 0, missing: 0 };
  const $ = loadSafeHtml(html, {
    maxBytes: HTML_PARSE_MAX_BYTES.fragmentHtml,
    label: 'WordPress HTML fragment',
  });
  let total = 0;
  let missing = 0;
  $('img').each((_, el) => {
    total++;
    const alt = $(el).attr('alt');
    if (!alt || alt.trim().length === 0) missing++;
  });
  return { total, missing };
}

function extractSeoMeta(
  item: Record<string, unknown>,
  preferredPlugin: DetectedSeoPlugin
): { seoTitle: string; seoDescription: string; focusKeyword: string; detected: DetectedSeoPlugin } {
  // Check WP post `meta` object or WC `meta_data` array
  const metaObj = (item.meta && typeof item.meta === 'object' ? item.meta : {}) as Record<string, unknown>;
  const metaDataArr = Array.isArray(item.meta_data)
    ? (item.meta_data as Array<{ key?: string; value?: unknown }>)
    : [];

  const getMetaVal = (key: string): string => {
    if (metaObj[key] !== undefined && metaObj[key] !== null) return String(metaObj[key]);
    const found = metaDataArr.find((m) => m.key === key);
    return found && found.value !== undefined && found.value !== null ? String(found.value) : '';
  };

  const rmTitle = getMetaVal('rank_math_title');
  const rmDesc = getMetaVal('rank_math_description');
  const rmKw = getMetaVal('rank_math_focus_keyword');
  if (rmTitle || rmDesc || rmKw) {
    return {
      seoTitle: rmTitle.slice(0, 300),
      seoDescription: rmDesc.slice(0, 600),
      focusKeyword: rmKw.slice(0, 200),
      detected: 'rank_math',
    };
  }

  const yTitle = getMetaVal('_yoast_wpseo_title');
  const yDesc = getMetaVal('_yoast_wpseo_metadesc');
  const yKw = getMetaVal('_yoast_wpseo_focuskw');
  const yoastJson = item.yoast_head_json as Record<string, unknown> | undefined;
  if (yTitle || yDesc || yKw || yoastJson) {
    return {
      seoTitle: (yTitle || String(yoastJson?.title || '')).slice(0, 300),
      seoDescription: (yDesc || String(yoastJson?.description || '')).slice(0, 600),
      focusKeyword: yKw.slice(0, 200),
      detected: 'yoast',
    };
  }

  return {
    seoTitle: '',
    seoDescription: '',
    focusKeyword: '',
    detected: preferredPlugin,
  };
}

async function wpFetchJson(
  baseUrl: URL,
  endpointPath: string,
  authHeader: string,
  options: { method?: string; body?: unknown } = {}
): Promise<{ status: number; data: unknown; rawText: string }> {
  const fullUrl = await validatePublicHttpUrl(new URL(endpointPath, baseUrl.origin).toString(), {
    requireHttps: true,
  });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const res = await safePublicFetch(
      fullUrl,
      {
        method: options.method || 'GET',
        signal: ctrl.signal,
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': 'RankPilotSync/1.0',
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      },
      4,
      { requireHttps: true }
    );
    const rawText = await readResponseTextWithLimit(res, {
      maxBytes: RESPONSE_LIMITS.wpApiJson,
      signal: ctrl.signal,
      label: 'WordPress API response',
    });
    let data: unknown = null;
    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch {
      data = null;
    }
    return { status: res.status, data, rawText };
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyWordPressConnection(params: {
  siteUrl: string;
  secrets: WpSecrets;
}): Promise<{
  normalizedSiteUrl: string;
  wpVerified: boolean;
  wcVerified: boolean;
  seoPlugin: DetectedSeoPlugin;
  message: string;
}> {
  const parsedUrl = await validatePublicHttpUrl(params.siteUrl, { requireHttps: true });
  const { wpUsername, wpAppPassword, wcConsumerKey, wcConsumerSecret } = params.secrets;

  let wpVerified = false;
  let wcVerified = false;
  let seoPlugin: DetectedSeoPlugin = 'none';
  const notes: string[] = [];

  if (wpUsername && wpAppPassword) {
    const wpRes = await wpFetchJson(
      parsedUrl,
      '/wp-json/wp/v2/users/me',
      basicAuthHeader(wpUsername, wpAppPassword)
    );
    if (wpRes.status >= 200 && wpRes.status < 300) {
      wpVerified = true;
      notes.push('WordPress REST API authenticated');
    } else {
      throw new Error(
        `WordPress authentication failed (HTTP ${wpRes.status}). Confirm Application Password and REST API availability.`
      );
    }

    // Probe SEO plugin presence
    try {
      const rmProbe = await wpFetchJson(
        parsedUrl,
        '/wp-json/rankmath/v1/getHead?url=' + encodeURIComponent(parsedUrl.origin),
        basicAuthHeader(wpUsername, wpAppPassword)
      );
      if (rmProbe.status !== 404) {
        seoPlugin = 'rank_math';
      }
    } catch {
      // ignore
    }
    if (seoPlugin === 'none') {
      try {
        const postsProbe = await wpFetchJson(
          parsedUrl,
          '/wp-json/wp/v2/posts?per_page=1',
          basicAuthHeader(wpUsername, wpAppPassword)
        );
        if (postsProbe.status === 200 && Array.isArray(postsProbe.data) && postsProbe.data[0]) {
          const item = postsProbe.data[0] as Record<string, unknown>;
          if (item.yoast_head_json || item.yoast_head) {
            seoPlugin = 'yoast';
          } else {
            const metaKeys = Object.keys((item.meta as Record<string, unknown>) || {});
            if (metaKeys.some((k) => k.startsWith('rank_math'))) seoPlugin = 'rank_math';
            else if (metaKeys.some((k) => k.includes('yoast'))) seoPlugin = 'yoast';
          }
        }
      } catch {
        // ignore
      }
    }
  }

  if (wcConsumerKey && wcConsumerSecret) {
    const wcRes = await wpFetchJson(
      parsedUrl,
      '/wp-json/wc/v3/products?per_page=1',
      basicAuthHeader(wcConsumerKey, wcConsumerSecret)
    );
    if (wcRes.status >= 200 && wcRes.status < 300) {
      wcVerified = true;
      notes.push('WooCommerce v3 REST API authenticated');
      if (seoPlugin === 'none' && Array.isArray(wcRes.data) && wcRes.data[0]) {
        const prod = wcRes.data[0] as Record<string, unknown>;
        const extracted = extractSeoMeta(prod, 'none');
        seoPlugin = extracted.detected;
      }
    } else {
      throw new Error(
        `WooCommerce API authentication failed (HTTP ${wcRes.status}). Check Consumer Key, Secret, and Read/Write permissions.`
      );
    }
  }

  if (!wpVerified && !wcVerified) {
    throw new Error('Provide WordPress Application Password credentials and/or WooCommerce REST API keys.');
  }

  return {
    normalizedSiteUrl: parsedUrl.origin,
    wpVerified,
    wcVerified,
    seoPlugin,
    message: `${notes.join(' + ')}${seoPlugin !== 'none' ? ` · SEO plugin: ${seoPlugin}` : ''}.`,
  };
}

export async function importWordPressCatalog(params: {
  siteUrl: string;
  secrets: WpSecrets;
  preferredPlugin: DetectedSeoPlugin;
}): Promise<{ entities: ImportedWpEntity[]; warnings: string[] }> {
  const parsedUrl = await validatePublicHttpUrl(params.siteUrl, { requireHttps: true });
  const { wpUsername, wpAppPassword, wcConsumerKey, wcConsumerSecret } = params.secrets;
  const entities: ImportedWpEntity[] = [];
  const warnings: string[] = [];

  if (wcConsumerKey && wcConsumerSecret) {
    const wcAuth = basicAuthHeader(wcConsumerKey, wcConsumerSecret);
    // Products
    try {
      const prodRes = await wpFetchJson(parsedUrl, '/wp-json/wc/v3/products?per_page=25', wcAuth);
      if (prodRes.status >= 200 && prodRes.status < 300 && Array.isArray(prodRes.data)) {
        for (const raw of prodRes.data as Array<Record<string, unknown>>) {
          const images = Array.isArray(raw.images)
            ? (raw.images as Array<{ alt?: string }>)
            : [];
          const missingImageAlts = images.filter((img) => !img.alt || !img.alt.trim()).length;
          const descHtml = String(raw.description || '');
          let htmlImgs = { total: 0, missing: 0 };
          try {
            htmlImgs = countHtmlMissingAlts(descHtml);
          } catch (err) {
            if (err instanceof ResponseTooLargeError) {
              warnings.push(
                `Product ${String(raw.id)}: skipped inline image alt scan (${err.message})`
              );
            } else {
              throw err;
            }
          }
          const seo = extractSeoMeta(raw, params.preferredPlugin);

          entities.push({
            remoteId: Number(raw.id) || 0,
            entityType: 'product',
            title: String(raw.name || 'Untitled Product').slice(0, 300),
            slug: String(raw.slug || '').slice(0, 300),
            url: String(raw.permalink || `${parsedUrl.origin}/?p=${raw.id}`).slice(0, 500),
            status: String(raw.status || 'publish').slice(0, 40),
            description: stripHtmlSummary(descHtml),
            shortDescription: stripHtmlSummary(String(raw.short_description || ''), 5000),
            seoTitle: seo.seoTitle,
            seoDescription: seo.seoDescription,
            focusKeyword: seo.focusKeyword,
            seoPlugin: seo.detected,
            imagesCount: images.length + htmlImgs.total,
            missingAltCount: missingImageAlts + htmlImgs.missing,
          });
        }
      } else {
        warnings.push(`WooCommerce products returned HTTP ${prodRes.status}`);
      }
    } catch (err) {
      warnings.push(`Products import error: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Categories
    try {
      const catRes = await wpFetchJson(
        parsedUrl,
        '/wp-json/wc/v3/products/categories?per_page=25',
        wcAuth
      );
      if (catRes.status >= 200 && catRes.status < 300 && Array.isArray(catRes.data)) {
        for (const raw of catRes.data as Array<Record<string, unknown>>) {
          const slug = String(raw.slug || '');
          const catUrl = `${parsedUrl.origin}/product-category/${slug || raw.id}/`;
          entities.push({
            remoteId: Number(raw.id) || 0,
            entityType: 'category',
            title: String(raw.name || 'Untitled Category').slice(0, 300),
            slug: slug.slice(0, 300),
            url: catUrl.slice(0, 500),
            status: 'publish',
            description: stripHtmlSummary(String(raw.description || '')),
            shortDescription: '',
            seoTitle: '',
            seoDescription: '',
            focusKeyword: '',
            seoPlugin: params.preferredPlugin,
            imagesCount: raw.image ? 1 : 0,
            missingAltCount:
              raw.image && !(raw.image as { alt?: string }).alt?.trim() ? 1 : 0,
          });
        }
      }
    } catch (err) {
      warnings.push(`Categories import warning: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (wpUsername && wpAppPassword) {
    const wpAuth = basicAuthHeader(wpUsername, wpAppPassword);
    for (const [ep, entityType] of [
      ['/wp-json/wp/v2/posts?per_page=20&context=edit', 'post'],
      ['/wp-json/wp/v2/pages?per_page=20&context=edit', 'page'],
    ] as const) {
      try {
        let res = await wpFetchJson(parsedUrl, ep, wpAuth);
        if (res.status === 401 || res.status === 403) {
          res = await wpFetchJson(parsedUrl, ep.replace('&context=edit', ''), wpAuth);
        }
        if (res.status >= 200 && res.status < 300 && Array.isArray(res.data)) {
          for (const raw of res.data as Array<Record<string, unknown>>) {
            const titleObj = raw.title as { raw?: string; rendered?: string } | undefined;
            const contentObj = raw.content as { raw?: string; rendered?: string } | undefined;
            const excerptObj = raw.excerpt as { raw?: string; rendered?: string } | undefined;
            const bodyHtml = String(contentObj?.raw || contentObj?.rendered || '');
            let imgs = { total: 0, missing: 0 };
            try {
              imgs = countHtmlMissingAlts(bodyHtml);
            } catch (err) {
              if (err instanceof ResponseTooLargeError) {
                warnings.push(
                  `${entityType} ${String(raw.id)}: skipped inline image alt scan (${err.message})`
                );
              } else {
                throw err;
              }
            }
            const seo = extractSeoMeta(raw, params.preferredPlugin);

            entities.push({
              remoteId: Number(raw.id) || 0,
              entityType,
              title: String(titleObj?.raw || titleObj?.rendered || 'Untitled').replace(/<[^>]+>/g, '').slice(0, 300),
              slug: String(raw.slug || '').slice(0, 300),
              url: String(raw.link || `${parsedUrl.origin}/?p=${raw.id}`).slice(0, 500),
              status: String(raw.status || 'publish').slice(0, 40),
              description: stripHtmlSummary(bodyHtml),
              shortDescription: stripHtmlSummary(
                String(excerptObj?.raw || excerptObj?.rendered || ''),
                5000
              ),
              seoTitle: seo.seoTitle,
              seoDescription: seo.seoDescription,
              focusKeyword: seo.focusKeyword,
              seoPlugin: seo.detected,
              imagesCount: imgs.total,
              missingAltCount: imgs.missing,
            });
          }
        } else {
          warnings.push(`WP ${entityType}s returned HTTP ${res.status}`);
        }
      } catch (err) {
        warnings.push(`WP ${entityType}s error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return { entities, warnings };
}

function extractRemoteSeoFieldKnowledge(
  raw: Record<string, unknown>,
  seoPlugin: DetectedSeoPlugin
): {
  seoTitle: string;
  seoDescription: string;
  focusKeyword: string;
  seoKnown: boolean;
} {
  if (seoPlugin !== 'rank_math' && seoPlugin !== 'yoast') {
    return { seoTitle: '', seoDescription: '', focusKeyword: '', seoKnown: false };
  }
  const hasMetaObj = Boolean(raw.meta && typeof raw.meta === 'object');
  const hasMetaDataArr = Array.isArray(raw.meta_data);
  const yoastJson = raw.yoast_head_json as Record<string, unknown> | undefined;
  const seoKnown = hasMetaObj || hasMetaDataArr || Boolean(yoastJson);
  const extracted = extractSeoMeta(raw, seoPlugin);
  return {
    seoTitle: extracted.seoTitle,
    seoDescription: extracted.seoDescription,
    focusKeyword: extracted.focusKeyword,
    seoKnown,
  };
}

export async function fetchRemoteEntitySnapshot(params: {
  siteUrl: string;
  secrets: WpSecrets;
  seoPlugin: DetectedSeoPlugin;
  entityType: WpEntityType;
  remoteId: number;
  expectedTargetUrl?: string;
}): Promise<RemoteEntitySnapshot> {
  const parsedUrl = await validatePublicHttpUrl(params.siteUrl, { requireHttps: true });
  const { wpUsername, wpAppPassword, wcConsumerKey, wcConsumerSecret } = params.secrets;

  let raw: Record<string, unknown> | null = null;
  let entityUrl = '';

  if (params.entityType === 'product' || params.entityType === 'category') {
    if (!wcConsumerKey || !wcConsumerSecret) {
      throw new Error('WooCommerce Consumer Key and Secret are required to verify the live entity.');
    }
    const wcAuth = basicAuthHeader(wcConsumerKey, wcConsumerSecret);
    const endpoint =
      params.entityType === 'product'
        ? `/wp-json/wc/v3/products/${params.remoteId}`
        : `/wp-json/wc/v3/products/categories/${params.remoteId}`;
    const res = await wpFetchJson(parsedUrl, endpoint, wcAuth);
    if (res.status < 200 || res.status >= 300 || !res.data || typeof res.data !== 'object') {
      throw new Error(
        `Unable to verify live WooCommerce ${params.entityType} #${params.remoteId} (HTTP ${res.status}).`
      );
    }
    raw = res.data as Record<string, unknown>;
    if (Number(raw.id) !== params.remoteId) {
      throw new Error(
        `Remote WooCommerce entity ID mismatch (expected #${params.remoteId}, received #${String(raw.id)}).`
      );
    }
    entityUrl =
      params.entityType === 'product'
        ? String(raw.permalink || `${parsedUrl.origin}/?p=${params.remoteId}`)
        : `${parsedUrl.origin}/product-category/${String(raw.slug || params.remoteId)}/`;
  } else {
    if (!wpUsername || !wpAppPassword) {
      throw new Error('WordPress Application Password credentials are required to verify the live entity.');
    }
    const wpAuth = basicAuthHeader(wpUsername, wpAppPassword);
    const wpRoute = params.entityType === 'post' ? 'posts' : 'pages';
    let res = await wpFetchJson(parsedUrl, `/wp-json/wp/v2/${wpRoute}/${params.remoteId}?context=edit`, wpAuth);
    if (res.status === 401 || res.status === 403) {
      res = await wpFetchJson(parsedUrl, `/wp-json/wp/v2/${wpRoute}/${params.remoteId}`, wpAuth);
    }
    if (res.status < 200 || res.status >= 300 || !res.data || typeof res.data !== 'object') {
      throw new Error(
        `Unable to verify live WordPress ${params.entityType} #${params.remoteId} (HTTP ${res.status}).`
      );
    }
    raw = res.data as Record<string, unknown>;
    if (Number(raw.id) !== params.remoteId) {
      throw new Error(
        `Remote WordPress entity ID mismatch (expected #${params.remoteId}, received #${String(raw.id)}).`
      );
    }
    entityUrl = String(raw.link || `${parsedUrl.origin}/?p=${params.remoteId}`);
  }

  // Verify entity belongs to connected host (and matches targetUrl path when provided)
  try {
    const remoteHost = new URL(entityUrl).hostname.toLowerCase();
    const expectedHost = parsedUrl.hostname.toLowerCase();
    if (remoteHost !== expectedHost) {
      throw new Error(
        `Remote entity host (${remoteHost}) does not match connected site (${expectedHost}).`
      );
    }
    if (params.expectedTargetUrl) {
      const targetParsed = new URL(params.expectedTargetUrl);
      if (targetParsed.hostname.toLowerCase() !== expectedHost) {
        throw new Error(
          `Draft target URL host (${targetParsed.hostname}) does not match connected site (${expectedHost}).`
        );
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('does not match connected site')) {
      throw err;
    }
  }

  if (params.entityType === 'product') {
    const seo = extractRemoteSeoFieldKnowledge(raw, params.seoPlugin);
    return {
      remoteId: params.remoteId,
      entityType: params.entityType,
      url: entityUrl,
      values: {
        title: typeof raw.name === 'string' ? raw.name.slice(0, 300) : '',
        description:
          typeof raw.description === 'string' ? raw.description.trim().slice(0, 25000) : '',
        shortDescription:
          typeof raw.short_description === 'string'
            ? raw.short_description.trim().slice(0, 5000)
            : '',
        ...(seo.seoKnown
          ? {
              seoTitle: seo.seoTitle,
              seoDescription: seo.seoDescription,
              focusKeyword: seo.focusKeyword,
            }
          : {}),
      },
      known: {
        title: typeof raw.name === 'string',
        description: typeof raw.description === 'string',
        shortDescription: typeof raw.short_description === 'string',
        seoTitle: seo.seoKnown,
        seoDescription: seo.seoKnown,
        focusKeyword: seo.seoKnown,
      },
    };
  }

  if (params.entityType === 'category') {
    return {
      remoteId: params.remoteId,
      entityType: params.entityType,
      url: entityUrl,
      values: {
        title: typeof raw.name === 'string' ? raw.name.slice(0, 300) : '',
        description:
          typeof raw.description === 'string' ? raw.description.trim().slice(0, 25000) : '',
      },
      known: {
        title: typeof raw.name === 'string',
        description: typeof raw.description === 'string',
        shortDescription: false,
        seoTitle: false,
        seoDescription: false,
        focusKeyword: false,
      },
    };
  }

  const titleObj = raw.title as { raw?: string; rendered?: string } | undefined;
  const contentObj = raw.content as { raw?: string; rendered?: string } | undefined;
  const excerptObj = raw.excerpt as { raw?: string; rendered?: string } | undefined;
  const seo = extractRemoteSeoFieldKnowledge(raw, params.seoPlugin);

  const hasTitle = Boolean(titleObj && (typeof titleObj.raw === 'string' || typeof titleObj.rendered === 'string'));
  const hasDesc = Boolean(
    contentObj && (typeof contentObj.raw === 'string' || typeof contentObj.rendered === 'string')
  );
  const hasExcerpt = Boolean(
    excerptObj && (typeof excerptObj.raw === 'string' || typeof excerptObj.rendered === 'string')
  );

  return {
    remoteId: params.remoteId,
    entityType: params.entityType,
    url: entityUrl,
    values: {
      title: String(titleObj?.raw ?? titleObj?.rendered ?? '')
        .replace(/<[^>]+>/g, '')
        .slice(0, 300),
      description: String(contentObj?.raw ?? contentObj?.rendered ?? '')
        .trim()
        .slice(0, 25000),
      shortDescription: String(excerptObj?.raw ?? excerptObj?.rendered ?? '')
        .trim()
        .slice(0, 5000),
      ...(seo.seoKnown
        ? {
            seoTitle: seo.seoTitle,
            seoDescription: seo.seoDescription,
            focusKeyword: seo.focusKeyword,
          }
        : {}),
    },
    known: {
      title: hasTitle,
      description: hasDesc,
      shortDescription: hasExcerpt,
      seoTitle: seo.seoKnown,
      seoDescription: seo.seoKnown,
      focusKeyword: seo.seoKnown,
    },
  };
}

function verifyRemoteResponseEnvelope(
  data: unknown,
  remoteId: number,
  entityLabel: string
): Record<string, unknown> {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`Unexpected empty or malformed response from ${entityLabel} #${remoteId}.`);
  }
  const raw = data as Record<string, unknown>;
  if (Number(raw.id) !== remoteId) {
    throw new Error(
      `${entityLabel} response ID mismatch (expected #${remoteId}, received #${String(raw.id)}).`
    );
  }
  return raw;
}

function verifySeoMetaPersisted(params: {
  raw: Record<string, unknown>;
  isWooCommerce: boolean;
  metaEntries: Array<{ key: string; value: string }>;
  seoPlugin: DetectedSeoPlugin;
}) {
  const { raw, isWooCommerce, metaEntries, seoPlugin } = params;
  if (metaEntries.length === 0) return;

  if (isWooCommerce) {
    if (!Array.isArray(raw.meta_data)) {
      throw new Error(
        `WooCommerce response omitted meta_data; ${seoPlugin} SEO metadata writes cannot be verified.`
      );
    }
    for (const entry of metaEntries) {
      const matched = (raw.meta_data as Array<{ key?: unknown; value?: unknown }>).find(
        (m) => m?.key === entry.key
      );
      if (!matched || String(matched.value ?? '') !== entry.value) {
        throw new Error(
          `SEO plugin metadata "${entry.key}" (${seoPlugin}) was not persisted by WooCommerce REST API.`
        );
      }
    }
    return;
  }

  if (!raw.meta || typeof raw.meta !== 'object' || Array.isArray(raw.meta)) {
    throw new Error(
      `WordPress REST response omitted registered meta fields; ${seoPlugin} SEO metadata writes cannot be verified.`
    );
  }
  const metaObj = raw.meta as Record<string, unknown>;
  for (const entry of metaEntries) {
    if (!(entry.key in metaObj) || String(metaObj[entry.key] ?? '') !== entry.value) {
      throw new Error(
        `SEO plugin metadata "${entry.key}" (${seoPlugin}) is not registered for WordPress REST writes or failed to persist.`
      );
    }
  }
}

export async function pushChangeToWordPress(params: {
  siteUrl: string;
  secrets: WpSecrets;
  seoPlugin: DetectedSeoPlugin;
  entityType: WpEntityType;
  remoteId: number;
  allowEmptyFields?: WritableOptimizationFieldKey[];
  draft: {
    title?: string;
    description?: string;
    shortDescription?: string;
    seoTitle?: string;
    seoDescription?: string;
    focusKeyword?: string;
  };
}): Promise<{ updated: boolean; detail: string; updatedKeys: WritableOptimizationFieldKey[] }> {
  const parsedUrl = await validatePublicHttpUrl(params.siteUrl, { requireHttps: true });
  const { wpUsername, wpAppPassword, wcConsumerKey, wcConsumerSecret } = params.secrets;
  const allowEmpty = new Set<WritableOptimizationFieldKey>(params.allowEmptyFields || []);
  const canSendVal = (field: WritableOptimizationFieldKey, val: string | undefined): val is string => {
    if (val === undefined) return false;
    return val.trim().length > 0 || allowEmpty.has(field);
  };

  const requestedSeoMetaFields = (['seoTitle', 'seoDescription', 'focusKeyword'] as const).some(
    (f) => params.draft[f] !== undefined
  );
  if (
    requestedSeoMetaFields &&
    (params.entityType === 'category' ||
      (params.seoPlugin !== 'rank_math' && params.seoPlugin !== 'yoast'))
  ) {
    throw new Error(
      `Unsupported SEO plugin metadata write for ${params.entityType} (detected plugin: ${params.seoPlugin}).`
    );
  }

  const updatedKeys: WritableOptimizationFieldKey[] = [];
  const metaEntries: Array<{ key: string; value: string }> = [];
  if (params.entityType !== 'category') {
    if (params.seoPlugin === 'rank_math') {
      if (canSendVal('seoTitle', params.draft.seoTitle)) {
        metaEntries.push({ key: 'rank_math_title', value: params.draft.seoTitle });
        updatedKeys.push('seoTitle');
      }
      if (canSendVal('seoDescription', params.draft.seoDescription)) {
        metaEntries.push({ key: 'rank_math_description', value: params.draft.seoDescription });
        updatedKeys.push('seoDescription');
      }
      if (canSendVal('focusKeyword', params.draft.focusKeyword)) {
        metaEntries.push({ key: 'rank_math_focus_keyword', value: params.draft.focusKeyword });
        updatedKeys.push('focusKeyword');
      }
    } else if (params.seoPlugin === 'yoast') {
      if (canSendVal('seoTitle', params.draft.seoTitle)) {
        metaEntries.push({ key: '_yoast_wpseo_title', value: params.draft.seoTitle });
        updatedKeys.push('seoTitle');
      }
      if (canSendVal('seoDescription', params.draft.seoDescription)) {
        metaEntries.push({ key: '_yoast_wpseo_metadesc', value: params.draft.seoDescription });
        updatedKeys.push('seoDescription');
      }
      if (canSendVal('focusKeyword', params.draft.focusKeyword)) {
        metaEntries.push({ key: '_yoast_wpseo_focuskw', value: params.draft.focusKeyword });
        updatedKeys.push('focusKeyword');
      }
    }
  }

  if (params.entityType === 'product' || params.entityType === 'category') {
    if (!wcConsumerKey || !wcConsumerSecret) {
      throw new Error('WooCommerce Consumer Key and Secret are required to update products or categories.');
    }
    const wcAuth = basicAuthHeader(wcConsumerKey, wcConsumerSecret);
    if (params.entityType === 'product') {
      const payload: Record<string, unknown> = {};
      if (canSendVal('title', params.draft.title)) {
        payload.name = params.draft.title;
        updatedKeys.push('title');
      }
      if (canSendVal('description', params.draft.description)) {
        payload.description = params.draft.description;
        updatedKeys.push('description');
      }
      if (canSendVal('shortDescription', params.draft.shortDescription)) {
        payload.short_description = params.draft.shortDescription;
        updatedKeys.push('shortDescription');
      }
      if (metaEntries.length > 0) payload.meta_data = metaEntries;

      if (Object.keys(payload).length === 0) {
        throw new Error('No eligible non-empty writable fields remain to push to WooCommerce.');
      }

      const res = await wpFetchJson(
        parsedUrl,
        `/wp-json/wc/v3/products/${params.remoteId}`,
        wcAuth,
        { method: 'PUT', body: payload }
      );
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`WooCommerce product update failed (HTTP ${res.status}): ${res.rawText.slice(0, 220)}`);
      }
      const raw = verifyRemoteResponseEnvelope(res.data, params.remoteId, 'WooCommerce product');
      if (
        updatedKeys.includes('title') &&
        !allowEmpty.has('title') &&
        typeof raw.name === 'string' &&
        !raw.name.trim()
      ) {
        throw new Error('WooCommerce product response returned an empty name after update.');
      }
      verifySeoMetaPersisted({
        raw,
        isWooCommerce: true,
        metaEntries,
        seoPlugin: params.seoPlugin,
      });

      return {
        updated: true,
        updatedKeys,
        detail: `Updated WooCommerce product #${params.remoteId} (${updatedKeys.join(', ')})${
          metaEntries.length ? ` with ${params.seoPlugin} SEO meta` : ''
        }.`,
      };
    } else {
      const payload: Record<string, unknown> = {};
      if (canSendVal('title', params.draft.title)) {
        payload.name = params.draft.title;
        updatedKeys.push('title');
      }
      if (canSendVal('description', params.draft.description)) {
        payload.description = params.draft.description;
        updatedKeys.push('description');
      }
      if (Object.keys(payload).length === 0) {
        throw new Error('No eligible non-empty writable fields remain to push to WooCommerce category.');
      }
      const res = await wpFetchJson(
        parsedUrl,
        `/wp-json/wc/v3/products/categories/${params.remoteId}`,
        wcAuth,
        { method: 'PUT', body: payload }
      );
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`WooCommerce category update failed (HTTP ${res.status}): ${res.rawText.slice(0, 200)}`);
      }
      verifyRemoteResponseEnvelope(res.data, params.remoteId, 'WooCommerce category');
      return {
        updated: true,
        updatedKeys,
        detail: `Updated WooCommerce category #${params.remoteId} (${updatedKeys.join(', ')}).`,
      };
    }
  }

  // WordPress Post or Page
  if (!wpUsername || !wpAppPassword) {
    throw new Error('WordPress Application Password credentials are required to update posts or pages.');
  }
  const wpAuth = basicAuthHeader(wpUsername, wpAppPassword);
  const wpRoute = params.entityType === 'post' ? 'posts' : 'pages';
  const payload: Record<string, unknown> = {};
  if (canSendVal('title', params.draft.title)) {
    payload.title = params.draft.title;
    updatedKeys.push('title');
  }
  if (canSendVal('description', params.draft.description)) {
    payload.content = params.draft.description;
    updatedKeys.push('description');
  }
  if (canSendVal('shortDescription', params.draft.shortDescription)) {
    payload.excerpt = params.draft.shortDescription;
    updatedKeys.push('shortDescription');
  }
  if (metaEntries.length > 0) {
    payload.meta = Object.fromEntries(metaEntries.map((m) => [m.key, m.value]));
  }

  if (Object.keys(payload).length === 0) {
    throw new Error(`No eligible non-empty writable fields remain to push to WordPress ${params.entityType}.`);
  }

  const res = await wpFetchJson(
    parsedUrl,
    `/wp-json/wp/v2/${wpRoute}/${params.remoteId}`,
    wpAuth,
    { method: 'POST', body: payload }
  );
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`WordPress ${params.entityType} update failed (HTTP ${res.status}): ${res.rawText.slice(0, 220)}`);
  }

  const raw = verifyRemoteResponseEnvelope(
    res.data,
    params.remoteId,
    `WordPress ${params.entityType}`
  );
  verifySeoMetaPersisted({
    raw,
    isWooCommerce: false,
    metaEntries,
    seoPlugin: params.seoPlugin,
  });

  return {
    updated: true,
    updatedKeys,
    detail: `Updated WordPress ${params.entityType} #${params.remoteId} (${updatedKeys.join(', ')})${
      metaEntries.length ? ` with ${params.seoPlugin} SEO meta` : ''
    }.`,
  };
}
