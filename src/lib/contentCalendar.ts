import type {
  ArticleSearchIntent,
  ArticleStatus,
  ArticleType,
  AiContentPlanRequest,
  CalendarItemOrigin,
  CalendarItemStatus,
  CalendarPriority,
  ContentCalendarItem,
  SeoArticle,
} from '../types';
import {
  ARTICLE_SEARCH_INTENT_OPTIONS,
  ARTICLE_TYPE_OPTIONS,
} from './articleWriter';

export const CALENDAR_STATUS_OPTIONS: Array<{
  value: CalendarItemStatus;
  label: string;
  tone: 'neutral' | 'info' | 'warning' | 'success' | 'danger';
  stageWeight: number;
  description: string;
}> = [
  {
    value: 'Planned',
    label: 'Planned',
    tone: 'neutral',
    stageWeight: 10,
    description: 'Topic and target keyword scheduled on the editorial roadmap.',
  },
  {
    value: 'In Progress',
    label: 'In Progress',
    tone: 'info',
    stageWeight: 35,
    description: 'Research, brief, outline, or active drafting underway.',
  },
  {
    value: 'Draft Ready',
    label: 'Draft Ready',
    tone: 'info',
    stageWeight: 55,
    description: 'Draft completed and ready for editorial review.',
  },
  {
    value: 'In Review',
    label: 'In Review',
    tone: 'warning',
    stageWeight: 70,
    description: 'Undergoing fact-checking, SEO scoring, and editorial edits.',
  },
  {
    value: 'Approved',
    label: 'Approved',
    tone: 'success',
    stageWeight: 82,
    description: 'Signed off by editorial lead and ready to queue.',
  },
  {
    value: 'Scheduled',
    label: 'Scheduled',
    tone: 'info',
    stageWeight: 92,
    description: 'Editorial tracking only — marked ready for target publish date (no external auto-publish).',
  },
  {
    value: 'Published',
    label: 'Published',
    tone: 'success',
    stageWeight: 100,
    description: 'Editorial tracking only — marked live/completed by user.',
  },
];

export const CALENDAR_PRIORITY_OPTIONS: Array<{
  value: CalendarPriority;
  label: string;
  tone: 'neutral' | 'info' | 'warning' | 'danger';
  rank: number;
}> = [
  { value: 'Urgent', label: 'Urgent', tone: 'danger', rank: 4 },
  { value: 'High', label: 'High', tone: 'warning', rank: 3 },
  { value: 'Medium', label: 'Medium', tone: 'info', rank: 2 },
  { value: 'Low', label: 'Low', tone: 'neutral', rank: 1 },
];

export const VALID_CALENDAR_STATUSES = new Set<CalendarItemStatus>(
  CALENDAR_STATUS_OPTIONS.map((s) => s.value)
);
export const VALID_CALENDAR_PRIORITIES = new Set<CalendarPriority>(
  CALENDAR_PRIORITY_OPTIONS.map((p) => p.value)
);
export const VALID_CALENDAR_ORIGINS = new Set<CalendarItemOrigin>([
  'manual',
  'ai_plan',
  'keyword_research',
  'article_writer',
]);
const VALID_CONTENT_TYPES = new Set<string>(ARTICLE_TYPE_OPTIONS.map((o) => o.value));
const VALID_SEARCH_INTENTS = new Set<string>(ARTICLE_SEARCH_INTENT_OPTIONS.map((o) => o.value));

export function getCalendarStatusMeta(status: CalendarItemStatus) {
  return (
    CALENDAR_STATUS_OPTIONS.find((s) => s.value === status) ||
    CALENDAR_STATUS_OPTIONS[0]
  );
}

export function getCalendarPriorityMeta(priority: CalendarPriority) {
  return (
    CALENDAR_PRIORITY_OPTIONS.find((p) => p.value === priority) ||
    CALENDAR_PRIORITY_OPTIONS[2]
  );
}

// ---------------------------------------------------------------------------
// Text Sanitization Helpers
// ---------------------------------------------------------------------------

export function stripUnsafeCalendarText(raw: unknown, maxLen: number): string {
  const withoutTags = String(raw ?? '')
    .replace(/<\s*(script|style|iframe|object|embed|svg|math|noscript|template)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\r\n?/g, '\n');
  return withoutTags.trim().slice(0, maxLen);
}

export function sanitizeCalendarSingleLine(raw: unknown, maxLen: number): string {
  return stripUnsafeCalendarText(raw, maxLen * 2)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function clampCalendarKeywordList(
  raw: unknown,
  primaryKeyword = '',
  maxItems = 15,
  maxLen = 160
): string[] {
  if (!Array.isArray(raw)) return [];
  const primaryLower = primaryKeyword.trim().toLowerCase();
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const clean = sanitizeCalendarSingleLine(item, maxLen);
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (lower === primaryLower || seen.has(lower)) continue;
    seen.add(lower);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Timezone-Safe YYYY-MM-DD Date Helpers (UTC Calendar Arithmetic)
// ---------------------------------------------------------------------------

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidIsoDate(val: unknown): val is string {
  if (typeof val !== 'string' || !ISO_DATE_RE.test(val)) return false;
  const [y, m, d] = val.split('-').map(Number);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function getTodayIsoDate(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function toUtcDate(isoDate: string): Date {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

export function formatUtcIsoDate(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function addDaysIso(isoDate: string, deltaDays: number): string {
  if (!isValidIsoDate(isoDate)) return getTodayIsoDate();
  const dt = toUtcDate(isoDate);
  dt.setUTCDate(dt.getUTCDate() + Math.trunc(deltaDays));
  return formatUtcIsoDate(dt);
}

export function diffDaysIso(fromIso: string, toIso: string): number {
  if (!isValidIsoDate(fromIso) || !isValidIsoDate(toIso)) return 0;
  const msPerDay = 86_400_000;
  return Math.round((toUtcDate(toIso).getTime() - toUtcDate(fromIso).getTime()) / msPerDay);
}

export function formatDisplayDate(isoDate: string | null | undefined): string {
  if (!isoDate || !isValidIsoDate(isoDate)) return '—';
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

export function getMonthLabel(anchorIso: string): string {
  const safe = isValidIsoDate(anchorIso) ? anchorIso : getTodayIsoDate();
  return toUtcDate(safe).toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

export function getWeekStartIso(anchorIso: string): string {
  const safe = isValidIsoDate(anchorIso) ? anchorIso : getTodayIsoDate();
  const dt = toUtcDate(safe);
  const dayOfWeek = dt.getUTCDay(); // 0 = Sun
  return addDaysIso(safe, -dayOfWeek);
}

export function getWeekRangeLabel(anchorIso: string): string {
  const start = getWeekStartIso(anchorIso);
  const end = addDaysIso(start, 6);
  const sFmt = toUtcDate(start).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
  const eFmt = toUtcDate(end).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
  return `${sFmt} – ${eFmt}`;
}

export function shiftCalendarAnchor(
  anchorIso: string,
  viewMode: 'month' | 'week' | 'list',
  direction: -1 | 1
): string {
  const safe = isValidIsoDate(anchorIso) ? anchorIso : getTodayIsoDate();
  if (viewMode === 'week') {
    return addDaysIso(safe, direction * 7);
  }
  const dt = toUtcDate(safe);
  const targetMonth = dt.getUTCMonth() + direction;
  const nextFirst = new Date(Date.UTC(dt.getUTCFullYear(), targetMonth, 1));
  return formatUtcIsoDate(nextFirst);
}

export interface CalendarGridCell {
  isoDate: string;
  dayNumber: number;
  inCurrentMonth: boolean;
  isToday: boolean;
}

export function buildMonthCalendarDays(
  anchorIso: string,
  todayIso: string = getTodayIsoDate()
): CalendarGridCell[] {
  const safe = isValidIsoDate(anchorIso) ? anchorIso : todayIso;
  const anchorDt = toUtcDate(safe);
  const year = anchorDt.getUTCFullYear();
  const month = anchorDt.getUTCMonth();
  const firstOfMonth = new Date(Date.UTC(year, month, 1));
  const startOffset = firstOfMonth.getUTCDay(); // Sun=0..Sat=6
  const startGridIso = addDaysIso(formatUtcIsoDate(firstOfMonth), -startOffset);

  const cells: CalendarGridCell[] = [];
  for (let i = 0; i < 42; i++) {
    const iso = addDaysIso(startGridIso, i);
    const dt = toUtcDate(iso);
    cells.push({
      isoDate: iso,
      dayNumber: dt.getUTCDate(),
      inCurrentMonth: dt.getUTCMonth() === month && dt.getUTCFullYear() === year,
      isToday: iso === todayIso,
    });
  }
  return cells;
}

export function buildWeekCalendarDays(
  anchorIso: string,
  todayIso: string = getTodayIsoDate()
): CalendarGridCell[] {
  const weekStart = getWeekStartIso(anchorIso);
  const anchorMonth = toUtcDate(isValidIsoDate(anchorIso) ? anchorIso : todayIso).getUTCMonth();
  const cells: CalendarGridCell[] = [];
  for (let i = 0; i < 7; i++) {
    const iso = addDaysIso(weekStart, i);
    const dt = toUtcDate(iso);
    cells.push({
      isoDate: iso,
      dayNumber: dt.getUTCDate(),
      inCurrentMonth: dt.getUTCMonth() === anchorMonth,
      isToday: iso === todayIso,
    });
  }
  return cells;
}

// ---------------------------------------------------------------------------
// Input Validation & Normalization
// ---------------------------------------------------------------------------

export interface CalendarItemInputValidationResult {
  valid: boolean;
  errors: string[];
  normalized: Omit<ContentCalendarItem, 'id' | 'ownerId' | 'revision' | 'createdAt' | 'updatedAt' | 'updateTime'>;
}

export function validateAndNormalizeCalendarItemInput(
  raw: Partial<ContentCalendarItem> | null | undefined
): CalendarItemInputValidationResult {
  const errors: string[] = [];
  const input = raw || {};

  const primaryKeyword = sanitizeCalendarSingleLine(input.primaryKeyword, 200);
  if (primaryKeyword.length < 2) {
    errors.push('Primary target keyword must be at least 2 characters.');
  }

  const title = sanitizeCalendarSingleLine(input.title || primaryKeyword, 300);
  if (title.length < 2) {
    errors.push('Content title must be at least 2 characters.');
  }

  const rawWebsiteId =
    typeof input.websiteId === 'string' && input.websiteId.trim() && input.websiteId.trim() !== 'all'
      ? input.websiteId.trim()
      : null;
  if (rawWebsiteId !== null && !/^[a-zA-Z0-9_-]{1,128}$/.test(rawWebsiteId)) {
    errors.push('Selected website ID is invalid.');
  }

  const description = stripUnsafeCalendarText(input.description, 2500);
  const secondaryKeywords = clampCalendarKeywordList(input.secondaryKeywords, primaryKeyword, 15, 160);

  const rawType = String(input.contentType || 'blog_post').trim().toLowerCase();
  if (input.contentType !== undefined && !VALID_CONTENT_TYPES.has(rawType)) {
    errors.push('Content type is invalid.');
  }
  const contentType: ArticleType = VALID_CONTENT_TYPES.has(rawType)
    ? (rawType as ArticleType)
    : 'blog_post';

  const parsedWordCount = Number(input.targetWordCount ?? 1500);
  if (!Number.isFinite(parsedWordCount) || parsedWordCount < 300 || parsedWordCount > 10000) {
    errors.push('Target word count must be between 300 and 10,000 words.');
  }
  const targetWordCount = Number.isFinite(parsedWordCount)
    ? Math.max(300, Math.min(10000, Math.round(parsedWordCount)))
    : 1500;

  const rawLang = sanitizeCalendarSingleLine(input.language ?? 'en', 24).toLowerCase() || 'en';
  if (!/^[a-z]{2,12}(?:-[a-z0-9]{2,8})?$/i.test(rawLang)) {
    errors.push('Language code is invalid.');
  }
  const language = /^[a-z]{2,12}(?:-[a-z0-9]{2,8})?$/i.test(rawLang) ? rawLang : 'en';

  const country =
    sanitizeCalendarSingleLine(input.country || 'US', 16).toUpperCase() || 'US';

  const rawIntent = sanitizeCalendarSingleLine(input.searchIntent || 'informational', 32).toLowerCase();
  const searchIntent: ArticleSearchIntent = VALID_SEARCH_INTENTS.has(rawIntent)
    ? (rawIntent as ArticleSearchIntent)
    : 'informational';

  const rawPriority = String(input.priority || 'Medium').trim() as CalendarPriority;
  if (input.priority !== undefined && !VALID_CALENDAR_PRIORITIES.has(rawPriority)) {
    errors.push('Priority must be Low, Medium, High, or Urgent.');
  }
  const priority: CalendarPriority = VALID_CALENDAR_PRIORITIES.has(rawPriority)
    ? rawPriority
    : 'Medium';

  const rawStatus = String(input.status || 'Planned').trim() as CalendarItemStatus;
  if (input.status !== undefined && !VALID_CALENDAR_STATUSES.has(rawStatus)) {
    errors.push('Editorial status is invalid.');
  }
  const status: CalendarItemStatus = VALID_CALENDAR_STATUSES.has(rawStatus)
    ? rawStatus
    : 'Planned';

  const plannedDateRaw = String(input.plannedDate || '').trim();
  if (!isValidIsoDate(plannedDateRaw)) {
    errors.push('Planned date must be a valid YYYY-MM-DD calendar date.');
  }
  const plannedDate = isValidIsoDate(plannedDateRaw) ? plannedDateRaw : getTodayIsoDate();

  let deadlineDate: string | null = null;
  if (input.deadlineDate !== undefined && input.deadlineDate !== null && String(input.deadlineDate).trim() !== '') {
    const rawDl = String(input.deadlineDate).trim();
    if (!isValidIsoDate(rawDl)) {
      errors.push('Deadline date must be a valid YYYY-MM-DD calendar date.');
    } else {
      deadlineDate = rawDl;
    }
  }

  const editorialNotes = stripUnsafeCalendarText(input.editorialNotes, 4000);
  const clusterName = sanitizeCalendarSingleLine(input.clusterName, 180);

  const rawOrigin = String(input.origin || 'manual').trim() as CalendarItemOrigin;
  const origin: CalendarItemOrigin = VALID_CALENDAR_ORIGINS.has(rawOrigin) ? rawOrigin : 'manual';

  const sourceNotice = sanitizeCalendarSingleLine(input.sourceNotice, 500);

  const rawLinkedId =
    typeof input.linkedArticleId === 'string' && input.linkedArticleId.trim()
      ? input.linkedArticleId.trim()
      : null;
  if (rawLinkedId !== null && !/^[a-zA-Z0-9_-]{1,128}$/.test(rawLinkedId)) {
    errors.push('Linked article ID format is invalid.');
  }

  const linkedArticleTitle = rawLinkedId
    ? sanitizeCalendarSingleLine(input.linkedArticleTitle, 300)
    : '';
  const validArticleStatuses = new Set<ArticleStatus>([
    'draft',
    'brief_ready',
    'outline_approved',
    'generating',
    'completed',
  ]);
  const linkedArticleStatus =
    rawLinkedId && input.linkedArticleStatus && validArticleStatuses.has(input.linkedArticleStatus)
      ? input.linkedArticleStatus
      : null;
  const linkedArticleSeoScore =
    rawLinkedId &&
    typeof input.linkedArticleSeoScore === 'number' &&
    Number.isFinite(input.linkedArticleSeoScore)
      ? Math.max(0, Math.min(100, Math.round(input.linkedArticleSeoScore)))
      : null;
  const linkedArticleWordCount =
    rawLinkedId &&
    typeof input.linkedArticleWordCount === 'number' &&
    Number.isFinite(input.linkedArticleWordCount)
      ? Math.max(0, Math.min(50000, Math.round(input.linkedArticleWordCount)))
      : null;

  return {
    valid: errors.length === 0,
    errors,
    normalized: {
      websiteId: rawWebsiteId,
      title: title || primaryKeyword,
      description,
      primaryKeyword,
      secondaryKeywords,
      contentType,
      targetWordCount,
      language,
      country,
      searchIntent,
      priority,
      status,
      plannedDate,
      deadlineDate,
      editorialNotes,
      clusterName,
      origin,
      sourceNotice,
      linkedArticleId: rawLinkedId,
      linkedArticleTitle,
      linkedArticleStatus,
      linkedArticleSeoScore,
      linkedArticleWordCount,
    },
  };
}

export function validateAiContentPlanRequest(
  raw: Partial<AiContentPlanRequest> | null | undefined
): { valid: boolean; errors: string[]; normalized: AiContentPlanRequest } {
  const errors: string[] = [];
  const input = raw || {};

  const rawWebsiteId =
    typeof input.websiteId === 'string' && input.websiteId.trim() && input.websiteId.trim() !== 'all'
      ? input.websiteId.trim()
      : null;
  if (rawWebsiteId !== null && !/^[a-zA-Z0-9_-]{1,128}$/.test(rawWebsiteId)) {
    errors.push('Selected website ID is invalid.');
  }

  const parsedDuration = Number(input.durationDays ?? 14);
  if (!Number.isFinite(parsedDuration) || parsedDuration < 3 || parsedDuration > 90) {
    errors.push('Plan duration must be between 3 and 90 days.');
  }
  const durationDays = Number.isFinite(parsedDuration)
    ? Math.max(3, Math.min(90, Math.round(parsedDuration)))
    : 14;

  const startDateRaw = String(input.startDate || getTodayIsoDate()).trim();
  if (!isValidIsoDate(startDateRaw)) {
    errors.push('Plan start date must be a valid YYYY-MM-DD date.');
  }
  const startDate = isValidIsoDate(startDateRaw) ? startDateRaw : getTodayIsoDate();

  const niche = sanitizeCalendarSingleLine(input.niche, 240);
  if (niche.length < 2 && !rawWebsiteId) {
    errors.push('Provide a niche/topic focus or select a saved website.');
  }

  const targetAudience =
    sanitizeCalendarSingleLine(input.targetAudience, 240) ||
    'Organic search readers comparing practical solutions';

  const country = sanitizeCalendarSingleLine(input.country || 'US', 16).toUpperCase() || 'US';
  const rawLang = sanitizeCalendarSingleLine(input.language || 'en', 24).toLowerCase() || 'en';
  const language = /^[a-z]{2,12}(?:-[a-z0-9]{2,8})?$/i.test(rawLang) ? rawLang : 'en';
  const goals =
    sanitizeCalendarSingleLine(input.goals, 400) ||
    'Build topical authority and capture qualified search demand';

  const parsedFreq = Number(input.publishingFrequencyPerWeek ?? 3);
  const publishingFrequencyPerWeek = Number.isFinite(parsedFreq)
    ? Math.max(1, Math.min(7, Math.round(parsedFreq)))
    : 3;

  const rawTypes = Array.isArray(input.contentTypes) ? input.contentTypes : [];
  const filteredTypes = rawTypes
    .map((t) => String(t).trim().toLowerCase())
    .filter((t): t is ArticleType => VALID_CONTENT_TYPES.has(t));
  const contentTypes: ArticleType[] =
    filteredTypes.length > 0 ? Array.from(new Set(filteredTypes)).slice(0, 8) : ['blog_post', 'how_to_guide'];

  const additionalContext = sanitizeCalendarSingleLine(input.additionalContext, 800);

  return {
    valid: errors.length === 0,
    errors,
    normalized: {
      websiteId: rawWebsiteId,
      durationDays,
      startDate,
      niche: niche || 'General SEO Content Strategy',
      targetAudience,
      country,
      language,
      goals,
      publishingFrequencyPerWeek,
      contentTypes,
      additionalContext,
    },
  };
}

// ---------------------------------------------------------------------------
// Duplicate Keyword Detection
// ---------------------------------------------------------------------------

export interface DuplicateKeywordMatch {
  item: ContentCalendarItem;
  matchType: 'exact' | 'related_phrase';
}

export function detectDuplicateCalendarKeywords(
  items: ContentCalendarItem[],
  candidateKeyword: string,
  options?: { websiteId?: string | null; excludeItemId?: string }
): DuplicateKeywordMatch[] {
  const clean = candidateKeyword.trim().toLowerCase();
  if (!clean || clean.length < 2) return [];

  const matches: DuplicateKeywordMatch[] = [];
  for (const item of items) {
    if (options?.excludeItemId && item.id === options.excludeItemId) continue;
    // If scoped to a specific website, highlight matching website items OR unassigned items; still detect across workspace if websiteId matches or absent
    if (
      options?.websiteId &&
      item.websiteId &&
      item.websiteId !== options.websiteId
    ) {
      continue;
    }

    const pk = (item.primaryKeyword || '').trim().toLowerCase();
    const sec = (item.secondaryKeywords || []).map((k) => k.trim().toLowerCase());
    if (pk === clean || sec.includes(clean)) {
      matches.push({ item, matchType: 'exact' });
      continue;
    }
    if (
      pk &&
      clean.length >= 6 &&
      pk.length >= 6 &&
      (pk.includes(clean) || clean.includes(pk))
    ) {
      matches.push({ item, matchType: 'related_phrase' });
    }
  }
  return matches;
}

// ---------------------------------------------------------------------------
// Deterministic Editorial Statistics, Reminders & Progress Sync
// ---------------------------------------------------------------------------

export function isCalendarItemOverdue(
  item: Pick<ContentCalendarItem, 'status' | 'plannedDate' | 'deadlineDate'>,
  todayIso: string = getTodayIsoDate()
): boolean {
  if (item.status === 'Published') return false;
  const dueIso = item.deadlineDate && isValidIsoDate(item.deadlineDate)
    ? item.deadlineDate
    : item.plannedDate;
  return isValidIsoDate(dueIso) && dueIso < todayIso;
}

export function isCalendarItemUpcoming(
  item: Pick<ContentCalendarItem, 'status' | 'plannedDate' | 'deadlineDate'>,
  todayIso: string = getTodayIsoDate(),
  windowDays = 7
): boolean {
  if (item.status === 'Published') return false;
  if (isCalendarItemOverdue(item, todayIso)) return false;
  const dueIso = item.deadlineDate && isValidIsoDate(item.deadlineDate)
    ? item.deadlineDate
    : item.plannedDate;
  if (!isValidIsoDate(dueIso)) return false;
  const delta = diffDaysIso(todayIso, dueIso);
  return delta >= 0 && delta <= windowDays;
}

export interface EditorialTaskReminder {
  id: string;
  itemId: string;
  title: string;
  dueDate: string;
  kind: 'overdue' | 'due_soon' | 'needs_review' | 'ready_to_schedule' | 'missing_draft';
  severity: 'danger' | 'warning' | 'info';
  actionLabel: string;
  detail: string;
}

export interface CalendarEditorialStats {
  totalCount: number;
  scheduledCount: number;
  upcomingDeadlinesCount: number;
  overdueCount: number;
  completedCount: number;
  inProgressCount: number;
  completionRatePct: number;
  weightedProgressPct: number;
  byStatus: Record<CalendarItemStatus, number>;
  upcomingItems: ContentCalendarItem[];
  overdueItems: ContentCalendarItem[];
  tasks: EditorialTaskReminder[];
}

export function computeCalendarStatistics(
  items: ContentCalendarItem[],
  todayIso: string = getTodayIsoDate()
): CalendarEditorialStats {
  const byStatus: Record<CalendarItemStatus, number> = {
    Planned: 0,
    'In Progress': 0,
    'Draft Ready': 0,
    'In Review': 0,
    Approved: 0,
    Scheduled: 0,
    Published: 0,
  };

  let weightSum = 0;
  const upcomingItems: ContentCalendarItem[] = [];
  const overdueItems: ContentCalendarItem[] = [];
  const tasks: EditorialTaskReminder[] = [];

  for (const item of items) {
    const status = VALID_CALENDAR_STATUSES.has(item.status) ? item.status : 'Planned';
    byStatus[status] += 1;
    weightSum += getCalendarStatusMeta(status).stageWeight;

    const overdue = isCalendarItemOverdue(item, todayIso);
    const upcoming = isCalendarItemUpcoming(item, todayIso, 7);
    const dueDate = item.deadlineDate && isValidIsoDate(item.deadlineDate)
      ? item.deadlineDate
      : item.plannedDate;

    if (overdue) {
      overdueItems.push(item);
      const daysLate = Math.abs(diffDaysIso(dueDate, todayIso));
      tasks.push({
        id: `task_overdue_${item.id}`,
        itemId: item.id,
        title: item.title,
        dueDate,
        kind: 'overdue',
        severity: 'danger',
        actionLabel: item.linkedArticleId ? 'Open Linked Article' : 'Reschedule / Draft',
        detail: `${daysLate} day(s) past ${item.deadlineDate ? 'deadline' : 'planned date'} (${formatDisplayDate(dueDate)}) · Status: ${item.status}`,
      });
    } else if (upcoming) {
      upcomingItems.push(item);
      const daysLeft = diffDaysIso(todayIso, dueDate);
      if (daysLeft <= 3) {
        tasks.push({
          id: `task_due_${item.id}`,
          itemId: item.id,
          title: item.title,
          dueDate,
          kind: 'due_soon',
          severity: 'warning',
          actionLabel: 'Review Item',
          detail:
            daysLeft === 0
              ? `Due today (${formatDisplayDate(dueDate)}) · Status: ${item.status}`
              : `Due in ${daysLeft} day(s) (${formatDisplayDate(dueDate)}) · Status: ${item.status}`,
        });
      }
    }

    if (status === 'Draft Ready' || status === 'In Review') {
      tasks.push({
        id: `task_review_${item.id}`,
        itemId: item.id,
        title: item.title,
        dueDate,
        kind: 'needs_review',
        severity: 'info',
        actionLabel: 'Open Review',
        detail: `${status} · Target keyword: "${item.primaryKeyword}"`,
      });
    } else if (status === 'Approved') {
      tasks.push({
        id: `task_approve_${item.id}`,
        itemId: item.id,
        title: item.title,
        dueDate,
        kind: 'ready_to_schedule',
        severity: 'info',
        actionLabel: 'Mark Scheduled',
        detail: `Approved and awaiting final editorial scheduling for ${formatDisplayDate(item.plannedDate)}.`,
      });
    } else if (
      status === 'Planned' &&
      !item.linkedArticleId &&
      !overdue &&
      diffDaysIso(todayIso, item.plannedDate) <= 5
    ) {
      tasks.push({
        id: `task_draft_${item.id}`,
        itemId: item.id,
        title: item.title,
        dueDate: item.plannedDate,
        kind: 'missing_draft',
        severity: 'info',
        actionLabel: 'Write Article',
        detail: `No linked article draft yet · Planned for ${formatDisplayDate(item.plannedDate)}`,
      });
    }
  }

  upcomingItems.sort((a, b) =>
    (a.deadlineDate || a.plannedDate).localeCompare(b.deadlineDate || b.plannedDate)
  );
  overdueItems.sort((a, b) =>
    (a.deadlineDate || a.plannedDate).localeCompare(b.deadlineDate || b.plannedDate)
  );
  tasks.sort((a, b) => {
    const sevOrder = { danger: 0, warning: 1, info: 2 };
    if (sevOrder[a.severity] !== sevOrder[b.severity]) {
      return sevOrder[a.severity] - sevOrder[b.severity];
    }
    return a.dueDate.localeCompare(b.dueDate);
  });

  const totalCount = items.length;
  const completedCount = byStatus.Published;
  const scheduledCount = byStatus.Scheduled + byStatus.Approved;
  const inProgressCount =
    byStatus['In Progress'] + byStatus['Draft Ready'] + byStatus['In Review'];

  return {
    totalCount,
    scheduledCount,
    upcomingDeadlinesCount: upcomingItems.length,
    overdueCount: overdueItems.length,
    completedCount,
    inProgressCount,
    completionRatePct: totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0,
    weightedProgressPct: totalCount > 0 ? Math.round(weightSum / totalCount) : 0,
    byStatus,
    upcomingItems,
    overdueItems,
    tasks,
  };
}

export function deriveCalendarStatusFromArticle(
  currentStatus: CalendarItemStatus,
  article: Pick<SeoArticle, 'status' | 'content' | 'wordCount' | 'editorialStatus'>
): CalendarItemStatus {
  if (article.editorialStatus && article.editorialStatus !== 'Draft' && article.editorialStatus !== 'Archived') {
    switch (article.editorialStatus) {
      case 'Published':
        return 'Published';
      case 'Scheduled':
        return 'Scheduled';
      case 'Approved':
        return 'Approved';
      case 'Ready for Review':
        return 'In Review';
      case 'Changes Requested':
        return 'In Progress';
      case 'In Progress':
        break;
    }
  }

  // Never downgrade editorial review/approval/schedule/published tracking states for implicit sync
  if (
    currentStatus === 'In Review' ||
    currentStatus === 'Approved' ||
    currentStatus === 'Scheduled' ||
    currentStatus === 'Published'
  ) {
    return currentStatus;
  }
  if (article.status === 'completed' && (article.wordCount || 0) > 0) {
    return 'Draft Ready';
  }
  return 'In Progress';
}

export function sortCalendarItems(items: ContentCalendarItem[]): ContentCalendarItem[] {
  return [...items].sort((a, b) => {
    if (a.plannedDate !== b.plannedDate) {
      return a.plannedDate.localeCompare(b.plannedDate);
    }
    const prA = getCalendarPriorityMeta(a.priority).rank;
    const prB = getCalendarPriorityMeta(b.priority).rank;
    if (prA !== prB) return prB - prA;
    return a.title.localeCompare(b.title);
  });
}
