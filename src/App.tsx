import React, { Component, ErrorInfo, ReactNode, useCallback, useEffect, useState } from 'react';
import { AppShell } from './components/layout/AppShell';
import { AuthProvider, useAuth } from './context/AuthContext';
import { ThemeProvider } from './context/ThemeContext';
import { ToastProvider, useToast } from './context/ToastContext';
import { useArticleWriterData } from './hooks/useArticleWriterData';
import { useContentCalendarData } from './hooks/useContentCalendarData';
import { useContentGapData } from './hooks/useContentGapData';
import { useContentManagementData } from './hooks/useContentManagementData';
import { useContentRefreshData } from './hooks/useContentRefreshData';
import { useCopilotData } from './hooks/useCopilotData';
import { useInternalLinkingData } from './hooks/useInternalLinkingData';
import { useSearchConsoleData } from './hooks/useSearchConsoleData';
import { useWorkspaceData } from './hooks/useWorkspaceData';
import { apiFetch } from './lib/apiClient';
import {
  ArticleType,
  ContentCalendarItem,
  ContentGapDashboardPrefill,
  CopilotModuleAction,
  CrawledPageSummary,
  NavSection,
  SeoArticle,
  Website,
} from './types';
import { AiCopilotView } from './views/AiCopilotView';
import { AiRecommendationsView } from './views/AiRecommendationsView';
import { ArticleWriterPrefill, ArticleWriterView } from './views/ArticleWriterView';
import { AuthView } from './views/AuthView';
import { CalendarCreationPrefill, ContentCalendarView } from './views/ContentCalendarView';
import { ContentGapView } from './views/ContentGapView';
import { ContentManagementView } from './views/ContentManagementView';
import { ContentRefreshPrefill, ContentRefreshView } from './views/ContentRefreshView';
import { DashboardView } from './views/DashboardView';
import { Ga4IntegrationView } from './views/Ga4IntegrationView';
import { InternalLinkingPrefill, InternalLinkingView } from './views/InternalLinkingView';
import { KeywordResearchView } from './views/KeywordResearchView';
import { LandingPageView } from './views/LandingPageView';
import {
  OnPageWorkspaceState,
  OptimizationCenterView,
  OptimizationPrefill,
} from './views/OptimizationCenterView';
import { ProfileSettingsView } from './views/ProfileSettingsView';
import { PublicNoticeKind, PublicNoticeView } from './views/PublicNoticeView';
import { RankTrackerView } from './views/RankTrackerView';
import { SearchConsoleView } from './views/SearchConsoleView';
import { SeoAnalyzerView } from './views/SeoAnalyzerView';
import { SeoReportsView } from './views/SeoReportsView';
import { TechnicalMonitorView } from './views/TechnicalMonitorView';
import { WebsitesView } from './views/WebsitesView';

type AppRoute =
  | '/'
  | '/login'
  | '/signup'
  | '/forgot-password'
  | '/dashboard'
  | '/privacy'
  | '/terms'
  | '/contact';

function resolveRouteFromLocation(): AppRoute {
  if (typeof window === 'undefined') return '/';
  const rawPath = window.location.pathname.replace(/\/+$/, '') || '/';
  const lower = rawPath.toLowerCase();

  if (lower === '/') return '/';
  if (lower === '/login' || lower === '/signin' || lower === '/auth') {
    const modeParam = new URLSearchParams(window.location.search).get('mode');
    if (modeParam === 'signup') return '/signup';
    if (modeParam === 'forgot') return '/forgot-password';
    return '/login';
  }
  if (lower === '/signup' || lower === '/register') return '/signup';
  if (lower === '/forgot-password') return '/forgot-password';
  if (lower === '/privacy') return '/privacy';
  if (lower === '/terms') return '/terms';
  if (lower === '/contact') return '/contact';
  return '/dashboard';
}

function isAuthRoute(route: AppRoute): boolean {
  return route === '/login' || route === '/signup' || route === '/forgot-password';
}

function isPublicNoticeRoute(route: AppRoute): PublicNoticeKind | null {
  if (route === '/privacy') return 'privacy';
  if (route === '/terms') return 'terms';
  if (route === '/contact') return 'contact';
  return null;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class ErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, message: error.message || 'An unexpected error occurred.' };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('RankPilot AI boundary caught:', error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex min-h-screen items-center justify-center bg-slate-50 p-6 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
          <div className="max-w-md rounded-xl border border-red-200 bg-white p-6 shadow-sm dark:border-red-900/60 dark:bg-slate-900">
            <h1 className="font-display text-base font-bold text-red-700 dark:text-red-400">
              Workspace Error Encountered
            </h1>
            <p className="mt-2 break-words text-xs text-slate-600 dark:text-slate-400">
              {this.state.message}
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-4 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-700"
            >
              Reload Workspace
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function WorkspaceApp() {
  const { user, authReady, authRedirectError } = useAuth();
  const { toast } = useToast();
  const data = useWorkspaceData();

  const [route, setRoute] = useState<AppRoute>(() => resolveRouteFromLocation());
  const [activeSection, setActiveSection] = useState<NavSection>('dashboard');
  const articleData = useArticleWriterData({
    enabled: Boolean(user && route === '/dashboard' && activeSection === 'article-writer'),
  });
  const calendarData = useContentCalendarData({
    enabled: Boolean(user && route === '/dashboard' && activeSection === 'content-calendar'),
  });
  const contentManagementData = useContentManagementData({
    enabled: Boolean(user && route === '/dashboard' && activeSection === 'content-management'),
  });
  const contentRefreshData = useContentRefreshData({
    enabled: Boolean(
      user &&
        route === '/dashboard' &&
        (activeSection === 'content-refresh' || activeSection === 'seo-reports')
    ),
  });
  const internalLinkingData = useInternalLinkingData({
    enabled: Boolean(
      user &&
        route === '/dashboard' &&
        (activeSection === 'internal-linking' || activeSection === 'seo-reports')
    ),
  });
  const contentGapData = useContentGapData({
    enabled: Boolean(
      user &&
        route === '/dashboard' &&
        (activeSection === 'content-gap' || activeSection === 'seo-reports')
    ),
  });
  const copilotData = useCopilotData({
    enabled: Boolean(user && route === '/dashboard' && activeSection === 'ai-copilot'),
  });
  const searchConsoleData = useSearchConsoleData({
    enabled: Boolean(
      user &&
        route === '/dashboard' &&
        (activeSection === 'dashboard' ||
          activeSection === 'search-console' ||
          activeSection === 'rank-tracker' ||
          activeSection === 'seo-reports' ||
          activeSection === 'keyword-research')
    ),
  });
  const [selectedWebsiteId, setSelectedWebsiteId] = useState<string>('all');
  const [showAddWebsiteModal, setShowAddWebsiteModal] = useState(false);

  const [scanTargetUrl, setScanTargetUrl] = useState<string | undefined>(undefined);
  const [optimizePrefill, setOptimizePrefill] = useState<OptimizationPrefill | null>(null);
  const [onPageInitialTab, setOnPageInitialTab] = useState<'drafts' | 'wordpress' | undefined>(undefined);
  const [onPageWorkspaceState, setOnPageWorkspaceState] = useState<OnPageWorkspaceState>({
    activeTab: 'drafts',
    targetWebsiteId: '',
    targetKey: '',
    customUrl: '',
    targetKeyword: '',
    selectedOptId: '',
  });
  const [technicalPrefillUrl, setTechnicalPrefillUrl] = useState<string | undefined>(undefined);
  const [articlePrefill, setArticlePrefill] = useState<ArticleWriterPrefill | null>(null);
  const [calendarPrefill, setCalendarPrefill] = useState<CalendarCreationPrefill | null>(null);
  const [contentRefreshPrefill, setContentRefreshPrefill] =
    useState<ContentRefreshPrefill | null>(null);
  const [internalLinkingPrefill, setInternalLinkingPrefill] =
    useState<InternalLinkingPrefill | null>(null);
  const [contentGapPrefill, setContentGapPrefill] =
    useState<ContentGapDashboardPrefill | null>(null);

  const navigate = useCallback((targetPath: string, replace = false) => {
    if (typeof window === 'undefined') return;
    if (window.location.pathname !== targetPath || window.location.search) {
      if (replace) {
        window.history.replaceState({}, '', targetPath);
      } else {
        window.history.pushState({}, '', targetPath);
      }
    }
    setRoute(resolveRouteFromLocation());
    window.scrollTo({ top: 0 });
  }, []);

  useEffect(() => {
    const onPopState = () => {
      setRoute(resolveRouteFromLocation());
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  // Route protection & OAuth redirect syncing once Firebase auth resolves
  useEffect(() => {
    if (!authReady) return;
    if (route === '/' && authRedirectError) {
      navigate('/login', true);
      return;
    }
    if (isAuthRoute(route) && user) {
      navigate('/dashboard', true);
      return;
    }
    if (route === '/dashboard' && !user) {
      navigate('/login', true);
    }
  }, [authReady, user, route, authRedirectError, navigate]);

  // Reset scope if currently selected website was deleted
  useEffect(() => {
    if (
      selectedWebsiteId !== 'all' &&
      !data.loading &&
      !data.websites.some((w) => w.id === selectedWebsiteId)
    ) {
      setSelectedWebsiteId('all');
    }
  }, [selectedWebsiteId, data.websites, data.loading]);

  const handleArticleSyncedFromWriter = useCallback(
    async (
      article: SeoArticle,
      calendarItemId?: string,
      syncedCalendarItems?: ContentCalendarItem[]
    ) => {
      articleData.upsertLocalArticle(article);
      contentManagementData.upsertLocalArticle(article);

      if (syncedCalendarItems && syncedCalendarItems.length > 0) {
        for (const item of syncedCalendarItems) {
          calendarData.upsertLocalItem(item);
        }
        contentManagementData.upsertLocalCalendarItems(syncedCalendarItems);
        if (!calendarItemId || syncedCalendarItems.some((item) => item.id === calendarItemId)) {
          return;
        }
      }

      if (!calendarItemId) return;

      try {
        const existingCal = calendarData.items.find((c) => c.id === calendarItemId);
        const resp = await apiFetch<{ item: ContentCalendarItem }>(
          `/api/calendar/${encodeURIComponent(calendarItemId)}`,
          {
            method: 'PUT',
            body: JSON.stringify({
              linkedArticleId: article.id,
              syncStatusFromArticle: true,
              ...(existingCal?.revision !== undefined ? { expectedRevision: existingCal.revision } : {}),
              ...(existingCal?.updateTime ? { expectedUpdateTime: existingCal.updateTime } : {}),
            }),
          }
        );
        if (resp.item) {
          calendarData.upsertLocalItem(resp.item);
          contentManagementData.upsertLocalCalendarItems([resp.item]);
        }
      } catch (err) {
        toast({
          title: 'Article saved, calendar sync pending',
          description:
            err instanceof Error
              ? err.message
              : 'Could not update linked calendar item automatically.',
          variant: 'info',
        });
      }
    },
    [articleData, calendarData, contentManagementData, toast]
  );

  const handleArticleDeletedFromWriter = useCallback(
    (articleId: string, syncedCalendarItems?: ContentCalendarItem[]) => {
      articleData.removeLocalArticle(articleId);
      contentManagementData.removeLocalArticle(articleId);
      if (syncedCalendarItems && syncedCalendarItems.length > 0) {
        for (const item of syncedCalendarItems) {
          calendarData.upsertLocalItem(item);
        }
        contentManagementData.upsertLocalCalendarItems(syncedCalendarItems);
      }
    },
    [articleData, calendarData, contentManagementData]
  );

  const handleArticleSyncedFromContentManagement = useCallback(
    (article: SeoArticle, syncedCalendarItems?: ContentCalendarItem[]) => {
      articleData.upsertLocalArticle(article);
      contentManagementData.upsertLocalArticle(article);
      if (syncedCalendarItems && syncedCalendarItems.length > 0) {
        for (const item of syncedCalendarItems) {
          calendarData.upsertLocalItem(item);
        }
        contentManagementData.upsertLocalCalendarItems(syncedCalendarItems);
      }
    },
    [articleData, calendarData, contentManagementData]
  );

  const handleOpenExistingArticleInWriter = useCallback((article: SeoArticle) => {
    setArticlePrefill({
      keyword: article.primaryKeyword,
      topic: article.title,
      websiteId: article.websiteId,
      existingArticleId: article.id,
      ...(article.sourceCalendarItemId ? { calendarItemId: article.sourceCalendarItemId } : {}),
    });
    setActiveSection('article-writer');
  }, []);

  // Public homepage renders immediately without blocking on auth loading
  if (route === '/' && !(authReady && authRedirectError)) {
    return <LandingPageView isAuthenticated={Boolean(user)} onNavigate={navigate} />;
  }

  const noticeKind = isPublicNoticeRoute(route);
  if (noticeKind) {
    return (
      <PublicNoticeView
        kind={noticeKind}
        isAuthenticated={Boolean(user)}
        onNavigate={navigate}
      />
    );
  }

  if (!authReady) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 dark:bg-slate-950">
        <div className="flex flex-col items-center gap-3">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent" />
          <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
            Initializing RankPilot AI...
          </p>
        </div>
      </div>
    );
  }

  if (!user || isAuthRoute(route)) {
    const initialMode =
      route === '/signup' ? 'signup' : route === '/forgot-password' ? 'forgot' : 'login';
    return (
      <AuthView
        initialMode={initialMode}
        onBackToHome={() => navigate('/')}
      />
    );
  }

  const resolvedWebsiteId =
    selectedWebsiteId !== 'all' ? selectedWebsiteId : data.websites[0]?.id || '';

  const handleQuickAddWebsite = () => {
    setActiveSection('websites');
    setShowAddWebsiteModal(true);
  };

  const handleScanWebsite = (site: Website) => {
    setSelectedWebsiteId(site.id);
    setScanTargetUrl(site.url);
    setActiveSection('website-audit');
  };

  const handleSendPageToOptimizer = (page: CrawledPageSummary, websiteId: string) => {
    setSelectedWebsiteId(websiteId);
    setOptimizePrefill({
      websiteId,
      entityType: 'url',
      targetUrl: page.url,
      title: page.h1 || '',
    });
    setOnPageInitialTab('drafts');
    setActiveSection('on-page-seo');
  };

  const handleSendKeywordToOnPageSeo = (keyword: string, suggestedTitleOrUrl?: string) => {
    const activeSite =
      (selectedWebsiteId !== 'all'
        ? data.websites.find((w) => w.id === selectedWebsiteId)
        : data.websites[0]) || null;
    if (!activeSite) {
      handleQuickAddWebsite();
      return;
    }
    const isUrl = Boolean(suggestedTitleOrUrl && /^https?:\/\//i.test(suggestedTitleOrUrl));
    setOptimizePrefill({
      websiteId: activeSite.id,
      entityType: 'url',
      targetUrl: isUrl ? suggestedTitleOrUrl! : activeSite.url,
      title: isUrl ? undefined : suggestedTitleOrUrl,
      targetKeyword: keyword,
    });
    setOnPageInitialTab('drafts');
    setActiveSection('on-page-seo');
  };

  const handleWriteArticleFromKeyword = (keyword: string, suggestedTitle?: string) => {
    const activeWebsiteId = selectedWebsiteId !== 'all' ? selectedWebsiteId : data.websites[0]?.id || null;
    setArticlePrefill({
      keyword,
      topic: suggestedTitle || keyword,
      websiteId: activeWebsiteId,
    });
    setActiveSection('article-writer');
  };

  const handleAddKeywordToCalendar = (prefill: CalendarCreationPrefill) => {
    setCalendarPrefill(prefill);
    setActiveSection('content-calendar');
  };

  const handleOpenArticleFromCalendar = (calItem: ContentCalendarItem) => {
    setArticlePrefill({
      keyword: calItem.primaryKeyword,
      topic: calItem.title,
      websiteId: calItem.websiteId,
      secondaryKeywords: calItem.secondaryKeywords,
      contentType: calItem.contentType,
      targetWordCount: calItem.targetWordCount,
      language: calItem.language,
      country: calItem.country,
      searchIntent: calItem.searchIntent,
      calendarItemId: calItem.id,
      ...(calItem.linkedArticleId ? { existingArticleId: calItem.linkedArticleId } : {}),
    });
    setActiveSection('article-writer');
  };

  const handleOptimizeUrlFromGsc = (url: string, websiteId: string, query?: string) => {
    setSelectedWebsiteId(websiteId);
    setOptimizePrefill({
      websiteId,
      entityType: 'url',
      targetUrl: url,
      targetKeyword: query,
    });
    setOnPageInitialTab('drafts');
    setActiveSection('on-page-seo');
  };

  const handleTrackKeywordFromGsc = async (keyword: string, url: string, websiteId: string) => {
    await data.addTrackedKeyword({
      websiteId,
      keyword,
      targetUrl: url,
      country: 'US',
      language: 'en',
      device: 'desktop',
    });
    toast({
      title: `Added "${keyword}" to Rank Tracker`,
      variant: 'success',
    });
    setActiveSection('rank-tracker');
  };

  const handleAuditUrlFromGsc = (url: string, websiteId: string) => {
    setSelectedWebsiteId(websiteId);
    setScanTargetUrl(url);
    setActiveSection('website-audit');
  };

  const handleWriteArticleFromGsc = (keyword: string, url: string, websiteId: string) => {
    setSelectedWebsiteId(websiteId);
    setArticlePrefill({
      keyword,
      topic: url ? `${keyword} (${url})` : keyword,
      websiteId,
    });
    setActiveSection('article-writer');
  };

  const handleOpenContentManagementFromGsc = (websiteId: string) => {
    setSelectedWebsiteId(websiteId);
    setActiveSection('content-management');
  };

  const handleOpenContentRefresh = (params: {
    websiteId: string;
    url: string;
    keyword?: string;
    title?: string;
  }) => {
    if (params.websiteId) {
      setSelectedWebsiteId(params.websiteId);
    }
    setContentRefreshPrefill({
      websiteId: params.websiteId,
      targetUrl: params.url,
      keyword: params.keyword,
      title: params.title,
    });
    setActiveSection('content-refresh');
  };

  const handleOpenInternalLinking = (params?: {
    websiteId?: string;
    url?: string;
    keyword?: string;
    focusFilter?: InternalLinkingPrefill['focusFilter'];
  }) => {
    if (params?.websiteId && params.websiteId !== 'all') {
      setSelectedWebsiteId(params.websiteId);
    }
    setInternalLinkingPrefill({
      websiteId: params?.websiteId || (selectedWebsiteId !== 'all' ? selectedWebsiteId : undefined),
      targetUrl: params?.url,
      keyword: params?.keyword,
      focusFilter: params?.focusFilter,
    });
    setActiveSection('internal-linking');
  };

  const handleRecommendationTarget = (section: NavSection, url?: string) => {
    if (section === 'technical-seo') {
      setTechnicalPrefillUrl(url);
    } else if (section === 'website-audit' && url) {
      setScanTargetUrl(url);
    } else if (section === 'on-page-seo' && url && resolvedWebsiteId) {
      setOptimizePrefill({
        websiteId: resolvedWebsiteId,
        entityType: 'url',
        targetUrl: url,
      });
      setOnPageInitialTab('drafts');
    }
    setActiveSection(section);
  };

  const handleCopilotModuleAction = (action: CopilotModuleAction, targetWebsiteId: string) => {
    if (targetWebsiteId && targetWebsiteId !== 'all') {
      setSelectedWebsiteId(targetWebsiteId);
    }
    const effectiveSiteId =
      targetWebsiteId && targetWebsiteId !== 'all'
        ? targetWebsiteId
        : resolvedWebsiteId || null;
    const kw =
      action.prefill?.keyword ||
      action.prefill?.primaryKeyword ||
      (action.targetUrlOrKeyword && !/^https?:\/\//i.test(action.targetUrlOrKeyword)
        ? action.targetUrlOrKeyword
        : '');
    const targetUrl =
      action.prefill?.targetUrl ||
      (action.targetUrlOrKeyword && /^https?:\/\//i.test(action.targetUrlOrKeyword)
        ? action.targetUrlOrKeyword
        : '');
    const topicTitle = action.prefill?.topic || action.prefill?.title || action.description;

    if (action.targetModule === 'article-writer') {
      setArticlePrefill({
        keyword: kw || topicTitle || 'seo optimization',
        topic: topicTitle || kw,
        websiteId: effectiveSiteId,
        ...(action.prefill?.contentType ? { contentType: action.prefill.contentType } : {}),
      });
      setActiveSection('article-writer');
      return;
    }

    if (action.targetModule === 'content-calendar') {
      handleAddKeywordToCalendar({
        primaryKeyword: kw || topicTitle || 'seo topic',
        title: topicTitle || kw || 'New Content Idea',
        websiteId: effectiveSiteId,
        ...(action.prefill?.contentType ? { contentType: action.prefill.contentType } : {}),
      });
      return;
    }

    if (action.targetModule === 'on-page-seo') {
      handleSendKeywordToOnPageSeo(kw || topicTitle, targetUrl || undefined);
      return;
    }

    if (action.targetModule === 'content-refresh') {
      handleOpenContentRefresh({
        websiteId: effectiveSiteId || '',
        url: targetUrl,
        keyword: kw,
        title: topicTitle,
      });
      return;
    }

    if (action.targetModule === 'internal-linking') {
      handleOpenInternalLinking({
        websiteId: effectiveSiteId || undefined,
        url: targetUrl || undefined,
        keyword: kw || undefined,
      });
      return;
    }

    if (action.targetModule === 'content-gap') {
      setContentGapPrefill({
        websiteId: effectiveSiteId || undefined,
        topic: topicTitle || undefined,
        keyword: kw || undefined,
      });
      setActiveSection('content-gap');
      return;
    }

    handleRecommendationTarget(action.targetModule, targetUrl || undefined);
  };

  return (
    <AppShell
      activeSection={activeSection}
      onNavigate={setActiveSection}
      websites={data.websites}
      selectedWebsiteId={selectedWebsiteId}
      onSelectWebsite={setSelectedWebsiteId}
      onQuickAddWebsite={handleQuickAddWebsite}
    >
      {activeSection === 'dashboard' && (
        <DashboardView
          websites={data.websites}
          seoAudits={data.seoAudits}
          siteCrawls={data.siteCrawls}
          seoOptimizations={data.seoOptimizations}
          gscSnapshots={data.gscSnapshots}
          gscHistoricalSnapshots={searchConsoleData.historicalSnapshots}
          gscPerformanceAlerts={searchConsoleData.alerts}
          analyticsSnapshots={data.analyticsSnapshots}
          trackedKeywords={data.trackedKeywords}
          technicalSnapshots={data.technicalSnapshots}
          seoRecommendations={data.seoRecommendations}
          selectedWebsiteId={selectedWebsiteId}
          loading={data.loading}
          error={data.error}
          onNavigate={setActiveSection}
          onAddWebsite={handleQuickAddWebsite}
        />
      )}

      {activeSection === 'website-audit' && (
        <SeoAnalyzerView
          websites={data.websites}
          seoAudits={data.seoAudits}
          siteCrawls={data.siteCrawls}
          selectedWebsiteId={selectedWebsiteId}
          initialTargetUrl={scanTargetUrl}
          onSaveAudit={data.saveSeoAudit}
          onAddWebsitePrompt={handleQuickAddWebsite}
          onSendPageToOptimizer={handleSendPageToOptimizer}
          onOpenInternalLinking={(page, websiteId) =>
            handleOpenInternalLinking({ websiteId, url: page.url })
          }
        />
      )}

      {activeSection === 'keyword-research' && (
        <KeywordResearchView
          websites={data.websites}
          keywordProjects={data.keywordProjects}
          siteCrawls={data.siteCrawls}
          wpEntities={data.wpEntities}
          selectedWebsiteId={selectedWebsiteId}
          onSaveProject={data.saveKeywordProject}
          onAssignKeywordToPage={data.assignKeywordToPage}
          onDeleteProject={data.deleteKeywordProject}
          onSendToOnPageSeo={handleSendKeywordToOnPageSeo}
          onWriteArticleWithKeyword={handleWriteArticleFromKeyword}
          onAddToCalendar={handleAddKeywordToCalendar}
          onAddTrackedKeyword={data.addTrackedKeyword}
          onOpenInternalLinking={(params) =>
            handleOpenInternalLinking({
              websiteId: params.websiteId,
              url: params.url,
              keyword: params.keyword,
            })
          }
        />
      )}

      {activeSection === 'rank-tracker' && (
        <RankTrackerView
          websites={data.websites}
          trackedKeywords={data.trackedKeywords}
          gscSnapshots={data.gscSnapshots}
          historicalSnapshots={searchConsoleData.historicalSnapshots}
          selectedWebsiteId={selectedWebsiteId}
          onAddTrackedKeyword={data.addTrackedKeyword}
          onDeleteTrackedKeyword={data.deleteTrackedKeyword}
          onAddWebsitePrompt={handleQuickAddWebsite}
          onOpenInternalLinking={(params) => handleOpenInternalLinking(params)}
        />
      )}


      {activeSection === 'on-page-seo' && (
        <OptimizationCenterView
          websites={data.websites}
          wpConnections={data.wpConnections}
          wpEntities={data.wpEntities}
          syncLogs={data.syncLogs}
          siteCrawls={data.siteCrawls}
          optimizations={data.seoOptimizations}
          selectedWebsiteId={selectedWebsiteId}
          persistedState={onPageWorkspaceState}
          onPersistState={setOnPageWorkspaceState}
          initialTab={onPageInitialTab}
          onConsumeInitialTab={() => setOnPageInitialTab(undefined)}
          prefill={optimizePrefill}
          onClearPrefill={() => setOptimizePrefill(null)}
          onCreateOptimization={data.createOptimization}
          onUpdateOptimization={data.updateOptimizationDraft}
          onDeleteOptimization={data.deleteOptimization}
          onSaveAudit={data.saveSeoAudit}
          onAddWebsitePrompt={handleQuickAddWebsite}
          onOpenInternalLinking={(params) => handleOpenInternalLinking(params)}
        />
      )}

      {activeSection === 'article-writer' && (
        <ArticleWriterView
          websites={data.websites}
          articles={articleData.articles}
          keywordProjects={data.keywordProjects}
          trackedKeywords={data.trackedKeywords}
          wpEntities={data.wpEntities}
          siteCrawls={data.siteCrawls}
          selectedWebsiteId={selectedWebsiteId}
          loading={articleData.loading}
          error={articleData.error}
          permissionDenied={articleData.permissionDenied}
          onRetryLoad={articleData.retry}
          onArticleSynced={handleArticleSyncedFromWriter}
          onArticleDeleted={handleArticleDeletedFromWriter}
          prefill={articlePrefill}
          onClearPrefill={() => setArticlePrefill(null)}
          onOpenInternalLinking={(params) => handleOpenInternalLinking(params)}
        />
      )}

      {activeSection === 'content-calendar' && (
        <ContentCalendarView
          websites={data.websites}
          items={calendarData.items}
          selectedWebsiteId={selectedWebsiteId}
          loading={calendarData.loading}
          error={calendarData.error}
          permissionDenied={calendarData.permissionDenied}
          onRetryLoad={calendarData.retry}
          onItemSynced={calendarData.upsertLocalItem}
          onItemDeleted={calendarData.removeLocalItem}
          onWriteArticle={handleOpenArticleFromCalendar}
          prefill={calendarPrefill}
          onClearPrefill={() => setCalendarPrefill(null)}
        />
      )}

      {activeSection === 'content-management' && (
        <ContentManagementView
          websites={data.websites}
          articles={contentManagementData.articles}
          calendarItems={contentManagementData.calendarItems}
          wpConnections={data.wpConnections}
          wpEntities={data.wpEntities}
          selectedWebsiteId={selectedWebsiteId}
          loading={contentManagementData.loading}
          error={contentManagementData.error}
          permissionDenied={contentManagementData.permissionDenied}
          onRetryLoad={contentManagementData.retry}
          onArticleSynced={handleArticleSyncedFromContentManagement}
          onArticleDeleted={handleArticleDeletedFromWriter}
          onOpenInWriter={handleOpenExistingArticleInWriter}
          onNavigateToCalendar={() => setActiveSection('content-calendar')}
          onOpenInternalLinking={(params) => handleOpenInternalLinking(params)}
        />
      )}

      {activeSection === 'content-refresh' && (
        <ContentRefreshView
          websites={data.websites}
          tasks={contentRefreshData.tasks}
          revisionsByTask={contentRefreshData.revisionsByTask}
          candidates={contentRefreshData.candidates}
          globalNotices={contentRefreshData.globalNotices}
          unavailableModules={contentRefreshData.unavailableModules}
          thresholds={contentRefreshData.thresholds}
          selectedWebsiteId={selectedWebsiteId}
          loading={contentRefreshData.loading}
          candidatesLoading={contentRefreshData.candidatesLoading}
          error={contentRefreshData.error}
          candidatesError={contentRefreshData.candidatesError}
          permissionDenied={contentRefreshData.permissionDenied}
          onRetryLoad={contentRefreshData.retry}
          onFetchCandidates={contentRefreshData.fetchCandidates}
          onTaskSynced={contentRefreshData.upsertLocalTask}
          onAddWebsitePrompt={handleQuickAddWebsite}
          prefill={contentRefreshPrefill}
          onClearPrefill={() => setContentRefreshPrefill(null)}
          onHandoffToModule={({ targetModule, websiteId, targetUrl, keyword, title, task }) => {
            if (websiteId) setSelectedWebsiteId(websiteId);
            if (targetModule === 'content-calendar') {
              handleAddKeywordToCalendar({
                websiteId,
                primaryKeyword: keyword || title || 'content refresh',
                title: title || 'Content Refresh',
                origin: 'manual',
                sourceNotice: targetUrl ? `Refresh target: ${targetUrl}` : undefined,
              });
              return;
            }
            if (targetModule === 'article-writer') {
              setArticlePrefill({
                websiteId,
                keyword: keyword || title || 'content refresh',
                topic: title || targetUrl || 'Content Refresh',
                ...(task?.linkedArticleId ? { existingArticleId: task.linkedArticleId } : {}),
                ...(task?.linkedCalendarItemId
                  ? { calendarItemId: task.linkedCalendarItemId }
                  : {}),
              });
              setActiveSection('article-writer');
              return;
            }
            if (targetModule === 'on-page-seo') {
              handleOptimizeUrlFromGsc(targetUrl || '', websiteId, keyword);
              return;
            }
            if (targetModule === 'website-audit') {
              handleAuditUrlFromGsc(targetUrl || '', websiteId);
              return;
            }
            if (targetModule === 'internal-linking') {
              handleOpenInternalLinking({ websiteId, url: targetUrl, keyword });
              return;
            }
            setActiveSection(targetModule);
          }}
        />
      )}

      {activeSection === 'internal-linking' && (
        <InternalLinkingView
          websites={data.websites}
          graphs={internalLinkingData.graphs}
          recommendations={internalLinkingData.recommendations}
          revisionsByRec={internalLinkingData.revisionsByRec}
          wpConnections={data.wpConnections}
          wpEntities={data.wpEntities}
          siteCrawls={data.siteCrawls}
          keywordProjects={data.keywordProjects}
          selectedWebsiteId={selectedWebsiteId}
          loading={internalLinkingData.loading}
          error={internalLinkingData.error}
          permissionDenied={internalLinkingData.permissionDenied}
          onRetryLoad={internalLinkingData.retry}
          onGraphSynced={internalLinkingData.upsertLocalGraph}
          onRecommendationSynced={internalLinkingData.upsertLocalRecommendation}
          onRevisionSynced={internalLinkingData.upsertLocalRevision}
          onAddWebsitePrompt={handleQuickAddWebsite}
          prefill={internalLinkingPrefill}
          onClearPrefill={() => setInternalLinkingPrefill(null)}
          onHandoffToModule={({ targetModule, websiteId, targetUrl, keyword, title }) => {
            if (websiteId) setSelectedWebsiteId(websiteId);
            if (targetModule === 'article-writer') {
              setArticlePrefill({
                websiteId,
                keyword: keyword || title || 'internal link article',
                topic: title || targetUrl || 'Internal Linking Topic',
              });
              setActiveSection('article-writer');
              return;
            }
            if (targetModule === 'content-refresh') {
              handleOpenContentRefresh({
                websiteId,
                url: targetUrl || '',
                keyword,
                title,
              });
              return;
            }
            if (targetModule === 'on-page-seo') {
              handleOptimizeUrlFromGsc(targetUrl || '', websiteId, keyword);
              return;
            }
            if (targetModule === 'website-audit') {
              handleAuditUrlFromGsc(targetUrl || '', websiteId);
              return;
            }
            setActiveSection(targetModule);
          }}
        />
      )}

      {activeSection === 'content-gap' && (
        <ContentGapView
          websites={data.websites}
          analyses={contentGapData.analyses}
          clusters={contentGapData.clusters}
          recommendations={contentGapData.recommendations}
          wpEntities={data.wpEntities}
          siteCrawls={data.siteCrawls}
          keywordProjects={data.keywordProjects}
          trackedKeywords={data.trackedKeywords}
          articles={articleData.articles}
          calendarItems={calendarData.items}
          refreshTasks={contentRefreshData.tasks}
          internalLinkGraphs={internalLinkingData.graphs}
          selectedWebsiteId={selectedWebsiteId}
          loading={contentGapData.loading}
          error={contentGapData.error}
          permissionDenied={contentGapData.permissionDenied}
          onRetryLoad={contentGapData.retry}
          onAnalysisSynced={contentGapData.upsertLocalAnalysis}
          onClusterSynced={contentGapData.upsertLocalCluster}
          onClusterRemoved={contentGapData.removeLocalCluster}
          onRecommendationSynced={contentGapData.upsertLocalRecommendation}
          onCalendarItemSynced={calendarData.upsertLocalItem}
          onAddWebsitePrompt={handleQuickAddWebsite}
          prefill={contentGapPrefill}
          onClearPrefill={() => setContentGapPrefill(null)}
          onHandoffToModule={({ targetModule, websiteId, targetUrl, keyword, title, contentType, recommendation }) => {
            if (websiteId) setSelectedWebsiteId(websiteId);
            if (targetModule === 'article-writer') {
              setArticlePrefill({
                websiteId,
                keyword: keyword || title || 'content gap topic',
                topic: title || keyword || 'Content Gap Article',
                ...(contentType ? { contentType: contentType as ArticleType } : {}),
                ...(recommendation?.linkedArticleId
                  ? { existingArticleId: recommendation.linkedArticleId }
                  : {}),
                ...(recommendation?.linkedCalendarItemId
                  ? { calendarItemId: recommendation.linkedCalendarItemId }
                  : {}),
              });
              setActiveSection('article-writer');
              return;
            }
            if (targetModule === 'content-calendar') {
              handleAddKeywordToCalendar({
                websiteId,
                primaryKeyword: keyword || title || 'content gap topic',
                title: title || keyword || 'Content Strategy Topic',
                ...(contentType ? { contentType: contentType as ContentCalendarItem['contentType'] } : {}),
                origin: 'ai_plan',
              });
              return;
            }
            if (targetModule === 'content-refresh') {
              handleOpenContentRefresh({
                websiteId,
                url: targetUrl || '',
                keyword,
                title,
              });
              return;
            }
            if (targetModule === 'internal-linking') {
              handleOpenInternalLinking({
                websiteId,
                url: targetUrl,
                keyword,
              });
              return;
            }
            setActiveSection(targetModule);
          }}
        />
      )}

      {activeSection === 'technical-seo' && (
        <TechnicalMonitorView
          websites={data.websites}
          technicalSnapshots={data.technicalSnapshots}
          siteCrawls={data.siteCrawls}
          selectedWebsiteId={selectedWebsiteId}
          initialUrl={technicalPrefillUrl}
          onAddWebsitePrompt={handleQuickAddWebsite}
        />
      )}

      {activeSection === 'ai-recommendations' && (
        <AiRecommendationsView
          websites={data.websites}
          seoRecommendations={data.seoRecommendations}
          seoAudits={data.seoAudits}
          siteCrawls={data.siteCrawls}
          gscSnapshots={data.gscSnapshots}
          analyticsSnapshots={data.analyticsSnapshots}
          technicalSnapshots={data.technicalSnapshots}
          selectedWebsiteId={selectedWebsiteId}
          onUpdateStatus={data.updateRecommendationStatus}
          onDelete={data.deleteRecommendation}
          onNavigateToTarget={handleRecommendationTarget}
          onAddWebsitePrompt={handleQuickAddWebsite}
        />
      )}

      {activeSection === 'ai-copilot' && (
        <AiCopilotView
          websites={data.websites}
          conversations={copilotData.conversations}
          messagesByConversation={copilotData.messagesByConversation}
          selectedWebsiteId={selectedWebsiteId}
          onSelectWebsite={setSelectedWebsiteId}
          loading={copilotData.loading}
          error={copilotData.error}
          permissionDenied={copilotData.permissionDenied}
          onRetryLoad={copilotData.retry}
          onConversationSynced={copilotData.upsertLocalConversation}
          onConversationRemoved={copilotData.removeLocalConversation}
          onSetConversationMessages={copilotData.setConversationMessages}
          onMessageSynced={copilotData.upsertLocalMessage}
          onLaunchModuleAction={handleCopilotModuleAction}
          onAddWebsitePrompt={handleQuickAddWebsite}
        />
      )}

      {activeSection === 'seo-reports' && (
        <SeoReportsView
          websites={data.websites}
          seoAudits={data.seoAudits}
          siteCrawls={data.siteCrawls}
          gscSnapshots={data.gscSnapshots}
          gscHistoricalSnapshots={searchConsoleData.historicalSnapshots}
          gscPerformanceAlerts={searchConsoleData.alerts}
          analyticsSnapshots={data.analyticsSnapshots}
          trackedKeywords={data.trackedKeywords}
          technicalSnapshots={data.technicalSnapshots}
          seoRecommendations={data.seoRecommendations}
          refreshTasks={contentRefreshData.tasks}
          internalLinkGraphs={internalLinkingData.graphs}
          internalLinkRecommendations={internalLinkingData.recommendations}
          contentGapAnalyses={contentGapData.analyses}
          topicClusters={contentGapData.clusters}
          contentGapRecommendations={contentGapData.recommendations}
          selectedWebsiteId={selectedWebsiteId}
          onAddWebsitePrompt={handleQuickAddWebsite}
        />
      )}

      {activeSection === 'websites' && (
        <WebsitesView
          websites={data.websites}
          seoAudits={data.seoAudits}
          siteCrawls={data.siteCrawls}
          loading={data.loading}
          showAddModal={showAddWebsiteModal}
          onOpenAddModal={() => setShowAddWebsiteModal(true)}
          onCloseAddModal={() => setShowAddWebsiteModal(false)}
          onAddWebsite={data.addWebsite}
          onUpdateWebsite={data.updateWebsite}
          onDeleteWebsite={data.deleteWebsite}
          onScanWebsite={handleScanWebsite}
        />
      )}

      {activeSection === 'search-console' && (
        <SearchConsoleView
          websites={data.websites}
          gscSnapshots={data.gscSnapshots}
          historicalSnapshots={searchConsoleData.historicalSnapshots}
          propertyMappings={searchConsoleData.propertyMappings}
          alerts={searchConsoleData.alerts}
          analyticsSnapshots={data.analyticsSnapshots}
          monitoringLoading={searchConsoleData.loading}
          monitoringError={searchConsoleData.error}
          monitoringPermissionDenied={searchConsoleData.permissionDenied}
          onRetryMonitoring={searchConsoleData.retry}
          onMappingSaved={searchConsoleData.upsertLocalMapping}
          onSyncCompleted={({ snapshot, mapping, alerts }) => {
            searchConsoleData.upsertLocalSnapshot(snapshot);
            if (mapping) searchConsoleData.upsertLocalMapping(mapping);
            if (alerts.length > 0) searchConsoleData.upsertLocalAlerts(alerts);
          }}
          onAlertUpdated={searchConsoleData.upsertLocalAlert}
          selectedWebsiteId={selectedWebsiteId}
          onAddWebsitePrompt={handleQuickAddWebsite}
          onOptimizeUrl={handleOptimizeUrlFromGsc}
          onTrackKeyword={handleTrackKeywordFromGsc}
          onAuditUrl={handleAuditUrlFromGsc}
          onWriteArticle={handleWriteArticleFromGsc}
          onOpenContentManagement={handleOpenContentManagementFromGsc}
          onOpenContentRefresh={handleOpenContentRefresh}
          onOpenInternalLinking={(params) => handleOpenInternalLinking(params)}
          onNavigateToSection={setActiveSection}
        />
      )}

      {activeSection === 'ga4-integration' && (
        <Ga4IntegrationView
          websites={data.websites}
          analyticsSnapshots={data.analyticsSnapshots}
          selectedWebsiteId={selectedWebsiteId}
          onAddWebsitePrompt={handleQuickAddWebsite}
        />
      )}

      {activeSection === 'profile' && <ProfileSettingsView />}
    </AppShell>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <ThemeProvider>
        <ToastProvider>
          <AuthProvider>
            <WorkspaceApp />
          </AuthProvider>
        </ToastProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}
