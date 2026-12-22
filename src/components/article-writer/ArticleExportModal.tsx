import React, { useMemo, useState } from 'react';
import { Check, Copy, Download, FileCode2, FileText, Globe, Info, X } from 'lucide-react';
import {
  buildWordPressDraftPreview,
  exportArticleCleanHtmlFragment,
  exportArticleFullHtmlDocument,
  exportArticleMarkdown,
  exportArticlePlainText,
  slugifyText,
} from '../../lib/articleWriter';
import { SeoArticle } from '../../types';

type ExportTab = 'markdown' | 'html_fragment' | 'html_full' | 'plain_text' | 'wordpress_draft';

interface ArticleExportModalProps {
  article: SeoArticle;
  onClose: () => void;
}

export function ArticleExportModal({ article, onClose }: ArticleExportModalProps) {
  const [activeTab, setActiveTab] = useState<ExportTab>('markdown');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const markdownOutput = useMemo(() => exportArticleMarkdown(article), [article]);
  const cleanHtmlOutput = useMemo(() => exportArticleCleanHtmlFragment(article), [article]);
  const fullHtmlOutput = useMemo(() => exportArticleFullHtmlDocument(article), [article]);
  const plainTextOutput = useMemo(() => exportArticlePlainText(article), [article]);
  const wpDraft = useMemo(() => buildWordPressDraftPreview(article), [article]);

  const baseFilename = slugifyText(article.seoMetadata?.slug || article.title || 'article');

  const handleCopy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2000);
    } catch {
      // Fallback ignored if clipboard blocked
    }
  };

  const handleDownload = (filename: string, content: string, mimeType: string) => {
    const blob = new Blob([content], { type: `${mimeType};charset=utf-8` });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const tabs: Array<{ id: ExportTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: 'markdown', label: 'Markdown (.md)', icon: FileText },
    { id: 'html_fragment', label: 'Clean HTML', icon: FileCode2 },
    { id: 'html_full', label: 'Full HTML Doc', icon: FileCode2 },
    { id: 'plain_text', label: 'Plain Text', icon: FileText },
    { id: 'wordpress_draft', label: 'WordPress Draft Preview', icon: Globe },
  ];

  const activeTextOutput =
    activeTab === 'markdown'
      ? markdownOutput
      : activeTab === 'html_fragment'
      ? cleanHtmlOutput
      : activeTab === 'html_full'
      ? fullHtmlOutput
      : plainTextOutput;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="export-modal-title"
    >
      <div className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4 dark:border-slate-800">
          <div>
            <h2 id="export-modal-title" className="font-display text-base font-bold text-slate-900 dark:text-slate-100">
              Export SEO Article
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              {article.title || 'Untitled Article'} — {article.wordCount.toLocaleString()} words
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            aria-label="Close export modal"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex flex-wrap gap-1.5 border-b border-slate-200 bg-slate-50 px-6 py-2.5 dark:border-slate-800 dark:bg-slate-950/60">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                  active
                    ? 'bg-indigo-600 text-white'
                    : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        <div className="flex-1 overflow-y-auto p-6">
          {activeTab === 'wordpress_draft' ? (
            <div className="space-y-4">
              <div className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                <div>
                  <span className="font-semibold">Draft Preview Only:</span> {wpDraft.notice}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {[
                  { key: 'wp-title', label: 'Post Title (H1)', value: wpDraft.title },
                  { key: 'wp-slug', label: 'Permalink Slug', value: `/${wpDraft.slug}` },
                  { key: 'wp-seo-title', label: 'SEO Meta Title', value: wpDraft.seoTitle },
                  { key: 'wp-focus-kw', label: 'Focus Keyword', value: wpDraft.focusKeyword },
                ].map((field) => (
                  <div
                    key={field.key}
                    className="rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-slate-800 dark:bg-slate-950/50"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                        {field.label}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleCopy(field.key, field.value)}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-600 hover:underline dark:text-indigo-400"
                      >
                        {copiedKey === field.key ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                        {copiedKey === field.key ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                    <p className="mt-1 break-words text-xs font-medium text-slate-900 dark:text-slate-100">
                      {field.value || '—'}
                    </p>
                  </div>
                ))}
              </div>

              <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-slate-800 dark:bg-slate-950/50">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                    Meta Description
                  </span>
                  <button
                    type="button"
                    onClick={() => handleCopy('wp-meta-desc', wpDraft.seoDescription)}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-600 hover:underline dark:text-indigo-400"
                  >
                    {copiedKey === 'wp-meta-desc' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                    {copiedKey === 'wp-meta-desc' ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <p className="mt-1 text-xs text-slate-800 dark:text-slate-200">
                  {wpDraft.seoDescription || '—'}
                </p>
              </div>

              <div>
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Sanitized WordPress Post Body HTML (H1 excluded to prevent duplicate heading)
                  </span>
                  <button
                    type="button"
                    onClick={() => handleCopy('wp-html', wpDraft.contentHtml)}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
                  >
                    {copiedKey === 'wp-html' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    <span>{copiedKey === 'wp-html' ? 'Copied WP HTML' : 'Copy WP Body HTML'}</span>
                  </button>
                </div>
                <pre className="max-h-72 overflow-auto rounded-xl border border-slate-200 bg-slate-900 p-4 font-mono text-[11px] leading-relaxed text-slate-100 dark:border-slate-800">
                  {wpDraft.contentHtml || '<!-- No content generated yet -->'}
                </pre>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {activeTab === 'markdown' && 'Clean Markdown format ready for CMS, Git, or Notion.'}
                  {activeTab === 'html_fragment' && 'Sanitized HTML body fragment stripped of unsafe tags & attributes.'}
                  {activeTab === 'html_full' && 'Complete standalone HTML5 document with title and meta description tags.'}
                  {activeTab === 'plain_text' && 'Plain readable text without Markdown syntax or HTML markup.'}
                </p>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleCopy(activeTab, activeTextOutput)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    {copiedKey === activeTab ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                    <span>{copiedKey === activeTab ? 'Copied' : 'Copy to Clipboard'}</span>
                  </button>
                  {(activeTab === 'markdown' || activeTab === 'html_full' || activeTab === 'plain_text') && (
                    <button
                      type="button"
                      onClick={() => {
                        if (activeTab === 'markdown') {
                          handleDownload(`${baseFilename}.md`, markdownOutput, 'text/markdown');
                        } else if (activeTab === 'html_full') {
                          handleDownload(`${baseFilename}.html`, fullHtmlOutput, 'text/html');
                        } else {
                          handleDownload(`${baseFilename}.txt`, plainTextOutput, 'text/plain');
                        }
                      }}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
                    >
                      <Download className="h-3.5 w-3.5" />
                      <span>
                        Download {activeTab === 'markdown' ? '.md' : activeTab === 'html_full' ? '.html' : '.txt'}
                      </span>
                    </button>
                  )}
                </div>
              </div>
              <pre className="max-h-[420px] overflow-auto rounded-xl border border-slate-200 bg-slate-50 p-4 font-mono text-xs leading-relaxed text-slate-800 whitespace-pre-wrap dark:border-slate-800 dark:bg-slate-950 dark:text-slate-200">
                {activeTextOutput || 'Nothing to export yet — write or generate content first.'}
              </pre>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
