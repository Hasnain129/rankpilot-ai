// Isolated React 19 DOM regression test reproducing & preventing React error #310
// ("Rendered more hooks than during the previous render") across WorkspaceApp transitions.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import type * as ReactNS from 'react';
import type { Root } from 'react-dom/client';
import type { Website } from '../src/types/index.ts';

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
    this.bubbles = Boolean(init?.bubbles ?? true);
    this.cancelable = Boolean(init?.cancelable ?? true);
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
    if (val) this.appendChild(this.ownerDocument.createTextNode(val));
  }
  addEventListener(_type: string, _fn: (e: MockEvent) => void) {}
  removeEventListener(_type: string, _fn: (e: MockEvent) => void) {}
  dispatchEvent(ev: MockEvent) {
    ev.target = ev.target || this;
    return !ev.defaultPrevented;
  }
}

class MockTextNode extends MockNode {
  constructor(value: string, ownerDocument: MockDocument) {
    super(3, '#text', ownerDocument);
    this.nodeValue = value;
  }
  override get textContent(): string {
    return this.nodeValue || '';
  }
  override set textContent(val: string) {
    this.nodeValue = val;
  }
}

class MockCommentNode extends MockNode {
  constructor(value: string, ownerDocument: MockDocument) {
    super(8, '#comment', ownerDocument);
    this.nodeValue = value;
  }
  override get textContent(): string {
    return '';
  }
}

class MockClassList {
  private set = new Set<string>();
  add(...names: string[]) {
    for (const n of names) if (n) this.set.add(n);
  }
  remove(...names: string[]) {
    for (const n of names) this.set.delete(n);
  }
  toggle(name: string, force?: boolean) {
    if (force === true) {
      this.set.add(name);
      return true;
    }
    if (force === false) {
      this.set.delete(name);
      return false;
    }
    if (this.set.has(name)) {
      this.set.delete(name);
      return false;
    }
    this.set.add(name);
    return true;
  }
  contains(name: string) {
    return this.set.has(name);
  }
}

class MockElement extends MockNode {
  tagName: string;
  namespaceURI: string | null;
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  classList = new MockClassList();
  listeners = new Map<string, Set<(e: MockEvent) => void>>();
  value = '';
  checked = false;
  disabled = false;
  selected = false;
  type = '';

  get options(): MockElement[] {
    return this.getElementsByTagName('option');
  }

  constructor(tagName: string, ownerDocument: MockDocument, namespaceURI: string | null = null) {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = namespaceURI;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
    if (name === 'value') this.value = String(value);
    if (name === 'type') this.type = String(value);
  }
  setAttributeNS(_ns: string | null, name: string, value: string) {
    this.setAttribute(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  override addEventListener(type: string, fn: (e: MockEvent) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  override removeEventListener(type: string, fn: (e: MockEvent) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  override dispatchEvent(ev: MockEvent) {
    ev.target = ev.target || this;
    let cur: MockNode | null = this;
    while (cur) {
      ev.currentTarget = cur;
      if (cur instanceof MockElement) {
        const set = cur.listeners.get(ev.type);
        if (set) for (const fn of [...set]) fn(ev);
      }
      if (!ev.bubbles || ev.cancelBubble) break;
      cur = cur.parentNode;
    }
    return !ev.defaultPrevented;
  }
  getElementsByTagName(tag: string): MockElement[] {
    const target = tag.toUpperCase();
    const out: MockElement[] = [];
    const walk = (node: MockNode) => {
      for (const child of node.childNodes) {
        if (child instanceof MockElement) {
          if (target === '*' || child.tagName === target) out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }
  getBoundingClientRect() {
    return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }
  focus() {}
  blur() {}
  click() {
    this.dispatchEvent(new MockEvent('click', { bubbles: true, cancelable: true }));
  }
}

class MockHTMLIFrameElement extends MockElement {}

class MockDocument extends MockNode {
  defaultView: unknown = null;
  documentElement: MockElement;
  head: MockElement;
  body: MockElement;
  activeElement: MockElement | null = null;
  private listeners = new Map<string, Set<(e: MockEvent) => void>>();

  constructor() {
    super(9, '#document', null as unknown as MockDocument);
    this.ownerDocument = this;
    this.documentElement = new MockElement('html', this);
    this.head = new MockElement('head', this);
    this.body = new MockElement('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.childNodes = [this.documentElement];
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
  override addEventListener(type: string, fn: (e: MockEvent) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  override removeEventListener(type: string, fn: (e: MockEvent) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  getElementById(id: string): MockElement | null {
    const walk = (n: MockNode): MockElement | null => {
      for (const c of n.childNodes) {
        if (c instanceof MockElement) {
          if (c.getAttribute('id') === id) return c;
          const nested = walk(c);
          if (nested) return nested;
        }
      }
      return null;
    };
    return walk(this.documentElement);
  }
}

describe('Phase 4.5 WorkspaceApp Hook-Order Regression Tests (React #310)', () => {
  const origLoad = (Module as unknown as { _load: Function })._load;
  const origConsoleError = console.error;
  const savedDescriptors: Record<string, PropertyDescriptor | undefined> = {};

  let React: typeof ReactNS;
  let createRootFn: (c: HTMLElement) => Root;
  let AppComp: ReactNS.ComponentType;
  let doc: MockDocument;
  let currentPath = '/';
  let currentSearch = '';
  let popstateListeners = new Set<() => void>();
  let consoleErrors: string[] = [];

  let authState: {
    user: { uid: string; email: string; emailVerified: boolean; getIdToken: () => Promise<string> } | null;
    profile: { uid: string; email: string; displayName: string; role: string; plan: string } | null;
    authReady: boolean;
    authRedirectError: Error | null;
    logout: () => Promise<void>;
    resendVerification: () => Promise<void>;
    reloadUser: () => Promise<boolean>;
    signInWithGoogle: () => Promise<void>;
    signInWithGoogleRedirect: () => Promise<void>;
    signInWithEmail: () => Promise<void>;
    signUpWithEmail: () => Promise<void>;
    sendResetPassword: () => Promise<void>;
    clearAuthRedirectError: () => void;
    googleRedirectPending: boolean;
  };

  let authSubscribers = new Set<() => void>();
  let workspaceState: {
    loading: boolean;
    error: string | null;
    websites: Website[];
  };
  let workspaceSubscribers = new Set<() => void>();

  const setAuthState = (next: Partial<typeof authState>) => {
    authState = { ...authState, ...next };
    for (const fn of [...authSubscribers]) fn();
  };

  const setWorkspaceState = (next: Partial<typeof workspaceState>) => {
    workspaceState = { ...workspaceState, ...next };
    for (const fn of [...workspaceSubscribers]) fn();
  };

  const setLocation = (nextPath: string, dispatchPopstate = false) => {
    const [pathname, search = ''] = nextPath.split('?');
    currentPath = pathname || '/';
    currentSearch = search ? `?${search}` : '';
    if (dispatchPopstate) {
      for (const fn of [...popstateListeners]) fn();
    }
  };

  before(() => {
    authState = {
      user: null,
      profile: null,
      authReady: false,
      authRedirectError: null,
      logout: async () => {},
      resendVerification: async () => {},
      reloadUser: async () => true,
      signInWithGoogle: async () => {},
      signInWithGoogleRedirect: async () => {},
      signInWithEmail: async () => {},
      signUpWithEmail: async () => {},
      sendResetPassword: async () => {},
      clearAuthRedirectError: () => {},
      googleRedirectPending: false,
    };
    workspaceState = {
      loading: true,
      error: null,
      websites: [],
    };

    doc = new MockDocument();
    const storageMap = new Map<string, string>();
    const mockStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, String(v));
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
      clear: () => storageMap.clear(),
    };
    const mockNavigator = { userAgent: 'node-test', language: 'en-US' };
    const winObj = {
      document: doc,
      navigator: mockNavigator,
      localStorage: mockStorage,
      sessionStorage: mockStorage,
      location: {
        get pathname() {
          return currentPath;
        },
        get search() {
          return currentSearch;
        },
        get href() {
          return `https://rankpilot.test${currentPath}${currentSearch}`;
        },
        origin: 'https://rankpilot.test',
        reload: () => {},
      },
      history: {
        pushState: (_s: unknown, _t: string, url?: string) => {
          if (url) setLocation(url, false);
        },
        replaceState: (_s: unknown, _t: string, url?: string) => {
          if (url) setLocation(url, false);
        },
      },
      scrollTo: () => {},
      addEventListener: (type: string, fn: () => void) => {
        if (type === 'popstate') popstateListeners.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        if (type === 'popstate') popstateListeners.delete(fn);
      },
      matchMedia: () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
      }),
      HTMLElement: MockElement,
      HTMLIFrameElement: MockHTMLIFrameElement,
      Element: MockElement,
      Node: MockNode,
      Text: MockTextNode,
      Comment: MockCommentNode,
      Event: MockEvent,
      requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
      cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    };
    doc.defaultView = winObj;

    for (const k of [
      'window',
      'document',
      'navigator',
      'HTMLElement',
      'HTMLIFrameElement',
      'Element',
      'Node',
      'Text',
      'Comment',
      'Event',
      'localStorage',
      'matchMedia',
      'IS_REACT_ACT_ENVIRONMENT',
    ]) {
      savedDescriptors[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    }

    const defineGlobal = (k: string, value: unknown) => {
      Object.defineProperty(globalThis, k, {
        value,
        configurable: true,
        writable: true,
      });
    };
    defineGlobal('window', winObj);
    defineGlobal('document', doc);
    defineGlobal('navigator', mockNavigator);
    defineGlobal('HTMLElement', MockElement);
    defineGlobal('HTMLIFrameElement', MockHTMLIFrameElement);
    defineGlobal('Element', MockElement);
    defineGlobal('Node', MockNode);
    defineGlobal('Text', MockTextNode);
    defineGlobal('Comment', MockCommentNode);
    defineGlobal('Event', MockEvent);
    defineGlobal('localStorage', mockStorage);
    defineGlobal('matchMedia', winObj.matchMedia);
    defineGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    console.error = (...args: unknown[]) => {
      consoleErrors.push(args.map((a) => (a instanceof Error ? a.stack || a.message : String(a))).join(' '));
    };

    const req = createRequire(import.meta.url);
    React = req('react') as typeof ReactNS;
    const ReactDOMClient = req('react-dom/client') as { createRoot: (c: HTMLElement) => Root };
    createRootFn = ReactDOMClient.createRoot;

    const authCtxPath = path.resolve(process.cwd(), 'src/context/AuthContext.tsx');
    const workspaceHookPath = path.resolve(process.cwd(), 'src/hooks/useWorkspaceData.ts');
    const firebaseLibPath = path.resolve(process.cwd(), 'src/lib/firebase.ts');
    const noopHook = (overrides: Record<string, unknown> = {}) => () => ({
      loading: false,
      error: null,
      permissionDenied: false,
      retry: () => {},
      ...overrides,
    });

    (Module as unknown as { _load: Function })._load = function patchedLoad(
      request: string,
      parent: NodeModule | undefined,
      isMain: boolean
    ) {
      const resolved =
        request.startsWith('.') && parent?.filename
          ? path.resolve(path.dirname(parent.filename), request)
          : request;

      if (resolved === authCtxPath || resolved === authCtxPath.replace(/\.tsx$/, '') || request.endsWith('/context/AuthContext')) {
        return {
          AuthProvider: ({ children }: { children: ReactNS.ReactNode }) => children,
          useAuth: () => {
            const [, setTick] = React.useState(0);
            React.useEffect(() => {
              const fn = () => setTick((n) => n + 1);
              authSubscribers.add(fn);
              return () => {
                authSubscribers.delete(fn);
              };
            }, []);
            return authState;
          },
        };
      }
      if (resolved === workspaceHookPath || resolved === workspaceHookPath.replace(/\.ts$/, '') || request.endsWith('/hooks/useWorkspaceData')) {
        return {
          useWorkspaceData: () => {
            const [, setTick] = React.useState(0);
            React.useEffect(() => {
              const fn = () => setTick((n) => n + 1);
              workspaceSubscribers.add(fn);
              return () => {
                workspaceSubscribers.delete(fn);
              };
            }, []);
            return {
              websites: workspaceState.websites,
              seoAudits: [],
              siteCrawls: [],
              keywordProjects: [],
              trackedKeywords: [],
              wpConnections: [],
              wpEntities: [],
              syncLogs: [],
              seoOptimizations: [],
              gscSnapshots: [],
              analyticsSnapshots: [],
              technicalSnapshots: [],
              seoRecommendations: [],
              loading: workspaceState.loading,
              error: workspaceState.error,
              addWebsite: async () => '',
              updateWebsite: async () => {},
              deleteWebsite: async () => {},
              saveSeoAudit: async () => '',
              saveKeywordProject: async () => '',
              assignKeywordToPage: async () => {},
              deleteKeywordProject: async () => {},
              addTrackedKeyword: async () => '',
              deleteTrackedKeyword: async () => {},
              createOptimization: async () => '',
              updateOptimizationDraft: async () => {},
              deleteOptimization: async () => {},
              updateRecommendationStatus: async () => {},
              deleteRecommendation: async () => {},
            };
          },
        };
      }
      if (request.endsWith('/hooks/useArticleWriterData')) {
        return { useArticleWriterData: noopHook({ articles: [], upsertLocalArticle: () => {}, removeLocalArticle: () => {} }) };
      }
      if (request.endsWith('/hooks/useContentCalendarData')) {
        return { useContentCalendarData: noopHook({ items: [], upsertLocalItem: () => {}, removeLocalItem: () => {} }) };
      }
      if (request.endsWith('/hooks/useContentManagementData')) {
        return {
          useContentManagementData: noopHook({
            articles: [],
            calendarItems: [],
            upsertLocalArticle: () => {},
            removeLocalArticle: () => {},
            upsertLocalCalendarItems: () => {},
          }),
        };
      }
      if (request.endsWith('/hooks/useContentRefreshData')) {
        return {
          useContentRefreshData: noopHook({
            tasks: [],
            revisionsByTask: {},
            candidates: [],
            globalNotices: [],
            unavailableModules: [],
            thresholds: null,
            candidatesLoading: false,
            candidatesError: null,
            fetchCandidates: async () => {},
            upsertLocalTask: () => {},
          }),
        };
      }
      if (request.endsWith('/hooks/useInternalLinkingData')) {
        return {
          useInternalLinkingData: noopHook({
            graphs: [],
            recommendations: [],
            revisionsByRec: {},
            upsertLocalGraph: () => {},
            upsertLocalRecommendation: () => {},
            upsertLocalRevision: () => {},
          }),
        };
      }
      if (request.endsWith('/hooks/useContentGapData')) {
        return {
          useContentGapData: noopHook({
            analyses: [],
            clusters: [],
            recommendations: [],
            upsertLocalAnalysis: () => {},
            upsertLocalCluster: () => {},
            removeLocalCluster: () => {},
            upsertLocalRecommendation: () => {},
          }),
        };
      }
      if (request.endsWith('/hooks/useCopilotData')) {
        return {
          useCopilotData: noopHook({
            conversations: [],
            messagesByConversation: {},
            upsertLocalConversation: () => {},
            removeLocalConversation: () => {},
            setConversationMessages: () => {},
            upsertLocalMessage: () => {},
          }),
        };
      }
      if (request.endsWith('/hooks/useSearchConsoleData')) {
        return {
          useSearchConsoleData: noopHook({
            historicalSnapshots: [],
            propertyMappings: [],
            alerts: [],
            upsertLocalMapping: () => {},
            upsertLocalSnapshot: () => {},
            upsertLocalAlerts: () => {},
            upsertLocalAlert: () => {},
          }),
        };
      }
      if (resolved === firebaseLibPath || resolved === firebaseLibPath.replace(/\.ts$/, '') || request.endsWith('/lib/firebase')) {
        return {
          OperationType: { LIST: 'list', GET: 'get', WRITE: 'write', DELETE: 'delete' },
          db: { __mock: true },
          auth: { currentUser: null },
          handleFirestoreError: (err: unknown) => {
            throw err;
          },
          firebaseConfigSummary: { projectId: 'demo-rankpilot' },
        };
      }
      if (request === 'firebase/firestore') {
        return {
          collection: () => ({}),
          where: () => ({}),
          limit: () => ({}),
          query: (c: unknown) => c,
          onSnapshot: () => () => {},
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    const appMod = req('../src/App.tsx') as { default: ReactNS.ComponentType };
    AppComp = appMod.default;
  });

  after(() => {
    console.error = origConsoleError;
    (Module as unknown as { _load: Function })._load = origLoad;
    for (const [k, desc] of Object.entries(savedDescriptors)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  });

  it('transitions cleanly from initial loading -> authenticated landing -> Open Dashboard -> workspace loading -> loaded dashboard without React hook-order errors', async () => {
    consoleErrors = [];
    setLocation('/');
    setAuthState({ authReady: false, user: null, profile: null });
    setWorkspaceState({ loading: true, error: null, websites: [] });

    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRootFn(container as unknown as HTMLElement);

    try {
      // 1. Initial load on `/` with authReady=false
      await React.act(async () => {
        root.render(React.createElement(AppComp));
      });
      assert.ok(container.textContent.includes('Get Started'));
      assert.equal(container.textContent.includes('Workspace Error Encountered'), false);

      // 2. Auth resolves to authenticated user on `/`
      await React.act(async () => {
        setAuthState({
          authReady: true,
          user: {
            uid: 'hook-test-user',
            email: 'tester@example.com',
            emailVerified: true,
            getIdToken: async () => 'token',
          },
          profile: {
            uid: 'hook-test-user',
            email: 'tester@example.com',
            displayName: 'Hook Tester',
            role: 'member',
            plan: 'free',
          },
        });
      });
      assert.ok(container.textContent.includes('Open Dashboard'));
      assert.equal(container.textContent.includes('Workspace Error Encountered'), false);

      // 3. Click "Open Dashboard" (transitions `/` -> `/dashboard` while workspace loading=true)
      const openBtn = container
        .getElementsByTagName('button')
        .find((b) => b.textContent.includes('Open Dashboard'));
      assert.ok(openBtn, 'Expected Open Dashboard button on authenticated landing page');
      await React.act(async () => {
        openBtn.click();
      });
      assert.equal(currentPath, '/dashboard');
      assert.equal(
        container.textContent.includes('Workspace Error Encountered'),
        false,
        `Dashboard crashed with ErrorBoundary: ${container.textContent}\nErrors:\n${consoleErrors.join('\n')}`
      );
      assert.ok(container.textContent.includes('SEO Dashboard'));

      // 4. Workspace finishes loading with 0 websites (EmptyState)
      await React.act(async () => {
        setWorkspaceState({ loading: false, error: null, websites: [] });
      });
      assert.ok(container.textContent.includes('Add your first website'));
      assert.equal(container.textContent.includes('Workspace Error Encountered'), false);

      // 5. Workspace updates with a real website (loaded dashboard KPI view)
      await React.act(async () => {
        setWorkspaceState({
          loading: false,
          error: null,
          websites: [
            {
              id: 'site_hook_1',
              ownerId: 'hook-test-user',
              name: 'Acme Outdoor',
              url: 'https://acmeoutdoor.example.com',
              domain: 'acmeoutdoor.example.com',
              trackingId: 'rp_hook_1',
              seoScore: 84,
              pagesScanned: 5,
              status: 'active',
            },
          ],
        });
      });
      assert.ok(container.textContent.includes('Acme Outdoor'));
      assert.ok(container.textContent.includes('SEO Health Score'));
      assert.equal(container.textContent.includes('Workspace Error Encountered'), false);

      // 6. Navigate across public notices, landing, and back to dashboard (no fewer/more hooks mismatch)
      for (const nextPath of ['/privacy', '/terms', '/contact', '/', '/dashboard']) {
        await React.act(async () => {
          setLocation(nextPath, true);
        });
        assert.equal(
          container.textContent.includes('Workspace Error Encountered'),
          false,
          `Route ${nextPath} crashed with ErrorBoundary: ${container.textContent}`
        );
      }

      const hookOrderErrors = consoleErrors.filter((msg) =>
        /Rendered (more|fewer) hooks|change in the order of Hooks|error #310/i.test(msg)
      );
      assert.deepEqual(hookOrderErrors, []);
    } finally {
      await React.act(async () => {
        root.unmount();
      });
      doc.body.removeChild(container);
    }
  });

  it('transitions cleanly from /dashboard (authReady=false) -> unauthenticated /login -> authenticated /dashboard', async () => {
    consoleErrors = [];
    setLocation('/dashboard');
    setAuthState({ authReady: false, user: null, profile: null });
    setWorkspaceState({ loading: true, error: null, websites: [] });

    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRootFn(container as unknown as HTMLElement);

    try {
      await React.act(async () => {
        root.render(React.createElement(AppComp));
      });
      assert.ok(container.textContent.includes('Initializing RankPilot AI'));

      await React.act(async () => {
        setAuthState({ authReady: true, user: null, profile: null });
      });
      assert.equal(currentPath, '/login');
      assert.equal(container.textContent.includes('Workspace Error Encountered'), false);

      await React.act(async () => {
        setAuthState({
          authReady: true,
          user: {
            uid: 'hook-test-user-2',
            email: 'tester2@example.com',
            emailVerified: true,
            getIdToken: async () => 'token',
          },
          profile: {
            uid: 'hook-test-user-2',
            email: 'tester2@example.com',
            displayName: 'Hook Tester 2',
            role: 'member',
            plan: 'free',
          },
        });
      });
      assert.equal(currentPath, '/dashboard');
      assert.ok(container.textContent.includes('SEO Dashboard'));
      assert.equal(container.textContent.includes('Workspace Error Encountered'), false);

      const hookOrderErrors = consoleErrors.filter((msg) =>
        /Rendered (more|fewer) hooks|change in the order of Hooks|error #310/i.test(msg)
      );
      assert.deepEqual(hookOrderErrors, []);
    } finally {
      await React.act(async () => {
        root.unmount();
      });
      doc.body.removeChild(container);
    }
  });
});
