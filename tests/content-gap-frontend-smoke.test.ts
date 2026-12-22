// Isolated React 19 DOM smoke test suite for Phase 3.3:
// Content Gap & Topical Authority Dashboard, Error Isolation, Authority Map, Strategy Review & Handoffs
// Run with: npx tsx --test tests/content-gap-frontend-smoke.test.ts
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import type * as ReactNS from 'react';
import type { Root } from 'react-dom/client';
import type { GoogleGenAI } from '@google/genai';
import { createApp } from '../server/app.ts';
import { FirestoreRestError, getFirebaseConfig } from '../server/firebaseAuth.ts';
import type { NavSection, Website, WpEntity } from '../src/types/index.ts';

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
  attributes: Record<string, string> = {};
  style: Record<string, string> = {};
  listeners: Record<string, Array<{ fn: (e: MockEvent) => void; capture: boolean }>> = {};
  private _value = '';
  private _innerHTML = '';
  checked = false;
  disabled = false;
  selected = false;

  constructor(tagName: string, ownerDocument: MockDocument, namespaceURI = 'http://www.w3.org/1999/xhtml') {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = namespaceURI;
  }
  get innerHTML(): string {
    return this._innerHTML;
  }
  set innerHTML(val: string) {
    this._innerHTML = String(val || '');
    this.childNodes = [];
    if (val) {
      const stripped = val.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (stripped) this.appendChild(new MockTextNode(stripped, this.ownerDocument));
    }
  }
  get type(): string {
    return (
      this.attributes.type ||
      (this.tagName === 'TEXTAREA'
        ? 'textarea'
        : this.tagName === 'INPUT'
          ? 'text'
          : this.tagName === 'BUTTON'
            ? 'submit'
            : '')
    );
  }
  set type(v: string) {
    this.attributes.type = String(v || '');
  }
  get options(): MockElement[] {
    return this.childNodes.filter((c): c is MockElement => c instanceof MockElement && c.tagName === 'OPTION');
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
  scrollIntoView() {}
  get value() {
    return this._value;
  }
  set value(v: string) {
    this._value = String(v ?? '');
    this.attributes.value = this._value;
  }
  get className() {
    return this.attributes.class || '';
  }
  set className(v: string) {
    this.attributes.class = String(v || '');
  }
  get classList() {
    const tokens = () => new Set((this.attributes.class || '').split(/\s+/).filter(Boolean));
    return {
      add: (...cls: string[]) => {
        const s = tokens();
        cls.forEach((c) => s.add(c));
        this.attributes.class = [...s].join(' ');
      },
      remove: (...cls: string[]) => {
        const s = tokens();
        cls.forEach((c) => s.delete(c));
        this.attributes.class = [...s].join(' ');
      },
    };
  }
  setAttribute(name: string, val: string) {
    this.attributes[name] = String(val);
    if (name === 'value') this._value = String(val);
    if (name === 'disabled') this.disabled = val !== 'false';
    if (name === 'checked') this.checked = val !== 'false';
    if (name === 'selected') this.selected = val !== 'false';
  }
  getAttribute(name: string): string | null {
    return name in this.attributes ? this.attributes[name] : null;
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
    if (name === 'disabled') this.disabled = false;
    if (name === 'checked') this.checked = false;
  }
  hasAttribute(name: string) {
    return name in this.attributes;
  }
  addEventListener(type: string, fn: (e: MockEvent) => void, capture = false) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push({ fn, capture: Boolean(capture) });
  }
  removeEventListener(type: string, fn: (e: MockEvent) => void, capture = false) {
    if (!this.listeners[type]) return;
    this.listeners[type] = this.listeners[type].filter((l) => l.fn !== fn || l.capture !== Boolean(capture));
  }
  dispatchEvent(ev: MockEvent): boolean {
    ev.target = this;
    const pathNodes: MockNode[] = [];
    let cur: MockNode | null = this;
    while (cur) {
      pathNodes.unshift(cur);
      cur = cur.parentNode;
    }
    for (const node of pathNodes) {
      if (node instanceof MockElement && node.listeners[ev.type]) {
        ev.currentTarget = node;
        for (const l of [...node.listeners[ev.type]]) if (l.capture) l.fn(ev);
      }
    }
    for (let i = pathNodes.length - 1; i >= 0; i--) {
      if (ev.cancelBubble) break;
      const node = pathNodes[i];
      if (node instanceof MockElement && node.listeners[ev.type]) {
        ev.currentTarget = node;
        for (const l of [...node.listeners[ev.type]]) if (!l.capture) l.fn(ev);
      }
    }
    return !ev.defaultPrevented;
  }
  click() {
    if (this.disabled) return;
    if (this.tagName === 'INPUT' && (this.type === 'checkbox' || this.type === 'radio')) {
      this.checked = !this.checked;
    }
    this.dispatchEvent(new MockEvent('click', { bubbles: true, cancelable: true }));
  }
}

class MockDocument extends MockNode {
  documentElement: MockElement;
  body: MockElement;
  head: MockElement;
  constructor() {
    super(9, '#document', undefined as unknown as MockDocument);
    this.ownerDocument = this;
    this.documentElement = new MockElement('html', this);
    this.head = new MockElement('head', this);
    this.body = new MockElement('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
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
  createEvent() {
    return new MockEvent('event');
  }
  addEventListener() {}
  removeEventListener() {}
  get activeElement() {
    return this.body;
  }
}

function walkElements(root: MockNode, out: MockElement[] = []): MockElement[] {
  if (root instanceof MockElement) out.push(root);
  for (const child of root.childNodes) walkElements(child, out);
  return out;
}

function findButton(root: MockNode, text: string): MockElement {
  const btns = walkElements(root).filter((el) => el.tagName === 'BUTTON');
  const exact = btns.find((b) => b.textContent.trim() === text);
  if (exact) return exact;
  const partial = btns.find((b) => b.textContent.includes(text));
  if (partial) return partial;
  throw new Error(`Button "${text}" not found. Buttons: ${btns.map((b) => b.textContent.trim()).join(' | ')}`);
}

async function waitForCondition(
  check: () => boolean,
  timeoutMs = 4000,
  actFn?: (cb: () => Promise<void>) => Promise<void>
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    if (actFn) {
      await actFn(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });
    } else {
      await new Promise((r) => setTimeout(r, 15));
    }
  }
  throw new Error('Timed out waiting for DOM condition.');
}

function createMemoryFirestore() {
  const docs = new Map<string, { data: Record<string, unknown>; updateTime: string }>();
  let seq = 1;
  const nextTs = () => `2026-12-18T11:00:${String(seq++).padStart(2, '0')}.000Z`;
  return {
    docs,
    fsGetDocWithMeta: async <T>(_tok: string, col: string, id: string) => {
      const r = docs.get(`${col}/${id}`);
      return r ? { data: structuredClone(r.data) as T & { id: string }, updateTime: r.updateTime } : null;
    },
    fsGetDoc: async <T>(_tok: string, col: string, id: string) => {
      const r = docs.get(`${col}/${id}`);
      return r ? (structuredClone(r.data) as T & { id: string }) : null;
    },
    fsCreateDoc: async (_tok: string, col: string, id: string, data: Record<string, unknown>) => {
      const k = `${col}/${id}`;
      if (docs.has(k)) throw new FirestoreRestError('ALREADY_EXISTS', 409, 'ALREADY_EXISTS');
      const ts = nextTs();
      docs.set(k, { data: { ...structuredClone(data), id, createdAt: ts, updatedAt: ts }, updateTime: ts });
    },
    fsUpdateDoc: async (
      _tok: string,
      col: string,
      id: string,
      fields: Record<string, unknown>,
      opts?: boolean | { setUpdatedAt?: boolean; expectedUpdateTime?: string }
    ) => {
      const k = `${col}/${id}`;
      const existing = docs.get(k);
      if (!existing) throw new FirestoreRestError('NOT_FOUND', 404, 'NOT_FOUND');
      const expected = typeof opts === 'object' && opts ? opts.expectedUpdateTime : undefined;
      if (expected && existing.updateTime !== expected) {
        throw new FirestoreRestError('FAILED_PRECONDITION', 409, 'FAILED_PRECONDITION');
      }
      const ts = nextTs();
      docs.set(k, { data: { ...existing.data, ...structuredClone(fields), updatedAt: ts }, updateTime: ts });
    },
    fsDeleteDoc: async (_tok: string, col: string, id: string) => {
      docs.delete(`${col}/${id}`);
    },
    fsQueryByOwnerPaginated: async <T>(_tok: string, col: string, uid: string) => {
      const prefix = `${col}/`;
      const out: Array<T & { id: string }> = [];
      for (const [k, v] of docs.entries()) {
        if (k.startsWith(prefix) && v.data.ownerId === uid) out.push(structuredClone(v.data) as T & { id: string });
      }
      return out;
    },
  };
}

describe('Phase 3.3 React DOM UI Smoke Tests', () => {
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const origLoad = (Module as unknown as { _load: Function })._load;
  const savedDescriptors: Record<string, PropertyDescriptor | undefined> = {};
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();

  let React: typeof ReactNS;
  let createRootFn: (c: HTMLElement) => Root;
  let doc: MockDocument;
  let server: http.Server;
  let serverUrl = '';
  let denyContentGapRead = true;
  const mem = createMemoryFirestore();

  before(async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const projectId = getFirebaseConfig().projectId;
    const kid = 'cgui-kid-1';
    const now = Math.floor(Date.now() / 1000);
    const b64url = (o: unknown) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url');
    const hdr = b64url({ alg: 'RS256', kid });
    const pay = b64url({
      aud: projectId,
      iss: `https://securetoken.google.com/${projectId}`,
      sub: 'cgui-user',
      iat: now - 10,
      auth_time: now - 10,
      exp: now + 3600,
      email: 'cgui@example.com',
      email_verified: true,
    });
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(`${hdr}.${pay}`);
    signer.end();
    const idToken = `${hdr}.${pay}.${signer.sign(privPem).toString('base64url')}`;

    const site: Website = {
      id: 'site_cgui_1',
      ownerId: 'cgui-user',
      name: 'Glacier Ridge',
      url: 'https://glacierridge.example.com',
      domain: 'glacierridge.example.com',
      trackingId: 'rp_cgui_1',
      seoScore: 78,
      pagesScanned: 2,
      status: 'active',
    };
    await mem.fsCreateDoc(idToken, 'websites', site.id, site as unknown as Record<string, unknown>);
    const wp: WpEntity = {
      id: 'wp_cgui_1',
      ownerId: 'cgui-user',
      websiteId: site.id,
      remoteId: 10,
      entityType: 'post',
      title: 'Alpine Shelters Hub',
      url: 'https://glacierridge.example.com/alpine-shelters',
      focusKeyword: 'alpine shelters',
      seoPlugin: 'rank_math',
      imagesCount: 1,
      missingAltCount: 0,
    };
    await mem.fsCreateDoc(idToken, 'wpEntities', wp.id, wp as unknown as Record<string, unknown>);

    const fakeGeminiClient = {
      models: {
        generateContent: async (args: { contents?: unknown }) => {
          const textPrompt = String(args?.contents || '');
          if (textPrompt.includes('Pillar + Supporting Topic Clusters')) {
            return {
              text: JSON.stringify({
                clusters: [
                  {
                    name: 'Alpine Shelters Authority',
                    pillarTopic: 'Alpine Shelters Hub',
                    primaryKeyword: 'alpine shelters',
                    searchIntent: 'informational',
                    existingPillarUrl: 'https://glacierridge.example.com/alpine-shelters',
                    supportingTopics: [
                      {
                        topic: 'Winter Bivy Sack Guide',
                        primaryKeyword: 'winter bivy sack guide',
                      },
                    ],
                  },
                ],
              }),
            };
          }
          return {
            text: JSON.stringify({
              recommendations: [
                {
                  recommendedTitle: 'Winter Bivy Sack Guide',
                  targetTopic: 'Winter Bivy Sack Guide',
                  primaryKeyword: 'winter bivy sack guide',
                  searchIntent: 'commercial',
                  contentRole: 'supporting',
                  contentType: 'buying_guide',
                  contentAngles: ['Emergency vs expedition bivys'],
                  estimatedEffort: 'Medium',
                  horizon: '30d',
                  priorityTier: 'High',
                },
              ],
            }),
          };
        },
      },
    } as unknown as GoogleGenAI;

    const app = createApp({
      contentGapDeps: {
        geminiClient: fakeGeminiClient,
        fsGetDoc: mem.fsGetDoc,
        fsGetDocWithMeta: mem.fsGetDocWithMeta,
        fsCreateDoc: mem.fsCreateDoc,
        fsUpdateDoc: mem.fsUpdateDoc,
        fsDeleteDoc: mem.fsDeleteDoc,
        fsQueryByOwnerPaginated: mem.fsQueryByOwnerPaginated,
      },
    });
    server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    serverUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u.includes('googleapis.com/robot/v1/metadata/x509')) {
        return new Response(JSON.stringify({ [kid]: pubPem }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (u.startsWith('/api/')) return realFetch(`${serverUrl}${u}`, init);
      return realFetch(input, init);
    }) as typeof fetch;

    doc = new MockDocument();
    const mockStorage = { getItem: () => 'light', setItem: () => {}, removeItem: () => {} };
    const mockNavigator = { userAgent: 'node-test' };
    class MockHTMLIFrameElement {}
    const winObj: Record<string, unknown> = {
      document: doc,
      localStorage: mockStorage,
      navigator: mockNavigator,
      location: { pathname: '/dashboard', search: '' },
      history: { replaceState: () => {}, pushState: () => {} },
      scrollTo: () => {},
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      addEventListener: () => {},
      removeEventListener: () => {},
      HTMLElement: MockElement,
      HTMLIFrameElement: MockHTMLIFrameElement,
      Element: MockElement,
      Node: MockNode,
      Text: MockTextNode,
      Comment: MockCommentNode,
      Event: MockEvent,
    };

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

    globalThis.setTimeout = ((fn: (...a: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      const id = realSetTimeout(() => {
        activeTimers.delete(id);
        fn(...args);
      }, delay);
      activeTimers.add(id);
      return id;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      activeTimers.delete(id);
      realClearTimeout(id);
    }) as typeof clearTimeout;

    const stubAuth = {
      user: { uid: 'cgui-user', email: 'cgui@example.com', emailVerified: true, getIdToken: async () => idToken },
      profile: { uid: 'cgui-user', email: 'cgui@example.com', displayName: 'CG Tester', role: 'member', plan: 'free' },
      authReady: true,
      authRedirectError: null,
      logout: async () => {},
      resendVerification: async () => {},
      reloadUser: async () => true,
    };

    const authCtxPath = path.resolve(process.cwd(), 'src/context/AuthContext.tsx');
    const firebaseLibPath = path.resolve(process.cwd(), 'src/lib/firebase.ts');
    (Module as unknown as { _load: Function })._load = function patchedLoad(
      request: string,
      parent: NodeModule | undefined,
      isMain: boolean
    ) {
      if (request === 'firebase/firestore') {
        return {
          collection: (_db: unknown, name: string) => ({ __col: name }),
          where: () => ({}),
          limit: () => ({}),
          query: (c: { __col: string }) => c,
          onSnapshot: (
            c: { __col: string },
            onNext: (snap: { docs: Array<{ id: string; data: () => Record<string, unknown> }> }) => void,
            onErr: (e: unknown) => void
          ) => {
            const name = c.__col;
            const t = realSetTimeout(() => {
              if (
                denyContentGapRead &&
                (name === 'contentGapAnalyses' ||
                  name === 'topicClusters' ||
                  name === 'contentGapRecommendations')
              ) {
                onErr(Object.assign(new Error('Missing or insufficient permissions.'), { code: 'permission-denied' }));
                return;
              }
              const prefix = `${name}/`;
              const matched: Array<{ id: string; data: () => Record<string, unknown> }> = [];
              for (const [k, v] of mem.docs.entries()) {
                if (k.startsWith(prefix)) {
                  matched.push({ id: k.slice(prefix.length), data: () => structuredClone(v.data) });
                }
              }
              onNext({ docs: matched });
            }, 0);
            return () => realClearTimeout(t);
          },
        };
      }
      const resolved =
        request.startsWith('.') && parent?.filename
          ? path.resolve(path.dirname(parent.filename), request)
          : request;
      if (resolved === authCtxPath || resolved === authCtxPath.replace(/\.tsx$/, '') || request.endsWith('/context/AuthContext')) {
        return { AuthProvider: ({ children }: { children: ReactNS.ReactNode }) => children, useAuth: () => stubAuth };
      }
      if (resolved === firebaseLibPath || resolved === firebaseLibPath.replace(/\.ts$/, '') || request.endsWith('/lib/firebase')) {
        return {
          OperationType: { LIST: 'list', GET: 'get', WRITE: 'write', DELETE: 'delete' },
          db: { __mock: true },
          auth: { currentUser: stubAuth.user },
          handleFirestoreError: (err: unknown) => {
            throw err;
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    const req = createRequire(import.meta.url);
    React = req('react') as typeof ReactNS;
    const ReactDOMClient = req('react-dom/client') as { createRoot: (c: HTMLElement) => Root };
    createRootFn = ReactDOMClient.createRoot;
  });

  after(async () => {
    for (const h of [...activeTimers]) realClearTimeout(h);
    activeTimers.clear();
    (Module as unknown as { _load: Function })._load = origLoad;
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    for (const [k, desc] of Object.entries(savedDescriptors)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete (globalThis as Record<string, unknown>)[k];
    }
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('isolates permission-denied from DashboardView, renders Coverage Indicator disclaimer, Authority Map & Table toggle, AI cluster review/approve, 30d strategy review/save, confirmation handoff, and SeoReportsView export', async () => {
    const req = createRequire(import.meta.url);
    const { ThemeProvider } = req('../src/context/ThemeContext.tsx');
    const { ToastProvider } = req('../src/context/ToastContext.tsx');
    const { AppShell } = req('../src/components/layout/AppShell.tsx');
    const { DashboardView } = req('../src/views/DashboardView.tsx');
    const { ContentGapView } = req('../src/views/ContentGapView.tsx');
    const { SeoReportsView } = req('../src/views/SeoReportsView.tsx');
    const { useWorkspaceData } = req('../src/hooks/useWorkspaceData.ts');
    const { useContentGapData } = req('../src/hooks/useContentGapData.ts');

    denyContentGapRead = true;
    const handoffHistory: Array<{ targetModule: NavSection; keyword?: string }> = [];

    function Harness() {
      const ws = useWorkspaceData();
      const [section, setSection] = React.useState<NavSection>('dashboard');
      const cg = useContentGapData({
        enabled: section === 'content-gap' || section === 'seo-reports',
      });

      return React.createElement(AppShell, {
        activeSection: section,
        onNavigate: setSection,
        websites: ws.websites,
        selectedWebsiteId: 'all',
        onSelectWebsite: () => {},
        onQuickAddWebsite: () => {},
        children: React.createElement(
          React.Fragment,
          null,
          section === 'dashboard' &&
            React.createElement(DashboardView, {
              websites: ws.websites,
              seoAudits: ws.seoAudits,
              siteCrawls: ws.siteCrawls,
              seoOptimizations: ws.seoOptimizations,
              gscSnapshots: ws.gscSnapshots,
              analyticsSnapshots: ws.analyticsSnapshots,
              trackedKeywords: ws.trackedKeywords,
              technicalSnapshots: ws.technicalSnapshots,
              seoRecommendations: ws.seoRecommendations,
              selectedWebsiteId: 'all',
              loading: ws.loading,
              error: ws.error,
              onNavigate: setSection,
              onAddWebsite: () => {},
            }),
          section === 'content-gap' &&
            React.createElement(ContentGapView, {
              websites: ws.websites,
              analyses: cg.analyses,
              clusters: cg.clusters,
              recommendations: cg.recommendations,
              wpEntities: ws.wpEntities,
              siteCrawls: ws.siteCrawls,
              keywordProjects: ws.keywordProjects,
              selectedWebsiteId: 'all',
              loading: cg.loading,
              error: cg.error,
              permissionDenied: cg.permissionDenied,
              onRetryLoad: cg.retry,
              onAnalysisSynced: cg.upsertLocalAnalysis,
              onClusterSynced: cg.upsertLocalCluster,
              onClusterRemoved: cg.removeLocalCluster,
              onRecommendationSynced: cg.upsertLocalRecommendation,
              onAddWebsitePrompt: () => {},
              onHandoffToModule: ({
                targetModule,
                keyword,
              }: {
                targetModule: NavSection;
                keyword?: string;
              }) => {
                handoffHistory.push({ targetModule, keyword });
                setSection(targetModule);
              },
            }),
          section === 'seo-reports' &&
            React.createElement(SeoReportsView, {
              websites: ws.websites,
              seoAudits: ws.seoAudits,
              siteCrawls: ws.siteCrawls,
              gscSnapshots: ws.gscSnapshots,
              analyticsSnapshots: ws.analyticsSnapshots,
              trackedKeywords: ws.trackedKeywords,
              technicalSnapshots: ws.technicalSnapshots,
              seoRecommendations: ws.seoRecommendations,
              contentGapAnalyses: cg.analyses,
              topicClusters: cg.clusters,
              contentGapRecommendations: cg.recommendations,
              selectedWebsiteId: 'all',
              onAddWebsitePrompt: () => {},
            })
        ),
      });
    }

    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRootFn(container as unknown as HTMLElement);

    const act = React.act;
    try {
      await act(async () => {
        root.render(
          React.createElement(
            ThemeProvider,
            null,
            React.createElement(ToastProvider, null, React.createElement(Harness))
          )
        );
      });

      // 1. Dashboard renders cleanly even with permission-denied on Content Gap collections
      await waitForCondition(() => container.textContent.includes('Glacier Ridge'), 4000, act);
      assert.ok(!container.textContent.includes('permission denied'));

      // Navigate via sidebar item
      await act(async () => {
        findButton(container, 'Content Gap & Authority').click();
      });
      await waitForCondition(() => container.textContent.includes('Firestore permission denied'), 4000, act);

      // Retry after rules allowed
      denyContentGapRead = false;
      await act(async () => {
        findButton(container, 'Retry').click();
      });
      await waitForCondition(() => !container.textContent.includes('Firestore permission denied'), 4000, act);

      // 2. Run Content Gap Analysis & verify transparent Coverage Indicator disclaimer
      await act(async () => {
        findButton(container, 'Run Content Gap Analysis').click();
      });
      await waitForCondition(
        () => container.textContent.includes('RankPilot AI Internal Content Coverage Indicator'),
        4000,
        act
      );
      assert.ok(container.textContent.includes('NOT an official Google topical authority score'));

      // 3. Open Topical Authority Map tab, toggle Table view & back, generate & approve AI cluster draft
      await act(async () => {
        findButton(container, 'Topical Authority Map & Clusters').click();
      });
      await waitForCondition(() => container.textContent.includes('Map Coverage Legend:'), 4000, act);
      await act(async () => {
        findButton(container, 'Accessible List / Table').click();
      });
      await act(async () => {
        findButton(container, 'Visual Authority Map').click();
      });

      await act(async () => {
        findButton(container, 'Suggest AI Topic Clusters').click();
      });
      await waitForCondition(
        () =>
          container.textContent.includes('Staged AI Topic Cluster Suggestions') &&
          walkElements(container).some(
            (el) => el.tagName === 'INPUT' && el.value === 'Alpine Shelters Authority'
          ),
        4000,
        act
      );
      await act(async () => {
        findButton(container, 'Approve & Save Cluster').click();
      });
      await waitForCondition(() => container.textContent.includes('Alpine Shelters Hub'), 4000, act);

      // 4. Open 30/60/90-Day Strategy tab, generate roadmap, save selected, and trigger confirmation-gated Calendar handoff
      await act(async () => {
        findButton(container, '30/60/90-Day Strategy').click();
      });
      await act(async () => {
        findButton(container, 'Generate Content Strategy').click();
      });
      await waitForCondition(() => container.textContent.includes('Review Staged'), 4000, act);
      await act(async () => {
        findButton(container, 'Save Selected to Backlog').click();
      });
      await waitForCondition(() => container.textContent.includes('Saved Content Strategy Backlog (1)'), 4000, act);

      // Click Add to Calendar -> opens confirmation modal -> Confirm & Proceed
      await act(async () => {
        findButton(container, 'Add to Calendar').click();
      });
      await waitForCondition(() => container.textContent.includes('Confirm Action:'), 4000, act);
      await act(async () => {
        findButton(container, 'Confirm & Proceed').click();
      });
      await waitForCondition(() => container.textContent.includes('Calendar Linked'), 4000, act);

      // Also test Write Article confirmation handoff
      await act(async () => {
        findButton(container, 'Write Article').click();
      });
      await waitForCondition(() => container.textContent.includes('Draft in AI Article Writer'), 4000, act);
      await act(async () => {
        findButton(container, 'Confirm & Proceed').click();
      });
      assert.equal(handoffHistory[0]?.targetModule, 'article-writer');

      // 5. Verify SeoReportsView displays Content Gap & Topical Authority section
      await act(async () => {
        findButton(container, 'SEO Reports').click();
      });
      await waitForCondition(() => container.textContent.includes('Winter Bivy Sack Guide'), 4000, act);
      assert.ok(container.textContent.includes('Content Gap & Topical Authority'));
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
