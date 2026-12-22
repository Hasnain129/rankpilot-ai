// Isolated React 19 DOM smoke test suite for Phase 3.1:
// Content Refresh Automation Dashboard, Comparison/Diff Editor, Approval Gate, Error Isolation & Handoffs
// Run with: npx tsx --test tests/content-refresh-frontend-smoke.test.ts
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
import type {
  GscHistoricalSnapshot,
  NavSection,
  Website,
  WpEntity,
} from '../src/types/index.ts';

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
  checked = false;
  disabled = false;
  selected = false;

  constructor(tagName: string, ownerDocument: MockDocument, namespaceURI = 'http://www.w3.org/1999/xhtml') {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = namespaceURI;
  }
  get type(): string {
    return this.attributes.type || (this.tagName === 'TEXTAREA' ? 'textarea' : this.tagName === 'INPUT' ? 'text' : this.tagName === 'BUTTON' ? 'submit' : '');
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
    this._value = v == null ? '' : String(v);
  }
  setAttribute(name: string, val: string) {
    const k = name.toLowerCase();
    this.attributes[k] = String(val);
    if (k === 'value') this._value = String(val);
    if (k === 'disabled') this.disabled = true;
    if (k === 'checked') this.checked = val !== 'false';
  }
  removeAttribute(name: string) {
    const k = name.toLowerCase();
    delete this.attributes[k];
    if (k === 'disabled') this.disabled = false;
    if (k === 'checked') this.checked = false;
  }
  getAttribute(name: string) {
    const k = name.toLowerCase();
    return k in this.attributes ? this.attributes[k] : null;
  }
  hasAttribute(name: string) {
    return name.toLowerCase() in this.attributes;
  }
  get className() {
    return this.attributes.class || '';
  }
  set className(val: string) {
    this.attributes.class = String(val);
  }
  get classList() {
    const read = () => (this.attributes.class || '').split(/\s+/).filter(Boolean);
    return {
      add: (...cls: string[]) => {
        this.attributes.class = Array.from(new Set([...read(), ...cls])).join(' ');
      },
      remove: (...cls: string[]) => {
        const rm = new Set(cls);
        this.attributes.class = read().filter((c) => !rm.has(c)).join(' ');
      },
      contains: (c: string) => read().includes(c),
    };
  }
  addEventListener(type: string, fn: (e: MockEvent) => void, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push({ fn, capture });
  }
  removeEventListener(type: string, fn: (e: MockEvent) => void, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    this.listeners[type] = (this.listeners[type] || []).filter(
      (entry) => entry.fn !== fn || entry.capture !== capture
    );
  }
  dispatchEvent(event: MockEvent) {
    event.target = this;
    const chain: Array<MockElement | MockDocument> = [];
    let cur: MockNode | null = this;
    while (cur) {
      if (cur instanceof MockElement || cur instanceof MockDocument) chain.push(cur);
      cur = cur.parentNode;
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      if (event.cancelBubble) break;
      const node = chain[i];
      event.currentTarget = node;
      for (const entry of [...(node.listeners[event.type] || [])]) {
        if (entry.capture) entry.fn.call(node, event);
      }
    }
    for (let i = 0; i < chain.length; i++) {
      if (event.cancelBubble) break;
      const node = chain[i];
      event.currentTarget = node;
      for (const entry of [...(node.listeners[event.type] || [])]) {
        if (!entry.capture) entry.fn.call(node, event);
      }
    }
    return !event.defaultPrevented;
  }
  focus() {}
  click() {
    if (this.tagName === 'INPUT' && this.type === 'checkbox') {
      this.checked = !this.checked;
    }
    this.dispatchEvent(new MockEvent('click', { bubbles: true, cancelable: true }));
  }
}

class MockDocument extends MockNode {
  body: MockElement;
  head: MockElement;
  documentElement: MockElement;
  activeElement: MockNode | null = null;
  defaultView: unknown = null;
  listeners: Record<string, Array<{ fn: (e: MockEvent) => void; capture: boolean }>> = {};

  constructor() {
    super(9, '#document', null as unknown as MockDocument);
    this.ownerDocument = this;
    this.documentElement = new MockElement('html', this);
    this.head = new MockElement('head', this);
    this.body = new MockElement('body', this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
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
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push({ fn, capture });
  }
  removeEventListener(type: string, fn: (e: MockEvent) => void, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    this.listeners[type] = (this.listeners[type] || []).filter(
      (entry) => entry.fn !== fn || entry.capture !== capture
    );
  }
}

function walkElements(root: MockNode): MockElement[] {
  const out: MockElement[] = [];
  const visit = (n: MockNode) => {
    if (n instanceof MockElement) out.push(n);
    for (const c of n.childNodes) visit(c);
  };
  visit(root);
  return out;
}

function findButton(root: MockNode, label: string | RegExp): MockElement {
  const btns = walkElements(root).filter((el) => el.tagName === 'BUTTON');
  const found = btns.find((b) =>
    typeof label === 'string'
      ? b.textContent.trim().includes(label)
      : label.test(b.textContent.trim())
  );
  if (!found) {
    throw new Error(
      `Button "${label}" not found. Available: ${btns.map((b) => JSON.stringify(b.textContent.trim())).join(', ')}`
    );
  }
  return found;
}

describe('Phase 3.1 Content Refresh Frontend & Cross-Module Smoke', () => {
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const origLoad = (Module as unknown as { _load: Function })._load;
  const savedGlobals: Record<string, unknown> = {};
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();

  let React: typeof ReactNS;
  let createRootFn: (c: HTMLElement) => Root;
  let server: http.Server;
  let baseUrl = '';
  let doc: MockDocument;
  let denyContentRefreshRead = false;

  const mem = {
    docs: new Map<string, { data: Record<string, unknown>; updateTime: string }>(),
  };

  async function waitForCondition(predicate: () => boolean, timeoutMs = 12_000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      await React.act(async () => {
        await new Promise((r) => realSetTimeout(r, 15));
      });
      if (predicate()) return;
    }
    throw new Error('Timed out waiting for UI condition.');
  }

  const sampleWebsite: Website = {
    id: 'web_cr_ui',
    ownerId: 'uid_cr_ui',
    name: 'Trail Lab',
    url: 'https://traillab.example.com',
    domain: 'traillab.example.com',
    industry: 'Outdoor',
    trackingId: 'trk_cr_ui',
    seoScore: 79,
    pagesScanned: 14,
    status: 'active',
  };

  before(async () => {
    const keys = [
      'window',
      'self',
      'document',
      'HTMLElement',
      'HTMLInputElement',
      'HTMLTextAreaElement',
      'HTMLSelectElement',
      'HTMLIFrameElement',
      'Node',
      'Element',
      'Event',
      'localStorage',
      'URL',
      'IS_REACT_ACT_ENVIRONMENT',
    ];
    for (const k of keys) savedGlobals[k] = (globalThis as Record<string, unknown>)[k];

    doc = new MockDocument();
    const localStorageMap = new Map<string, string>();
    const fakeWin: Record<string, unknown> = {
      document: doc,
      HTMLElement: MockElement,
      HTMLInputElement: MockElement,
      HTMLTextAreaElement: MockElement,
      HTMLSelectElement: MockElement,
      HTMLIFrameElement: MockElement,
      location: { pathname: '/dashboard', search: '', href: 'http://127.0.0.1/dashboard' },
      history: { pushState: () => {}, replaceState: () => {} },
      scrollTo: () => {},
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    Object.setPrototypeOf(fakeWin, globalThis);
    fakeWin.top = fakeWin;
    fakeWin.self = fakeWin;
    (doc as unknown as { defaultView?: unknown }).defaultView = fakeWin;

    const OriginalURL = globalThis.URL;
    class PatchedURL extends OriginalURL {
      static createObjectURL = () => 'blob:mock-refresh';
      static revokeObjectURL = () => {};
    }

    Object.assign(globalThis, {
      window: fakeWin,
      self: fakeWin,
      document: doc,
      HTMLElement: MockElement,
      HTMLInputElement: MockElement,
      HTMLTextAreaElement: MockElement,
      HTMLSelectElement: MockElement,
      HTMLIFrameElement: MockElement,
      Node: MockNode,
      Element: MockElement,
      Event: MockEvent,
      URL: PatchedURL,
      localStorage: {
        getItem: (k: string) => localStorageMap.get(k) ?? null,
        setItem: (k: string, v: string) => localStorageMap.set(k, String(v)),
        removeItem: (k: string) => localStorageMap.delete(k),
      },
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const h = realSetTimeout((...a: unknown[]) => {
        activeTimers.delete(h);
        fn(...a);
      }, ms, ...args);
      activeTimers.add(h);
      return h;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((h: ReturnType<typeof setTimeout>) => {
      activeTimers.delete(h);
      return realClearTimeout(h);
    }) as typeof clearTimeout;

    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const kid = `cr-ui-${crypto.randomUUID().slice(0, 8)}`;
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const { projectId } = getFirebaseConfig();
    const now = Math.floor(Date.now() / 1000);
    const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const hdr = b64url({ alg: 'RS256', kid });
    const pl = b64url({
      aud: projectId,
      iss: `https://securetoken.google.com/${projectId}`,
      sub: 'uid_cr_ui',
      iat: now - 10,
      auth_time: now - 10,
      exp: now + 3600,
      email: 'crui@example.com',
      email_verified: true,
    });
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(`${hdr}.${pl}`);
    signer.end();
    const token = `${hdr}.${pl}.${signer.sign(privPem).toString('base64url')}`;

    let seq = 1;
    const nextTs = () => `2026-12-16T09:00:${String(seq++).padStart(2, '0')}.000Z`;
    const fsGetDocWithMeta = async <T>(_tok: string, col: string, id: string) => {
      const rec = mem.docs.get(`${col}/${id}`);
      return rec ? { data: structuredClone(rec.data) as T & { id: string }, updateTime: rec.updateTime } : null;
    };
    const fsGetDoc = async <T>(tok: string, col: string, id: string) =>
      (await fsGetDocWithMeta<T>(tok, col, id))?.data ?? null;
    const fsCreateDoc = async (_tok: string, col: string, id: string, data: Record<string, unknown>) => {
      const key = `${col}/${id}`;
      if (mem.docs.has(key)) throw new FirestoreRestError('ALREADY_EXISTS', 409, 'ALREADY_EXISTS');
      const ts = nextTs();
      mem.docs.set(key, { data: { ...structuredClone(data), id, createdAt: ts, updatedAt: ts }, updateTime: ts });
    };
    const fsUpdateDoc = async (_tok: string, col: string, id: string, fields: Record<string, unknown>) => {
      const key = `${col}/${id}`;
      const existing = mem.docs.get(key);
      if (!existing) throw new FirestoreRestError('NOT_FOUND', 404, 'NOT_FOUND');
      const ts = nextTs();
      mem.docs.set(key, { data: { ...existing.data, ...structuredClone(fields), updatedAt: ts }, updateTime: ts });
    };
    const fsQueryByOwnerPaginated = async <T>(_tok: string, col: string, ownerUid: string) => {
      const prefix = `${col}/`;
      const out: Array<T & { id: string }> = [];
      for (const [k, v] of mem.docs.entries()) {
        if (k.startsWith(prefix) && v.data.ownerId === ownerUid) {
          out.push(structuredClone(v.data) as T & { id: string });
        }
      }
      return out;
    };

    const mockGemini = {
      models: {
        generateContent: async () => ({
          text: JSON.stringify({
            summaryOfChanges: 'Updated boot sizing section and meta description.',
            contentGaps: ['Cold-weather waterproofing comparison'],
            intentAlignmentNotes: ['Added comparison table prompt'],
            outdatedSectionFlags: ['Legacy sizing'],
            updatedTitle: 'Winter Trail Boots Guide (Updated)',
            updatedSeoTitle: 'Winter Trail Boots Guide | Trail Lab',
            updatedMetaDescription: 'Updated guide to choosing waterproof winter trail boots with traction and insulation ratings.',
            updatedContentMarkdown:
              '# Winter Trail Boots Guide (Updated)\n\nUpdated intro for **winter trail boots** with clear sizing and insulation criteria.\n\n## Waterproofing & Grip\n\nDeep lugs improve snow traction.',
            sectionSuggestions: [
              {
                sectionTitle: 'Waterproofing & Grip',
                changeCategory: 'content_expansion',
                reason: 'Addresses buyer comparison intent.',
                originalSnippet: 'Old stub.',
                proposedContent: 'Deep lugs improve snow traction across alpine trails.',
              },
            ],
            internalLinkSuggestions: [],
          }),
        }),
      },
    } as unknown as GoogleGenAI;

    const routedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://www.googleapis.com/robot/v1/metadata/x509/')) {
        return new Response(JSON.stringify({ [kid]: pubPem }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'cache-control': 'public, max-age=3600' },
        });
      }
      if (url.startsWith('/')) {
        return realFetch(`${baseUrl}${url}`, init);
      }
      return realFetch(input, init);
    }) as typeof fetch;
    globalThis.fetch = routedFetch;

    const app = createApp({
      wpLivePublishingEnabled: false,
      contentRefreshDeps: {
        geminiClient: mockGemini,
        fsGetDoc,
        fsGetDocWithMeta,
        fsCreateDoc,
        fsUpdateDoc,
        fsQueryByOwnerPaginated,
        endpointDeadlineMs: 10_000,
      },
    });
    server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    mem.docs.set(`websites/${sampleWebsite.id}`, {
      data: sampleWebsite as unknown as Record<string, unknown>,
      updateTime: nextTs(),
    });
    const wpPost: Partial<WpEntity> = {
      id: 'wpe_ui_1',
      ownerId: 'uid_cr_ui',
      websiteId: sampleWebsite.id,
      entityType: 'post',
      title: 'Winter Trail Boots Guide',
      url: 'https://traillab.example.com/winter-boots',
      slug: 'winter-boots',
      focusKeyword: 'winter trail boots',
      description: '# Winter Trail Boots Guide\n\nOld stub.',
    };
    mem.docs.set('wpEntities/wpe_ui_1', { data: wpPost as Record<string, unknown>, updateTime: nextTs() });

    const histGsc: Partial<GscHistoricalSnapshot> = {
      id: 'gh_ui_1',
      ownerId: 'uid_cr_ui',
      websiteId: sampleWebsite.id,
      propertyUrl: 'sc-domain:traillab.example.com',
      searchType: 'web',
      datePreset: '28d',
      dateRangeStart: '2026-11-15',
      dateRangeEnd: '2026-12-12',
      totalClicks: 90,
      totalImpressions: 5000,
      weightedCtr: 1.8,
      weightedAvgPosition: 8.5,
      prevClicks: 240,
      prevImpressions: 6000,
      topQueries: [],
      topPages: [
        {
          page: 'https://traillab.example.com/winter-boots',
          clicks: 60,
          impressions: 4200,
          ctr: 1.43,
          position: 8.8,
          prevClicks: 210,
          prevImpressions: 4800,
          prevCtr: 4.38,
          prevPosition: 3.4,
          clickDelta: -150,
          positionDelta: -5.4,
          topQueries: [{ query: 'winter trail boots', clicks: 40, impressions: 2900, ctr: 1.38, position: 8.5 }],
        },
      ],
      dataFreshness: 'delayed_normal',
      syncedAt: '2026-12-14T10:00:00.000Z',
    };
    mem.docs.set('gscHistoricalSnapshots/gh_ui_1', {
      data: histGsc as Record<string, unknown>,
      updateTime: nextTs(),
    });

    const stubAuth = {
      user: { uid: 'uid_cr_ui', email: 'crui@example.com', emailVerified: true, getIdToken: async () => token },
      profile: { uid: 'uid_cr_ui', email: 'crui@example.com', displayName: 'Refresh Tester', role: 'member', plan: 'free' },
      authReady: true,
      authRedirectError: null,
      gscAccessToken: null,
      connectGoogleSearchConsole: async () => 'fake-gsc',
      clearGscToken: () => {},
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
                denyContentRefreshRead &&
                (name === 'contentRefreshTasks' || name === 'contentRefreshRevisions')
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
    for (const [k, v] of Object.entries(savedGlobals)) {
      if (v === undefined) delete (globalThis as Record<string, unknown>)[k];
      else (globalThis as Record<string, unknown>)[k] = v;
    }
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('isolates permission-denied from DashboardView, drives queue -> AI analyze -> diff -> approval gate -> WordPress preview -> handoffs', async () => {
    const req = createRequire(import.meta.url);
    const { ThemeProvider } = req('../src/context/ThemeContext.tsx');
    const { ToastProvider } = req('../src/context/ToastContext.tsx');
    const { AppShell } = req('../src/components/layout/AppShell.tsx');
    const { DashboardView } = req('../src/views/DashboardView.tsx');
    const { ContentRefreshView } = req('../src/views/ContentRefreshView.tsx');
    const { SeoReportsView } = req('../src/views/SeoReportsView.tsx');
    const { useWorkspaceData } = req('../src/hooks/useWorkspaceData.ts');
    const { useContentRefreshData } = req('../src/hooks/useContentRefreshData.ts');

    denyContentRefreshRead = true;
    const handoffHistory: Array<{ targetModule: NavSection; targetUrl?: string }> = [];

    function Harness() {
      const ws = useWorkspaceData();
      const [section, setSection] = React.useState<NavSection>('dashboard');
      const cr = useContentRefreshData({ enabled: section === 'content-refresh' });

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
          section === 'content-refresh' &&
            React.createElement(ContentRefreshView, {
              websites: ws.websites,
              tasks: cr.tasks,
              revisionsByTask: cr.revisionsByTask,
              candidates: cr.candidates,
              globalNotices: cr.globalNotices,
              unavailableModules: cr.unavailableModules,
              thresholds: cr.thresholds,
              selectedWebsiteId: 'all',
              loading: cr.loading,
              candidatesLoading: cr.candidatesLoading,
              error: cr.error,
              candidatesError: cr.candidatesError,
              permissionDenied: cr.permissionDenied,
              onRetryLoad: cr.retry,
              onFetchCandidates: cr.fetchCandidates,
              onTaskSynced: cr.upsertLocalTask,
              onAddWebsitePrompt: () => {},
              onHandoffToModule: ({
                targetModule,
                targetUrl,
              }: {
                targetModule: NavSection;
                targetUrl?: string;
              }) => {
                handoffHistory.push({ targetModule, targetUrl });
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
              refreshTasks: cr.tasks,
              selectedWebsiteId: 'all',
              onAddWebsitePrompt: () => {},
            })
        ),
      });
    }

    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRootFn(container as unknown as HTMLElement);

    try {
      await React.act(async () => {
        root.render(
          React.createElement(
            ThemeProvider,
            null,
            React.createElement(ToastProvider, null, React.createElement(Harness))
          )
        );
      });

      // 1. Dashboard renders cleanly even with denyContentRefreshRead=true, and sidebar includes Content Refresh
      await waitForCondition(() => container.textContent.includes('Trail Lab'));
      assert.ok(!container.textContent.includes('permission denied'));
      const navBtn = findButton(container, 'Content Refresh');
      await React.act(async () => {
        navBtn.click();
      });

      // 2. Content Refresh shows isolated permission banner while Dashboard remains clean
      await waitForCondition(() =>
        container.textContent.includes('Content Refresh Persistence Unavailable')
      );

      // Allow Firestore reads & retry
      denyContentRefreshRead = false;
      const retryBtn = findButton(container, 'Retry');
      await React.act(async () => {
        retryBtn.click();
      });
      await React.act(async () => {
        findButton(container, 'Rescan Decay Signals').click();
      });

      await waitForCondition(() => container.textContent.includes('Winter Trail Boots Guide'));

      // 3. Start Refresh Task from candidate
      await React.act(async () => {
        findButton(container, 'Start Refresh Task').click();
      });
      await waitForCondition(() => container.textContent.includes('Original Baseline (Immutable)'));

      // 4. Generate AI Refresh Proposals
      await React.act(async () => {
        findButton(container, 'Generate AI Refresh Proposals').click();
      });
      await waitForCondition(() =>
        container.textContent.includes('Section-by-Section AI Refresh Recommendations')
      );

      // 5. Toggle Line Diff view & back to Side-by-Side
      await React.act(async () => {
        findButton(container, 'Line Diff').click();
      });
      await waitForCondition(() => container.textContent.includes('unchanged'));
      await React.act(async () => {
        findButton(container, 'Side-by-Side').click();
      });

      // 6. Accept section suggestion & apply
      await React.act(async () => {
        findButton(container, /^Accept$/).click();
      });
      await waitForCondition(() => container.textContent.includes('Apply Accepted (1) to Draft'));
      await React.act(async () => {
        findButton(container, 'Apply Accepted (1) to Draft').click();
      });
      await waitForCondition(() =>
        container.textContent.includes('Deep lugs improve snow traction across alpine trails.') ||
        walkElements(container).some(
          (el) =>
            el.tagName === 'TEXTAREA' &&
            el.value.includes('Deep lugs improve snow traction across alpine trails.')
        )
      );

      // 7. Mark Completed is disabled before human approval
      const completeBtnBefore = findButton(container, 'Mark Completed');
      assert.equal(completeBtnBefore.disabled, true);

      // Check explicit human approval checkbox & click Approve Refresh Draft
      const checkbox = walkElements(container).find(
        (el) => el.tagName === 'INPUT' && el.type === 'checkbox'
      );
      assert.ok(checkbox, 'Approval checkbox must be rendered');
      await React.act(async () => {
        checkbox!.click();
      });
      await React.act(async () => {
        findButton(container, 'Approve Refresh Draft').click();
      });
      await waitForCondition(() => container.textContent.includes('Human Approved'));

      // 8. WordPress Draft Preview shows Live WordPress publishing disabled
      await React.act(async () => {
        findButton(container, 'WordPress Draft Preview').click();
      });
      await waitForCondition(() =>
        container.textContent.includes('Live WordPress publishing disabled')
      );

      // 9. Confirmation-gated handoff to Content Calendar
      await React.act(async () => {
        findButton(container, 'Send to Calendar').click();
      });
      await waitForCondition(() =>
        container.textContent.includes('Confirm Handoff to SEO Content Calendar')
      );
      await React.act(async () => {
        findButton(container, 'Confirm & Open').click();
      });
      assert.equal(handoffHistory[0]?.targetModule, 'content-calendar');
    } finally {
      await React.act(async () => {
        root.unmount();
      });
    }
  });
});
