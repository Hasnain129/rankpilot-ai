import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import type * as ReactNS from 'react';
import type { Root } from 'react-dom/client';
import type {
  GscSnapshot,
  NavSection,
  SeoArticle,
  SeoAudit,
  Website,
} from '../src/types';

interface ListenerEntry {
  fn: (e: MockEvent) => void;
  capture: boolean;
}

class MockEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented = false;
  cancelBubble = false;
  target: unknown = null;
  currentTarget: unknown = null;

  constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean }) {
    this.type = type;
    this.bubbles = Boolean(init?.bubbles);
    this.cancelable = Boolean(init?.cancelable);
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this.cancelBubble = true;
  }
}

class MockNode {
  nodeType: number;
  nodeName: string;
  ownerDocument: MockDocument;
  parentNode: MockNode | null = null;
  childNodes: MockNode[] = [];
  nodeValue: string | null = null;

  constructor(nodeType: number, nodeName: string, ownerDocument: MockDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }
  get firstChild() {
    return this.childNodes[0] || null;
  }
  appendChild<T extends MockNode>(child: T): T {
    if (child.nodeType === 11) {
      for (const c of [...child.childNodes]) this.appendChild(c);
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends MockNode>(newNode: T, refNode: MockNode | null): T {
    if (!refNode) return this.appendChild(newNode);
    if (newNode.nodeType === 11) {
      for (const c of [...newNode.childNodes]) this.insertBefore(c, refNode);
      return newNode;
    }
    if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
    const idx = this.childNodes.indexOf(refNode);
    if (idx === -1) return this.appendChild(newNode);
    newNode.parentNode = this;
    this.childNodes.splice(idx, 0, newNode);
    return newNode;
  }
  removeChild<T extends MockNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(val: string) {
    this.childNodes = [];
    if (val) this.appendChild(new MockTextNode(String(val), this.ownerDocument));
  }
}

class MockTextNode extends MockNode {
  constructor(text: string, ownerDocument: MockDocument) {
    super(3, '#text', ownerDocument);
    this.nodeValue = String(text);
  }
  override get textContent(): string {
    return this.nodeValue || '';
  }
  override set textContent(val: string) {
    this.nodeValue = String(val);
  }
}

class MockCommentNode extends MockNode {
  constructor(text: string, ownerDocument: MockDocument) {
    super(8, '#comment', ownerDocument);
    this.nodeValue = String(text);
  }
  override get textContent(): string {
    return '';
  }
}

class MockElement extends MockNode {
  tagName: string;
  namespaceURI: string;
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  listeners = new Map<string, ListenerEntry[]>();
  _value = '';
  _checked = false;
  selected = false;
  disabled = false;
  readOnly = false;
  selectionStart = 0;
  selectionEnd = 0;
  _innerHTML = '';
  _classes = new Set<string>();
  classList = {
    add: (...tokens: string[]) => tokens.forEach((t) => this._classes.add(t)),
    remove: (...tokens: string[]) => tokens.forEach((t) => this._classes.delete(t)),
    contains: (token: string) => this._classes.has(token),
    toggle: (token: string) => {
      if (this._classes.has(token)) {
        this._classes.delete(token);
        return false;
      }
      this._classes.add(token);
      return true;
    },
  };

  constructor(tagName: string, ownerDocument: MockDocument, namespaceURI = 'http://www.w3.org/1999/xhtml') {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = namespaceURI;
  }

  get value(): string {
    return this._value;
  }
  set value(v: string) {
    this._value = String(v ?? '');
  }
  get checked(): boolean {
    return this._checked;
  }
  set checked(v: boolean) {
    this._checked = Boolean(v);
  }
  get innerHTML(): string {
    return this._innerHTML;
  }
  set innerHTML(v: string) {
    this._innerHTML = String(v ?? '');
  }
  get options(): MockElement[] {
    return this.childNodes.filter(
      (c): c is MockElement => c instanceof MockElement && c.tagName === 'OPTION'
    );
  }
  get selectedIndex(): number {
    const opts = this.options;
    const idx = opts.findIndex((o) => o.selected || o.value === this._value);
    return idx >= 0 ? idx : 0;
  }
  set selectedIndex(idx: number) {
    const opts = this.options;
    opts.forEach((o, i) => {
      o.selected = i === idx;
    });
    if (opts[idx]) this._value = opts[idx].value;
  }
  setAttribute(k: string, v: string) {
    const str = String(v);
    this.attributes.set(k, str);
    if (k === 'value') this._value = str;
    if (k === 'disabled') this.disabled = str !== 'false';
  }
  getAttribute(k: string): string | null {
    return this.attributes.get(k) ?? null;
  }
  removeAttribute(k: string) {
    this.attributes.delete(k);
    if (k === 'disabled') this.disabled = false;
  }
  addEventListener(type: string, fn: (e: MockEvent) => void, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const arr = this.listeners.get(type) || [];
    arr.push({ fn, capture });
    this.listeners.set(type, arr);
  }
  removeEventListener(type: string, fn: (e: MockEvent) => void, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const arr = this.listeners.get(type) || [];
    this.listeners.set(
      type,
      arr.filter((e) => e.fn !== fn || e.capture !== capture)
    );
  }
  dispatchEvent(event: MockEvent): boolean {
    event.target = this;
    const pathChain: Array<MockElement | MockDocument> = [];
    let cur: MockNode | null = this;
    while (cur) {
      if (cur instanceof MockElement || cur instanceof MockDocument) pathChain.unshift(cur);
      cur = cur.parentNode;
    }
    for (const node of pathChain) {
      if (event.cancelBubble) break;
      event.currentTarget = node;
      for (const entry of [...(node.listeners.get(event.type) || [])]) {
        if (entry.capture) entry.fn.call(node, event);
      }
    }
    for (let i = pathChain.length - 1; i >= 0; i--) {
      if (event.cancelBubble) break;
      const node = pathChain[i];
      event.currentTarget = node;
      for (const entry of [...(node.listeners.get(event.type) || [])]) {
        if (!entry.capture) entry.fn.call(node, event);
      }
      if (!event.bubbles && node === this) break;
    }
    return !event.defaultPrevented;
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  blur() {}
  override get textContent(): string {
    if (this._innerHTML) return this._innerHTML.replace(/<[^>]*>/g, ' ');
    return super.textContent;
  }
  override set textContent(val: string) {
    this._innerHTML = '';
    super.textContent = val;
  }
}

class MockDocument extends MockNode {
  documentElement: MockElement;
  head: MockElement;
  body: MockElement;
  defaultView: unknown = null;
  activeElement: MockNode | null = null;
  oninput: unknown = null;
  onchange: unknown = null;
  onclick: unknown = null;
  onselectionchange: unknown = null;
  listeners = new Map<string, ListenerEntry[]>();

  constructor() {
    super(9, '#document', null as never);
    this.ownerDocument = this;
    this.documentElement = new MockElement('html', this);
    this.head = new MockElement('head', this);
    this.body = new MockElement('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;
  }
  createElement(tag: string) {
    return new MockElement(tag, this);
  }
  createElementNS(ns: string, tag: string) {
    return new MockElement(tag, this, ns);
  }
  createTextNode(text: string) {
    return new MockTextNode(text, this);
  }
  createComment(text: string) {
    return new MockCommentNode(text, this);
  }
  createDocumentFragment() {
    return new MockNode(11, '#document-fragment', this);
  }
  addEventListener(type: string, fn: (e: MockEvent) => void, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const arr = this.listeners.get(type) || [];
    arr.push({ fn, capture });
    this.listeners.set(type, arr);
  }
  removeEventListener(type: string, fn: (e: MockEvent) => void, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const arr = this.listeners.get(type) || [];
    this.listeners.set(
      type,
      arr.filter((entry) => entry.fn !== fn || entry.capture !== capture)
    );
  }
}

function walkElements(root: MockNode, out: MockElement[] = []): MockElement[] {
  for (const child of root.childNodes) {
    if (child instanceof MockElement) {
      out.push(child);
      walkElements(child, out);
    }
  }
  return out;
}

function findButton(root: MockNode, label: string | RegExp): MockElement {
  const btns = walkElements(root).filter((el) => el.tagName === 'BUTTON');
  const found = btns.find((b) =>
    typeof label === 'string' ? b.textContent.includes(label) : label.test(b.textContent)
  );
  assert.ok(
    found,
    `Expected button matching ${String(label)}. Available: ${btns.map((b) => b.textContent.trim()).join(' | ')}`
  );
  return found;
}

function findInput(root: MockNode, placeholderIncludes: string): MockElement {
  const els = walkElements(root).filter(
    (el) => el.tagName === 'INPUT' || el.tagName === 'TEXTAREA'
  );
  const found = els.find((el) => (el.getAttribute('placeholder') || '').includes(placeholderIncludes));
  assert.ok(found, `Expected input matching placeholder "${placeholderIncludes}"`);
  return found;
}

describe('Article Writer Firestore Subscription & Error Isolation Regression Suite', () => {
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realConsoleError = console.error;
  const origLoad = (Module as unknown as { _load: Function })._load;
  const savedGlobals: Record<string, unknown> = {};
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();

  let React!: typeof ReactNS;
  let createRootFn!: (el: HTMLElement) => Root;
  let doc!: MockDocument;

  // Simulated Firestore state shared per test
  let activeSubscriptions = new Map<string, number>();
  let totalUnsubsByCollection = new Map<string, number>();
  let denyArticlesRead = true;
  let seededArticles: SeoArticle[] = [];
  let recordedConsoleErrors: string[] = [];
  let mockFetchImpl!: typeof fetch;

  before(() => {
    doc = new MockDocument();
    const store = new Map<string, string>();
    const setGlobal = (k: string, v: unknown) => {
      savedGlobals[k] = (globalThis as Record<string, unknown>)[k];
      (globalThis as Record<string, unknown>)[k] = v;
    };
    class MockIFrameElement extends MockElement {}
    setGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    setGlobal('document', doc);
    setGlobal('HTMLElement', MockElement);
    setGlobal('Element', MockElement);
    setGlobal('Node', MockNode);
    setGlobal('HTMLInputElement', MockElement);
    setGlobal('HTMLTextAreaElement', MockElement);
    setGlobal('HTMLSelectElement', MockElement);
    setGlobal('HTMLIFrameElement', MockIFrameElement);
    setGlobal('Event', MockEvent);
    setGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, String(v));
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      clear: () => store.clear(),
    });
    const winRef: Record<string, unknown> = {
      document: doc,
      localStorage: (globalThis as Record<string, unknown>).localStorage,
      HTMLElement: MockElement,
      HTMLIFrameElement: MockIFrameElement,
      HTMLInputElement: MockElement,
      HTMLTextAreaElement: MockElement,
      HTMLSelectElement: MockElement,
      matchMedia: () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
      scrollTo: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      location: { pathname: '/dashboard', search: '', hostname: '127.0.0.1', href: 'http://127.0.0.1/' },
      top: null as unknown,
      self: null as unknown,
    };
    Object.setPrototypeOf(winRef, globalThis);
    winRef.top = winRef;
    winRef.self = winRef;
    doc.defaultView = winRef;
    setGlobal('window', winRef);
    setGlobal('self', winRef);

    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      const handle = realSetTimeout(
        (...cbArgs: unknown[]) => {
          activeTimers.delete(handle);
          fn(...cbArgs);
        },
        delay,
        ...args
      );
      activeTimers.add(handle);
      return handle;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
      if (handle !== undefined) activeTimers.delete(handle);
      realClearTimeout(handle);
    }) as typeof clearTimeout;

    console.error = (...args: unknown[]) => {
      recordedConsoleErrors.push(args.map((a) => String(a)).join(' '));
    };

    const seedWebsite: Website = {
      id: 'web_iso_1',
      ownerId: 'uid_iso_1',
      name: 'Acme Storefront',
      url: 'https://acme-store.example',
      domain: 'acme-store.example',
      trackingId: 'rp_iso_1',
      seoScore: 91,
      pagesScanned: 18,
      status: 'active',
      createdAt: '2026-12-10T01:00:00.000Z',
    };
    const seedAudit: SeoAudit = {
      id: 'aud_iso_1',
      ownerId: 'uid_iso_1',
      websiteId: 'web_iso_1',
      url: 'https://acme-store.example/',
      score: 91,
      loadTimeMs: 420,
      httpStatus: 200,
      title: 'Acme Storefront Home',
      metaDescription: 'Official storefront',
      h1Count: 1,
      h2Count: 4,
      h3Count: 2,
      wordCount: 820,
      totalImages: 5,
      missingAltCount: 0,
      internalLinks: 12,
      externalLinks: 2,
      brokenLinksCount: 0,
      hasViewport: true,
      hasCanonical: true,
      hasOpenGraph: true,
      mobileFriendly: true,
      issues: [],
      recommendations: [],
      summary: 'Healthy site baseline',
      createdAt: '2026-12-10T02:00:00.000Z',
    };
    const seedGsc: GscSnapshot = {
      id: 'gsc_iso_1',
      ownerId: 'uid_iso_1',
      websiteId: 'web_iso_1',
      propertyUrl: 'https://acme-store.example/',
      dateRangeStart: '2026-11-10',
      dateRangeEnd: '2026-12-10',
      totalClicks: 420,
      totalImpressions: 8400,
      avgCtr: 5.0,
      avgPosition: 6.4,
      prevClicks: 380,
      prevImpressions: 7900,
      dailySeries: [
        { date: '2026-12-09', clicks: 200, impressions: 4100, ctr: 4.88, position: 6.5 },
        { date: '2026-12-10', clicks: 220, impressions: 4300, ctr: 5.12, position: 6.3 },
      ],
      topQueries: [],
      topPages: [],
      createdAt: '2026-12-10T02:30:00.000Z',
    };

    const collectionData: Record<string, Array<{ id: string; data: Record<string, unknown> }>> = {
      websites: [{ id: seedWebsite.id, data: { ...seedWebsite } }],
      seoAudits: [{ id: seedAudit.id, data: { ...seedAudit } }],
      siteCrawls: [],
      wpConnections: [],
      wpEntities: [],
      seoOptimizations: [],
      gscSnapshots: [{ id: seedGsc.id, data: { ...seedGsc } }],
      trackedKeywords: [],
      technicalSnapshots: [],
      syncLogs: [],
      keywordProjects: [],
      seoRecommendations: [],
      analyticsSnapshots: [],
    };

    const mockFirestoreModule = {
      collection: (_db: unknown, colName: string) => ({ colName }),
      query: (colRef: { colName: string }) => ({ colName: colRef.colName }),
      where: () => ({}),
      doc: (_db: unknown, colName: string, id: string) => ({ colName, id }),
      serverTimestamp: () => '2026-12-10T03:00:00.000Z',
      onSnapshot: (
        q: { colName: string },
        onNext: (snap: { docs: Array<{ id: string; data: () => Record<string, unknown> }> }) => void,
        onError?: (err: { code: string; message: string }) => void
      ) => {
        const colName = q.colName;
        activeSubscriptions.set(colName, (activeSubscriptions.get(colName) || 0) + 1);
        let unsubscribed = false;

        queueMicrotask(() => {
          if (unsubscribed) return;
          if (colName === 'articles') {
            if (denyArticlesRead) {
              onError?.({
                code: 'permission-denied',
                message: 'Missing or insufficient permissions.',
              });
              return;
            }
            onNext({
              docs: seededArticles.map((art) => ({
                id: art.id,
                data: () => ({ ...art }),
              })),
            });
            return;
          }
          const rows = collectionData[colName] || [];
          onNext({
            docs: rows.map((r) => ({ id: r.id, data: () => ({ ...r.data }) })),
          });
        });

        return () => {
          if (!unsubscribed) {
            unsubscribed = true;
            const current = activeSubscriptions.get(colName) || 0;
            if (current <= 1) activeSubscriptions.delete(colName);
            else activeSubscriptions.set(colName, current - 1);
            totalUnsubsByCollection.set(colName, (totalUnsubsByCollection.get(colName) || 0) + 1);
          }
        };
      },
      writeBatch: () => ({ set: () => {}, update: () => {}, delete: () => {}, commit: async () => {} }),
      setDoc: async () => {},
      updateDoc: async () => {},
      deleteDoc: async () => {},
      runTransaction: async () => 1,
    };

    const stubFirebaseModule = {
      db: {},
      auth: {
        currentUser: {
          uid: 'uid_iso_1',
          email: 'owner@acme-store.example',
          emailVerified: true,
          getIdToken: async () => 'test-token-iso',
        },
      },
      googleProvider: {},
      OperationType: {
        CREATE: 'create',
        UPDATE: 'update',
        DELETE: 'delete',
        LIST: 'list',
        GET: 'get',
        WRITE: 'write',
      },
      handleFirestoreError: (err: unknown, operationType: string, targetPath: string | null) => {
        const info = {
          error: err instanceof Error ? err.message : (err as { message?: string })?.message || String(err),
          operationType,
          path: targetPath,
          authInfo: { userId: 'uid_iso_1', emailVerified: true },
        };
        console.error('Firestore Error: ', JSON.stringify(info));
        throw new Error(JSON.stringify(info));
      },
    };

    const stubAuthValue = {
      user: {
        uid: 'uid_iso_1',
        email: 'owner@acme-store.example',
        emailVerified: true,
        getIdToken: async () => 'test-token-iso',
      },
      profile: {
        uid: 'uid_iso_1',
        email: 'owner@acme-store.example',
        displayName: 'Owner',
        role: 'member',
        plan: 'free',
      },
      authReady: true,
      loading: false,
      logout: async () => {},
      resendVerification: async () => {},
      reloadUser: async () => true,
    };

    const stubAuthModule = {
      AuthProvider: ({ children }: { children: ReactNS.ReactNode }) => children,
      useAuth: () => stubAuthValue,
    };

    const resolvedFirebaseBase = path.resolve(process.cwd(), 'src/lib/firebase');
    const resolvedAuthBase = path.resolve(process.cwd(), 'src/context/AuthContext');

    (Module as unknown as { _load: Function })._load = function (
      request: string,
      parent: { filename?: string } | undefined,
      isMain: boolean
    ) {
      if (request === 'firebase/firestore') {
        return mockFirestoreModule;
      }
      if (parent?.filename && request.startsWith('.')) {
        const target = path.resolve(path.dirname(parent.filename), request).replace(/\.(tsx?|jsx?)$/, '');
        if (target === resolvedFirebaseBase) return stubFirebaseModule;
        if (target === resolvedAuthBase) return stubAuthModule;
      }
      return origLoad.call(this, request, parent, isMain);
    };

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      mockFetchImpl(input, init)) as typeof fetch;

    const req = createRequire(import.meta.url);
    React = req('react') as typeof ReactNS;
    createRootFn = (req('react-dom/client') as { createRoot: typeof createRootFn }).createRoot;
  });

  after(() => {
    (Module as unknown as { _load: Function })._load = origLoad;
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    console.error = realConsoleError;
    for (const h of activeTimers) realClearTimeout(h);
    activeTimers.clear();
    for (const [k, v] of Object.entries(savedGlobals)) {
      if (v === undefined) delete (globalThis as Record<string, unknown>)[k];
      else (globalThis as Record<string, unknown>)[k] = v;
    }
  });

  it('isolates Article Writer permission-denied errors from DashboardView and scopes listener lifecycle cleanly', async () => {
    activeSubscriptions = new Map();
    totalUnsubsByCollection = new Map();
    denyArticlesRead = true;
    seededArticles = [];
    recordedConsoleErrors = [];
    mockFetchImpl = async () =>
      new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    const req = createRequire(import.meta.url);
    const { ThemeProvider } = req('../src/context/ThemeContext.tsx');
    const { ToastProvider } = req('../src/context/ToastContext.tsx');
    const { useWorkspaceData } = req('../src/hooks/useWorkspaceData.ts');
    const { useArticleWriterData } = req('../src/hooks/useArticleWriterData.ts');
    const { DashboardView } = req('../src/views/DashboardView.tsx');
    const { ArticleWriterView } = req('../src/views/ArticleWriterView.tsx');

    let setSectionExternal!: (next: NavSection) => void;
    let latestCoreError: string | null = 'unset';
    let latestCoreLoading = true;
    let latestCoreWebsitesCount = 0;

    function IsolatedHarness() {
      const [section, setSection] = React.useState<NavSection>('dashboard');
      setSectionExternal = setSection;

      const core = useWorkspaceData();
      const articleData = useArticleWriterData({
        enabled: section === 'article-writer',
      });

      latestCoreError = core.error;
      latestCoreLoading = core.loading;
      latestCoreWebsitesCount = core.websites.length;

      return React.createElement(
        ThemeProvider,
        null,
        React.createElement(
          ToastProvider,
          null,
          React.createElement(
            'div',
            null,
            section === 'dashboard' &&
              React.createElement(DashboardView, {
                websites: core.websites,
                seoAudits: core.seoAudits,
                siteCrawls: core.siteCrawls,
                seoOptimizations: core.seoOptimizations,
                gscSnapshots: core.gscSnapshots,
                analyticsSnapshots: core.analyticsSnapshots,
                trackedKeywords: core.trackedKeywords,
                technicalSnapshots: core.technicalSnapshots,
                seoRecommendations: core.seoRecommendations,
                selectedWebsiteId: 'all',
                loading: core.loading,
                error: core.error,
                onNavigate: setSection,
                onAddWebsite: () => {},
              }),
            section === 'article-writer' &&
              React.createElement(ArticleWriterView, {
                websites: core.websites,
                articles: articleData.articles,
                keywordProjects: core.keywordProjects,
                trackedKeywords: core.trackedKeywords,
                wpEntities: core.wpEntities,
                siteCrawls: core.siteCrawls,
                selectedWebsiteId: 'all',
                loading: articleData.loading,
                error: articleData.error,
                permissionDenied: articleData.permissionDenied,
                onRetryLoad: articleData.retry,
                onArticleSynced: articleData.upsertLocalArticle,
                onArticleDeleted: articleData.removeLocalArticle,
              })
          )
        )
      );
    }

    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRootFn(container as unknown as HTMLElement);

    try {
      await React.act(async () => {
        root.render(React.createElement(IsolatedHarness));
      });
      await React.act(async () => {
        await new Promise((r) => realSetTimeout(r, 20));
      });

      // 1) Dashboard settles cleanly with 13 core subscriptions and ZERO articles subscription
      assert.equal(activeSubscriptions.has('articles'), false, 'articles listener must not subscribe on dashboard');
      assert.equal(activeSubscriptions.size, 13, 'only the 13 core workspace collections should subscribe');
      assert.equal(latestCoreLoading, false);
      assert.equal(latestCoreError, null);
      assert.equal(latestCoreWebsitesCount, 1);
      assert.ok(container.textContent.includes('91/100'));
      assert.ok(container.textContent.includes('420'));
      assert.ok(!container.textContent.includes('Unable to load SEO dashboard metrics'));

      // 2) Open Article Writer while rules are undeployed -> permission-denied stays strictly local
      await React.act(async () => {
        setSectionExternal('article-writer');
      });
      await React.act(async () => {
        await new Promise((r) => realSetTimeout(r, 20));
      });

      assert.equal(activeSubscriptions.get('articles'), 1, 'articles listener activates inside Article Writer');
      assert.equal(latestCoreError, null, 'core workspace error must stay null when articles is denied');
      assert.ok(
        recordedConsoleErrors.some((msg) => msg.includes('Firestore Error:') && msg.includes('articles')),
        'security diagnostic error must still be logged via handleFirestoreError'
      );
      assert.ok(
        container.textContent.includes('Article Writer Persistence Unavailable'),
        'clear module-specific unavailable state must render'
      );
      assert.ok(
        !container.textContent.includes('No SEO Articles Created Yet'),
        'must not falsely display empty-library onboarding copy during permission denial'
      );

      // 3) Return to Dashboard -> articles listener unsubscribes cleanly & Dashboard stays healthy
      await React.act(async () => {
        setSectionExternal('dashboard');
      });
      await React.act(async () => {
        await new Promise((r) => realSetTimeout(r, 15));
      });

      assert.equal(activeSubscriptions.has('articles'), false, 'articles listener must clean up on navigation away');
      assert.equal(totalUnsubsByCollection.get('articles'), 1, 'unsubscribe callback must execute cleanly');
      assert.equal(latestCoreError, null);
      assert.ok(container.textContent.includes('91/100'));
      assert.ok(!container.textContent.includes('Unable to load SEO dashboard metrics'));

      // 4) Re-enter Article Writer, deploy rules (flip mock flag), and Retry Connection
      await React.act(async () => {
        setSectionExternal('article-writer');
      });
      await React.act(async () => {
        await new Promise((r) => realSetTimeout(r, 20));
      });
      assert.ok(container.textContent.includes('Article Writer Persistence Unavailable'));

      denyArticlesRead = false;
      seededArticles = [
        {
          id: 'art_recovered_1',
          ownerId: 'uid_iso_1',
          websiteId: 'web_iso_1',
          title: 'Post Rules Deployment Guide',
          primaryKeyword: 'seo architecture',
          secondaryKeywords: [],
          configuration: {
            websiteId: 'web_iso_1',
            primaryKeyword: 'seo architecture',
            secondaryKeywords: [],
            topic: 'Post Rules Deployment Guide',
            targetAudience: 'SEO leads',
            country: 'US',
            language: 'en',
            searchIntent: 'informational',
            tone: 'professional',
            articleType: 'blog_post',
            targetWordCount: 1500,
          },
          brief: null,
          outline: null,
          content: '# Post Rules Deployment Guide\n\nVerified live article.',
          seoMetadata: {
            seoTitle: 'Post Rules Deployment Guide',
            metaDescription: 'Guide',
            slug: 'post-rules-deployment-guide',
            focusKeyword: 'seo architecture',
            suggestedExcerpt: '',
            relatedKeywords: [],
            faqs: [],
          },
          seoAnalysis: {
            overallScore: 86,
            wordCount: 500,
            readingTimeMinutes: 3,
            keywordOccurrences: 3,
            keywordDensityPct: 0.6,
            checks: [],
            recommendations: [],
            methodologyNote: 'Test',
          },
          wordCount: 500,
          status: 'completed',
          revision: 1,
          generationProgress: { state: 'completed', completedSections: 1, totalSections: 1 },
          createdAt: '2026-12-10T04:00:00.000Z',
          updatedAt: '2026-12-10T04:00:00.000Z',
        },
      ];

      await React.act(async () => {
        findButton(container, 'Retry Connection').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await React.act(async () => {
        await new Promise((r) => realSetTimeout(r, 25));
      });

      assert.ok(!container.textContent.includes('Article Writer Persistence Unavailable'));
      assert.ok(container.textContent.includes('Post Rules Deployment Guide'));
    } finally {
      await React.act(async () => {
        root.unmount();
      });
      for (const h of activeTimers) realClearTimeout(h);
      activeTimers.clear();
    }
  });

  it('surfaces honest save failures when Firestore article writes return 403 PERMISSION_DENIED', async () => {
    mockFetchImpl = async (input: RequestInfo | URL) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.startsWith('/api/articles/catalog')) {
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlStr.startsWith('/api/articles')) {
        return new Response(
          JSON.stringify({
            error: 'Missing or insufficient permissions.',
            code: 'PERMISSION_DENIED',
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    };

    const req = createRequire(import.meta.url);
    const { ThemeProvider } = req('../src/context/ThemeContext.tsx');
    const { ToastProvider } = req('../src/context/ToastContext.tsx');
    const { ArticleWriterView } = req('../src/views/ArticleWriterView.tsx');

    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRootFn(container as unknown as HTMLElement);

    let syncedCalled = false;
    try {
      await React.act(async () => {
        root.render(
          React.createElement(
            ThemeProvider,
            null,
            React.createElement(
              ToastProvider,
              null,
              React.createElement(ArticleWriterView, {
                websites: [],
                articles: [],
                keywordProjects: [],
                trackedKeywords: [],
                wpEntities: [],
                siteCrawls: [],
                selectedWebsiteId: 'all',
                loading: false,
                error:
                  'Article Writer persistence is currently unavailable (Firestore permission denied).',
                permissionDenied: true,
                onArticleSynced: () => {
                  syncedCalled = true;
                },
              })
            )
          )
        );
      });

      await React.act(async () => {
        findButton(container, 'New Article').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });

      // Set required topic and primary keyword in Step 1 then attempt Save Progress
      const kwInput = findInput(container, 'technical seo checklist');
      const topicInput = findInput(container, 'Step-by-step ecommerce technical SEO');
      const setVal = (el: MockElement, val: string) => {
        const tracker = (el as unknown as { _valueTracker?: { setValue: (v: string) => void } })
          ._valueTracker;
        const prev = el.value;
        el.value = val;
        tracker?.setValue(prev);
        el.dispatchEvent(new MockEvent('input', { bubbles: true, cancelable: true }));
      };

      await React.act(async () => {
        setVal(kwInput, 'technical seo audit');
        setVal(topicInput, 'Technical SEO Audit Guide');
      });

      await React.act(async () => {
        findButton(container, 'Save Progress').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await React.act(async () => {
        await new Promise((r) => realSetTimeout(r, 25));
      });

      assert.equal(syncedCalled, false, 'failed 403 write must never invoke local sync success callback');
      assert.ok(!container.textContent.includes('Article saved'), 'must not show fake save success toast');
      assert.ok(
        container.textContent.includes('Save failed') &&
          container.textContent.includes('Draft could not be saved to Firestore persistence'),
        'must surface honest save failure banner and toast to the user'
      );
    } finally {
      await React.act(async () => {
        root.unmount();
      });
      for (const h of activeTimers) realClearTimeout(h);
      activeTimers.clear();
    }
  });
});
