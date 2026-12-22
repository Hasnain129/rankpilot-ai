export type NavSection =
  | 'dashboard'
  | 'website-audit'
  | 'keyword-research'
  | 'rank-tracker'
  | 'on-page-seo'
  | 'article-writer'
  | 'content-calendar'
  | 'content-management'
  | 'content-refresh'
  | 'internal-linking'
  | 'content-gap'
  | 'technical-seo'
  | 'ai-recommendations'
  | 'ai-copilot'
  | 'seo-reports'
  | 'websites'
  | 'search-console'
  | 'ga4-integration'
  | 'profile';

export interface UserProfile {
  uid: string;
  email: string;
  displayName: string;
  companyName?: string;
  role: 'member';
  plan: 'free';
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface Website {
  id: string;
  ownerId: string;
  name: string;
  url: string;
  domain: string;
  industry?: string;
  trackingId: string;
  seoScore: number;
  pagesScanned: number;
  status: 'active' | 'paused';
  lastScannedAt?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface SeoIssue {
  severity: 'critical' | 'warning' | 'passed';
  category: string;
  title: string;
  detail: string;
}

export interface SeoRecommendation {
  priority: string;
  title: string;
  impact: string;
  actionSteps: string;
}

export interface SeoAudit {
  id: string;
  ownerId: string;
  websiteId: string;
  url: string;
  score: number;
  loadTimeMs: number;
  httpStatus: number;
  title: string;
  metaDescription: string;
  h1Count: number;
  h2Count: number;
  h3Count: number;
  wordCount: number;
  totalImages: number;
  missingAltCount: number;
  internalLinks: number;
  externalLinks: number;
  brokenLinksCount: number;
  brokenLinks?: string[];
  hasViewport: boolean;
  hasCanonical: boolean;
  hasOpenGraph: boolean;
  mobileFriendly: boolean;
  redirectChain?: string[];
  redirectCount?: number;
  metaRobots?: string;
  xRobotsTag?: string;
  issues: SeoIssue[];
  recommendations: SeoRecommendation[];
  summary: string;
  createdAt?: unknown;
}

export type CrawledPageType = 'product' | 'category' | 'blog' | 'landing' | 'other';

export interface CrawledPageSummary {
  url: string;
  pageType: CrawledPageType;
  httpStatus: number;
  loadTimeMs: number;
  title: string;
  metaDescription: string;
  h1: string;
  h1Count: number;
  h2Count?: number;
  canonicalUrl: string;
  noindex: boolean;
  redirectChain?: string[];
  redirectCount?: number;
  metaRobots?: string;
  xRobotsTag?: string;
  wordCount: number;
  missingAltCount: number;
  brokenLinksCount: number;
  schemaTypes: string[];
  score: number;
  issuesCount: number;
}

export interface SiteCrawl {
  id: string;
  ownerId: string;
  websiteId: string;
  rootUrl: string;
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
  pages: CrawledPageSummary[];
  siteIssues: Array<{
    severity: 'critical' | 'warning' | 'passed';
    category: string;
    title: string;
    detail: string;
    affectedCount: number;
  }>;
  summary: string;
  createdAt?: unknown;
}

export type KeywordCategory = 'related' | 'long_tail' | 'question' | 'commercial' | 'synonym';

export interface RelatedKeyword {
  keyword: string;
  intent: string;
  competitionEstimate: string;
  rationale: string;
}

export interface LongTailKeyword {
  keyword: string;
  intent: string;
  funnelStage: string;
}

export interface KeywordMetricItem {
  keyword: string;
  category: KeywordCategory;
  intent: string;
  country: string;
  language: string;
  searchVolume: number | null;
  keywordDifficulty: number | null;
  cpc: number | null;
  competition: string | null;
  competitionEstimate: string;
  opportunityScore: number | null;
  opportunityTier: string;
  funnelStage?: string;
  rationale: string;
  dataSource: 'google_ads' | 'dataforseo' | 'ai_estimate';
}

export interface KeywordOpportunityItem {
  keyword: string;
  bucket: 'low_competition_candidate' | 'commercial_buying' | 'ecommerce_priority' | 'informational_blog';
  intent: string;
  whyItWins: string;
  recommendedAssetType: string;
  isVerifiedMetric: boolean;
}

export interface KeywordAssignment {
  keyword: string;
  targetUrl: string;
  pageTitle: string;
  entityType: string;
  assignedAt: string;
}

export interface KeywordCluster {
  clusterName: string;
  pillarTopic: string;
  recommendedPrimaryKeyword?: string;
  suggestedAssetType?: string;
  cannibalizationRisk?: string;
  keywords: string[];
}

export interface ContentIdea {
  title: string;
  format: string;
  targetKeyword: string;
  angle: string;
}

export interface KeywordProject {
  id: string;
  ownerId: string;
  websiteId?: string;
  seedKeyword: string;
  targetMarket?: string;
  country?: string;
  language?: string;
  sourceType?: 'keyword' | 'product' | 'url' | 'category';
  targetUrl?: string;
  relatedKeywords: RelatedKeyword[];
  longTailKeywords: LongTailKeyword[];
  keywordItems?: KeywordMetricItem[];
  synonyms?: string[];
  opportunities?: KeywordOpportunityItem[];
  assignments?: KeywordAssignment[];
  dataNotice?: string;
  clusters: KeywordCluster[];
  contentIdeas: ContentIdea[];
  suggestedTitles: string[];
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface KeywordMappingResult {
  mappings: Array<{
    url: string;
    pageType: string;
    primaryKeyword: string;
    longTailKeywords: string[];
    searchIntent: string;
    competitionEstimate: string;
    opportunityNote: string;
  }>;
  cannibalizationAlerts: Array<{
    competingTopic: string;
    urls: string[];
    severity: string;
    resolutionAdvice: string;
  }>;
  dataNotice: string;
}

export interface CompetitorKeywordAnalysisResult {
  crawledPages: Array<{
    url: string;
    title: string;
    metaDescription: string;
    h1: string;
    wordCount: number;
    error?: string;
  }>;
  discoveredKeywords: Array<{
    keyword: string;
    intent: string;
    foundOnUrl: string;
    opportunityType: string;
    recommendedTargetAsset: string;
    rationale: string;
  }>;
  contentGaps: Array<{
    topic: string;
    competitorAngle: string;
    suggestedTitle: string;
    targetKeyword: string;
  }>;
  dataNotice: string;
}

export interface KeywordProviderStatus {
  id: 'gemini_ai' | 'google_search_console' | 'google_ads' | 'dataforseo' | 'serp_api';
  name: string;
  connected: boolean;
  capability: string;
  pricingTier: string;
  missingEnvVars: string[];
  note: string;
}

export interface WpConnection {
  id: string;
  ownerId: string;
  websiteId: string;
  siteUrl: string;
  wpUsername?: string;
  seoPlugin: 'rank_math' | 'yoast' | 'none';
  hasWpAppPassword: boolean;
  hasWcKeys: boolean;
  status: 'connected' | 'error' | 'disconnected';
  lastSyncAt?: string;
  syncMessage?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface WpEntity {
  id: string;
  ownerId: string;
  websiteId: string;
  remoteId: number;
  entityType: 'product' | 'category' | 'page' | 'post';
  title: string;
  slug?: string;
  url: string;
  status?: string;
  description?: string;
  shortDescription?: string;
  seoTitle?: string;
  seoDescription?: string;
  focusKeyword?: string;
  seoPlugin: 'rank_math' | 'yoast' | 'none';
  imagesCount: number;
  missingAltCount: number;
  lastImportedAt?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface OptimizationDraftFields {
  title?: string;
  seoTitle?: string;
  seoDescription?: string;
  shortDescription?: string;
  description?: string;
  headingSuggestions?: string[];
  imageAltSuggestions?: string[];
}

export type OptimizationFieldKey =
  | 'title'
  | 'focusKeyword'
  | 'seoTitle'
  | 'seoDescription'
  | 'shortDescription'
  | 'description'
  | 'headings'
  | 'imageAlt'
  | 'internalLinks'
  | 'faqSchema';

export type WritableOptimizationFieldKey =
  | 'title'
  | 'focusKeyword'
  | 'seoTitle'
  | 'seoDescription'
  | 'shortDescription'
  | 'description';

export type AdvisoryOptimizationFieldKey =
  | 'headings'
  | 'imageAlt'
  | 'internalLinks'
  | 'faqSchema';

export type FieldDecision = 'pending' | 'approved' | 'rejected';

export type OriginalValueSource =
  | 'wp_entity_title'
  | 'wp_entity_content'
  | 'wp_entity_excerpt'
  | 'rank_math_meta'
  | 'yoast_meta'
  | 'html_h1'
  | 'html_title'
  | 'html_meta_description'
  | 'html_body_excerpt'
  | 'known_empty'
  | 'unavailable';

export interface SeoOptimization {
  id: string;
  ownerId: string;
  websiteId: string;
  entityId?: string;
  remoteId: number;
  entityType: 'product' | 'category' | 'page' | 'post' | 'url';
  targetUrl: string;
  targetKeyword?: string;
  status: 'pending_review' | 'approved' | 'rejected' | 'applied' | 'rolled_back';
  originalSnapshot: OptimizationDraftFields & { focusKeyword?: string };
  originalSnapshotSources?: Partial<Record<WritableOptimizationFieldKey, OriginalValueSource>>;
  optimizedDraft: OptimizationDraftFields;
  internalLinksSuggested: Array<{ anchorText: string; targetUrl: string; reason: string }>;
  faqSchemaJson?: string;
  aiNotes?: string;
  fieldApprovals?: Partial<Record<OptimizationFieldKey, FieldDecision>>;
  approvalRevision?: number;
  appliedFields?: WritableOptimizationFieldKey[];
  appliedSnapshot?: Partial<Record<WritableOptimizationFieldKey, string>>;
  verifiedScore?: number;
  appliedAt?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface GscSnapshot {
  id: string;
  ownerId: string;
  websiteId: string;
  propertyUrl: string;
  dateRangeStart: string;
  dateRangeEnd: string;
  totalClicks: number;
  totalImpressions: number;
  avgCtr: number;
  avgPosition: number;
  prevClicks: number;
  prevImpressions: number;
  dailySeries: Array<{
    date: string;
    clicks: number;
    impressions: number;
    ctr: number;
    position: number;
  }>;
  topQueries: Array<{
    query: string;
    clicks: number;
    impressions: number;
    ctr: number;
    position: number;
  }>;
  topPages: Array<{
    page: string;
    clicks: number;
    impressions: number;
    ctr: number;
    position: number;
    positionDelta?: number;
  }>;
  topCountries?: Array<{
    country: string;
    clicks: number;
    impressions: number;
    ctr: number;
    position: number;
  }>;
  topDevices?: Array<{
    device: string;
    clicks: number;
    impressions: number;
    ctr: number;
    position: number;
  }>;
  createdAt?: unknown;
}

export interface TrackedKeyword {
  id: string;
  ownerId: string;
  websiteId: string;
  keyword: string;
  targetUrl?: string;
  country: string;
  language: string;
  device: 'desktop' | 'mobile';
  currentPosition: number;
  previousPosition: number;
  bestPosition: number;
  sourceType: 'gsc_verified' | 'serp_api' | 'unverified';
  clicks: number;
  impressions: number;
  history: Array<{ date: string; position: number; source: string }>;
  lastCheckedAt?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type MetricSourceStatus = 'lab' | 'field_crux' | 'unavailable';

export interface TechnicalMetricAvailability {
  lcp: MetricSourceStatus;
  cls: MetricSourceStatus;
  inp: MetricSourceStatus;
  fcp: MetricSourceStatus;
  ttfb: MetricSourceStatus;
}

export interface TechnicalFieldMetrics {
  overallCategory?: string;
  originFallback: boolean;
  lcpMs?: number;
  inpMs?: number;
  cls?: number;
  fcpMs?: number;
  ttfbMs?: number;
}

export interface TechnicalSnapshot {
  id: string;
  ownerId: string;
  websiteId: string;
  url: string;
  strategy: 'mobile' | 'desktop';
  performanceScore: number;
  seoScore: number;
  accessibilityScore: number;
  bestPracticesScore: number;
  lcpMs: number;
  cls: number;
  inpMs: number;
  fcpMs: number;
  ttfbMs: number;
  robotsStatus?: string;
  sitemapStatus?: string;
  opportunities: Array<{ title: string; savings: string; description: string }>;
  createdAt?: unknown;
}

export interface SyncLog {
  id: string;
  ownerId: string;
  websiteId: string;
  channel:
    | 'wordpress'
    | 'woocommerce'
    | 'gsc'
    | 'ga4'
    | 'rank_tracker'
    | 'crawler'
    | 'pagespeed'
    | 'recommendations';
  action: string;
  status: 'success' | 'error' | 'warning';
  detail: string;
  createdAt?: unknown;
}

export type RecommendationCategory =
  | 'technical'
  | 'on_page'
  | 'keyword'
  | 'content'
  | 'internal_linking';

export type RecommendationPriority = 'Critical' | 'High' | 'Medium' | 'Low';
export type RecommendationStatus = 'open' | 'in_progress' | 'resolved' | 'dismissed';

export interface AiSeoRecommendation {
  id: string;
  ownerId: string;
  websiteId: string;
  category: RecommendationCategory;
  priority: RecommendationPriority;
  status: RecommendationStatus;
  affectedPage: string;
  whatIsWrong: string;
  whyItMatters: string;
  howToFix: string;
  expectedBenefit: string;
  sourceBasis: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface AnalyticsSnapshot {
  id: string;
  ownerId: string;
  websiteId: string;
  propertyId: string;
  dateRangeStart: string;
  dateRangeEnd: string;
  totalUsers: number;
  newUsers: number;
  returningUsers: number;
  sessions: number;
  organicSessions: number;
  directSessions: number;
  referralSessions: number;
  campaignSessions: number;
  conversions: number;
  conversionRate: number;
  purchaseRevenue: number;
  hasVerifiedRevenue: boolean;
  trafficSources: Array<{
    channel: string;
    sessions: number;
    users: number;
    conversions: number;
  }>;
  topLandingPages: Array<{
    page: string;
    sessions: number;
    users: number;
    conversions: number;
    revenue: number;
  }>;
  campaignPerformance: Array<{
    campaign: string;
    sourceMedium: string;
    sessions: number;
    conversions: number;
    revenue: number;
  }>;
  dailySeries: Array<{
    date: string;
    sessions: number;
    conversions: number;
    revenue: number;
  }>;
  createdAt?: unknown;
}

export type ArticleStatus =
  | 'draft'
  | 'brief_ready'
  | 'outline_approved'
  | 'generating'
  | 'completed';

export type ArticleType =
  | 'blog_post'
  | 'how_to_guide'
  | 'informational_article'
  | 'listicle'
  | 'product_comparison'
  | 'product_review'
  | 'buying_guide'
  | 'pillar_content';

export type ArticleSearchIntent =
  | 'informational'
  | 'commercial'
  | 'transactional'
  | 'navigational';

export type ArticleTone =
  | 'professional'
  | 'conversational'
  | 'authoritative'
  | 'educational'
  | 'persuasive'
  | 'friendly';

export interface ArticleInternalLinkCandidate {
  title: string;
  url: string;
  entityType: string;
  focusKeyword?: string;
}

export interface ArticleConfiguration {
  websiteId: string | null;
  primaryKeyword: string;
  secondaryKeywords: string[];
  topic: string;
  targetAudience: string;
  country: string;
  language: string;
  searchIntent: ArticleSearchIntent;
  tone: ArticleTone;
  articleType: ArticleType;
  targetWordCount: number;
  brandVoice?: string;
  additionalInstructions?: string;
}

export interface ArticleBrief {
  primaryKeyword: string;
  supportingKeywords: string[];
  semanticKeywords: string[];
  searchIntentAnalysis: string;
  recommendedAngle: string;
  targetAudienceNeeds: string[];
  importantQuestions: string[];
  recommendedWordCount: number;
  suggestedStructureNotes: string[];
  relatedTopics: string[];
  internalLinkingOpportunities: Array<{
    targetUrl: string;
    title: string;
    anchorSuggestion: string;
    reason: string;
  }>;
  aiNotice: string;
}

export interface ArticleOutlineSection {
  id: string;
  heading: string;
  level: 'h2' | 'h3';
  subheadings: string[];
  keyPoints: string;
  estimatedWords: number;
}

export interface ArticleOutline {
  h1Title: string;
  introductionPlan: string;
  sections: ArticleOutlineSection[];
  conclusionPlan: string;
  faqs: Array<{ question: string; answerFocus: string }>;
  approved: boolean;
  approvedAt?: string;
}

export interface ArticleFaqItem {
  question: string;
  answer: string;
}

export interface ArticleSeoMetadata {
  seoTitle: string;
  metaDescription: string;
  slug: string;
  focusKeyword: string;
  suggestedExcerpt: string;
  relatedKeywords: string[];
  faqs: ArticleFaqItem[];
}

export interface ArticleSeoCheck {
  id: string;
  label: string;
  passed: boolean;
  score: number;
  maxScore: number;
  detail: string;
  recommendation?: string;
}

export interface ArticleSeoAnalysis {
  overallScore: number;
  wordCount: number;
  readingTimeMinutes: number;
  keywordOccurrences: number;
  keywordDensityPct: number;
  checks: ArticleSeoCheck[];
  recommendations: string[];
  methodologyNote: string;
}

export interface ArticleGenerationProgress {
  state: 'idle' | 'generating' | 'completed' | 'partial' | 'cancelled' | 'failed';
  completedSections: number;
  totalSections: number;
  currentSectionHeading?: string;
  generatedSectionContents?: Record<string, string>;
  lastError?: string;
}

export type EditorialWorkflowStatus =
  | 'Draft'
  | 'In Progress'
  | 'Ready for Review'
  | 'Changes Requested'
  | 'Approved'
  | 'Scheduled'
  | 'Published'
  | 'Archived';

export interface EditorialReviewMetadata {
  submittedAt?: string;
  submittedByUid?: string;
  submittedByEmail?: string;
  reviewerNotes?: string;
  rejectionReason?: string;
  decisionByUid?: string;
  decisionByEmail?: string;
  decisionAt?: string;
  approvedContentHash?: string;
  approvalInvalidatedAt?: string;
  approvalInvalidatedReason?: string;
  archivedAt?: string;
  archivedPreviousStatus?: EditorialWorkflowStatus;
}

export interface ArticlePublishingPlan {
  plannedDate?: string;
  plannedTime?: string;
  timezone?: string;
  scheduledAt?: string;
  scheduledByUid?: string;
  targetWebsiteId?: string | null;
  wpTargetSlug?: string;
  wpCategories?: string[];
  wpTags?: string[];
  featuredImageUrl?: string;
  featuredImageAlt?: string;
  publishingNotes?: string;
  manualPublishedAt?: string;
  manualPublishedByUid?: string;
  manualPublishedUrl?: string;
}

export interface SeoArticle {
  id: string;
  ownerId: string;
  websiteId: string | null;
  title: string;
  primaryKeyword: string;
  secondaryKeywords: string[];
  configuration: ArticleConfiguration;
  brief: ArticleBrief | null;
  outline: ArticleOutline | null;
  content: string;
  seoMetadata: ArticleSeoMetadata;
  seoAnalysis: ArticleSeoAnalysis;
  wordCount: number;
  status: ArticleStatus;
  revision: number;
  generationProgress: ArticleGenerationProgress;
  idempotencyKey?: string;
  sourceCalendarItemId?: string | null;
  editorialStatus?: EditorialWorkflowStatus;
  editorialReview?: EditorialReviewMetadata;
  publishingPlan?: ArticlePublishingPlan;
  lastContentHash?: string;
  latestRevisionNumber?: number;
  updateTime?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type ArticleRevisionChangeType =
  | 'initial'
  | 'checkpoint'
  | 'significant_edit'
  | 'workflow_transition'
  | 'pre_restore_backup'
  | 'restore';

export interface ArticleRevisionSnapshot {
  id: string;
  ownerId: string;
  articleId: string;
  websiteId: string | null;
  revisionNumber: number;
  articleRevision: number;
  changeType: ArticleRevisionChangeType;
  changeSummary: string;
  contentHash: string;
  actorUid: string;
  actorEmail: string;
  editorialStatus: EditorialWorkflowStatus;
  title: string;
  primaryKeyword: string;
  secondaryKeywords: string[];
  content: string;
  seoMetadata: ArticleSeoMetadata;
  wordCount: number;
  seoScore: number;
  restoredFromRevisionId: string | null;
  createdAt?: unknown;
}

export type EditorialCommentKind =
  | 'comment'
  | 'submit_review'
  | 'request_changes'
  | 'approve'
  | 'reject'
  | 'schedule'
  | 'publish_manual'
  | 'archive'
  | 'restore'
  | 'approval_invalidated';

export interface EditorialComment {
  id: string;
  ownerId: string;
  articleId: string;
  authorUid: string;
  authorEmail: string;
  kind: EditorialCommentKind;
  body: string;
  resultingStatus: EditorialWorkflowStatus;
  createdAt?: unknown;
}

export interface PublishingReadinessCheck {
  id: string;
  category: 'seo' | 'editorial' | 'links_media' | 'publishing';
  label: string;
  passed: boolean;
  blocking: boolean;
  detail: string;
  recommendation?: string;
}

export interface PublishingReadinessResult {
  readyForApproval: boolean;
  readyForPublishingPrep: boolean;
  overallScore: number;
  passedCount: number;
  totalCount: number;
  blockingIssues: string[];
  warnings: string[];
  checks: PublishingReadinessCheck[];
  methodologyNote: string;
}

export interface WordPressInternalLinkCheck {
  href: string;
  anchor: string;
  status: 'verified_catalog' | 'verified_domain' | 'external' | 'unverified_relative';
}

export interface WordPressPublishingPackage {
  articleId: string;
  wpLivePublishingEnabled: false;
  publicationMode: 'draft_package_only';
  targetWebsite: {
    id: string | null;
    name: string;
    url: string;
    wpConnected: boolean;
    wpSiteUrl: string;
    seoPlugin: 'rank_math' | 'yoast' | 'none';
  };
  postPayload: {
    status: 'draft';
    title: string;
    slug: string;
    excerpt: string;
    contentHtml: string;
    categories: string[];
    tags: string[];
    featuredImage: {
      url: string;
      alt: string;
    } | null;
    seoMeta: {
      plugin: 'rank_math' | 'yoast' | 'none';
      seoTitle: string;
      metaDescription: string;
      focusKeyword: string;
      pluginMetaKeys: Record<string, string>;
    };
  };
  verifiedCatalogCategories: Array<{ title: string; slug: string; url: string }>;
  internalLinkChecks: WordPressInternalLinkCheck[];
  readiness: PublishingReadinessResult;
  notice: string;
}

export type CalendarItemStatus =
  | 'Planned'
  | 'In Progress'
  | 'Draft Ready'
  | 'In Review'
  | 'Approved'
  | 'Scheduled'
  | 'Published';

export type CalendarPriority = 'Low' | 'Medium' | 'High' | 'Urgent';

export type CalendarItemOrigin =
  | 'manual'
  | 'ai_plan'
  | 'keyword_research'
  | 'article_writer';

export interface ContentCalendarItem {
  id: string;
  ownerId: string;
  websiteId: string | null;
  title: string;
  description: string;
  primaryKeyword: string;
  secondaryKeywords: string[];
  contentType: ArticleType;
  targetWordCount: number;
  language: string;
  country: string;
  searchIntent: ArticleSearchIntent;
  priority: CalendarPriority;
  status: CalendarItemStatus;
  plannedDate: string;
  deadlineDate: string | null;
  editorialNotes: string;
  clusterName: string;
  origin: CalendarItemOrigin;
  sourceNotice: string;
  linkedArticleId: string | null;
  linkedArticleTitle: string;
  linkedArticleStatus: ArticleStatus | null;
  linkedArticleSeoScore: number | null;
  linkedArticleWordCount: number | null;
  revision: number;
  updateTime?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type AiContentPlanDurationPreset = '7d' | '14d' | '30d' | 'custom';

export interface AiContentPlanRequest {
  websiteId: string | null;
  durationDays: number;
  startDate: string;
  niche: string;
  targetAudience: string;
  country: string;
  language: string;
  goals: string;
  publishingFrequencyPerWeek: number;
  contentTypes: ArticleType[];
  additionalContext?: string;
}

export interface AiContentPlanSuggestion {
  tempId: string;
  title: string;
  description: string;
  primaryKeyword: string;
  secondaryKeywords: string[];
  searchIntent: ArticleSearchIntent;
  recommendedAngle: string;
  contentType: ArticleType;
  targetWordCount: number;
  priority: CalendarPriority;
  recommendedDate: string;
  deadlineDate?: string;
  clusterName: string;
  rationale?: string;
  telemetryBasis: string;
  isVerifiedMetric: false;
  selected: boolean;
  duplicateWarning?: string;
}

export interface AiContentPlanResponse {
  id: string;
  websiteId: string | null;
  websiteName?: string;
  startDate: string;
  endDate: string;
  durationDays: number;
  niche: string;
  language: string;
  country: string;
  generatedAt: string;
  modelUsed: string;
  telemetrySourcesUsed: string[];
  dataNotice: string;
  suggestions: AiContentPlanSuggestion[];
}

// ---------------------------------------------------------------------------
// Phase 2.1: AI SEO Copilot Types
// ---------------------------------------------------------------------------

export type CopilotVerificationType =
  | 'verified_data'
  | 'deterministic_calc'
  | 'ai_analysis'
  | 'inferred_opportunity'
  | 'missing_evidence';

export type CopilotActionModuleTarget =
  | 'website-audit'
  | 'technical-seo'
  | 'keyword-research'
  | 'on-page-seo'
  | 'article-writer'
  | 'content-calendar'
  | 'content-management'
  | 'content-refresh'
  | 'internal-linking'
  | 'content-gap'
  | 'seo-reports'
  | 'search-console'
  | 'ga4-integration'
  | 'rank-tracker';

export type CopilotActionPriority = 'Critical' | 'High' | 'Medium' | 'Low';
export type CopilotActionEffort = 'Low' | 'Medium' | 'High';
export type CopilotPlanPeriod = '7d' | '30d' | '90d' | 'custom';

export interface CopilotActionPrefill {
  keyword?: string;
  topic?: string;
  targetUrl?: string;
  primaryKeyword?: string;
  title?: string;
  contentType?: ArticleType;
}

export interface CopilotEvidenceItem {
  sourceModule: string;
  websiteOrTarget: string;
  observedMetric: string;
  collectedAtOrPeriod: string;
  verificationType: CopilotVerificationType;
  limitation?: string;
}

export interface CopilotActionPlanItem {
  id: string;
  title: string;
  explanation: string;
  evidence: string;
  verificationType: CopilotVerificationType;
  priority: CopilotActionPriority;
  estimatedEffort: CopilotActionEffort;
  expectedBenefit: string;
  targetUrlOrKeyword: string;
  suggestedDeadline: string;
  targetModule: CopilotActionModuleTarget;
  actionLabel: string;
  prefill?: CopilotActionPrefill;
}

export interface CopilotModuleAction {
  id: string;
  label: string;
  description: string;
  targetModule: CopilotActionModuleTarget;
  targetUrlOrKeyword?: string;
  requiresConfirmation: true;
  prefill?: CopilotActionPrefill;
}

export interface CopilotConversation {
  id: string;
  ownerId: string;
  websiteId: string | null;
  websiteName: string;
  websiteDomain: string;
  title: string;
  messageCount: number;
  lastMessagePreview: string;
  activePlanPeriod: CopilotPlanPeriod;
  revision: number;
  updateTime?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface CopilotMessage {
  id: string;
  ownerId: string;
  conversationId: string;
  websiteId: string | null;
  role: 'user' | 'assistant';
  content: string;
  idempotencyKey: string;
  evidence: CopilotEvidenceItem[];
  actionPlan: CopilotActionPlanItem[];
  suggestedFollowUps: string[];
  moduleActions: CopilotModuleAction[];
  dataLimitations: string[];
  modelUsed: string;
  verificationNotice: string;
  revision: number;
  updateTime?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface CopilotContextModuleStatus {
  module: string;
  label: string;
  status: 'connected' | 'stale' | 'missing';
  recordCount: number;
  freshnessLabel: string;
  summary: string;
}

export interface CopilotWebsiteContextOverview {
  websiteId: string | null;
  websiteName: string;
  websiteDomain: string;
  websiteUrl: string;
  generatedAt: string;
  connectedCount: number;
  missingModules: string[];
  modules: CopilotContextModuleStatus[];
  notice: string;
}

// ---------------------------------------------------------------------------
// Phase 2.2: Advanced Search Console & Ranking Monitoring Types
// ---------------------------------------------------------------------------

export type GscSearchType = 'web' | 'image' | 'video' | 'news';
export type GscDatePreset = '7d' | '28d' | '90d' | 'custom';
export type GscChartGranularity = 'daily' | 'weekly' | 'monthly';

export interface GscPropertyMapping {
  id: string;
  ownerId: string;
  websiteId: string;
  propertyUrl: string;
  propertyType: 'domain' | 'url_prefix';
  permissionLevel: string;
  defaultSearchType: GscSearchType;
  syncStatus: 'idle' | 'synced' | 'partial' | 'error' | 'stale';
  lastSyncedAt: string;
  lastSyncStartDate: string;
  lastSyncEndDate: string;
  lastError: string;
  revision: number;
  updateTime?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface GscDimensionFilters {
  country: string;
  device: '' | 'DESKTOP' | 'MOBILE' | 'TABLET';
  queryContains: string;
  pageContains: string;
}

export interface GscDailyMetricPoint {
  date: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

export type GscQueryStatusTag = 'gainer' | 'loser' | 'new' | 'missing_recent' | 'stable';

export interface GscQueryMonitorRow {
  query: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
  prevClicks: number | null;
  prevImpressions: number | null;
  prevCtr: number | null;
  prevPosition: number | null;
  positionDelta: number | null; // positive = improved (moved toward #1)
  clickDelta: number | null;
  primaryPage: string;
  statusTag: GscQueryStatusTag;
}

export interface GscPagePerformanceRow {
  page: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
  prevClicks: number | null;
  prevImpressions: number | null;
  prevCtr: number | null;
  prevPosition: number | null;
  positionDelta: number | null;
  clickDelta: number | null;
  topQueries: Array<{
    query: string;
    clicks: number;
    impressions: number;
    ctr: number;
    position: number;
  }>;
}

export interface GscQueryPagePair {
  query: string;
  page: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

export interface GscPositionBuckets {
  top3: number;
  top4to10: number;
  top11to20: number;
  top21to100: number;
  totalRanked: number;
}

export interface GscHistoricalSnapshot {
  id: string;
  ownerId: string;
  websiteId: string;
  propertyUrl: string;
  searchType: GscSearchType;
  datePreset: GscDatePreset;
  dateRangeStart: string;
  dateRangeEnd: string;
  prevRangeStart: string;
  prevRangeEnd: string;
  yoyRangeStart: string;
  yoyRangeEnd: string;
  filters: GscDimensionFilters;
  totalClicks: number;
  totalImpressions: number;
  weightedCtr: number;
  weightedAvgPosition: number;
  prevClicks: number | null;
  prevImpressions: number | null;
  prevWeightedCtr: number | null;
  prevWeightedAvgPosition: number | null;
  yoyClicks: number | null;
  yoyImpressions: number | null;
  yoyWeightedCtr: number | null;
  yoyWeightedAvgPosition: number | null;
  dailySeries: GscDailyMetricPoint[];
  topQueries: GscQueryMonitorRow[];
  topPages: GscPagePerformanceRow[];
  topCountries: Array<{
    country: string;
    clicks: number;
    impressions: number;
    ctr: number;
    position: number;
  }>;
  topDevices: Array<{
    device: string;
    clicks: number;
    impressions: number;
    ctr: number;
    position: number;
  }>;
  queryPagePairs: GscQueryPagePair[];
  positionBuckets: GscPositionBuckets;
  dataFreshness: 'fresh' | 'delayed_normal' | 'stale' | 'partial';
  reportingDelayNote: string;
  partialWarnings: string[];
  syncedAt: string;
  createdAt?: unknown;
}

export type GscOpportunityType =
  | 'high_impressions_low_ctr'
  | 'approaching_page_1'
  | 'position_decline'
  | 'click_decline'
  | 'growing_keyword'
  | 'underperforming_page'
  | 'high_impression_low_click_page'
  | 'candidate_cannibalization';

export interface GscOpportunityThresholds {
  minImpressionsCtr: number;
  maxCtrPct: number;
  pageOneMinPosition: number;
  pageOneMaxPosition: number;
  minImpressionsPageOne: number;
  positionDropDelta: number;
  minImpressionsDrop: number;
  clickDropPct: number;
  minPrevClicksForDrop: number;
  growingClickGainPct: number;
  minCurrentClicksGrowing: number;
  cannibalizationMinImpressionsPerPage: number;
}

export interface GscOpportunity {
  id: string;
  type: GscOpportunityType;
  label: string;
  severity: 'High' | 'Medium' | 'Low';
  targetKind: 'query' | 'page' | 'query_group';
  query?: string;
  page?: string;
  competingPages?: Array<{ page: string; clicks: number; impressions: number; ctr: number; position: number }>;
  impressions: number;
  clicks: number;
  ctr: number;
  position: number;
  deltaLabel: string;
  comparisonPeriod: string;
  evidenceSummary: string;
  limitationNote: string;
  recommendedAction: string;
  suggestedTargetModule: 'on-page-seo' | 'article-writer' | 'website-audit' | 'content-management' | 'rank-tracker';
}

export type GscAlertType =
  | 'traffic_decline'
  | 'position_decline'
  | 'ctr_decline'
  | 'page_deterioration'
  | 'growing_opportunity'
  | 'stale_data'
  | 'integration_error';

export type GscAlertSeverity = 'Critical' | 'High' | 'Medium' | 'Low' | 'Info';
export type GscAlertStatus = 'unread' | 'read' | 'acknowledged' | 'dismissed' | 'resolved';

export interface GscPerformanceAlert {
  id: string;
  ownerId: string;
  websiteId: string;
  snapshotId: string;
  alertType: GscAlertType;
  severity: GscAlertSeverity;
  status: GscAlertStatus;
  dedupKey: string;
  title: string;
  summary: string;
  targetQuery: string;
  targetPage: string;
  comparisonPeriod: string;
  evidence: {
    currentValue: number | null;
    previousValue: number | null;
    deltaLabel: string;
    impressions: number;
    clicks: number;
    position: number;
    ctr: number;
  };
  recommendedAction: string;
  targetModule: 'search-console' | 'rank-tracker' | 'on-page-seo' | 'website-audit' | 'article-writer' | 'content-calendar' | 'content-gap';
  detectedAt: string;
  resolvedAt: string | null;
  revision: number;
  updateTime?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

// ---------------------------------------------------------------------------
// Phase 3.1: Content Refresh Automation Types
// ---------------------------------------------------------------------------

export type ContentRefreshStatus =
  | 'identified'
  | 'planned'
  | 'in_progress'
  | 'ready_for_review'
  | 'approved'
  | 'completed'
  | 'dismissed';

export type ContentRefreshDecaySignalType =
  | 'click_decline'
  | 'impression_decline'
  | 'position_decline'
  | 'ctr_underperformance'
  | 'former_winner_loss'
  | 'aging_content'
  | 'low_engagement_high_impression'
  | 'onpage_quality_gap'
  | 'keyword_gap_opportunity';

export type ContentRefreshPriorityTier = 'Critical' | 'High' | 'Medium' | 'Low';
export type ContentRefreshEffortLevel = 'Low' | 'Medium' | 'High';
export type ContentRefreshDataQuality = 'complete' | 'partial' | 'gsc_missing' | 'no_baseline' | 'no_dates';

export interface ContentDecayThresholds {
  minPrevClicksForDrop: number;
  clickDropPct: number;
  minPrevImpressionsForDrop: number;
  impressionDropPct: number;
  positionDropDelta: number;
  minImpressionsForCtrGap: number;
  maxCtrPctForGap: number;
  staleAgeDays: number;
  minPostRefreshDays: number;
}

export interface ContentRefreshDecaySignal {
  type: ContentRefreshDecaySignalType;
  label: string;
  severity: ContentRefreshPriorityTier;
  metricObserved: string;
  comparisonPeriod: string;
  evidenceSource: 'gsc' | 'ga4' | 'audit' | 'crawl' | 'wordpress' | 'keyword_research' | 'article_writer';
  isVerifiedData: boolean;
}

export interface ContentRefreshPriorityBreakdown {
  totalScore: number; // 0-100 deterministic score
  priorityTier: ContentRefreshPriorityTier;
  effortLevel: ContentRefreshEffortLevel;
  trafficDeclineScore: number; // 0-35
  impressionUpsideScore: number; // 0-20
  pageImportanceScore: number; // 0-20
  contentQualityScore: number; // 0-15
  freshnessRiskScore: number; // 0-10
  rationale: string;
  methodologyNote: string;
}

export interface ContentRefreshCandidate {
  candidateKey: string;
  websiteId: string;
  websiteName: string;
  websiteDomain: string;
  targetUrl: string;
  title: string;
  primaryKeyword: string;
  secondaryKeywords: string[];
  sourceType: 'wordpress' | 'article' | 'crawl' | 'audit' | 'gsc';
  sourceEntityId: string | null;
  linkedArticleId: string | null;
  lastPublishedOrUpdatedAt: string | null;
  ageDays: number | null;
  currentClicks: number | null;
  prevClicks: number | null;
  clickDeltaPct: number | null;
  currentImpressions: number | null;
  prevImpressions: number | null;
  impressionDeltaPct: number | null;
  currentPosition: number | null;
  prevPosition: number | null;
  positionDelta: number | null; // positive = improved, negative = dropped
  currentCtr: number | null;
  prevCtr: number | null;
  ga4Sessions: number | null;
  ga4Conversions: number | null;
  auditScore: number | null;
  wordCount: number | null;
  comparisonPeriod: string;
  dataQuality: ContentRefreshDataQuality;
  signals: ContentRefreshDecaySignal[];
  priority: ContentRefreshPriorityBreakdown;
  limitations: string[];
  existingTaskId: string | null;
  existingTaskStatus: ContentRefreshStatus | null;
}

export interface ContentRefreshOriginalSnapshot {
  capturedAt: string;
  sourceType: 'wordpress' | 'article' | 'crawl' | 'audit' | 'gsc' | 'live_fetch' | 'manual';
  sourceEntityId: string | null;
  title: string;
  seoTitle: string;
  metaDescription: string;
  slug: string;
  headings: string[];
  contentMarkdown: string;
  contentHtml: string;
  wordCount: number;
  seoScore: number;
  publishedOrModifiedAt: string | null;
}

export type ContentRefreshSectionDecision = 'pending' | 'accepted' | 'rejected';

export interface ContentRefreshSectionSuggestion {
  id: string;
  sectionTitle: string;
  changeCategory:
    | 'content_expansion'
    | 'outdated_info'
    | 'title_meta'
    | 'heading_structure'
    | 'readability'
    | 'faq'
    | 'internal_linking'
    | 'cta_intent';
  reason: string;
  originalSnippet: string;
  proposedContent: string;
  decision: ContentRefreshSectionDecision;
  isAiGenerated: true;
  updatedAt: string;
}

export interface ContentRefreshProposedDraft {
  title: string;
  seoTitle: string;
  metaDescription: string;
  slug: string;
  primaryKeyword: string;
  secondaryKeywords: string[];
  contentMarkdown: string;
  contentHtml: string;
  wordCount: number;
  seoScore: number;
  summaryOfChanges: string;
  contentGaps: string[];
  intentAlignmentNotes: string[];
  outdatedSectionFlags: string[];
  internalLinkSuggestions: Array<{
    anchorText: string;
    targetUrl: string;
    targetTitle: string;
    verifiedInWorkspace: boolean;
  }>;
  modelUsed: string;
  analyzedAt: string;
}

export interface ContentRefreshPostMetricsWindow {
  baselinePeriodStart: string;
  baselinePeriodEnd: string;
  baselineClicks: number | null;
  baselineImpressions: number | null;
  baselineCtr: number | null;
  baselinePosition: number | null;
  postPeriodStart: string | null;
  postPeriodEnd: string | null;
  postClicks: number | null;
  postImpressions: number | null;
  postCtr: number | null;
  postPosition: number | null;
  clicksDelta: number | null;
  impressionsDelta: number | null;
  ctrDeltaPp: number | null;
  positionDelta: number | null;
  daysSinceCompletion: number | null;
  status: 'pending_completion' | 'insufficient_window' | 'no_post_snapshot' | 'measured';
  comparisonNote: string;
  limitations: string[];
  evaluatedAt: string;
}

export interface ContentRefreshAuditTrailEntry {
  id: string;
  actorUid: string;
  actorEmail: string;
  action:
    | 'created'
    | 'analyzed'
    | 'section_decision'
    | 'draft_edited'
    | 'submitted_for_review'
    | 'approved'
    | 'approval_invalidated'
    | 'completed'
    | 'dismissed'
    | 'reopened'
    | 'restored_revision'
    | 'linked_calendar'
    | 'linked_article'
    | 'post_metrics_checked'
    | 'exported';
  summary: string;
  resultingStatus: ContentRefreshStatus;
  createdAt: string;
}

export interface ContentRefreshTask {
  id: string;
  ownerId: string;
  websiteId: string;
  websiteName: string;
  websiteDomain: string;
  targetUrl: string;
  candidateKey: string;
  idempotencyKey: string;
  title: string;
  primaryKeyword: string;
  secondaryKeywords: string[];
  status: ContentRefreshStatus;
  signals: ContentRefreshDecaySignal[];
  priority: ContentRefreshPriorityBreakdown;
  dataQuality: ContentRefreshDataQuality;
  limitations: string[];
  originalSnapshot: ContentRefreshOriginalSnapshot;
  proposedRefresh: ContentRefreshProposedDraft | null;
  sectionSuggestions: ContentRefreshSectionSuggestion[];
  beforeSeoScore: number;
  afterSeoScore: number;
  humanApproved: boolean;
  approvedByUid: string | null;
  approvedByEmail: string | null;
  approvedAt: string | null;
  approvedContentHash: string | null;
  completedAt: string | null;
  linkedCalendarItemId: string | null;
  linkedArticleId: string | null;
  postRefreshMetrics: ContentRefreshPostMetricsWindow | null;
  auditTrail: ContentRefreshAuditTrailEntry[];
  latestRevisionNumber: number;
  revision: number;
  updateTime?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type ContentRefreshRevisionChangeType =
  | 'initial'
  | 'ai_analysis'
  | 'manual_edit'
  | 'section_apply'
  | 'approved'
  | 'completed'
  | 'pre_restore_backup'
  | 'restore';

export interface ContentRefreshRevision {
  id: string;
  ownerId: string;
  taskId: string;
  websiteId: string;
  revisionNumber: number;
  taskRevision: number;
  changeType: ContentRefreshRevisionChangeType;
  changeSummary: string;
  contentHash: string;
  actorUid: string;
  actorEmail: string;
  status: ContentRefreshStatus;
  title: string;
  seoTitle: string;
  metaDescription: string;
  slug: string;
  contentMarkdown: string;
  wordCount: number;
  seoScore: number;
  restoredFromRevisionId: string | null;
  createdAt?: unknown;
}

// ---------------------------------------------------------------------------
// Phase 3.2: Internal Linking Automation Types
// ---------------------------------------------------------------------------

export type InternalLinkStatus =
  | 'identified'
  | 'suggested'
  | 'in_review'
  | 'approved'
  | 'rejected'
  | 'prepared'
  | 'dismissed';

export type InternalLinkPriorityTier = 'Critical' | 'High' | 'Medium' | 'Low';
export type InternalLinkCoverageStatus = 'complete' | 'partial' | 'catalog_only' | 'not_crawled';

export type InternalLinkIssueType =
  | 'broken_link'
  | 'redirect_link'
  | 'redirect_chain'
  | 'orphan_candidate'
  | 'low_inbound'
  | 'low_outbound'
  | 'excessive_outbound'
  | 'excessive_exact_anchor'
  | 'self_link'
  | 'non_canonical_target';

export type InternalLinkVerificationType =
  | 'verified_crawl_data'
  | 'deterministic_calc'
  | 'ai_suggestion'
  | 'incomplete_crawl_warning';

export interface InternalLinkEdge {
  id: string;
  sourceUrl: string;
  destinationUrl: string;
  rawHref: string;
  anchorText: string;
  normalizedAnchor: string;
  positionContext: 'nav' | 'header' | 'body' | 'sidebar' | 'footer' | 'unknown';
  rel: string;
  isNofollow: boolean;
  isImageLink: boolean;
  isSelfLink: boolean;
  targetHttpStatus: number | null;
  redirectTargetUrl: string | null;
  redirectHops: number;
  isBroken: boolean;
  isRedirecting: boolean;
  canonicalDestinationUrl: string | null;
  observedVia: 'live_crawl' | 'workspace_snapshot';
}

export interface InternalLinkNode {
  url: string;
  normalizedUrl: string;
  canonicalUrl: string | null;
  title: string;
  entityType: 'landing' | 'product' | 'category' | 'blog' | 'post' | 'page' | 'other';
  sourceModules: string[];
  httpStatus: number | null;
  inboundCount: number;
  outboundCount: number;
  uniqueInboundSources: number;
  uniqueOutboundTargets: number;
  clickDepth: number | null;
  isReachableFromRoot: boolean;
  isOrphanCandidate: boolean;
  orphanConfidence: 'high_observed' | 'partial_crawl_candidate' | 'uncrawled_unknown';
  isBroken: boolean;
  isRedirecting: boolean;
  redirectTargetUrl: string | null;
  insufficientInbound: boolean;
  insufficientOutbound: boolean;
  wordCount: number | null;
  gscClicks: number | null;
  gscImpressions: number | null;
  gscPosition: number | null;
  topAnchorsIn: Array<{ anchor: string; count: number }>;
  crawlObserved: boolean;
}

export interface InternalLinkIssueRecord {
  id: string;
  type: InternalLinkIssueType;
  severity: InternalLinkPriorityTier;
  sourceUrl: string;
  destinationUrl: string;
  detail: string;
  observedEvidence: string;
  recommendedFix: string;
  limitationNote: string;
}

export interface InternalLinkTopicalClusterEdge {
  topicCluster: string;
  sourceUrl: string;
  destinationUrl: string;
  sharedKeywords: string[];
  verifiedLinkExists: boolean;
  suggestedCount: number;
}

export interface InternalLinkGraphBoundedSummary {
  websiteId: string;
  websiteName: string;
  websiteDomain: string;
  snapshotId: string | null;
  analyzedAt: string;
  coverageStatus: InternalLinkCoverageStatus;
  coverageNote: string;
  totalNodes: number;
  crawledNodes: number;
  totalEdges: number;
  orphanCandidatesCount: number;
  brokenLinksCount: number;
  redirectingLinksCount: number;
  lowInboundCount: number;
  lowOutboundCount: number;
  hubPages: Array<{
    url: string;
    title: string;
    inboundCount: number;
    outboundCount: number;
    clickDepth: number | null;
  }>;
  topicalEdges: InternalLinkTopicalClusterEdge[];
  underlinkedTargets: Array<{
    url: string;
    title: string;
    inboundCount: number;
    gscImpressions: number | null;
    clickDepth: number | null;
  }>;
}

export interface InternalLinkGraphSummaryStats {
  totalPages: number;
  totalCatalogPages: number;
  crawledPagesCount: number;
  totalInternalLinks: number;
  totalInternalEdges: number;
  uniqueInternalEdges: number;
  orphanCandidateCount: number;
  orphanCandidatesCount: number;
  brokenInternalLinkCount: number;
  brokenLinksCount: number;
  redirectingInternalLinkCount: number;
  redirectingLinksCount: number;
  lowInboundCount: number;
  lowOutboundCount: number;
  averageClickDepth: number | null;
  maxClickDepth: number | null;
  coverageNote: string;
  sourceModulesUsed: string[];
  partialWarnings: string[];
}

export interface InternalLinkGraphAnalysis {
  id: string;
  ownerId: string;
  websiteId: string;
  websiteName: string;
  websiteDomain: string;
  rootUrl: string;
  idempotencyKey: string;
  coverageStatus: InternalLinkCoverageStatus;
  crawlAttempted: boolean;
  crawlPagesScanned: number;
  crawlPageLimit: number;
  dataFreshness: 'fresh' | 'recent' | 'stale' | 'unknown';
  analyzedAt: string;
  limitations: string[];
  summary: InternalLinkGraphSummaryStats;
  nodes: InternalLinkNode[];
  edges: InternalLinkEdge[];
  issues: InternalLinkIssueRecord[];
  topicalSummary: InternalLinkTopicalClusterEdge[];
  revision: number;
  updateTime?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface InternalLinkOpportunityBreakdown {
  totalScore: number;
  priorityTier: InternalLinkPriorityTier;
  topicalRelevanceScore: number;
  coverageGapScore: number;
  destinationImportanceScore: number;
  gscEvidenceScore: number;
  anchorDiversityScore: number;
  repetitionPenalty: number;
  rationale: string;
  methodologyNote: string;
}

export interface InternalLinkCandidateOpportunity {
  candidateKey: string;
  websiteId: string;
  sourceUrl: string;
  sourceTitle: string;
  sourceEntityType: string;
  destinationUrl: string;
  destinationTitle: string;
  destinationEntityType: string;
  suggestedAnchor: string;
  placementSummary: string;
  topicalRelevanceReason: string;
  sharedTerms: string[];
  priority: InternalLinkOpportunityBreakdown;
  evidenceSources: string[];
  limitations: string[];
  existingRecommendationId: string | null;
  existingStatus: InternalLinkStatus | null;
}

export interface InternalLinkAuditEntry {
  id: string;
  actorUid: string;
  actorEmail: string;
  action:
    | 'created'
    | 'ai_suggested'
    | 'draft_edited'
    | 'anchor_edited'
    | 'accepted'
    | 'rejected'
    | 'approved'
    | 'approval_invalidated'
    | 'prepared'
    | 'dismissed'
    | 'reopened'
    | 'restored_revision'
    | 'verified_on_crawl'
    | 'exported';
  summary: string;
  resultingStatus: InternalLinkStatus;
  createdAt: string;
}

export interface InternalLinkRecommendation {
  id: string;
  ownerId: string;
  websiteId: string;
  websiteName: string;
  websiteDomain: string;
  graphId: string | null;
  pairKey: string;
  idempotencyKey: string;
  sourceUrl: string;
  sourceTitle: string;
  sourceArticleId: string | null;
  sourceWpEntityId: string | null;
  sourceWpRemoteId: number | null;
  sourceWpEntityType: 'product' | 'category' | 'page' | 'post' | null;
  destinationUrl: string;
  destinationTitle: string;
  destinationVerifiedInCatalog: boolean;
  anchorText: string;
  originalAnchorText: string;
  suggestedPlacement: string;
  contextSnippet: string;
  topicalRelevanceReason: string;
  priorityTier: InternalLinkPriorityTier;
  opportunityScore: number;
  opportunityBreakdown: InternalLinkOpportunityBreakdown;
  evidence: string[];
  limitations: string[];
  status: InternalLinkStatus;
  originalContentSnapshot: string;
  proposedContentMarkdown: string;
  proposedContentHtml: string;
  humanApproved: boolean;
  approvedByUid: string | null;
  approvedByEmail: string | null;
  approvedAt: string | null;
  approvedContentHash: string | null;
  preparedAt: string | null;
  isAppliedOnLiveSite: boolean;
  liveVerificationNote: string;
  modelUsed: string;
  auditTrail: InternalLinkAuditEntry[];
  latestRevisionNumber: number;
  revision: number;
  updateTime?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type InternalLinkRevisionChangeType =
  | 'initial'
  | 'ai_suggestion'
  | 'manual_edit'
  | 'anchor_edit'
  | 'accepted'
  | 'rejected'
  | 'approved'
  | 'prepared'
  | 'pre_restore_backup'
  | 'restore';

export interface InternalLinkRevision {
  id: string;
  ownerId: string;
  recommendationId: string;
  websiteId: string;
  revisionNumber: number;
  recommendationRevision: number;
  changeType: InternalLinkRevisionChangeType;
  changeSummary: string;
  contentHash: string;
  actorUid: string;
  actorEmail: string;
  status: InternalLinkStatus;
  sourceUrl: string;
  destinationUrl: string;
  anchorText: string;
  proposedContentMarkdown: string;
  restoredFromRevisionId: string | null;
  createdAt?: unknown;
}

// ---------------------------------------------------------------------------
// Competitor Analysis & Phase 3.3: Content Gap & Topical Authority Types
// ---------------------------------------------------------------------------

export interface CompetitorCrawledPage {
  url: string;
  title?: string;
  h1?: string;
  metaDescription?: string;
  wordCount?: number;
  statusCode?: number;
  topics?: string[];
  headings?: string[];
}

export interface CompetitorAnalysis {
  id: string;
  ownerId: string;
  websiteId: string;
  competitorDomain: string;
  competitorUrl: string;
  notes?: string;
  lastAnalyzedAt?: string;
  crawledPages: CompetitorCrawledPage[];
  discoveredKeywords: string[];
  keywordOverlapCount: number;
  keywordGaps: Array<string | { keyword: string; reason?: string; sourceUrl?: string }>;
  contentOpportunities: Array<string | { title: string; topic?: string; reason?: string; sourceUrl?: string }>;
  estimatedVisibilityScore: number;
  dataNotice: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type ContentGapCoverageState = 'covered' | 'partially_covered' | 'missing' | 'unknown';

export type ContentGapEvidenceBasis =
  | 'verified_workspace'
  | 'gsc_verified'
  | 'keyword_research'
  | 'competitor_crawled'
  | 'competitor_saved'
  | 'content_pipeline'
  | 'inferred_ai'
  | 'insufficient_evidence';

export type ContentGapType =
  | 'missing_topic'
  | 'partial_coverage'
  | 'thin_content'
  | 'keyword_gap'
  | 'competitor_gap'
  | 'supporting_cluster'
  | 'pillar_candidate'
  | 'refresh_opportunity'
  | 'internal_link_gap';

export type ContentGapPriorityTier = 'Critical' | 'High' | 'Medium' | 'Low';

export type ContentGapRecommendationStatus =
  | 'suggested'
  | 'accepted'
  | 'rejected'
  | 'scheduled'
  | 'drafted'
  | 'dismissed';

export type ContentGapStrategyHorizon = '30d' | '60d' | '90d';

export type ContentGapDataFreshness = 'fresh' | 'recent' | 'stale' | 'unknown';

export type ContentGapCrawlCoverageStatus = 'complete' | 'partial' | 'catalog_only' | 'not_crawled';

export interface ContentGapScoreDimension {
  key: 'cluster_breadth' | 'keyword_alignment' | 'content_depth' | 'internal_linking';
  label: string;
  score: number;
  maxScore: number;
  weightPct: number;
  observedBasis: string;
  missingDataPenaltyNote?: string;
}

export interface ContentGapCoverageScore {
  overallScore: number;
  indicatorLabel: string;
  isOfficialGoogleMetric: false;
  disclaimer: string;
  confidence: 'high' | 'medium' | 'low';
  dimensions: ContentGapScoreDimension[];
  knownLimitations: string[];
}

export interface ContentGapExistingPage {
  url: string;
  normalizedUrl: string;
  title: string;
  source: 'crawl' | 'audit' | 'wp_catalog' | 'article' | 'gsc';
  wordCount: number;
  primaryKeyword: string;
  status?: string;
  inboundInternalLinks: number | null;
  outboundInternalLinks: number | null;
  clicks?: number | null;
  impressions?: number | null;
  avgPosition?: number | null;
  lastSeenAt?: string;
}

export interface ContentGapCompetitorEvidence {
  competitorDomain: string;
  competitorUrl: string;
  collectedAt: string;
  sourceType: 'saved_competitor_analysis' | 'live_competitor_crawl';
  pagesCrawled: number;
  topicsDiscovered: string[];
  missingOnOwnSite: string[];
  limitations: string[];
}

export interface ContentGapItem {
  id: string;
  topicKey: string;
  topic: string;
  primaryKeyword: string;
  suggestedClusterName: string;
  gapType: ContentGapType;
  coverageState: ContentGapCoverageState;
  searchIntent: ArticleSearchIntent;
  recommendedAssetType: ArticleType;
  priorityTier: ContentGapPriorityTier;
  priorityScore: number;
  evidenceBasis: ContentGapEvidenceBasis;
  evidenceNotes: string[];
  existingUrls: string[];
  competitorUrls: string[];
  duplicateWarnings: string[];
  limitationNote: string;
  gscImpressions: number | null;
  gscClicks: number | null;
  gscPosition: number | null;
}

export interface ContentGapAnalysisSummary {
  totalVerifiedPages: number;
  totalGaps: number;
  coveredTopicsCount: number;
  partialTopicsCount: number;
  missingTopicsCount: number;
  unknownTopicsCount: number;
  keywordOpportunityCount: number;
  competitorEvidenceCount: number;
  competitorGapCount: number;
  activeRefreshTaskCount: number;
  orphanOrWeakLinkCount: number;
  duplicateWarningCount: number;
  sourceModulesUsed: string[];
  missingModules: string[];
}

export interface ContentGapAnalysis {
  id: string;
  ownerId: string;
  websiteId: string;
  websiteName: string;
  websiteDomain: string;
  idempotencyKey: string;
  coverageStatus: ContentGapCrawlCoverageStatus;
  crawlPagesScanned: number;
  dataFreshness: ContentGapDataFreshness;
  analyzedAt: string;
  limitations: string[];
  coverageScore: ContentGapCoverageScore;
  summary: ContentGapAnalysisSummary;
  existingPages: ContentGapExistingPage[];
  gaps: ContentGapItem[];
  competitorEvidence: ContentGapCompetitorEvidence[];
  revision: number;
  updateTime?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface TopicClusterInternalLinkStatus {
  totalSupporting: number;
  linkedToPillarCount: number;
  pillarToSupportingCount: number;
  missingInternalLinksCount: number;
}

export interface TopicClusterSupportingPage {
  id: string;
  topic: string;
  primaryKeyword: string;
  searchIntent: string;
  coverageState: ContentGapCoverageState;
  evidenceBasis: string;
  existingUrl: string | null;
  existingTitle: string;
  linkedArticleId: string | null;
  linkedCalendarItemId: string | null;
  incomingInternalLinks: number | null;
  outgoingToPillar: boolean;
  outgoingFromPillar: boolean;
  recommendedAction: string;
}

export interface TopicCluster {
  id: string;
  ownerId: string;
  websiteId: string;
  websiteName: string;
  websiteDomain: string;
  analysisId: string | null;
  clusterKey: string;
  idempotencyKey: string;
  name: string;
  pillarTopic: string;
  primaryKeyword: string;
  secondaryKeywords: string[];
  searchIntent: ArticleSearchIntent;
  coverageState: ContentGapCoverageState;
  coverageRatio: number;
  pillarPageUrl: string | null;
  pillarPageTitle: string;
  pillarPageStatus: 'verified_existing' | 'missing' | 'unknown' | 'planned' | 'planned_calendar' | 'draft_article';
  supportingPages: TopicClusterSupportingPage[];
  subtopics: string[];
  missingTopics: string[];
  internalLinkStatus: TopicClusterInternalLinkStatus;
  duplicateWarnings: string[];
  evidenceSources: string[];
  origin: 'deterministic' | 'ai_approved' | 'manual' | 'split' | 'merged';
  humanApproved: boolean;
  approvedByUid: string | null;
  approvedByEmail: string | null;
  approvedAt: string | null;
  revision: number;
  updateTime?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface ContentGapSuggestedInternalLink {
  url: string;
  title: string;
  anchorText: string;
  direction: 'from_new' | 'to_new';
}

export interface ContentGapRecommendation {
  id: string;
  ownerId: string;
  websiteId: string;
  websiteName: string;
  websiteDomain: string;
  analysisId: string | null;
  clusterId: string | null;
  clusterName: string;
  recommendationKey: string;
  idempotencyKey: string;
  horizon: ContentGapStrategyHorizon;
  phaseLabel: string;
  recommendedTitle: string;
  targetTopic: string;
  primaryKeyword: string;
  secondaryKeywords: string[];
  searchIntent: ArticleSearchIntent;
  contentRole: 'pillar' | 'supporting' | 'refresh_expansion' | 'comparison';
  contentType: ArticleType;
  contentAngles: string[];
  priorityTier: ContentGapPriorityTier;
  priorityScore: number;
  supportingEvidence: string[];
  suggestedPillarUrl: string | null;
  suggestedInternalLinks: ContentGapSuggestedInternalLink[];
  estimatedEffort: 'Low' | 'Medium' | 'High';
  suggestedDeadline: string;
  status: ContentGapRecommendationStatus;
  linkedArticleId: string | null;
  linkedCalendarItemId: string | null;
  linkedRefreshTaskId: string | null;
  duplicateWarnings: string[];
  limitationNote: string;
  origin: 'ai_strategy' | 'competitor_gap' | 'manual' | 'deterministic';
  revision: number;
  updateTime?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface ContentGapDashboardPrefill {
  websiteId?: string;
  clusterId?: string;
  keyword?: string;
  topic?: string;
  url?: string;
  tab?: 'overview' | 'authority-map' | 'strategy' | 'competitors';
  focusFilter?: 'all' | 'missing' | 'partially_covered' | 'unknown' | 'competitor_gap' | 'duplicate';
}

