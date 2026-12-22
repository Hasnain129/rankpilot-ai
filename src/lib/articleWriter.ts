import type {
  ArticleBrief,
  ArticleConfiguration,
  ArticleFaqItem,
  ArticleGenerationProgress,
  ArticleOutline,
  ArticleSearchIntent,
  ArticleSeoAnalysis,
  ArticleSeoCheck,
  ArticleSeoMetadata,
  ArticleTone,
  ArticleType,
  SeoArticle,
} from '../types';

export const ARTICLE_TYPE_OPTIONS: Array<{ value: ArticleType; label: string; description: string }> = [
  { value: 'blog_post', label: 'Blog post', description: 'Engaging editorial article tailored to organic search readers.' },
  { value: 'how_to_guide', label: 'How-to guide', description: 'Step-by-step instructional walkthrough with clear prerequisites.' },
  { value: 'informational_article', label: 'Informational article', description: 'Deep educational explainer answering core topic questions.' },
  { value: 'listicle', label: 'Listicle', description: 'Structured numbered or curated list with scannable takeaways.' },
  { value: 'product_comparison', label: 'Product comparison', description: 'Side-by-side criteria comparison and use-case fit.' },
  { value: 'product_review', label: 'Product review', description: 'Balanced evaluation of features, trade-offs, and suitability.' },
  { value: 'buying_guide', label: 'Buying guide', description: 'Decision framework helping buyers evaluate specs and options.' },
  { value: 'pillar_content', label: 'Pillar content', description: 'Comprehensive hub guide covering subtopics and internal paths.' },
];

export const ARTICLE_SEARCH_INTENT_OPTIONS: Array<{ value: ArticleSearchIntent; label: string }> = [
  { value: 'informational', label: 'Informational' },
  { value: 'commercial', label: 'Commercial Investigation' },
  { value: 'transactional', label: 'Transactional' },
  { value: 'navigational', label: 'Navigational' },
];

export const ARTICLE_TONE_OPTIONS: Array<{ value: ArticleTone; label: string }> = [
  { value: 'professional', label: 'Professional' },
  { value: 'conversational', label: 'Conversational' },
  { value: 'authoritative', label: 'Authoritative' },
  { value: 'educational', label: 'Educational' },
  { value: 'persuasive', label: 'Persuasive' },
  { value: 'friendly', label: 'Friendly' },
];

export const ARTICLE_COUNTRY_OPTIONS = [
  { code: 'US', label: 'United States (US)' },
  { code: 'GB', label: 'United Kingdom (GB)' },
  { code: 'PK', label: 'Pakistan (PK)' },
  { code: 'CA', label: 'Canada (CA)' },
  { code: 'AU', label: 'Australia (AU)' },
  { code: 'AE', label: 'United Arab Emirates (AE)' },
  { code: 'DE', label: 'Germany (DE)' },
  { code: 'IN', label: 'India (IN)' },
  { code: 'ALL', label: 'Global / Worldwide' },
] as const;

export const ARTICLE_LANGUAGE_OPTIONS = [
  { code: 'en', label: 'English' },
  { code: 'ur', label: 'Urdu' },
  { code: 'ar', label: 'Arabic' },
  { code: 'de', label: 'German' },
  { code: 'fr', label: 'French' },
  { code: 'es', label: 'Spanish' },
  { code: 'pt', label: 'Portuguese' },
  { code: 'nl', label: 'Dutch' },
  { code: 'it', label: 'Italian' },
] as const;

const VALID_ARTICLE_TYPES = new Set<string>(ARTICLE_TYPE_OPTIONS.map((o) => o.value));
const VALID_SEARCH_INTENTS = new Set<string>(ARTICLE_SEARCH_INTENT_OPTIONS.map((o) => o.value));
const VALID_TONES = new Set<string>(ARTICLE_TONE_OPTIONS.map((o) => o.value));

export function getLanguageLabel(code: string): string {
  const norm = String(code || '').trim().toLowerCase();
  const found = ARTICLE_LANGUAGE_OPTIONS.find((l) => l.code === norm);
  return found ? found.label : norm || 'English';
}

export function getArticleTypeLabel(type: ArticleType): string {
  return ARTICLE_TYPE_OPTIONS.find((o) => o.value === type)?.label || 'Blog post';
}

export function slugifyText(input: string): string {
  const ascii = String(input || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return ascii.slice(0, 90) || 'seo-article';
}

export interface ConfigValidationResult {
  valid: boolean;
  errors: string[];
  normalized: ArticleConfiguration;
}

export function validateAndNormalizeArticleConfig(
  raw: Partial<ArticleConfiguration> | null | undefined
): ConfigValidationResult {
  const errors: string[] = [];
  const input = raw || {};

  const primaryKeyword = String(input.primaryKeyword || '').trim().slice(0, 200);
  if (primaryKeyword.length < 2) {
    errors.push('Primary keyword must be at least 2 characters.');
  }

  const rawWebsiteId =
    typeof input.websiteId === 'string' && input.websiteId.trim() && input.websiteId.trim() !== 'all'
      ? input.websiteId.trim()
      : null;
  if (rawWebsiteId !== null && !/^[a-zA-Z0-9_-]{1,128}$/.test(rawWebsiteId)) {
    errors.push('Selected website ID is invalid.');
  }

  const secondaryRaw = Array.isArray(input.secondaryKeywords) ? input.secondaryKeywords : [];
  const secondarySeen = new Set<string>();
  const secondaryKeywords: string[] = [];
  for (const item of secondaryRaw) {
    const kw = String(item || '').trim().slice(0, 160);
    if (!kw) continue;
    const lower = kw.toLowerCase();
    if (lower === primaryKeyword.toLowerCase() || secondarySeen.has(lower)) continue;
    secondarySeen.add(lower);
    secondaryKeywords.push(kw);
    if (secondaryKeywords.length >= 15) break;
  }

  const topic = String(input.topic || primaryKeyword).trim().slice(0, 300);
  if (topic.length < 2) {
    errors.push('Article topic or angle is required.');
  }

  const targetAudience = String(input.targetAudience || 'General readers searching for practical guidance')
    .trim()
    .slice(0, 240);

  const country = String(input.country || 'US').trim().toUpperCase().slice(0, 16) || 'US';

  const rawLanguage = String(input.language ?? 'en').trim().toLowerCase();
  if (!/^[a-z]{2,12}(?:-[a-z0-9]{2,8})?$/i.test(rawLanguage)) {
    errors.push('Content language code is invalid.');
  }
  const language = /^[a-z]{2,12}(?:-[a-z0-9]{2,8})?$/i.test(rawLanguage) ? rawLanguage : 'en';

  const rawIntent = String(input.searchIntent || 'informational').trim().toLowerCase();
  if (input.searchIntent !== undefined && !VALID_SEARCH_INTENTS.has(rawIntent)) {
    errors.push('Search intent must be informational, commercial, transactional, or navigational.');
  }
  const searchIntent: ArticleSearchIntent = VALID_SEARCH_INTENTS.has(rawIntent)
    ? (rawIntent as ArticleSearchIntent)
    : 'informational';

  const rawTone = String(input.tone || 'professional').trim().toLowerCase();
  if (input.tone !== undefined && !VALID_TONES.has(rawTone)) {
    errors.push('Writing tone is invalid.');
  }
  const tone: ArticleTone = VALID_TONES.has(rawTone) ? (rawTone as ArticleTone) : 'professional';

  const rawType = String(input.articleType || 'blog_post').trim().toLowerCase();
  if (input.articleType !== undefined && !VALID_ARTICLE_TYPES.has(rawType)) {
    errors.push('Article type is invalid.');
  }
  const articleType: ArticleType = VALID_ARTICLE_TYPES.has(rawType)
    ? (rawType as ArticleType)
    : 'blog_post';

  const parsedWordCount = Number(input.targetWordCount ?? 1500);
  if (!Number.isFinite(parsedWordCount) || parsedWordCount < 300 || parsedWordCount > 10000) {
    errors.push('Target word count must be between 300 and 10,000 words.');
  }
  const targetWordCount = Number.isFinite(parsedWordCount)
    ? Math.max(300, Math.min(10000, Math.round(parsedWordCount)))
    : 1500;

  const brandVoice = String(input.brandVoice || '').trim().slice(0, 400);
  const additionalInstructions = String(input.additionalInstructions || '').trim().slice(0, 1200);

  return {
    valid: errors.length === 0,
    errors,
    normalized: {
      websiteId: rawWebsiteId,
      primaryKeyword,
      secondaryKeywords,
      topic: topic || primaryKeyword,
      targetAudience,
      country,
      language,
      searchIntent,
      tone,
      articleType,
      targetWordCount,
      brandVoice,
      additionalInstructions,
    },
  };
}

// ---------------------------------------------------------------------------
// Strict Allowlist HTML Sanitizer (XSS / Script Injection Defense)
// ---------------------------------------------------------------------------

const STRIP_WITH_CONTENT_RE =
  /<\s*(script|style|iframe|object|embed|svg|math|noscript|template|form|input|textarea|button|select|option|meta|link|base|applet)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi;
const STRIP_SELF_OR_UNCLOSED_RE =
  /<\s*\/?\s*(script|style|iframe|object|embed|svg|math|noscript|template|form|input|textarea|button|select|option|meta|link|base|applet)\b[^>]*\/?>/gi;

const ALLOWED_HTML_TAGS = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'p',
  'br',
  'hr',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'code',
  'pre',
  'blockquote',
  'ul',
  'ol',
  'li',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'a',
  'img',
]);

const VOID_TAGS = new Set(['br', 'hr', 'img']);

export function escapeHtml(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function decodeEntitiesForUriCheck(raw: string): string {
  return String(raw || '')
    .replace(/&#(\d+);?/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&colon;/gi, ':')
    .replace(/&tab;/gi, '')
    .replace(/&newline;/gi, '');
}

export function sanitizeUrl(rawUrl: string, allowRelativeAndHash = true): string | null {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;
  const decoded = decodeEntitiesForUriCheck(trimmed)
    .replace(/[\u0000-\u0020\u007f]+/g, '')
    .trim();
  if (!decoded) return null;

  const lower = decoded.toLowerCase();
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('data:') ||
    lower.startsWith('file:') ||
    lower.startsWith('blob:')
  ) {
    return null;
  }

  if (/^https?:\/\//i.test(decoded)) {
    try {
      const parsed = new URL(decoded);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.toString();
      }
      return null;
    } catch {
      return null;
    }
  }

  if (allowRelativeAndHash && (decoded.startsWith('/') || decoded.startsWith('#'))) {
    // Reject protocol-relative //evil.com
    if (decoded.startsWith('//')) return null;
    return decoded;
  }

  return null;
}

function parseTagAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z0-9:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(rawAttrs)) !== null) {
    const name = match[1].toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? '';
    attrs[name] = val;
  }
  return attrs;
}

export function sanitizeArticleHtml(rawHtml: string): string {
  let clean = String(rawHtml || '');
  // Loop strip dangerous containers twice in case of nested `<scr<script>ipt>` tricks
  for (let pass = 0; pass < 3; pass++) {
    const prev = clean;
    clean = clean.replace(/<!--[\s\S]*?-->/g, '');
    clean = clean.replace(STRIP_WITH_CONTENT_RE, '');
    clean = clean.replace(STRIP_SELF_OR_UNCLOSED_RE, '');
    if (clean === prev) break;
  }

  return clean.replace(/<\/?([a-zA-Z][a-zA-Z0-9:-]*)(\s[^>]*)?\/?>/g, (full, rawTag, rawAttrs = '') => {
    const tag = String(rawTag).toLowerCase();
    const isClosing = full.startsWith('</');

    if (!ALLOWED_HTML_TAGS.has(tag)) {
      return '';
    }
    if (isClosing) {
      return VOID_TAGS.has(tag) ? '' : `</${tag}>`;
    }

    if (tag === 'a') {
      const attrs = parseTagAttributes(rawAttrs);
      const safeHref = sanitizeUrl(attrs.href || '', true);
      if (!safeHref) {
        return '<a>';
      }
      const isExternal = /^https?:\/\//i.test(safeHref);
      const titleAttr = attrs.title ? ` title="${escapeHtml(attrs.title.slice(0, 180))}"` : '';
      return isExternal
        ? `<a href="${escapeHtml(safeHref)}" rel="noopener noreferrer" target="_blank"${titleAttr}>`
        : `<a href="${escapeHtml(safeHref)}"${titleAttr}>`;
    }

    if (tag === 'img') {
      const attrs = parseTagAttributes(rawAttrs);
      const safeSrc = sanitizeUrl(attrs.src || '', true);
      if (!safeSrc) {
        return '';
      }
      const safeAlt = escapeHtml((attrs.alt || '').slice(0, 240));
      return `<img src="${escapeHtml(safeSrc)}" alt="${safeAlt}" />`;
    }

    if (VOID_TAGS.has(tag)) {
      return `<${tag} />`;
    }

    return `<${tag}>`;
  });
}

// ---------------------------------------------------------------------------
// Markdown <-> Sanitized HTML Renderer
// ---------------------------------------------------------------------------

function formatInlineMarkdown(raw: string): string {
  // First strip any dangerous HTML inside inline fragments while preserving safe inline HTML
  let work = sanitizeArticleHtml(raw);

  // Extract inline code spans first so markers inside backticks aren't re-parsed
  const codeSpans: string[] = [];
  work = work.replace(/`([^`\n]+)`/g, (_m, code) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // Images: ![alt](url)
  work = work.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, alt, url) => {
    const safeSrc = sanitizeUrl(url, true);
    if (!safeSrc) return escapeHtml(alt);
    return `<img src="${escapeHtml(safeSrc)}" alt="${escapeHtml(alt.slice(0, 240))}" />`;
  });

  // Links: [anchor](url)
  work = work.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, url) => {
    const safeHref = sanitizeUrl(url, true);
    if (!safeHref) return label;
    const isExternal = /^https?:\/\//i.test(safeHref);
    return isExternal
      ? `<a href="${escapeHtml(safeHref)}" rel="noopener noreferrer" target="_blank">${label}</a>`
      : `<a href="${escapeHtml(safeHref)}">${label}</a>`;
  });

  // Bold + Italic
  work = work.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
  work = work.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  work = work.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');

  // Restore code spans
  work = work.replace(/\u0000CODE(\d+)\u0000/g, (_m, idxStr) => codeSpans[Number(idxStr)] || '');

  return sanitizeArticleHtml(work);
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  return /^\|?(\s*:?-+:?\s*\|)+\s*(:?-+:?)?\s*\|?$/.test(trimmed);
}

function splitTableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

export function markdownToSafeHtml(markdownOrHtml: string): string {
  const input = String(markdownOrHtml || '').replace(/\r\n?/g, '\n').trim();
  if (!input) return '';

  // Remove dangerous HTML tags upfront before parsing Markdown structure
  const sanitizedRaw = sanitizeArticleHtml(input);
  const lines = sanitizedRaw.split('\n');
  const blocks: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code blocks
    if (trimmed.startsWith('```')) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
      continue;
    }

    // Horizontal rule
    if (/^(?:---|\*\*\*|___)$/.test(trimmed)) {
      blocks.push('<hr />');
      i++;
      continue;
    }

    // Headings (#, ##, ###, ####)
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2].replace(/\s+#+\s*$/, '').trim();
      blocks.push(`<h${level}>${formatInlineMarkdown(text)}</h${level}>`);
      i++;
      continue;
    }

    // Already-formed block HTML line
    if (/^<(h[1-4]|p|ul|ol|table|blockquote|pre|hr)\b/i.test(trimmed)) {
      const htmlChunk: string[] = [trimmed];
      if (!/^<(h[1-4]|p|hr)\b/i.test(trimmed) || !trimmed.includes('</')) {
        i++;
        while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|[-*]\s|\d+\.\s|\|)/.test(lines[i].trim())) {
          htmlChunk.push(lines[i]);
          if (/<\/(ul|ol|table|blockquote|pre)>/i.test(lines[i])) {
            i++;
            break;
          }
          i++;
        }
      } else {
        i++;
      }
      blocks.push(sanitizeArticleHtml(htmlChunk.join('\n')));
      continue;
    }

    // Markdown table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      const headers = splitTableCells(lines[i]);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes('|')) {
        rows.push(splitTableCells(lines[i]));
        i++;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${formatInlineMarkdown(h)}</th>`).join('')}</tr></thead>`;
      const tbody =
        rows.length > 0
          ? `<tbody>${rows
              .map(
                (r) =>
                  `<tr>${headers
                    .map((_, idx) => `<td>${formatInlineMarkdown(r[idx] || '')}</td>`)
                    .join('')}</tr>`
              )
              .join('')}</tbody>`
          : '';
      blocks.push(`<table>${thead}${tbody}</table>`);
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      blocks.push(`<blockquote><p>${formatInlineMarkdown(quoteLines.join(' '))}</p></blockquote>`);
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(`<li>${formatInlineMarkdown(lines[i].trim().replace(/^[-*+]\s+/, ''))}</li>`);
        i++;
      }
      blocks.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(`<li>${formatInlineMarkdown(lines[i].trim().replace(/^\d+\.\s+/, ''))}</li>`);
        i++;
      }
      blocks.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,4}\s|[-*+]\s|\d+\.\s|>\s?|```|---|\*\*\*|___|<h[1-4]|<p|<ul|<ol|<table|<blockquote)/i.test(
        lines[i].trim()
      )
    ) {
      if (lines[i].trim().includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
        break;
      }
      paraLines.push(lines[i].trim());
      i++;
    }
    if (paraLines.length > 0) {
      blocks.push(`<p>${formatInlineMarkdown(paraLines.join(' '))}</p>`);
    } else {
      i++;
    }
  }

  return sanitizeArticleHtml(blocks.join('\n'));
}

// ---------------------------------------------------------------------------
// Content Metrics & Deterministic SEO Content Analyzer (0–100)
// ---------------------------------------------------------------------------

export interface ExtractedContentMetrics {
  plainText: string;
  wordCount: number;
  readingTimeMinutes: number;
  headings: Array<{ level: number; text: string }>;
  paragraphs: string[];
  links: Array<{ href: string; anchor: string; isInternal: boolean }>;
  images: Array<{ src: string; alt: string }>;
}

function getHostname(rawUrl?: string | null): string {
  if (!rawUrl) return '';
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return '';
  }
}

export function extractContentMetrics(
  rawContent: string,
  websiteUrl?: string | null
): ExtractedContentMetrics {
  const safeHtml = markdownToSafeHtml(rawContent);
  const targetHost = getHostname(websiteUrl);

  const headings: Array<{ level: number; text: string }> = [];
  const headingRe = /<h([1-4])>([\s\S]*?)<\/h\1>/gi;
  let hMatch: RegExpExecArray | null;
  while ((hMatch = headingRe.exec(safeHtml)) !== null) {
    const text = hMatch[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (text) headings.push({ level: Number(hMatch[1]), text });
  }

  const paragraphs: string[] = [];
  const paraRe = /<p>([\s\S]*?)<\/p>/gi;
  let pMatch: RegExpExecArray | null;
  while ((pMatch = paraRe.exec(safeHtml)) !== null) {
    const text = pMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (text) paragraphs.push(text);
  }

  const links: Array<{ href: string; anchor: string; isInternal: boolean }> = [];
  const linkRe = /<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
  let lMatch: RegExpExecArray | null;
  while ((lMatch = linkRe.exec(safeHtml)) !== null) {
    const href = lMatch[1];
    const anchor = lMatch[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    let isInternal = href.startsWith('/') || href.startsWith('#');
    if (!isInternal && targetHost) {
      const linkHost = getHostname(href);
      isInternal = Boolean(linkHost && (linkHost === targetHost || linkHost.endsWith(`.${targetHost}`)));
    }
    links.push({ href, anchor, isInternal });
  }

  const images: Array<{ src: string; alt: string }> = [];
  const imgRe = /<img\b[^>]*src="([^"]*)"[^>]*alt="([^"]*)"[^>]*\/?>/gi;
  let iMatch: RegExpExecArray | null;
  while ((iMatch = imgRe.exec(safeHtml)) !== null) {
    images.push({ src: iMatch[1], alt: iMatch[2] });
  }

  const plainText = safeHtml
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();

  const words = plainText ? plainText.split(/\s+/).filter(Boolean) : [];
  const wordCount = words.length;
  const readingTimeMinutes = wordCount > 0 ? Math.max(1, Math.round(wordCount / 225)) : 0;

  return {
    plainText,
    wordCount,
    readingTimeMinutes,
    headings,
    paragraphs,
    links,
    images,
  };
}

function countKeywordMatches(haystack: string, keyword: string): number {
  const kw = keyword.trim().toLowerCase();
  if (!kw || !haystack) return 0;
  const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|[^\\p{L}\\p{N}_])${escaped}(?=$|[^\\p{L}\\p{N}_])`, 'giu');
  const matches = haystack.match(re);
  if (matches) return matches.length;
  // Fallback substring match for non-Latin scripts where boundaries differ
  const lower = haystack.toLowerCase();
  let count = 0;
  let pos = 0;
  while ((pos = lower.indexOf(kw, pos)) !== -1) {
    count++;
    pos += kw.length;
  }
  return count;
}

export function analyzeArticleSeo(params: {
  title: string;
  content: string;
  configuration: Pick<ArticleConfiguration, 'primaryKeyword' | 'secondaryKeywords' | 'targetWordCount'>;
  seoMetadata: Partial<ArticleSeoMetadata>;
  outline?: ArticleOutline | null;
  websiteUrl?: string | null;
}): ArticleSeoAnalysis {
  const { title, content, configuration, seoMetadata, outline, websiteUrl } = params;
  const kw = String(configuration.primaryKeyword || seoMetadata.focusKeyword || '').trim();
  const secondary = Array.isArray(configuration.secondaryKeywords) ? configuration.secondaryKeywords : [];
  const targetWords = Math.max(300, Number(configuration.targetWordCount) || 1500);
  const metrics = extractContentMetrics(content, websiteUrl);
  const checks: ArticleSeoCheck[] = [];

  const titleLower = String(title || '').trim().toLowerCase();
  const kwLower = kw.toLowerCase();

  // 1. Primary keyword in Article H1 / Title (12 pts)
  const kwInTitle = Boolean(kwLower && titleLower.includes(kwLower));
  checks.push({
    id: 'kw_in_title',
    label: 'Primary keyword in article title (H1)',
    passed: kwInTitle,
    score: kwInTitle ? 12 : titleLower ? 3 : 0,
    maxScore: 12,
    detail: kwInTitle
      ? `Title includes "${kw}".`
      : kw
      ? `Title does not include exact primary keyword "${kw}".`
      : 'No primary keyword set.',
    recommendation: kwInTitle ? undefined : `Include "${kw}" naturally in the article H1 title.`,
  });

  // 2. Primary keyword in Introduction / first 150 words (10 pts)
  const first150Words = metrics.plainText.split(/\s+/).slice(0, 150).join(' ');
  const kwInIntro = Boolean(kwLower && countKeywordMatches(first150Words, kw) > 0);
  checks.push({
    id: 'kw_in_intro',
    label: 'Primary keyword in opening introduction',
    passed: kwInIntro,
    score: kwInIntro ? 10 : 0,
    maxScore: 10,
    detail: kwInIntro
      ? 'Primary keyword appears within the first 150 words.'
      : 'Primary keyword was not found in the first 150 words.',
    recommendation: kwInIntro ? undefined : `Mention "${kw}" naturally in the opening paragraph.`,
  });

  // 3. Keyword Usage & Natural Density (12 pts)
  const kwOccurrences = kw ? countKeywordMatches(metrics.plainText, kw) : 0;
  const kwWordLen = Math.max(1, kw.split(/\s+/).filter(Boolean).length);
  const densityPct =
    metrics.wordCount > 0 ? Number((((kwOccurrences * kwWordLen) / metrics.wordCount) * 100).toFixed(2)) : 0;

  let usageScore = 0;
  let usagePassed = false;
  let usageDetail = '';
  let usageRec: string | undefined;

  if (metrics.wordCount === 0) {
    usageDetail = 'Article body is empty.';
    usageRec = 'Generate or write article sections to measure keyword coverage.';
  } else if (kwOccurrences === 0) {
    usageScore = 0;
    usageDetail = `Primary keyword "${kw}" appears 0 times in the body.`;
    usageRec = `Use "${kw}" naturally in key headings and body sections.`;
  } else if (densityPct > 3.2) {
    usageScore = 4;
    usageDetail = `Keyword density is ${densityPct}% (${kwOccurrences} uses) — risks over-optimization.`;
    usageRec = `Reduce repetitive uses of "${kw}" and substitute natural synonyms or secondary phrases.`;
  } else if (kwOccurrences >= 2 && densityPct >= 0.25 && densityPct <= 2.8) {
    usageScore = 12;
    usagePassed = true;
    usageDetail = `Balanced usage: ${kwOccurrences} occurrences (${densityPct}% density).`;
  } else {
    usageScore = 7;
    usageDetail = `${kwOccurrences} occurrences (${densityPct}% density); could be reinforced slightly.`;
    usageRec = `Add 1–2 natural mentions of "${kw}" or related subtopics across main sections.`;
  }

  checks.push({
    id: 'keyword_density',
    label: 'Keyword usage & anti-stuffing check',
    passed: usagePassed,
    score: usageScore,
    maxScore: 12,
    detail: usageDetail,
    recommendation: usageRec,
  });

  // 4. Heading hierarchy & subheadings (12 pts)
  const h2s = metrics.headings.filter((h) => h.level === 2);
  const h3s = metrics.headings.filter((h) => h.level === 3);
  const headingKws = [kw, ...secondary].filter(Boolean);
  const hasKwInH2 = h2s.some((h) => headingKws.some((k) => h.text.toLowerCase().includes(k.toLowerCase())));
  const missingOutlineSections =
    outline?.sections?.filter(
      (s) => !metrics.headings.some((h) => h.text.toLowerCase().includes(s.heading.toLowerCase().slice(0, 24)))
    ) || [];

  let headingScore = 0;
  if (h2s.length >= 3) headingScore += 6;
  else if (h2s.length >= 1) headingScore += 3;
  if (hasKwInH2) headingScore += 3;
  if (h3s.length >= 1 || missingOutlineSections.length === 0) headingScore += 3;
  const headingPassed = h2s.length >= 2 && hasKwInH2 && missingOutlineSections.length === 0;

  checks.push({
    id: 'heading_hierarchy',
    label: 'Heading hierarchy (H2/H3) & section coverage',
    passed: headingPassed,
    score: Math.min(12, headingScore),
    maxScore: 12,
    detail: `${h2s.length} H2 headings, ${h3s.length} H3 subheadings${
      missingOutlineSections.length > 0 ? `, ${missingOutlineSections.length} planned section(s) missing` : ''
    }.`,
    recommendation: headingPassed
      ? undefined
      : missingOutlineSections.length > 0
      ? `Cover missing planned section(s): ${missingOutlineSections.map((s) => s.heading).slice(0, 2).join(', ')}.`
      : 'Use at least 2–3 clear H2 sections (with primary or secondary keywords) and supporting H3 subheadings.',
  });

  // 5. SEO Title optimization (10 pts)
  const seoTitle = String(seoMetadata.seoTitle || '').trim();
  const seoTitleHasKw = Boolean(kwLower && seoTitle.toLowerCase().includes(kwLower));
  const seoTitleLenOk = seoTitle.length >= 35 && seoTitle.length <= 65;
  let seoTitleScore = 0;
  if (seoTitle) seoTitleScore += 3;
  if (seoTitleLenOk) seoTitleScore += 4;
  if (seoTitleHasKw) seoTitleScore += 3;

  checks.push({
    id: 'seo_title',
    label: 'SEO Title length & keyword placement',
    passed: Boolean(seoTitle && seoTitleLenOk && seoTitleHasKw),
    score: seoTitleScore,
    maxScore: 10,
    detail: seoTitle
      ? `${seoTitle.length} chars (${seoTitleHasKw ? 'includes' : 'missing'} primary keyword).`
      : 'SEO Title is empty.',
    recommendation:
      seoTitle && seoTitleLenOk && seoTitleHasKw
        ? undefined
        : 'Aim for a clear 45–60 character SEO title containing the primary keyword.',
  });

  // 6. Meta Description quality (10 pts)
  const metaDesc = String(seoMetadata.metaDescription || '').trim();
  const metaHasKw = Boolean(kwLower && metaDesc.toLowerCase().includes(kwLower));
  const metaLenOk = metaDesc.length >= 110 && metaDesc.length <= 165;
  let metaScore = 0;
  if (metaDesc) metaScore += 3;
  if (metaLenOk) metaScore += 4;
  if (metaHasKw) metaScore += 3;

  checks.push({
    id: 'meta_description',
    label: 'Meta description quality & length',
    passed: Boolean(metaDesc && metaLenOk && metaHasKw),
    score: metaScore,
    maxScore: 10,
    detail: metaDesc
      ? `${metaDesc.length} chars (${metaHasKw ? 'includes' : 'missing'} primary keyword).`
      : 'Meta description is empty.',
    recommendation:
      metaDesc && metaLenOk && metaHasKw
        ? undefined
        : 'Write a 125–155 character meta description mentioning the primary keyword and clear reader benefit.',
  });

  // 7. URL Slug quality (6 pts)
  const slug = String(seoMetadata.slug || '').trim().toLowerCase();
  const slugValidFormat = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) && slug.length <= 75;
  const kwTokens = kwLower.split(/\s+/).filter((t) => t.length >= 3);
  const slugHasStem = kwTokens.length === 0 || kwTokens.some((t) => slug.includes(t));
  const slugPassed = Boolean(slug && slugValidFormat && slugHasStem);
  checks.push({
    id: 'url_slug',
    label: 'Clean SEO URL slug',
    passed: slugPassed,
    score: slugPassed ? 6 : slug ? 3 : 0,
    maxScore: 6,
    detail: slug ? `/${slug} (${slug.length} chars)` : 'No URL slug set.',
    recommendation: slugPassed
      ? undefined
      : 'Use a short lowercase hyphenated slug under 75 characters featuring the main keyword.',
  });

  // 8. Word Count vs Target (12 pts)
  const ratio = targetWords > 0 ? metrics.wordCount / targetWords : 0;
  let wcScore = 0;
  let wcPassed = false;
  if (ratio >= 0.8 && ratio <= 1.3) {
    wcScore = 12;
    wcPassed = true;
  } else if (ratio >= 0.55) {
    wcScore = 7;
  } else if (metrics.wordCount >= 150) {
    wcScore = 3;
  }
  checks.push({
    id: 'word_count_target',
    label: 'Content depth vs target length',
    passed: wcPassed,
    score: wcScore,
    maxScore: 12,
    detail: `${metrics.wordCount.toLocaleString()} words written vs ${targetWords.toLocaleString()} target (${Math.round(
      ratio * 100
    )}%).`,
    recommendation: wcPassed
      ? undefined
      : metrics.wordCount < targetWords * 0.8
      ? `Expand thinner sections by ~${Math.max(100, targetWords - metrics.wordCount)} words to meet target depth.`
      : 'Consider tightening overly wordy sections for clarity.',
  });

  // 9. Readability & Scannable Structure (8 pts)
  const avgParaWords =
    metrics.paragraphs.length > 0
      ? metrics.paragraphs.reduce((sum, p) => sum + p.split(/\s+/).filter(Boolean).length, 0) /
        metrics.paragraphs.length
      : 0;
  const hasListOrTable = /<(ul|ol|table)\b/i.test(markdownToSafeHtml(content));
  const readableParas = metrics.paragraphs.length >= 3 && avgParaWords > 0 && avgParaWords <= 95;
  let readScore = 0;
  if (readableParas) readScore += 5;
  else if (metrics.paragraphs.length >= 2) readScore += 2;
  if (hasListOrTable) readScore += 3;

  checks.push({
    id: 'readability',
    label: 'Readability & scannable formatting',
    passed: readableParas && hasListOrTable,
    score: readScore,
    maxScore: 8,
    detail: `Avg paragraph ~${Math.round(avgParaWords)} words; ${
      hasListOrTable ? 'includes lists or tables' : 'no bullet lists or comparison tables yet'
    }.`,
    recommendation:
      readableParas && hasListOrTable
        ? undefined
        : 'Keep paragraphs concise (under ~90 words) and include bullet lists or comparison tables for scannability.',
  });

  // 10. Internal Links & Media Alt Coverage (8 pts)
  const internalCount = metrics.links.filter((l) => l.isInternal).length;
  const totalLinkCount = metrics.links.length;
  const missingAlts = metrics.images.filter((img) => !img.alt.trim()).length;
  let linkMediaScore = 0;
  if (internalCount >= 2) linkMediaScore += 5;
  else if (internalCount === 1 || totalLinkCount >= 1) linkMediaScore += 3;
  if (metrics.images.length === 0 || missingAlts === 0) linkMediaScore += 3;
  const linkPassed = (internalCount >= 1 || totalLinkCount >= 1) && missingAlts === 0;

  checks.push({
    id: 'links_media',
    label: 'Internal linking & image alt coverage',
    passed: linkPassed,
    score: linkMediaScore,
    maxScore: 8,
    detail: `${internalCount} internal link(s), ${totalLinkCount - internalCount} external link(s), ${
      metrics.images.length > 0
        ? `${metrics.images.length} image(s) (${missingAlts} missing alt)`
        : '0 embedded images (consider adding relevant visuals with descriptive alt text)'
    }.`,
    recommendation:
      internalCount === 0
        ? 'Add relevant internal links from your website catalog where contextually helpful.'
        : missingAlts > 0
        ? `Add descriptive alt text to ${missingAlts} image(s).`
        : undefined,
  });

  const overallScore = Math.max(
    0,
    Math.min(100, Math.round(checks.reduce((sum, c) => sum + c.score, 0)))
  );

  const recommendations = checks
    .map((c) => c.recommendation)
    .filter((r): r is string => Boolean(r));

  if (metrics.images.length === 0 && metrics.wordCount >= 300) {
    recommendations.push(
      'Image opportunity: add helpful diagrams or product photos with descriptive alt attributes before publishing.'
    );
  }

  return {
    overallScore,
    wordCount: metrics.wordCount,
    readingTimeMinutes: metrics.readingTimeMinutes,
    keywordOccurrences: kwOccurrences,
    keywordDensityPct: densityPct,
    checks,
    recommendations,
    methodologyNote:
      'Deterministic on-page checklist (0–100) evaluating structure, metadata, readability, and keyword hygiene. It is a quality guide and does not guarantee Google rankings or traffic.',
  };
}

// ---------------------------------------------------------------------------
// Stitching & Exporting Helpers
// ---------------------------------------------------------------------------

export function assembleArticleMarkdown(params: {
  outline: ArticleOutline;
  sectionContents: Record<string, string>;
  faqs?: ArticleFaqItem[];
}): string {
  const { outline, sectionContents, faqs = [] } = params;
  const parts: string[] = [];

  const intro = String(sectionContents.intro || '').trim();
  if (intro) {
    parts.push(intro);
  }

  for (const section of outline.sections) {
    const body = String(sectionContents[section.id] || '').trim();
    if (!body) continue;
    const headingPrefix = section.level === 'h3' ? '###' : '##';
    const startsWithSameHeading = new RegExp(
      `^#{1,4}\\s+${section.heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
      'i'
    ).test(body);
    if (startsWithSameHeading) {
      parts.push(body);
    } else {
      parts.push(`${headingPrefix} ${section.heading}\n\n${body}`);
    }
  }

  const conclusion = String(sectionContents.conclusion || '').trim();
  if (conclusion) {
    const hasHeading = /^#{1,4}\s+/m.test(conclusion);
    parts.push(hasHeading ? conclusion : `## Conclusion\n\n${conclusion}`);
  }

  const faqBody = String(sectionContents.faq || '').trim();
  if (faqBody) {
    const hasHeading = /^#{1,4}\s+/m.test(faqBody);
    parts.push(hasHeading ? faqBody : `## Frequently Asked Questions\n\n${faqBody}`);
  } else if (faqs.length > 0) {
    const faqMd = faqs
      .map((f) => `### ${f.question.trim()}\n\n${f.answer.trim()}`)
      .join('\n\n');
    parts.push(`## Frequently Asked Questions\n\n${faqMd}`);
  }

  return parts.join('\n\n').trim();
}

export function exportArticleMarkdown(article: Pick<SeoArticle, 'title' | 'content' | 'seoMetadata'>): string {
  const cleanTitle = String(article.title || article.seoMetadata?.seoTitle || 'Untitled Article').trim();
  const body = String(article.content || '').trim();
  const hasH1 = /^#\s+/m.test(body);
  return hasH1 ? body : `# ${cleanTitle}\n\n${body}`.trim();
}

export function exportArticlePlainText(article: Pick<SeoArticle, 'title' | 'content' | 'seoMetadata'>): string {
  const html = markdownToSafeHtml(exportArticleMarkdown(article));
  return html
    .replace(/<\/(h[1-4]|p|li|tr|blockquote|pre)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function exportArticleCleanHtmlFragment(
  article: Pick<SeoArticle, 'title' | 'content' | 'seoMetadata'>
): string {
  return markdownToSafeHtml(exportArticleMarkdown(article));
}

export function exportArticleFullHtmlDocument(
  article: Pick<SeoArticle, 'title' | 'content' | 'seoMetadata' | 'configuration'>
): string {
  const docTitle = escapeHtml(article.seoMetadata?.seoTitle || article.title || 'Untitled Article');
  const metaDesc = escapeHtml(article.seoMetadata?.metaDescription || '');
  const lang = escapeHtml(article.configuration?.language || 'en');
  const bodyHtml = markdownToSafeHtml(exportArticleMarkdown(article));

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${docTitle}</title>
  ${metaDesc ? `<meta name="description" content="${metaDesc}" />` : ''}
</head>
<body>
  <article>
${bodyHtml}
  </article>
</body>
</html>`;
}

export interface WordPressDraftPreviewPayload {
  status: 'draft';
  wpPublishingEnabled: false;
  title: string;
  slug: string;
  excerpt: string;
  focusKeyword: string;
  seoTitle: string;
  seoDescription: string;
  contentHtml: string;
  faqs: ArticleFaqItem[];
  notice: string;
}

export function buildWordPressDraftPreview(
  article: Pick<SeoArticle, 'title' | 'content' | 'seoMetadata'>
): WordPressDraftPreviewPayload {
  // Exclude duplicate H1 inside WP post body since WordPress renders title as H1
  const bodyOnlyHtml = markdownToSafeHtml(
    String(article.content || '').replace(/^#\s+[^\n]+\n*/m, '').trim()
  );

  return {
    status: 'draft',
    wpPublishingEnabled: false,
    title: String(article.title || '').trim(),
    slug: String(article.seoMetadata?.slug || slugifyText(article.title)).trim(),
    excerpt: String(article.seoMetadata?.suggestedExcerpt || article.seoMetadata?.metaDescription || '').trim(),
    focusKeyword: String(article.seoMetadata?.focusKeyword || '').trim(),
    seoTitle: String(article.seoMetadata?.seoTitle || article.title || '').trim(),
    seoDescription: String(article.seoMetadata?.metaDescription || '').trim(),
    contentHtml: bodyOnlyHtml,
    faqs: Array.isArray(article.seoMetadata?.faqs) ? article.seoMetadata.faqs : [],
    notice: 'Draft preview only — direct live WordPress publishing is disabled in this environment. Copy HTML or import manually into WordPress.',
  };
}

export function createEmptyArticleRecord(params: {
  id: string;
  ownerId: string;
  configuration: ArticleConfiguration;
  title?: string;
}): SeoArticle {
  const cleanTitle = (params.title || params.configuration.topic || params.configuration.primaryKeyword).trim().slice(0, 300);
  const seoMetadata: ArticleSeoMetadata = {
    seoTitle: cleanTitle.slice(0, 60),
    metaDescription: '',
    slug: slugifyText(cleanTitle),
    focusKeyword: params.configuration.primaryKeyword,
    suggestedExcerpt: '',
    relatedKeywords: [...params.configuration.secondaryKeywords],
    faqs: [],
  };
  const seoAnalysis = analyzeArticleSeo({
    title: cleanTitle,
    content: '',
    configuration: params.configuration,
    seoMetadata,
    outline: null,
  });

  return {
    id: params.id,
    ownerId: params.ownerId,
    websiteId: params.configuration.websiteId ?? null,
    title: cleanTitle,
    primaryKeyword: params.configuration.primaryKeyword,
    secondaryKeywords: [...params.configuration.secondaryKeywords],
    configuration: params.configuration,
    brief: null,
    outline: null,
    content: '',
    seoMetadata,
    seoAnalysis,
    wordCount: 0,
    status: 'draft',
    revision: 1,
    generationProgress: {
      state: 'idle',
      completedSections: 0,
      totalSections: 0,
      generatedSectionContents: {},
    },
  };
}
