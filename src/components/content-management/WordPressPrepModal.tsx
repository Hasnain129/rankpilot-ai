import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  PackageCheck,
  ShieldCheck,
  X,
} from 'lucide-react';
import { exportArticleMarkdown } from '../../lib/articleWriter';
import {
  buildWordPressPublishingPackage,
} from '../../lib/contentManagement';
import type {
  SeoArticle,
  Website,
  WordPressPublishingPackage,
  WpConnection,
  WpEntity,
} from '../../types';

interface WordPressPrepModalProps {
  article: SeoArticle;
  websites: Website[];
  wpConnections: WpConnection[];
  wpCategories: WpEntity[];
  serverPackage: WordPressPublishingPackage | null;
  wpLivePublishingEnabled: boolean;
  busy: boolean;
  onClose: () => void;
  onSavePrep: (payload: {
    targetWebsiteId: string | null;
    wpTargetSlug: string;
    wpCategories: string[];
    wpTags: string[];
    featuredImageUrl: string | null;
    featuredImageAlt: string;
    publishingNotes: string;
  }) => Promise<void>;
}

type PreviewTab = 'summary' | 'html' | 'json' | 'markdown';

export function WordPressPrepModal({
  article,
  websites,
  wpConnections,
  wpCategories,
  serverPackage,
  wpLivePublishingEnabled,
  busy,
  onClose,
  onSavePrep,
}: WordPressPrepModalProps) {
  const [targetWebsiteId, setTargetWebsiteId] = useState(
    article.publishingPlan?.targetWebsiteId || article.websiteId || ''
  );
  const [wpTargetSlug, setWpTargetSlug] = useState(
    article.publishingPlan?.wpTargetSlug || article.seoMetadata?.slug || ''
  );
  const [selectedCategories, setSelectedCategories] = useState<string[]>(
    article.publishingPlan?.wpCategories || []
  );
  const [tagsText, setTagsText] = useState(
    (article.publishingPlan?.wpTags || []).join(', ')
  );
  const [featuredImageUrl, setFeaturedImageUrl] = useState(
    article.publishingPlan?.featuredImageUrl || ''
  );
  const [featuredImageAlt, setFeaturedImageAlt] = useState(
    article.publishingPlan?.featuredImageAlt || ''
  );
  const [publishingNotes, setPublishingNotes] = useState(
    article.publishingPlan?.publishingNotes || ''
  );
  const [previewTab, setPreviewTab] = useState<PreviewTab>('summary');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    setTargetWebsiteId(article.publishingPlan?.targetWebsiteId || article.websiteId || '');
    setWpTargetSlug(article.publishingPlan?.wpTargetSlug || article.seoMetadata?.slug || '');
    setSelectedCategories(article.publishingPlan?.wpCategories || []);
    setTagsText((article.publishingPlan?.wpTags || []).join(', '));
    setFeaturedImageUrl(article.publishingPlan?.featuredImageUrl || '');
    setFeaturedImageAlt(article.publishingPlan?.featuredImageAlt || '');
    setPublishingNotes(article.publishingPlan?.publishingNotes || '');
  }, [article]);

  const activeConnection = useMemo(
    () =>
      targetWebsiteId
        ? wpConnections.find((c) => c.websiteId === targetWebsiteId) || null
        : null,
    [wpConnections, targetWebsiteId]
  );

  const catalogCategoriesForSite = useMemo(
    () =>
      targetWebsiteId
        ? wpCategories.filter(
            (e) => e.websiteId === targetWebsiteId && e.entityType === 'category'
          )
        : [],
    [wpCategories, targetWebsiteId]
  );

  const activeWebsite = useMemo(
    () => (targetWebsiteId ? websites.find((w) => w.id === targetWebsiteId) || null : null),
    [websites, targetWebsiteId]
  );

  const livePackage = useMemo(() => {
    const draftTags = tagsText
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const previewArticle: SeoArticle = {
      ...article,
      publishingPlan: {
        ...(article.publishingPlan || {}),
        targetWebsiteId: targetWebsiteId || null,
        wpTargetSlug,
        wpCategories: selectedCategories,
        wpTags: draftTags,
        ...(featuredImageUrl.trim() ? { featuredImageUrl: featuredImageUrl.trim() } : {}),
        featuredImageAlt: featuredImageAlt.trim(),
        publishingNotes,
      },
    };
    const pkg = buildWordPressPublishingPackage({
      article: previewArticle,
      website: activeWebsite,
      wpConnection: activeConnection,
      wpEntities: catalogCategoriesForSite,
    });
    if (serverPackage && serverPackage.internalLinkChecks.length > pkg.internalLinkChecks.length) {
      return { ...pkg, internalLinkChecks: serverPackage.internalLinkChecks };
    }
    return pkg;
  }, [
    article,
    activeWebsite,
    targetWebsiteId,
    wpTargetSlug,
    selectedCategories,
    tagsText,
    featuredImageUrl,
    featuredImageAlt,
    publishingNotes,
    activeConnection,
    catalogCategoriesForSite,
    serverPackage,
  ]);

  const articleMarkdown = useMemo(() => exportArticleMarkdown(article), [article]);

  const toggleCategory = (title: string) => {
    setSelectedCategories((prev) =>
      prev.includes(title) ? prev.filter((c) => c !== title) : [...prev, title]
    );
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    await onSavePrep({
      targetWebsiteId: targetWebsiteId || null,
      wpTargetSlug: wpTargetSlug.trim(),
      wpCategories: selectedCategories,
      wpTags: tagsText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      featuredImageUrl: featuredImageUrl.trim() || null,
      featuredImageAlt: featuredImageAlt.trim(),
      publishingNotes: publishingNotes.trim(),
    });
  };

  const handleCopy = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(label);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // Clipboard blocked in restricted context
    }
  };

  const handleDownloadJson = () => {
    const blob = new Blob([JSON.stringify(livePackage, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${livePackage.postPayload.slug || 'article'}-wp-draft-package.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleDownloadHtml = () => {
    const blob = new Blob([livePackage.postPayload.contentHtml], {
      type: 'text/html;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${livePackage.postPayload.slug || 'article'}-wp-body.html`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="wp-prep-modal-title"
    >
      <div className="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4 dark:border-slate-800">
          <div className="flex items-center gap-2.5 min-w-0">
            <PackageCheck className="h-5 w-5 shrink-0 text-indigo-600 dark:text-indigo-400" />
            <div className="min-w-0">
              <h2
                id="wp-prep-modal-title"
                className="truncate font-display text-base font-bold text-slate-900 dark:text-white"
              >
                WordPress Publishing Preparation — {article.title}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Prepare clean WordPress draft markup, SEO plugin metadata, verified categories, and featured image settings.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close WordPress preparation modal"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-800"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Live Publishing Safeguard Banner */}
        <div className="border-b border-amber-200 bg-amber-50 px-5 py-2.5 text-xs text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 shrink-0 text-amber-700 dark:text-amber-300" />
              <span>
                <strong>Draft Package Only ({livePackage.publicationMode}):</strong>{' '}
                {livePackage.notice}
              </span>
            </div>
            <span className="rounded bg-amber-200/70 px-2 py-0.5 text-[11px] font-semibold dark:bg-amber-900/60">
              wpLivePublishingEnabled: {String(wpLivePublishingEnabled)}
            </span>
          </div>
        </div>

        <div className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto lg:grid-cols-12">
          {/* Left: Prep Configuration Form */}
          <form
            onSubmit={handleSave}
            className="space-y-4 border-b border-slate-200 p-5 lg:col-span-5 lg:border-r lg:border-b-0 dark:border-slate-800"
          >
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200">
                Target Website
              </label>
              <select
                aria-label="Target WordPress website"
                value={targetWebsiteId}
                onChange={(e) => {
                  setTargetWebsiteId(e.target.value);
                  setSelectedCategories([]);
                }}
                className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              >
                <option value="">Unassigned website</option>
                {websites.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name || w.domain} ({w.domain})
                  </option>
                ))}
              </select>
              <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                {activeConnection
                  ? `Connected WordPress site (${activeConnection.siteUrl}) · SEO Plugin: ${activeConnection.seoPlugin}`
                  : 'No active WordPress connection stored for this site; preparing standard WordPress + SEO meta fields.'}
              </p>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200">
                WordPress Target Slug
              </label>
              <input
                type="text"
                value={wpTargetSlug}
                onChange={(e) => setWpTargetSlug(e.target.value)}
                placeholder="your-target-article-slug"
                className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200">
                WordPress Categories (From Imported Catalog)
              </label>
              {catalogCategoriesForSite.length > 0 ? (
                <div className="mt-1.5 flex max-h-28 flex-wrap gap-1.5 overflow-y-auto rounded-lg border border-slate-200 bg-slate-50 p-2 dark:border-slate-700 dark:bg-slate-950">
                  {catalogCategoriesForSite.map((cat) => {
                    const checked = selectedCategories.includes(cat.title);
                    return (
                      <button
                        key={cat.id}
                        type="button"
                        onClick={() => toggleCategory(cat.title)}
                        className={`rounded-md px-2 py-1 text-[11px] font-medium transition ${
                          checked
                            ? 'bg-indigo-600 text-white'
                            : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
                        }`}
                      >
                        {cat.title}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <p className="mt-1 rounded-lg border border-dashed border-slate-300 p-2.5 text-[11px] text-slate-500 dark:border-slate-700 dark:text-slate-400">
                  No imported WordPress categories found for this website yet. RankPilot AI never invents catalog categories.
                </p>
              )}
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200">
                Editorial Tags (comma-separated)
              </label>
              <input
                type="text"
                value={tagsText}
                onChange={(e) => setTagsText(e.target.value)}
                placeholder="seo strategy, content workflow"
                className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200">
                  Featured Image URL
                </label>
                <input
                  type="url"
                  value={featuredImageUrl}
                  onChange={(e) => setFeaturedImageUrl(e.target.value)}
                  placeholder="https://example.com/image.jpg"
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-white"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200">
                  Featured Image Alt Text
                </label>
                <input
                  type="text"
                  value={featuredImageAlt}
                  onChange={(e) => setFeaturedImageAlt(e.target.value)}
                  placeholder="Descriptive alt text for accessibility & SEO"
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-white"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200">
                Publishing Notes
              </label>
              <textarea
                rows={2}
                value={publishingNotes}
                onChange={(e) => setPublishingNotes(e.target.value)}
                placeholder="Reminder notes for final WordPress paste & media upload..."
                className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              />
            </div>

            <button
              type="submit"
              disabled={busy}
              className="w-full rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {busy ? 'Saving Preparation...' : 'Save WordPress Draft Settings'}
            </button>
          </form>

          {/* Right: Package Inspector & Export */}
          <div className="flex flex-col space-y-4 p-5 lg:col-span-7">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
                {(
                  [
                    ['summary', 'Package & Links'],
                    ['html', 'WordPress HTML'],
                    ['json', 'Draft JSON'],
                    ['markdown', 'Markdown'],
                  ] as const
                ).map(([tabId, label]) => (
                  <button
                    key={tabId}
                    type="button"
                    onClick={() => setPreviewTab(tabId)}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                      previewTab === tabId
                        ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-white'
                        : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleDownloadHtml}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200"
                >
                  <Download className="h-3.5 w-3.5" />
                  HTML
                </button>
                <button
                  type="button"
                  onClick={handleDownloadJson}
                  className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800 dark:bg-indigo-600 dark:hover:bg-indigo-700"
                >
                  <Download className="h-3.5 w-3.5" />
                  JSON Draft
                </button>
              </div>
            </div>

            {previewTab === 'summary' && (
              <div className="space-y-4 text-xs">
                {/* SEO Plugin Meta Keys */}
                <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 dark:border-slate-800 dark:bg-slate-950/40">
                  <h4 className="font-bold text-slate-800 dark:text-slate-200">
                    SEO Plugin Metadata ({livePackage.postPayload.seoMeta.plugin})
                  </h4>
                  <dl className="mt-2 grid grid-cols-1 gap-2">
                    <div className="flex justify-between gap-2 border-b border-slate-200/70 pb-1 dark:border-slate-800">
                      <dt className="text-slate-500">Post Status</dt>
                      <dd className="font-semibold text-slate-900 dark:text-white">draft (locked)</dd>
                    </div>
                    <div className="flex justify-between gap-2 border-b border-slate-200/70 pb-1 dark:border-slate-800">
                      <dt className="text-slate-500">Slug</dt>
                      <dd className="font-mono text-slate-900 dark:text-white">/{livePackage.postPayload.slug}</dd>
                    </div>
                    <div className="flex justify-between gap-2 border-b border-slate-200/70 pb-1 dark:border-slate-800">
                      <dt className="text-slate-500">SEO Title</dt>
                      <dd className="text-right font-medium text-slate-900 dark:text-white">
                        {livePackage.postPayload.seoMeta.seoTitle}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-slate-500">Meta Description</dt>
                      <dd className="mt-0.5 text-slate-800 dark:text-slate-200">
                        {livePackage.postPayload.seoMeta.metaDescription || '(missing)'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-slate-500">Meta Keys Payload</dt>
                      <dd className="mt-1 rounded bg-white p-2 font-mono text-[11px] text-slate-700 dark:bg-slate-900 dark:text-slate-300">
                        {JSON.stringify(livePackage.postPayload.seoMeta.pluginMetaKeys, null, 2)}
                      </dd>
                    </div>
                  </dl>
                </div>

                {/* Internal Link Verification */}
                <div className="rounded-lg border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
                  <h4 className="font-bold text-slate-800 dark:text-slate-200">
                    Internal & Embedded Link Inspection ({livePackage.internalLinkChecks.length})
                  </h4>
                  {livePackage.internalLinkChecks.length === 0 ? (
                    <p className="mt-1.5 text-slate-500 dark:text-slate-400">
                      No links detected inside article body yet.
                    </p>
                  ) : (
                    <div className="mt-2 space-y-1.5">
                      {livePackage.internalLinkChecks.map((lnk, idx) => (
                        <div
                          key={`${lnk.href}_${idx}`}
                          className="flex items-center justify-between gap-2 rounded border border-slate-200/80 px-2.5 py-1.5 dark:border-slate-800"
                        >
                          <div className="min-w-0">
                            <div className="truncate font-medium text-slate-800 dark:text-slate-200">
                              {lnk.anchor || lnk.href}
                            </div>
                            <div className="truncate text-[11px] text-slate-500">{lnk.href}</div>
                          </div>
                          {lnk.status === 'verified_catalog' || lnk.status === 'verified_domain' ? (
                            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-emerald-100 px-2 py-0.5 text-[10px] font-semibold text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300">
                              <CheckCircle2 className="h-3 w-3" />
                              {lnk.status === 'verified_catalog' ? 'Verified Catalog' : 'Verified Domain'}
                            </span>
                          ) : (
                            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                              <ExternalLink className="h-3 w-3" />
                              External / Unverified
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Package Warnings */}
                {livePackage.readiness.warnings.length > 0 && (
                  <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 dark:border-amber-900/50 dark:bg-amber-950/30">
                    <div className="flex items-center gap-1.5 font-semibold text-amber-900 dark:text-amber-200">
                      <AlertTriangle className="h-4 w-4" />
                      Pre-Publish Checks ({livePackage.readiness.warnings.length})
                    </div>
                    <ul className="mt-1 list-disc space-y-0.5 pl-4 text-amber-900 dark:text-amber-200">
                      {livePackage.readiness.warnings.map((w, i) => (
                        <li key={i}>{w}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}

            {previewTab === 'html' && (
              <div className="space-y-2">
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => void handleCopy('html', livePackage.postPayload.contentHtml)}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200"
                  >
                    {copiedKey === 'html' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    {copiedKey === 'html' ? 'Copied HTML' : 'Copy Body HTML'}
                  </button>
                </div>
                <pre className="max-h-96 overflow-auto rounded-lg border border-slate-200 bg-slate-950 p-3.5 text-[11px] text-slate-100 dark:border-slate-800">
                  {livePackage.postPayload.contentHtml}
                </pre>
              </div>
            )}

            {previewTab === 'json' && (
              <div className="space-y-2">
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() =>
                      void handleCopy('json', JSON.stringify(livePackage, null, 2))
                    }
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200"
                  >
                    {copiedKey === 'json' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    {copiedKey === 'json' ? 'Copied JSON' : 'Copy JSON Package'}
                  </button>
                </div>
                <pre className="max-h-96 overflow-auto rounded-lg border border-slate-200 bg-slate-950 p-3.5 text-[11px] text-slate-100 dark:border-slate-800">
                  {JSON.stringify(livePackage, null, 2)}
                </pre>
              </div>
            )}

            {previewTab === 'markdown' && (
              <div className="space-y-2">
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => void handleCopy('md', articleMarkdown)}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200"
                  >
                    {copiedKey === 'md' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    {copiedKey === 'md' ? 'Copied Markdown' : 'Copy Markdown'}
                  </button>
                </div>
                <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-lg border border-slate-200 bg-slate-950 p-3.5 text-[11px] text-slate-100 dark:border-slate-800">
                  {articleMarkdown}
                </pre>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
