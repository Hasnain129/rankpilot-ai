import type {
  AdvisoryOptimizationFieldKey,
  FieldDecision,
  OptimizationDraftFields,
  OptimizationFieldKey,
  OriginalValueSource,
  SeoOptimization,
  WritableOptimizationFieldKey,
} from '../types';

export const ALL_OPTIMIZATION_FIELDS: readonly OptimizationFieldKey[] = [
  'title',
  'focusKeyword',
  'seoTitle',
  'seoDescription',
  'shortDescription',
  'description',
  'headings',
  'imageAlt',
  'internalLinks',
  'faqSchema',
] as const;

export const WRITABLE_OPTIMIZATION_FIELDS: readonly WritableOptimizationFieldKey[] = [
  'title',
  'focusKeyword',
  'seoTitle',
  'seoDescription',
  'shortDescription',
  'description',
] as const;

export const ADVISORY_OPTIMIZATION_FIELDS: readonly AdvisoryOptimizationFieldKey[] = [
  'headings',
  'imageAlt',
  'internalLinks',
  'faqSchema',
] as const;

export const DEFAULT_FIELD_APPROVALS: Record<OptimizationFieldKey, FieldDecision> = {
  title: 'pending',
  focusKeyword: 'pending',
  seoTitle: 'pending',
  seoDescription: 'pending',
  shortDescription: 'pending',
  description: 'pending',
  headings: 'pending',
  imageAlt: 'pending',
  internalLinks: 'pending',
  faqSchema: 'pending',
};

export const FIELD_DISPLAY_LABELS: Record<OptimizationFieldKey, string> = {
  title: 'Page / Product Title',
  focusKeyword: 'Focus Keyword',
  seoTitle: 'SEO Meta Title',
  seoDescription: 'Meta Description',
  shortDescription: 'Short Description / Excerpt',
  description: 'Body Copy / HTML',
  headings: 'Heading Structure',
  imageAlt: 'Image Alt Text',
  internalLinks: 'Internal Links',
  faqSchema: 'FAQPage Schema (JSON-LD)',
};

export function isValidFieldDecision(val: unknown): val is FieldDecision {
  return val === 'pending' || val === 'approved' || val === 'rejected';
}

export function isLegacyDraftWithoutFieldApprovals(
  opt: Pick<SeoOptimization, 'fieldApprovals'> | null | undefined
): boolean {
  if (!opt || !opt.fieldApprovals || typeof opt.fieldApprovals !== 'object') {
    return true;
  }
  return Object.keys(opt.fieldApprovals).length === 0;
}

/**
 * Hydrates persisted per-field decisions without ever blindly promoting legacy
 * top-level `status === 'approved'` documents to all-fields-approved.
 */
export function hydrateFieldApprovals(
  opt: Pick<SeoOptimization, 'status' | 'fieldApprovals'> | null | undefined
): Record<OptimizationFieldKey, FieldDecision> {
  if (!opt) {
    return { ...DEFAULT_FIELD_APPROVALS };
  }
  if (isLegacyDraftWithoutFieldApprovals(opt)) {
    const fallback: FieldDecision = opt.status === 'rejected' ? 'rejected' : 'pending';
    return {
      title: fallback,
      focusKeyword: fallback,
      seoTitle: fallback,
      seoDescription: fallback,
      shortDescription: fallback,
      description: fallback,
      headings: fallback,
      imageAlt: fallback,
      internalLinks: fallback,
      faqSchema: fallback,
    };
  }
  const persisted = opt.fieldApprovals || {};
  const next = { ...DEFAULT_FIELD_APPROVALS };
  for (const key of ALL_OPTIMIZATION_FIELDS) {
    const val = persisted[key];
    next[key] = isValidFieldDecision(val) ? val : 'pending';
  }
  return next;
}

function decodeCommonEntities(str: string): string {
  return str
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&ndash;|&#8211;/gi, '–')
    .replace(/&mdash;|&#8212;/gi, '—')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

export function normalizePlainComparisonText(value: string | undefined | null): string {
  if (!value) return '';
  return decodeCommonEntities(String(value))
    .replace(/\r\n?/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Preserves HTML tag names, attributes, and structure while normalizing
 * inconsequential formatting whitespace between tags and repeated runs of spaces.
 */
export function normalizeHtmlComparisonText(value: string | undefined | null): string {
  if (!value) return '';
  return String(value)
    .replace(/\r\n?/g, '\n')
    .replace(/>\s+</g, '><')
    .replace(/[ \t\n]+/g, ' ')
    .trim();
}

export function isFieldNoChangeRequired(params: {
  field: OptimizationFieldKey;
  originalValue: string | undefined;
  recommendedValue: string | undefined;
  originalSource?: OriginalValueSource;
}): boolean {
  const { field, originalValue, recommendedValue, originalSource } = params;
  if (originalSource === 'unavailable') {
    return false;
  }

  if (field === 'headings' || field === 'imageAlt' || field === 'internalLinks') {
    return false;
  }

  if (field === 'faqSchema') {
    return false;
  }

  if (field === 'description' || field === 'shortDescription') {
    const normOrig = normalizeHtmlComparisonText(originalValue);
    const normRec = normalizeHtmlComparisonText(recommendedValue);
    if (!normOrig && !normRec && originalSource === 'known_empty') {
      return true;
    }
    if (!normOrig || !normRec) {
      return false;
    }
    return normOrig === normRec;
  }

  const normOrig = normalizePlainComparisonText(originalValue);
  const normRec = normalizePlainComparisonText(recommendedValue);
  if (!normOrig && !normRec && originalSource === 'known_empty') {
    return true;
  }
  if (!normOrig || !normRec) {
    return false;
  }
  if (field === 'focusKeyword') {
    return normOrig.toLowerCase() === normRec.toLowerCase();
  }
  return normOrig === normRec;
}

export function hasFieldRecommendationContent(params: {
  field: OptimizationFieldKey;
  draft: OptimizationDraftFields;
  targetKeyword?: string;
  internalLinksSuggested?: Array<{ anchorText: string; targetUrl: string; reason: string }>;
  faqSchemaJson?: string;
}): boolean {
  const { field, draft, targetKeyword, internalLinksSuggested, faqSchemaJson } = params;
  switch (field) {
    case 'title':
      return Boolean((draft.title || '').trim());
    case 'focusKeyword':
      return Boolean((targetKeyword || '').trim());
    case 'seoTitle':
      return Boolean((draft.seoTitle || '').trim());
    case 'seoDescription':
      return Boolean((draft.seoDescription || '').trim());
    case 'shortDescription':
      return Boolean((draft.shortDescription || '').trim());
    case 'description':
      return Boolean((draft.description || '').trim());
    case 'headings':
      return Boolean(draft.headingSuggestions && draft.headingSuggestions.length > 0);
    case 'imageAlt':
      return Boolean(draft.imageAltSuggestions && draft.imageAltSuggestions.length > 0);
    case 'internalLinks':
      return Boolean(internalLinksSuggested && internalLinksSuggested.length > 0);
    case 'faqSchema':
      return Boolean((faqSchemaJson || '').trim());
  }
}

export function getWritableFieldsForTarget(
  entityType: SeoOptimization['entityType'],
  seoPlugin: 'rank_math' | 'yoast' | 'none' = 'none',
  remoteId = 0
): WritableOptimizationFieldKey[] {
  if (entityType === 'url' || !remoteId || remoteId <= 0) {
    return [];
  }
  if (entityType === 'category') {
    return ['title', 'description'];
  }
  const fields: WritableOptimizationFieldKey[] = ['title', 'shortDescription', 'description'];
  if (seoPlugin === 'rank_math' || seoPlugin === 'yoast') {
    fields.push('seoTitle', 'seoDescription', 'focusKeyword');
  }
  return fields;
}

export function isFieldWritableForTarget(
  field: OptimizationFieldKey,
  entityType: SeoOptimization['entityType'],
  seoPlugin: 'rank_math' | 'yoast' | 'none' = 'none',
  remoteId = 0
): boolean {
  return (getWritableFieldsForTarget(entityType, seoPlugin, remoteId) as string[]).includes(field);
}

export interface EligibleApplyField {
  field: WritableOptimizationFieldKey;
  currentOriginalValue: string;
  nextValue: string;
}

export function getDraftFieldValue(
  field: WritableOptimizationFieldKey,
  draft: OptimizationDraftFields,
  targetKeyword?: string
): string {
  switch (field) {
    case 'title':
      return draft.title ?? '';
    case 'focusKeyword':
      return targetKeyword ?? '';
    case 'seoTitle':
      return draft.seoTitle ?? '';
    case 'seoDescription':
      return draft.seoDescription ?? '';
    case 'shortDescription':
      return draft.shortDescription ?? '';
    case 'description':
      return draft.description ?? '';
  }
}

export function getOriginalFieldValue(
  field: WritableOptimizationFieldKey,
  originalSnapshot: OptimizationDraftFields & { focusKeyword?: string }
): string {
  switch (field) {
    case 'title':
      return originalSnapshot.title ?? '';
    case 'focusKeyword':
      return originalSnapshot.focusKeyword ?? '';
    case 'seoTitle':
      return originalSnapshot.seoTitle ?? '';
    case 'seoDescription':
      return originalSnapshot.seoDescription ?? '';
    case 'shortDescription':
      return originalSnapshot.shortDescription ?? '';
    case 'description':
      return originalSnapshot.description ?? '';
  }
}

/**
 * Computes strictly the allowlisted WP/WC writable fields that:
 * 1. Are supported by the target entity type & detected SEO plugin,
 * 2. Have explicit `approved` decision in `fieldApprovals`,
 * 3. Have a non-empty target value (preventing silent empty-string overwrites), and
 * 4. Differ meaningfully from the original snapshot (excluding `No Change Required`).
 */
export function getEligibleWritableApplyFields(params: {
  entityType: SeoOptimization['entityType'];
  remoteId: number;
  seoPlugin: 'rank_math' | 'yoast' | 'none';
  fieldApprovals?: Partial<Record<OptimizationFieldKey, FieldDecision>>;
  originalSnapshot: OptimizationDraftFields & { focusKeyword?: string };
  originalSnapshotSources?: Partial<Record<WritableOptimizationFieldKey, OriginalValueSource>>;
  optimizedDraft: OptimizationDraftFields;
  targetKeyword?: string;
}): EligibleApplyField[] {
  const {
    entityType,
    remoteId,
    seoPlugin,
    fieldApprovals,
    originalSnapshot,
    originalSnapshotSources,
    optimizedDraft,
    targetKeyword,
  } = params;

  if (!fieldApprovals || Object.keys(fieldApprovals).length === 0) {
    return [];
  }

  const writable = getWritableFieldsForTarget(entityType, seoPlugin, remoteId);
  const eligible: EligibleApplyField[] = [];

  for (const field of writable) {
    if (fieldApprovals[field] !== 'approved') continue;

    const currentOriginalValue = getOriginalFieldValue(field, originalSnapshot);
    const nextValue = getDraftFieldValue(field, optimizedDraft, targetKeyword);
    if (!nextValue.trim()) {
      continue;
    }

    if (
      isFieldNoChangeRequired({
        field,
        originalValue: currentOriginalValue,
        recommendedValue: nextValue,
        originalSource: originalSnapshotSources?.[field],
      })
    ) {
      continue;
    }

    eligible.push({
      field,
      currentOriginalValue,
      nextValue,
    });
  }

  return eligible;
}

export function resetDecisionOnEdit(
  current: Record<OptimizationFieldKey, FieldDecision>,
  field: OptimizationFieldKey
): Record<OptimizationFieldKey, FieldDecision> {
  if (current[field] === 'pending') {
    return current;
  }
  return {
    ...current,
    [field]: 'pending',
  };
}

export function deriveTopLevelDraftStatus(
  decisions: Record<OptimizationFieldKey, FieldDecision>,
  noChangeFields: ReadonlySet<OptimizationFieldKey> = new Set()
): 'pending_review' | 'approved' | 'rejected' {
  const actionable = ALL_OPTIMIZATION_FIELDS.filter((f) => !noChangeFields.has(f));
  const anyApproved = actionable.some((f) => decisions[f] === 'approved');
  if (anyApproved) return 'approved';
  const allRejected =
    actionable.length > 0 && actionable.every((f) => decisions[f] === 'rejected');
  if (allRejected) return 'rejected';
  return 'pending_review';
}

export function computeApproveAllDecisions(params: {
  currentDecisions: Record<OptimizationFieldKey, FieldDecision>;
  noChangeFields: ReadonlySet<OptimizationFieldKey>;
  emptySuggestionFields: ReadonlySet<OptimizationFieldKey>;
}): Record<OptimizationFieldKey, FieldDecision> {
  const { currentDecisions, noChangeFields, emptySuggestionFields } = params;
  const next = { ...currentDecisions };
  for (const field of ALL_OPTIMIZATION_FIELDS) {
    if (noChangeFields.has(field) || emptySuggestionFields.has(field)) {
      // Exclude unchanged / empty-suggestion fields rather than falsely marking them approved for publish
      if (next[field] === 'approved') next[field] = 'pending';
      continue;
    }
    next[field] = 'approved';
  }
  return next;
}

export function computeRejectAllDecisions(): Record<OptimizationFieldKey, FieldDecision> {
  return {
    title: 'rejected',
    focusKeyword: 'rejected',
    seoTitle: 'rejected',
    seoDescription: 'rejected',
    shortDescription: 'rejected',
    description: 'rejected',
    headings: 'rejected',
    imageAlt: 'rejected',
    internalLinks: 'rejected',
    faqSchema: 'rejected',
  };
}

export function formatOriginalSourceLabel(source?: OriginalValueSource): string {
  switch (source) {
    case 'wp_entity_title':
      return 'Source: WP / WooCommerce Title';
    case 'wp_entity_content':
      return 'Source: WP / WooCommerce Body';
    case 'wp_entity_excerpt':
      return 'Source: WP / WooCommerce Excerpt';
    case 'rank_math_meta':
      return 'Source: Rank Math Meta';
    case 'yoast_meta':
      return 'Source: Yoast SEO Meta';
    case 'html_h1':
      return 'Source: HTML H1';
    case 'html_title':
      return 'Source: HTML <title>';
    case 'html_meta_description':
      return 'Source: HTML Meta Description';
    case 'html_body_excerpt':
      return 'Source: Live Page Excerpt';
    case 'known_empty':
      return 'Source: Verified Empty on Page';
    case 'unavailable':
      return 'Source: Could Not Retrieve';
    default:
      return 'Source: Legacy Snapshot';
  }
}

export function normalizeComparableUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    return `${parsed.origin.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return rawUrl.trim().replace(/\/+$/, '');
  }
}
