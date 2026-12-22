import {
  analyzeArticleSeo,
  extractContentMetrics,
  markdownToSafeHtml,
  sanitizeArticleHtml,
  sanitizeUrl,
  slugifyText,
} from './articleWriter';
import { isValidIsoDate, sanitizeCalendarSingleLine, stripUnsafeCalendarText } from './contentCalendar';
import type {
  ArticlePublishingPlan,
  ArticleRevisionSnapshot,
  ArticleSeoMetadata,
  CalendarItemStatus,
  EditorialWorkflowStatus,
  PublishingReadinessCheck,
  PublishingReadinessResult,
  SeoArticle,
  SiteCrawl,
  Website,
  WordPressInternalLinkCheck,
  WordPressPublishingPackage,
  WpConnection,
  WpEntity,
} from '../types';

export const EDITORIAL_WORKFLOW_STATUSES: Array<{
  value: EditorialWorkflowStatus;
  label: string;
  tone: 'neutral' | 'info' | 'warning' | 'success' | 'danger';
  description: string;
}> = [
  {
    value: 'Draft',
    label: 'Draft',
    tone: 'neutral',
    description: 'Initial concept, brief, or early draft not yet submitted for editorial review.',
  },
  {
    value: 'In Progress',
    label: 'In Progress',
    tone: 'info',
    description: 'Active writing, outline editing, or SEO optimization underway.',
  },
  {
    value: 'Ready for Review',
    label: 'Ready for Review',
    tone: 'warning',
    description: 'Draft submitted for editorial review, SEO checklist verification, and sign-off.',
  },
  {
    value: 'Changes Requested',
    label: 'Changes Requested',
    tone: 'danger',
    description: 'Editorial reviewer requested updates before approval can be granted.',
  },
  {
    value: 'Approved',
    label: 'Approved',
    tone: 'success',
    description: 'Explicitly approved for publishing prep and scheduling.',
  },
  {
    value: 'Scheduled',
    label: 'Scheduled',
    tone: 'info',
    description: 'Internal editorial schedule assigned (no autonomous external publishing runs).',
  },
  {
    value: 'Published',
    label: 'Published',
    tone: 'success',
    description: 'Manually marked as published by the workspace owner.',
  },
  {
    value: 'Archived',
    label: 'Archived',
    tone: 'neutral',
    description: 'Archived from active inventory while preserving full revision and review history.',
  },
];

export const VALID_EDITORIAL_STATUSES = new Set<EditorialWorkflowStatus>(
  EDITORIAL_WORKFLOW_STATUSES.map((s) => s.value)
);

export const ALLOWED_EDITORIAL_TRANSITIONS: Record<
  EditorialWorkflowStatus,
  EditorialWorkflowStatus[]
> = {
  Draft: ['In Progress', 'Ready for Review', 'Archived'],
  'In Progress': ['Draft', 'Ready for Review', 'Archived'],
  'Ready for Review': ['Approved', 'Changes Requested', 'In Progress', 'Archived'],
  'Changes Requested': ['In Progress', 'Ready for Review', 'Archived'],
  Approved: ['Scheduled', 'Published', 'Ready for Review', 'In Progress', 'Archived'],
  Scheduled: ['Approved', 'Published', 'In Progress', 'Archived'],
  Published: ['In Progress', 'Archived'],
  Archived: ['Draft', 'In Progress'],
};

export function getEditorialStatusMeta(status: EditorialWorkflowStatus) {
  return (
    EDITORIAL_WORKFLOW_STATUSES.find((s) => s.value === status) ||
    EDITORIAL_WORKFLOW_STATUSES[0]
  );
}

export function getEditorialBadgeClass(status: EditorialWorkflowStatus): string {
  const tone = getEditorialStatusMeta(status).tone;
  switch (tone) {
    case 'success':
      return 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300';
    case 'warning':
      return 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300';
    case 'danger':
      return 'bg-red-100 text-red-800 dark:bg-red-950/60 dark:text-red-300';
    case 'info':
      return 'bg-indigo-100 text-indigo-800 dark:bg-indigo-950/60 dark:text-indigo-300';
    case 'neutral':
    default:
      return 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300';
  }
}

/**
 * Resolves an article's effective EditorialWorkflowStatus, safely deriving a status for
 * legacy Phase 1.1 articles created before `editorialStatus` existed.
 */
export function resolveArticleEditorialStatus(
  article: Pick<SeoArticle, 'editorialStatus' | 'status' | 'wordCount'>
): EditorialWorkflowStatus {
  if (article.editorialStatus && VALID_EDITORIAL_STATUSES.has(article.editorialStatus)) {
    return article.editorialStatus;
  }
  if (article.status === 'completed' && (article.wordCount || 0) > 0) {
    return 'In Progress';
  }
  if (
    article.status === 'brief_ready' ||
    article.status === 'outline_approved' ||
    article.status === 'generating'
  ) {
    return 'In Progress';
  }
  return 'Draft';
}

export function canTransitionEditorialStatus(
  from: EditorialWorkflowStatus,
  to: EditorialWorkflowStatus
): boolean {
  if (from === to) return false;
  return ALLOWED_EDITORIAL_TRANSITIONS[from]?.includes(to) ?? false;
}

export function mapEditorialStatusToCalendarStatus(
  editorialStatus: EditorialWorkflowStatus,
  article: Pick<SeoArticle, 'status' | 'wordCount'>
): CalendarItemStatus {
  switch (editorialStatus) {
    case 'Published':
      return 'Published';
    case 'Scheduled':
      return 'Scheduled';
    case 'Approved':
      return 'Approved';
    case 'Ready for Review':
      return 'In Review';
    case 'Changes Requested':
    case 'In Progress':
      return article.status === 'completed' && (article.wordCount || 0) > 0
        ? 'Draft Ready'
        : 'In Progress';
    case 'Archived':
      return 'Planned';
    case 'Draft':
    default:
      return article.status === 'completed' && (article.wordCount || 0) > 0
        ? 'Draft Ready'
        : 'In Progress';
  }
}

// ---------------------------------------------------------------------------
// Deterministic Material Content Hashing (Isomorphic Browser + Node)
// ---------------------------------------------------------------------------

function fnv1a64Hex(input: string, seedOffset = 0n): string {
  let hash = 0xcbf29ce484222325n ^ seedOffset;
  const prime = 0x100000001b3n;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * prime) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

export function computeMaterialContentHash(
  article: Pick<SeoArticle, 'title' | 'primaryKeyword' | 'secondaryKeywords' | 'content' | 'seoMetadata' | 'publishingPlan'>
): string {
  const canonical = JSON.stringify({
    title: String(article.title || '').trim(),
    primaryKeyword: String(article.primaryKeyword || '').trim(),
    secondaryKeywords: Array.isArray(article.secondaryKeywords)
      ? article.secondaryKeywords.map((k) => String(k).trim())
      : [],
    content: String(article.content || '').trim(),
    seoTitle: String(article.seoMetadata?.seoTitle || '').trim(),
    metaDescription: String(article.seoMetadata?.metaDescription || '').trim(),
    slug: String(article.seoMetadata?.slug || '').trim(),
    focusKeyword: String(article.seoMetadata?.focusKeyword || '').trim(),
    suggestedExcerpt: String(article.seoMetadata?.suggestedExcerpt || '').trim(),
    wpTargetSlug: String(article.publishingPlan?.wpTargetSlug || '').trim(),
    wpCategories: Array.isArray(article.publishingPlan?.wpCategories)
      ? article.publishingPlan?.wpCategories
      : [],
    wpTags: Array.isArray(article.publishingPlan?.wpTags)
      ? article.publishingPlan?.wpTags
      : [],
    featuredImageUrl: String(article.publishingPlan?.featuredImageUrl || '').trim(),
    featuredImageAlt: String(article.publishingPlan?.featuredImageAlt || '').trim(),
  });
  return `${fnv1a64Hex(canonical, 0n)}${fnv1a64Hex(canonical, 0x9e3779b97f4a7c15n)}`;
}

export function computeBodyAndSeoHash(
  article: Pick<SeoArticle, 'title' | 'primaryKeyword' | 'secondaryKeywords' | 'content' | 'seoMetadata'>
): string {
  const canonical = JSON.stringify({
    title: String(article.title || '').trim(),
    primaryKeyword: String(article.primaryKeyword || '').trim(),
    secondaryKeywords: Array.isArray(article.secondaryKeywords)
      ? article.secondaryKeywords.map((k) => String(k).trim())
      : [],
    content: String(article.content || '').trim(),
    seoTitle: String(article.seoMetadata?.seoTitle || '').trim(),
    metaDescription: String(article.seoMetadata?.metaDescription || '').trim(),
    slug: String(article.seoMetadata?.slug || '').trim(),
    focusKeyword: String(article.seoMetadata?.focusKeyword || '').trim(),
    suggestedExcerpt: String(article.seoMetadata?.suggestedExcerpt || '').trim(),
  });
  return `${fnv1a64Hex(canonical, 0x517cc1b727220a95n)}${fnv1a64Hex(canonical, 0x94d049bb133111ebn)}`;
}

export function shouldCreateRevisionSnapshot(params: {
  previousArticle?: Partial<SeoArticle> | null;
  nextArticle: Pick<SeoArticle, 'title' | 'primaryKeyword' | 'secondaryKeywords' | 'content' | 'seoMetadata' | 'wordCount'>;
  lastRevision?: Pick<ArticleRevisionSnapshot, 'contentHash' | 'content' | 'title' | 'seoMetadata' | 'wordCount' | 'createdAt'> | null;
  explicitCheckpoint?: boolean;
  workflowTransition?: boolean;
  nowMs?: number;
}): { create: boolean; changeType: ArticleRevisionSnapshot['changeType']; summary: string } {
  const nextHash = computeBodyAndSeoHash(params.nextArticle);
  const lastHash = params.lastRevision?.contentHash || '';

  if (params.explicitCheckpoint) {
    return {
      create: true,
      changeType: 'checkpoint',
      summary: 'Manual editorial revision checkpoint saved.',
    };
  }

  if (params.workflowTransition) {
    if (!params.lastRevision || nextHash !== lastHash) {
      return {
        create: true,
        changeType: 'workflow_transition',
        summary: 'Snapshot captured on editorial workflow milestone.',
      };
    }
    return { create: false, changeType: 'workflow_transition', summary: '' };
  }

  if (!params.lastRevision) {
    return {
      create: true,
      changeType: 'significant_edit',
      summary: 'Initial tracked editorial snapshot.',
    };
  }

  if (nextHash === lastHash) {
    return { create: false, changeType: 'significant_edit', summary: '' };
  }

  const prevContent = String(params.lastRevision.content || '');
  const nextContent = String(params.nextArticle.content || '');
  const charDelta = Math.abs(nextContent.length - prevContent.length);
  const wordDelta = Math.abs(
    (params.nextArticle.wordCount || 0) - (params.lastRevision.wordCount || 0)
  );
  const metaChanged =
    String(params.lastRevision.title || '').trim() !== String(params.nextArticle.title || '').trim() ||
    String(params.lastRevision.seoMetadata?.seoTitle || '').trim() !==
      String(params.nextArticle.seoMetadata?.seoTitle || '').trim() ||
    String(params.lastRevision.seoMetadata?.metaDescription || '').trim() !==
      String(params.nextArticle.seoMetadata?.metaDescription || '').trim() ||
    String(params.lastRevision.seoMetadata?.slug || '').trim() !==
      String(params.nextArticle.seoMetadata?.slug || '').trim();

  const lastCreatedMs = getTimestampMsIso(params.lastRevision.createdAt);
  const nowMs = params.nowMs ?? Date.now();
  const elapsedMs = lastCreatedMs > 0 ? nowMs - lastCreatedMs : Number.POSITIVE_INFINITY;

  // Throttle tiny autosaves; snapshot only when edits are material or 5+ minutes elapsed since last snapshot
  if (wordDelta >= 25 || charDelta >= 180 || metaChanged || elapsedMs >= 5 * 60_000) {
    const parts: string[] = [];
    if (metaChanged) parts.push('title/SEO metadata updated');
    if (wordDelta > 0) parts.push(`${wordDelta} word delta`);
    else if (charDelta > 0) parts.push(`${charDelta} char edit`);
    return {
      create: true,
      changeType: 'significant_edit',
      summary: parts.length ? `Edited (${parts.join(', ')})` : 'Material content edit.',
    };
  }

  return { create: false, changeType: 'significant_edit', summary: '' };
}

function getTimestampMsIso(val: unknown): number {
  if (!val) return 0;
  if (typeof val === 'string') return Date.parse(val) || 0;
  if (typeof val === 'number') return val;
  if (typeof val === 'object' && val !== null) {
    const obj = val as { toMillis?: () => number; seconds?: number };
    if (typeof obj.toMillis === 'function') return obj.toMillis();
    if (typeof obj.seconds === 'number') return obj.seconds * 1000;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Deterministic Line & Metadata Diff Engine
// ---------------------------------------------------------------------------

export interface DiffLineEntry {
  kind: 'context' | 'added' | 'removed';
  text: string;
  oldLineNumber?: number;
  newLineNumber?: number;
}

export interface MetadataDiffEntry {
  field: string;
  label: string;
  before: string;
  after: string;
  changed: boolean;
}

export function computeLineDiff(beforeText: string, afterText: string): {
  lines: DiffLineEntry[];
  addedCount: number;
  removedCount: number;
  unchangedCount: number;
} {
  const oldLines = String(beforeText || '').replace(/\r\n?/g, '\n').split('\n');
  const newLines = String(afterText || '').replace(/\r\n?/g, '\n').split('\n');

  // Guard LCS matrix size for very large documents (falls back cleanly to prefix/suffix + summary window)
  const MAX_CELLS = 180_000;
  if (oldLines.length * newLines.length > MAX_CELLS) {
    let prefix = 0;
    while (
      prefix < oldLines.length &&
      prefix < newLines.length &&
      oldLines[prefix] === newLines[prefix]
    ) {
      prefix += 1;
    }
    let suffix = 0;
    while (
      suffix < oldLines.length - prefix &&
      suffix < newLines.length - prefix &&
      oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
    ) {
      suffix += 1;
    }
    const result: DiffLineEntry[] = [];
    for (let i = Math.max(0, prefix - 2); i < prefix; i += 1) {
      result.push({ kind: 'context', text: oldLines[i], oldLineNumber: i + 1, newLineNumber: i + 1 });
    }
    for (let i = prefix; i < oldLines.length - suffix; i += 1) {
      result.push({ kind: 'removed', text: oldLines[i], oldLineNumber: i + 1 });
    }
    for (let j = prefix; j < newLines.length - suffix; j += 1) {
      result.push({ kind: 'added', text: newLines[j], newLineNumber: j + 1 });
    }
    return {
      lines: result,
      addedCount: newLines.length - prefix - suffix,
      removedCount: oldLines.length - prefix - suffix,
      unchangedCount: prefix + suffix,
    };
  }

  const m = oldLines.length;
  const n = newLines.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));

  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (oldLines[i] === newLines[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const entries: DiffLineEntry[] = [];
  let i = 0;
  let j = 0;
  let addedCount = 0;
  let removedCount = 0;
  let unchangedCount = 0;

  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      entries.push({
        kind: 'context',
        text: oldLines[i],
        oldLineNumber: i + 1,
        newLineNumber: j + 1,
      });
      unchangedCount += 1;
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      entries.push({ kind: 'removed', text: oldLines[i], oldLineNumber: i + 1 });
      removedCount += 1;
      i += 1;
    } else {
      entries.push({ kind: 'added', text: newLines[j], newLineNumber: j + 1 });
      addedCount += 1;
      j += 1;
    }
  }
  while (i < m) {
    entries.push({ kind: 'removed', text: oldLines[i], oldLineNumber: i + 1 });
    removedCount += 1;
    i += 1;
  }
  while (j < n) {
    entries.push({ kind: 'added', text: newLines[j], newLineNumber: j + 1 });
    addedCount += 1;
    j += 1;
  }

  return { lines: entries, addedCount, removedCount, unchangedCount };
}

export function computeMetadataDiff(
  before: { title: string; primaryKeyword: string; seoMetadata?: Partial<ArticleSeoMetadata> },
  after: { title: string; primaryKeyword: string; seoMetadata?: Partial<ArticleSeoMetadata> }
): MetadataDiffEntry[] {
  const fields: Array<{ field: string; label: string; beforeVal: string; afterVal: string }> = [
    {
      field: 'title',
      label: 'Article H1 Title',
      beforeVal: String(before.title || ''),
      afterVal: String(after.title || ''),
    },
    {
      field: 'primaryKeyword',
      label: 'Primary Keyword',
      beforeVal: String(before.primaryKeyword || ''),
      afterVal: String(after.primaryKeyword || ''),
    },
    {
      field: 'seoTitle',
      label: 'SEO Title',
      beforeVal: String(before.seoMetadata?.seoTitle || ''),
      afterVal: String(after.seoMetadata?.seoTitle || ''),
    },
    {
      field: 'metaDescription',
      label: 'Meta Description',
      beforeVal: String(before.seoMetadata?.metaDescription || ''),
      afterVal: String(after.seoMetadata?.metaDescription || ''),
    },
    {
      field: 'slug',
      label: 'URL Slug',
      beforeVal: String(before.seoMetadata?.slug || ''),
      afterVal: String(after.seoMetadata?.slug || ''),
    },
  ];

  return fields.map((f) => ({
    field: f.field,
    label: f.label,
    before: f.beforeVal,
    after: f.afterVal,
    changed: f.beforeVal.trim() !== f.afterVal.trim(),
  }));
}

// ---------------------------------------------------------------------------
// Publishing Schedule & Timezone Validation Helpers
// ---------------------------------------------------------------------------

export const COMMON_PUBLISHING_TIMEZONES = [
  'UTC',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'Asia/Dubai',
  'Asia/Karachi',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
] as const;

const HH_MM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export function isValidTimeHhMm(val: unknown): val is string {
  return typeof val === 'string' && HH_MM_RE.test(val.trim());
}

export function isValidIanaTimezone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz.trim() || tz.trim().length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function normalizePublishingPlan(
  raw: Partial<ArticlePublishingPlan> | null | undefined,
  fallbackSlug = ''
): { valid: boolean; errors: string[]; normalized: ArticlePublishingPlan } {
  const input = raw || {};
  const errors: string[] = [];

  let plannedDate: string | undefined;
  if (input.plannedDate !== undefined && String(input.plannedDate).trim() !== '') {
    const clean = String(input.plannedDate).trim();
    if (!isValidIsoDate(clean)) {
      errors.push('Planned publish date must use YYYY-MM-DD format.');
    } else {
      plannedDate = clean;
    }
  }

  let plannedTime: string | undefined;
  if (input.plannedTime !== undefined && String(input.plannedTime).trim() !== '') {
    const clean = String(input.plannedTime).trim();
    if (!isValidTimeHhMm(clean)) {
      errors.push('Planned publish time must use 24-hour HH:mm format.');
    } else {
      plannedTime = clean;
    }
  } else if (plannedDate) {
    plannedTime = '09:00';
  }

  let timezone: string | undefined;
  if (input.timezone !== undefined && String(input.timezone).trim() !== '') {
    const clean = String(input.timezone).trim();
    if (!isValidIanaTimezone(clean)) {
      errors.push('Publishing timezone must be a valid IANA timezone (e.g. UTC, America/New_York).');
    } else {
      timezone = clean;
    }
  } else if (plannedDate) {
    timezone = 'UTC';
  }

  let featuredImageUrl = '';
  if (input.featuredImageUrl && String(input.featuredImageUrl).trim()) {
    const safeImg = sanitizeUrl(String(input.featuredImageUrl).trim(), false);
    if (!safeImg) {
      errors.push('Featured image URL must be a valid http(s) URL.');
    } else {
      featuredImageUrl = safeImg.slice(0, 500);
    }
  }

  const featuredImageAlt = sanitizeCalendarSingleLine(input.featuredImageAlt, 240);
  const wpTargetSlug = slugifyText(
    String(input.wpTargetSlug || fallbackSlug || '').trim()
  ).slice(0, 200);

  const wpCategories = Array.isArray(input.wpCategories)
    ? input.wpCategories
        .map((c) => sanitizeCalendarSingleLine(c, 80))
        .filter(Boolean)
        .slice(0, 12)
    : [];

  const wpTags = Array.isArray(input.wpTags)
    ? input.wpTags
        .map((t) => sanitizeCalendarSingleLine(t, 60))
        .filter(Boolean)
        .slice(0, 15)
    : [];

  const publishingNotes = stripUnsafeCalendarText(input.publishingNotes, 1500);

  let manualPublishedUrl = '';
  if (input.manualPublishedUrl && String(input.manualPublishedUrl).trim()) {
    const safePub = sanitizeUrl(String(input.manualPublishedUrl).trim(), false);
    if (!safePub) {
      errors.push('Manual published URL must be a valid http(s) URL.');
    } else {
      manualPublishedUrl = safePub.slice(0, 500);
    }
  }

  const targetWebsiteId =
    typeof input.targetWebsiteId === 'string' &&
    input.targetWebsiteId.trim() &&
    input.targetWebsiteId.trim() !== 'all'
      ? input.targetWebsiteId.trim().slice(0, 128)
      : null;

  return {
    valid: errors.length === 0,
    errors,
    normalized: {
      ...(plannedDate ? { plannedDate } : {}),
      ...(plannedTime ? { plannedTime } : {}),
      ...(timezone ? { timezone } : {}),
      ...(typeof input.scheduledAt === 'string' && input.scheduledAt
        ? { scheduledAt: input.scheduledAt.slice(0, 64) }
        : {}),
      ...(typeof input.scheduledByUid === 'string' && input.scheduledByUid
        ? { scheduledByUid: input.scheduledByUid.slice(0, 128) }
        : {}),
      targetWebsiteId,
      wpTargetSlug,
      wpCategories,
      wpTags,
      featuredImageUrl,
      featuredImageAlt,
      publishingNotes,
      ...(typeof input.manualPublishedAt === 'string' && input.manualPublishedAt
        ? { manualPublishedAt: input.manualPublishedAt.slice(0, 64) }
        : {}),
      ...(typeof input.manualPublishedByUid === 'string' && input.manualPublishedByUid
        ? { manualPublishedByUid: input.manualPublishedByUid.slice(0, 128) }
        : {}),
      ...(manualPublishedUrl ? { manualPublishedUrl } : {}),
    },
  };
}

/**
 * Computes current YYYY-MM-DD and HH:mm in a target IANA timezone without leaking host timezone.
 */
export function getNowDateTimeInTimezone(
  timezone: string,
  now: Date = new Date()
): { date: string; time: string } {
  const safeTz = isValidIanaTimezone(timezone) ? timezone : 'UTC';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);

  const lookup = (type: string) => parts.find((p) => p.type === type)?.value || '00';
  const hourRaw = lookup('hour');
  const hour = hourRaw === '24' ? '00' : hourRaw;
  return {
    date: `${lookup('year')}-${lookup('month')}-${lookup('day')}`,
    time: `${hour}:${lookup('minute')}`,
  };
}

export function isScheduledSlotOverdue(
  plan: Pick<ArticlePublishingPlan, 'plannedDate' | 'plannedTime' | 'timezone'> | undefined,
  editorialStatus: EditorialWorkflowStatus,
  now: Date = new Date()
): boolean {
  if (editorialStatus !== 'Scheduled' || !plan?.plannedDate || !isValidIsoDate(plan.plannedDate)) {
    return false;
  }
  const tz = isValidIanaTimezone(plan.timezone) ? plan.timezone : 'UTC';
  const current = getNowDateTimeInTimezone(tz, now);
  if (plan.plannedDate < current.date) return true;
  if (plan.plannedDate > current.date) return false;
  const targetTime = isValidTimeHhMm(plan.plannedTime) ? plan.plannedTime : '23:59';
  return targetTime < current.time;
}

export function formatScheduledWindow(
  plan: Pick<ArticlePublishingPlan, 'plannedDate' | 'plannedTime' | 'timezone'> | undefined
): string {
  if (!plan?.plannedDate) return 'Not scheduled';
  const time = plan.plannedTime || '09:00';
  const tz = plan.timezone || 'UTC';
  return `${plan.plannedDate} ${time} (${tz})`;
}

// ---------------------------------------------------------------------------
// Deterministic Quality & Publishing Readiness Engine
// ---------------------------------------------------------------------------

export function inspectArticleInternalLinks(params: {
  content: string;
  website?: Website | null;
  wpEntities?: WpEntity[];
  siteCrawls?: SiteCrawl[];
}): WordPressInternalLinkCheck[] {
  const metrics = extractContentMetrics(params.content, params.website?.url || null);
  const targetWebsiteId = params.website?.id || null;

  const knownUrls = new Set<string>();
  const knownPaths = new Set<string>();
  const registerUrl = (rawUrl?: string | null) => {
    if (!rawUrl) return;
    try {
      const parsed = new URL(rawUrl);
      const normHref = parsed.href.replace(/\/+$/, '').toLowerCase();
      knownUrls.add(normHref);
      knownPaths.add(parsed.pathname.replace(/\/+$/, '').toLowerCase() || '/');
    } catch {
      // ignore invalid
    }
  };

  for (const ent of params.wpEntities || []) {
    if (targetWebsiteId && ent.websiteId !== targetWebsiteId) continue;
    registerUrl(ent.url);
  }
  for (const crawl of params.siteCrawls || []) {
    if (targetWebsiteId && crawl.websiteId !== targetWebsiteId) continue;
    for (const p of crawl.pages || []) {
      registerUrl(p.url);
    }
  }

  let siteHost = '';
  if (params.website?.url) {
    try {
      siteHost = new URL(params.website.url).hostname.replace(/^www\./i, '').toLowerCase();
    } catch {
      siteHost = '';
    }
  }

  return metrics.links.map((l) => {
    if (l.href.startsWith('/') || l.href.startsWith('#')) {
      const pathNorm = l.href.split('#')[0].replace(/\/+$/, '').toLowerCase() || '/';
      return {
        href: l.href,
        anchor: l.anchor || l.href,
        status: knownPaths.has(pathNorm) ? 'verified_catalog' : 'unverified_relative',
      };
    }
    try {
      const parsed = new URL(l.href);
      const normHref = parsed.href.replace(/\/+$/, '').toLowerCase();
      const linkHost = parsed.hostname.replace(/^www\./i, '').toLowerCase();
      if (knownUrls.has(normHref)) {
        return { href: l.href, anchor: l.anchor || l.href, status: 'verified_catalog' };
      }
      if (siteHost && (linkHost === siteHost || linkHost.endsWith(`.${siteHost}`))) {
        return { href: l.href, anchor: l.anchor || l.href, status: 'verified_domain' };
      }
    } catch {
      // fall through
    }
    return {
      href: l.href,
      anchor: l.anchor || l.href,
      status: 'external',
    };
  });
}

export function evaluatePublishingReadiness(params: {
  article: SeoArticle;
  website?: Website | null;
  wpEntities?: WpEntity[];
  siteCrawls?: SiteCrawl[];
}): PublishingReadinessResult {
  const { article, website, wpEntities, siteCrawls } = params;
  const editorialStatus = resolveArticleEditorialStatus(article);
  const metrics = extractContentMetrics(article.content, website?.url || null);
  const seo = analyzeArticleSeo({
    title: article.title,
    content: article.content,
    configuration: article.configuration,
    seoMetadata: article.seoMetadata,
    outline: article.outline,
    websiteUrl: website?.url || null,
  });

  const internalLinkChecks = inspectArticleInternalLinks({
    content: article.content,
    website,
    wpEntities,
    siteCrawls,
  });

  const checks: PublishingReadinessCheck[] = [];

  // 1. Content Completeness
  const hasMeaningfulContent = metrics.wordCount >= 150;
  checks.push({
    id: 'content_completeness',
    category: 'editorial',
    label: 'Article content completeness',
    passed: hasMeaningfulContent,
    blocking: true,
    detail: `${metrics.wordCount.toLocaleString()} words written (minimum 150 words required for review sign-off).`,
    recommendation: hasMeaningfulContent ? undefined : 'Generate or write complete article sections before approving.',
  });

  // 2. Primary Keyword & SEO Score baseline
  const kwCheck = seo.checks.find((c) => c.id === 'kw_in_title');
  const introCheck = seo.checks.find((c) => c.id === 'kw_in_intro');
  checks.push({
    id: 'primary_keyword_alignment',
    category: 'seo',
    label: 'Primary keyword placement (Title & Intro)',
    passed: Boolean(kwCheck?.passed && introCheck?.passed),
    blocking: false,
    detail: `Primary keyword "${article.primaryKeyword}": ${
      kwCheck?.passed ? 'in H1' : 'missing in H1'
    }, ${introCheck?.passed ? 'in intro' : 'missing in intro'}.`,
    recommendation:
      kwCheck?.passed && introCheck?.passed
        ? undefined
        : kwCheck?.recommendation || introCheck?.recommendation,
  });

  // 3. SEO Title & Meta Description
  const seoTitleLen = String(article.seoMetadata?.seoTitle || '').trim().length;
  const metaDescLen = String(article.seoMetadata?.metaDescription || '').trim().length;
  const metaReady = seoTitleLen >= 25 && seoTitleLen <= 70 && metaDescLen >= 80 && metaDescLen <= 170;
  checks.push({
    id: 'seo_metadata_ready',
    category: 'seo',
    label: 'SEO title & meta description configured',
    passed: metaReady,
    blocking: seoTitleLen === 0 || metaDescLen === 0,
    detail: `SEO title ${seoTitleLen} chars · Meta description ${metaDescLen} chars.`,
    recommendation: metaReady
      ? undefined
      : 'Ensure SEO Title (35–65 chars) and Meta Description (110–160 chars) are filled cleanly.',
  });

  // 4. Clean URL Slug
  const activeSlug = String(article.publishingPlan?.wpTargetSlug || article.seoMetadata?.slug || '')
    .trim()
    .toLowerCase();
  const slugOk = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(activeSlug) && activeSlug.length >= 2 && activeSlug.length <= 90;
  checks.push({
    id: 'slug_valid',
    category: 'publishing',
    label: 'Clean permalink URL slug',
    passed: slugOk,
    blocking: true,
    detail: slugOk ? `/${activeSlug}` : 'Missing or invalid permalink slug.',
    recommendation: slugOk ? undefined : 'Set a valid lowercase hyphenated URL slug.',
  });

  // 5. Heading & Readability Structure
  const headingCheck = seo.checks.find((c) => c.id === 'heading_hierarchy');
  const readCheck = seo.checks.find((c) => c.id === 'readability');
  const h2Count = metrics.headings.filter((h) => h.level === 2).length;
  checks.push({
    id: 'structure_readability',
    category: 'seo',
    label: 'Heading hierarchy & readability',
    passed: Boolean(h2Count >= 2 && readCheck?.passed),
    blocking: false,
    detail: `${h2Count} H2 sections · ${headingCheck?.detail || ''}`,
    recommendation:
      h2Count >= 2 && readCheck?.passed
        ? undefined
        : headingCheck?.recommendation || readCheck?.recommendation,
  });

  // 6. Internal Link Validation
  const catalogVerifiedCount = internalLinkChecks.filter(
    (c) => c.status === 'verified_catalog' || c.status === 'verified_domain'
  ).length;
  const unverifiedRelCount = internalLinkChecks.filter((c) => c.status === 'unverified_relative').length;
  checks.push({
    id: 'internal_links_valid',
    category: 'links_media',
    label: 'Internal link verification',
    passed: catalogVerifiedCount >= 1 && unverifiedRelCount === 0,
    blocking: false,
    detail:
      internalLinkChecks.length === 0
        ? 'No internal or external links embedded yet.'
        : `${catalogVerifiedCount} verified site link(s), ${unverifiedRelCount} unverified relative path(s).`,
    recommendation:
      unverifiedRelCount > 0
        ? 'Replace unverified relative paths with verified URLs from your website catalog.'
        : catalogVerifiedCount === 0
          ? 'Add at least 1 relevant internal link from your website catalog where helpful.'
          : undefined,
  });

  // 7. Image Alt Text & Featured Image Check
  const missingInlineAlts = metrics.images.filter((img) => !img.alt.trim()).length;
  const hasFeaturedUrl = Boolean(article.publishingPlan?.featuredImageUrl?.trim());
  const missingFeaturedAlt = hasFeaturedUrl && !String(article.publishingPlan?.featuredImageAlt || '').trim();
  const imagesReady = missingInlineAlts === 0 && !missingFeaturedAlt;
  checks.push({
    id: 'image_alt_coverage',
    category: 'links_media',
    label: 'Image & featured media alt text coverage',
    passed: imagesReady,
    blocking: missingInlineAlts > 0 || missingFeaturedAlt,
    detail:
      metrics.images.length === 0 && !hasFeaturedUrl
        ? 'No embedded or featured images attached yet.'
        : `${metrics.images.length} body image(s) (${missingInlineAlts} missing alt)${
            hasFeaturedUrl ? ` · Featured image alt ${missingFeaturedAlt ? 'missing' : 'present'}` : ''
          }.`,
    recommendation: imagesReady
      ? undefined
      : 'Provide descriptive alt text for all embedded body images and featured media.',
  });

  // 8. Editorial Approval Gate
  const isApprovedState =
    editorialStatus === 'Approved' ||
    editorialStatus === 'Scheduled' ||
    editorialStatus === 'Published';
  checks.push({
    id: 'editorial_approval',
    category: 'editorial',
    label: 'Editorial approval status',
    passed: isApprovedState,
    blocking: false,
    detail: isApprovedState
      ? `Approved (${editorialStatus})${
          article.editorialReview?.decisionByEmail
            ? ` by ${article.editorialReview.decisionByEmail}`
            : ''
        }.`
      : article.editorialReview?.approvalInvalidatedReason
        ? `Re-approval needed: ${article.editorialReview.approvalInvalidatedReason}`
        : `Current status is "${editorialStatus}" — requires explicit approval before publishing prep sign-off.`,
    recommendation: isApprovedState
      ? undefined
      : 'Review SEO checklist items and mark article as Approved when ready.',
  });

  const blockingIssues = checks.filter((c) => c.blocking && !c.passed).map((c) => c.recommendation || c.label);
  const warnings = checks.filter((c) => !c.blocking && !c.passed).map((c) => c.recommendation || c.label);
  const passedCount = checks.filter((c) => c.passed).length;

  return {
    readyForApproval: blockingIssues.length === 0,
    readyForPublishingPrep: blockingIssues.length === 0 && isApprovedState,
    overallScore: seo.overallScore,
    passedCount,
    totalCount: checks.length,
    blockingIssues,
    warnings,
    checks,
    methodologyNote:
      'Deterministic editorial & SEO readiness evaluation. Passing checks improves publishing hygiene but does not guarantee search engine rankings or traffic.',
  };
}

// ---------------------------------------------------------------------------
// WordPress Publishing Preparation Package (Draft Prep Only, Live Disabled)
// ---------------------------------------------------------------------------

export function buildWordPressPublishingPackage(params: {
  article: SeoArticle;
  website?: Website | null;
  wpConnection?: WpConnection | null;
  wpEntities?: WpEntity[];
  siteCrawls?: SiteCrawl[];
}): WordPressPublishingPackage {
  const { article, website, wpConnection, wpEntities = [], siteCrawls = [] } = params;
  const plan = article.publishingPlan || {};
  const seoPlugin = wpConnection?.seoPlugin || 'none';

  // Verified catalog categories ONLY (from imported WooCommerce/WordPress categories, never fabricated)
  const verifiedCatalogCategories = wpEntities
    .filter(
      (ent) =>
        ent.entityType === 'category' &&
        (!website?.id || ent.websiteId === website.id) &&
        Boolean(ent.title)
    )
    .map((ent) => ({
      title: ent.title,
      slug: ent.slug || slugifyText(ent.title),
      url: ent.url,
    }))
    .slice(0, 60);

  const selectedCategories = Array.isArray(plan.wpCategories)
    ? plan.wpCategories.filter((c) => c && c.trim().length > 0).slice(0, 12)
    : [];

  const selectedTags = Array.isArray(plan.wpTags) && plan.wpTags.length > 0
    ? plan.wpTags.slice(0, 15)
    : (article.secondaryKeywords || []).slice(0, 8);

  // Exclude top-level H1 from WP body to prevent duplicate H1
  const bodyWithoutH1 = String(article.content || '')
    .replace(/^#\s+[^\n]+\n*/m, '')
    .trim();
  const contentHtml = sanitizeArticleHtml(markdownToSafeHtml(bodyWithoutH1));

  const seoTitle = String(article.seoMetadata?.seoTitle || article.title || '').trim();
  const metaDescription = String(article.seoMetadata?.metaDescription || '').trim();
  const focusKeyword = String(article.seoMetadata?.focusKeyword || article.primaryKeyword || '').trim();
  const slug = slugifyText(plan.wpTargetSlug || article.seoMetadata?.slug || article.title);
  const excerpt = String(article.seoMetadata?.suggestedExcerpt || metaDescription || '').trim();

  const pluginMetaKeys: Record<string, string> = {};
  if (seoPlugin === 'rank_math') {
    if (seoTitle) pluginMetaKeys.rank_math_title = seoTitle;
    if (metaDescription) pluginMetaKeys.rank_math_description = metaDescription;
    if (focusKeyword) pluginMetaKeys.rank_math_focus_keyword = focusKeyword;
  } else if (seoPlugin === 'yoast') {
    if (seoTitle) pluginMetaKeys._yoast_wpseo_title = seoTitle;
    if (metaDescription) pluginMetaKeys._yoast_wpseo_metadesc = metaDescription;
    if (focusKeyword) pluginMetaKeys._yoast_wpseo_focuskw = focusKeyword;
  }

  const featuredUrl = plan.featuredImageUrl ? sanitizeUrl(plan.featuredImageUrl, false) : null;
  const featuredImage = featuredUrl
    ? { url: featuredUrl, alt: String(plan.featuredImageAlt || '').trim() }
    : null;

  const internalLinkChecks = inspectArticleInternalLinks({
    content: article.content,
    website,
    wpEntities,
    siteCrawls,
  });

  const readiness = evaluatePublishingReadiness({
    article,
    website,
    wpEntities,
    siteCrawls,
  });

  return {
    articleId: article.id,
    wpLivePublishingEnabled: false,
    publicationMode: 'draft_package_only',
    targetWebsite: {
      id: website?.id ?? article.websiteId ?? null,
      name: website?.name || 'Workspace General (No website selected)',
      url: website?.url || '',
      wpConnected: Boolean(wpConnection && wpConnection.status === 'connected'),
      wpSiteUrl: wpConnection?.siteUrl || website?.url || '',
      seoPlugin,
    },
    postPayload: {
      status: 'draft',
      title: String(article.title || '').trim(),
      slug,
      excerpt,
      contentHtml,
      categories: selectedCategories,
      tags: selectedTags,
      featuredImage,
      seoMeta: {
        plugin: seoPlugin,
        seoTitle,
        metaDescription,
        focusKeyword,
        pluginMetaKeys,
      },
    },
    verifiedCatalogCategories,
    internalLinkChecks,
    readiness,
    notice:
      'WordPress Draft Preparation Only — live WordPress publishing is currently disabled in this environment. Copy HTML/JSON or review metadata here before manual import into WordPress.',
  };
}
