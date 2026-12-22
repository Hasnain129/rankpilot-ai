// Isolated frontend + integration smoke test suite for Phase 2.2:
// Advanced Search Console & Ranking Monitoring, Dashboard, Reports, Rank Tracker & Module Error Isolation
// Run with: npx tsx --test tests/search-console-frontend-smoke.test.ts
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import type * as ReactNS from 'react';
import type { Root } from 'react-dom/client';
import { createApp } from '../server/app.ts';
import { FirestoreRestError, getFirebaseConfig } from '../server/firebaseAuth.ts';
import type {
  AnalyticsSnapshot,
  GscSnapshot,
  NavSection,
  TrackedKeyword,
  Website,
} from '../src/types/index.ts';

class MockEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented = false;
  cancelBubble = false;
  target: unknown = null;
  currentTarget: unknown = null;
  key?: string;
  shiftKey?: boolean;

  constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean; key?: string; shiftKey?: boolean }) {
    this.type = type;
    this.bubbles = Boolean(init?.bubbles ?? true);
    this.cancelable = Boolean(init?.cancelable ?? true);
    this.key = init?.key;
    this.shiftKey = init?.shiftKey;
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
  }
  removeAttribute(name: string) {
    const k = name.toLowerCase();
    delete this.attributes[k];
    if (k === 'disabled') this.disabled = false;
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
        const next = new Set([...read(), ...cls]);
        this.attributes.class = Array.from(next).join(' ');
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

describe('Phase 2.2 Search Console Monitoring, Rank Tracker, Dashboard & Error Isolation UI Smoke', () => {
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const origLoad = (Module as unknown as { _load: Function })._load;
  const savedGlobals: Record<string, unknown> = {};
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  const activeSubscriptions = new Map<string, number>();
  const totalUnsubs = new Map<string, number>();

  let React: typeof ReactNS;
  let createRootFn: (c: HTMLElement) => Root;
  let server: http.Server;
  let baseUrl = '';
  let doc: MockDocument;
  let denyGscMonitoringRead = false;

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
    id: 'web_gsc_ui',
    ownerId: 'uid_gsc_ui',
    name: 'Peak Trail Co',
    url: 'https://peaktrail.example.com',
    domain: 'peaktrail.example.com',
    industry: 'Outdoor',
    trackingId: 'trk_gsc_1',
    seoScore: 84,
    pagesScanned: 22,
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

    class MockIFrameElement extends MockElement {}
    doc = new MockDocument();
    const localStorageMap = new Map<string, string>();
    localStorageMap.set('rankpilot_google_gsc_token', JSON.stringify({ token: 'fake-gsc-token', expiresAt: Date.now() + 3600_000 }));

    const fakeWin: Record<string, unknown> = {
      document: doc,
      HTMLElement: MockElement,
      HTMLInputElement: MockElement,
      HTMLTextAreaElement: MockElement,
      HTMLSelectElement: MockElement,
      HTMLIFrameElement: MockIFrameElement,
      location: { pathname: '/dashboard', search: '', href: 'http://127.0.0.1/dashboard' },
      history: { pushState: () => {}, replaceState: () => {} },
      scrollTo: () => {},
      matchMedia: () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    Object.setPrototypeOf(fakeWin, globalThis);
    fakeWin.top = fakeWin;
    fakeWin.self = fakeWin;
    (doc as unknown as { defaultView?: unknown }).defaultView = fakeWin;

    const OriginalURL = globalThis.URL;
    class PatchedURL extends OriginalURL {
      static createObjectURL = () => 'blob:mock-gsc-csv';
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
      HTMLIFrameElement: MockIFrameElement,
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
    const kid = `gsc-ui-${crypto.randomUUID().slice(0, 8)}`;
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const { projectId } = getFirebaseConfig();
    const now = Math.floor(Date.now() / 1000);
    const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const hdr = b64url({ alg: 'RS256', kid });
    const pl = b64url({
      aud: projectId,
      iss: `https://securetoken.google.com/${projectId}`,
      sub: 'uid_gsc_ui',
      iat: now - 10,
      auth_time: now - 10,
      exp: now + 3600,
      email: 'gscui@example.com',
      email_verified: true,
    });
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(`${hdr}.${pl}`);
    signer.end();
    const token = `${hdr}.${pl}.${signer.sign(privPem).toString('base64url')}`;

    let seq = 1;
    const nextTs = () => `2026-12-15T14:00:${String(seq++).padStart(2, '0')}.000Z`;
    const fsGetDocWithMeta = async <T>(
      _tok: string,
      col: string,
      id: string
    ): Promise<{ data: T & { id: string }; updateTime: string } | null> => {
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
    const fsUpdateDoc = async (
      _tok: string,
      col: string,
      id: string,
      fields: Record<string, unknown>
    ) => {
      const key = `${col}/${id}`;
      const existing = mem.docs.get(key);
      if (!existing) throw new FirestoreRestError('NOT_FOUND', 404, 'NOT_FOUND');
      const ts = nextTs();
      mem.docs.set(key, {
        data: { ...existing.data, ...structuredClone(fields), updatedAt: ts },
        updateTime: ts,
      });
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

    const gscFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://www.googleapis.com/robot/v1/metadata/x509/')) {
        return new Response(JSON.stringify({ [kid]: pubPem }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'cache-control': 'public, max-age=3600' },
        });
      }
      if (url === 'https://www.googleapis.com/webmasters/v3/sites') {
        return new Response(
          JSON.stringify({
            siteEntry: [{ siteUrl: 'sc-domain:peaktrail.example.com', permissionLevel: 'siteOwner' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/searchAnalytics/query')) {
        const body = JSON.parse(String(init?.body || '{}')) as {
          dimensions?: string[];
          startDate?: string;
        };
        const dims = (body.dimensions || []).join(',');
        const isPrev = Boolean(body.startDate && body.startDate < '2026-11-05');
        if (dims === 'date') {
          return new Response(
            JSON.stringify({
              rows: isPrev
                ? [{ keys: ['2026-11-01'], clicks: 800, impressions: 18000, ctr: 0.0444, position: 5.1 }]
                : [
                    { keys: ['2026-12-10'], clicks: 150, impressions: 7000, ctr: 0.0214, position: 7.2 },
                    { keys: ['2026-12-11'], clicks: 200, impressions: 8000, ctr: 0.025, position: 8.4 },
                  ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (dims === 'query') {
          return new Response(
            JSON.stringify({
              rows: isPrev
                ? [{ keys: ['alpine backpack'], clicks: 120, impressions: 3200, ctr: 0.0375, position: 4.1 }]
                : [
                    { keys: ['alpine backpack'], clicks: 45, impressions: 3400, ctr: 0.0132, position: 8.2 },
                    { keys: ['trekking stove'], clicks: 12, impressions: 900, ctr: 0.0133, position: 12.6 },
                  ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (dims === 'page') {
          return new Response(
            JSON.stringify({
              rows: isPrev
                ? [{ keys: ['https://peaktrail.example.com/alpine-pack'], clicks: 140, impressions: 3200, ctr: 0.0437, position: 4.5 }]
                : [{ keys: ['https://peaktrail.example.com/alpine-pack'], clicks: 55, impressions: 3500, ctr: 0.0157, position: 8.0 }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (dims === 'query,page') {
          return new Response(
            JSON.stringify({
              rows: [
                {
                  keys: ['alpine backpack', 'https://peaktrail.example.com/alpine-pack'],
                  clicks: 25,
                  impressions: 1800,
                  ctr: 0.0139,
                  position: 7.5,
                },
                {
                  keys: ['alpine backpack', 'https://peaktrail.example.com/blog/packs'],
                  clicks: 20,
                  impressions: 1600,
                  ctr: 0.0125,
                  position: 9.1,
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ rows: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.startsWith('/')) {
        return realFetch(`${baseUrl}${url}`, init);
      }
      return realFetch(input, init);
    }) as typeof fetch;

    globalThis.fetch = gscFetch;

    const app = createApp({
      wpLivePublishingEnabled: false,
      searchConsoleDeps: {
        fetchFn: gscFetch,
        fsGetDoc,
        fsGetDocWithMeta,
        fsCreateDoc,
        fsUpdateDoc,
        fsQueryByOwnerPaginated,
        fsWriteSyncLog: async () => {},
        syncCooldownMs: 60_000,
        endpointDeadlineMs: 15_000,
        perRequestTimeoutMs: 5_000,
      },
    });

    server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;

    mem.docs.set(`websites/${sampleWebsite.id}`, {
      data: sampleWebsite as unknown as Record<string, unknown>,
      updateTime: nextTs(),
    });
    const legacyGsc: Partial<GscSnapshot> = {
      id: 'gsc_ui_leg',
      ownerId: 'uid_gsc_ui',
      websiteId: sampleWebsite.id,
      propertyUrl: 'sc-domain:peaktrail.example.com',
      dateRangeStart: '2026-11-15',
      dateRangeEnd: '2026-12-12',
      totalClicks: 220,
      totalImpressions: 9200,
      avgCtr: 2.39,
      avgPosition: 9.8,
      topQueries: [{ query: 'camp lantern', clicks: 20, impressions: 1000, ctr: 2.0, position: 8.5 }],
      topPages: [{ page: 'https://peaktrail.example.com/lantern', clicks: 20, impressions: 1000, ctr: 2.0, position: 8.5 }],
      dailySeries: [{ date: '2026-12-11', clicks: 20, impressions: 900, ctr: 2.2, position: 8.5 }],
      createdAt: '2026-12-12T00:00:00.000Z',
    };
    mem.docs.set('gscSnapshots/gsc_ui_leg', {
      data: legacyGsc as Record<string, unknown>,
      updateTime: nextTs(),
    });
    const sampleGa4: Partial<AnalyticsSnapshot> = {
      id: 'ga4_ui_1',
      ownerId: 'uid_gsc_ui',
      websiteId: sampleWebsite.id,
      propertyId: 'properties/888',
      dateRangeStart: '2026-11-15',
      dateRangeEnd: '2026-12-12',
      totalUsers: 720,
      sessions: 900,
      organicSessions: 540,
      conversions: 24,
      conversionRate: 2.67,
      purchaseRevenue: 0,
      hasVerifiedRevenue: false,
      trafficSources: [{ channel: 'Organic Search', sessions: 540, users: 460, conversions: 18 }],
      topLandingPages: [{ page: '/alpine-pack', sessions: 290, users: 240, conversions: 12, revenue: 0 }],
    };
    mem.docs.set('analyticsSnapshots/ga4_ui_1', {
      data: sampleGa4 as Record<string, unknown>,
      updateTime: nextTs(),
    });
    const tracked: Partial<TrackedKeyword> = {
      id: 'tk_ui_1',
      ownerId: 'uid_gsc_ui',
      websiteId: sampleWebsite.id,
      keyword: 'alpine backpack',
      targetUrl: 'https://peaktrail.example.com/alpine-pack',
      country: 'US',
      language: 'en',
      device: 'desktop',
      currentPosition: 8.2,
      previousPosition: 4.1,
      sourceType: 'gsc_verified',
      clicks: 45,
      impressions: 3400,
      history: [{ date: '2026-12-12', position: 8.2, source: 'gsc_verified' }],
    };
    mem.docs.set('trackedKeywords/tk_ui_1', {
      data: tracked as Record<string, unknown>,
      updateTime: nextTs(),
    });

    const stubAuth = {
      user: { uid: 'uid_gsc_ui', email: 'gscui@example.com', emailVerified: true, getIdToken: async () => token },
      profile: { uid: 'uid_gsc_ui', email: 'gscui@example.com', displayName: 'GSC UI Tester', role: 'member', plan: 'free' },
      authReady: true,
      authRedirectError: null,
      gscAccessToken: 'fake-gsc-token',
      connectGoogleSearchConsole: async () => 'fake-gsc-token',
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
            activeSubscriptions.set(name, (activeSubscriptions.get(name) || 0) + 1);
            const t = realSetTimeout(() => {
              if (
                denyGscMonitoringRead &&
                (name === 'gscPropertyMappings' ||
                  name === 'gscHistoricalSnapshots' ||
                  name === 'gscPerformanceAlerts')
              ) {
                onErr(Object.assign(new Error('Missing or insufficient permissions.'), { code: 'permission-denied' }));
                return;
              }
              const prefix = `${name}/`;
              const matched: Array<{ id: string; data: () => Record<string, unknown> }> = [];
              for (const [k, v] of mem.docs.entries()) {
                if (k.startsWith(prefix)) matched.push({ id: k.slice(prefix.length), data: () => structuredClone(v.data) });
              }
              onNext({ docs: matched });
            }, 0);
            return () => {
              realClearTimeout(t);
              activeSubscriptions.set(name, Math.max(0, (activeSubscriptions.get(name) || 1) - 1));
              totalUnsubs.set(name, (totalUnsubs.get(name) || 0) + 1);
            };
          },
        };
      }
      const resolved =
        request.startsWith('.') && parent?.filename
          ? path.resolve(path.dirname(parent.filename), request)
          : request;
      if (resolved === authCtxPath || resolved === authCtxPath.replace(/\.tsx$/, '') || request.endsWith('/context/AuthContext')) {
        return { useAuth: () => stubAuth, AuthProvider: ({ children }: { children: ReactNS.ReactNode }) => children };
      }
      if (resolved === firebaseLibPath || resolved === firebaseLibPath.replace(/\.ts$/, '') || request.endsWith('/lib/firebase')) {
        return {
          auth: { currentUser: stubAuth.user },
          db: { __mock: true },
          OperationType: { LIST: 'list', CREATE: 'create', UPDATE: 'update', DELETE: 'delete' },
          handleFirestoreError: (err: unknown) => {
            throw err;
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    const req = createRequire(import.meta.url);
    React = req('react');
    createRootFn = req('react-dom/client').createRoot;
  });

  after(async () => {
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

  it('syncs historical GSC monitoring, toggles chart granularity & opportunities, manages alerts, confirms module handoffs, and connects Dashboard, Rank Tracker & Reports', async () => {
    const req = createRequire(import.meta.url);
    const { ThemeProvider } = req('../src/context/ThemeContext.tsx');
    const { ToastProvider } = req('../src/context/ToastContext.tsx');
    const { AppShell } = req('../src/components/layout/AppShell.tsx');
    const { SearchConsoleView } = req('../src/views/SearchConsoleView.tsx');
    const { RankTrackerView } = req('../src/views/RankTrackerView.tsx');
    const { DashboardView } = req('../src/views/DashboardView.tsx');
    const { SeoReportsView } = req('../src/views/SeoReportsView.tsx');
    const { useWorkspaceData } = req('../src/hooks/useWorkspaceData.ts');
    const { useSearchConsoleData } = req('../src/hooks/useSearchConsoleData.ts');

    const promotedKeywords: string[] = [];
    const launchedOnPage: string[] = [];
    let navExternal!: (s: NavSection) => void;

    function WorkspaceHarness() {
      const [section, setSection] = React.useState<NavSection>('search-console');
      navExternal = setSection;
      const coreData = useWorkspaceData();
      const scData = useSearchConsoleData({ enabled: true });

      return React.createElement(
        AppShell,
        {
          activeSection: section,
          onNavigate: setSection,
          websites: coreData.websites,
          selectedWebsiteId: 'web_gsc_ui',
          onSelectWebsite: () => {},
          onQuickAddWebsite: () => {},
        },
        section === 'search-console' &&
          React.createElement(SearchConsoleView, {
            websites: coreData.websites,
            gscSnapshots: coreData.gscSnapshots,
            historicalSnapshots: scData.historicalSnapshots,
            propertyMappings: scData.propertyMappings,
            alerts: scData.alerts,
            analyticsSnapshots: coreData.analyticsSnapshots,
            monitoringLoading: scData.loading,
            monitoringError: scData.error,
            monitoringPermissionDenied: scData.permissionDenied,
            onRetryMonitoring: scData.retry,
            onMappingSaved: scData.upsertLocalMapping,
            onSyncCompleted: ({ snapshot, mapping, alerts }: { snapshot: never; mapping: never; alerts: never[] }) => {
              scData.upsertLocalSnapshot(snapshot);
              if (mapping) scData.upsertLocalMapping(mapping);
              if (alerts.length > 0) scData.upsertLocalAlerts(alerts);
            },
            onAlertUpdated: scData.upsertLocalAlert,
            selectedWebsiteId: 'web_gsc_ui',
            onAddWebsitePrompt: () => {},
            onOptimizeUrl: (url: string) => {
              launchedOnPage.push(url);
              setSection('on-page-seo');
            },
            onTrackKeyword: async (kw: string) => {
              promotedKeywords.push(kw);
            },
            onAuditUrl: () => setSection('website-audit'),
            onWriteArticle: () => setSection('article-writer'),
            onOpenContentManagement: () => setSection('content-management'),
            onNavigateToSection: setSection,
          }),
        section === 'rank-tracker' &&
          React.createElement(RankTrackerView, {
            websites: coreData.websites,
            trackedKeywords: coreData.trackedKeywords,
            gscSnapshots: coreData.gscSnapshots,
            historicalSnapshots: scData.historicalSnapshots,
            selectedWebsiteId: 'web_gsc_ui',
            onAddTrackedKeyword: async (input: { keyword: string }) => {
              promotedKeywords.push(input.keyword);
              return 'tk_new';
            },
            onDeleteTrackedKeyword: async () => {},
            onAddWebsitePrompt: () => {},
          }),
        section === 'dashboard' &&
          React.createElement(DashboardView, {
            websites: coreData.websites,
            seoAudits: coreData.seoAudits,
            siteCrawls: coreData.siteCrawls,
            seoOptimizations: coreData.seoOptimizations,
            gscSnapshots: coreData.gscSnapshots,
            gscHistoricalSnapshots: scData.historicalSnapshots,
            gscPerformanceAlerts: scData.alerts,
            analyticsSnapshots: coreData.analyticsSnapshots,
            trackedKeywords: coreData.trackedKeywords,
            technicalSnapshots: coreData.technicalSnapshots,
            seoRecommendations: coreData.seoRecommendations,
            selectedWebsiteId: 'web_gsc_ui',
            loading: coreData.loading,
            error: coreData.error,
            onNavigate: setSection,
            onAddWebsite: () => {},
          }),
        section === 'seo-reports' &&
          React.createElement(SeoReportsView, {
            websites: coreData.websites,
            seoAudits: coreData.seoAudits,
            siteCrawls: coreData.siteCrawls,
            gscSnapshots: coreData.gscSnapshots,
            gscHistoricalSnapshots: scData.historicalSnapshots,
            gscPerformanceAlerts: scData.alerts,
            analyticsSnapshots: coreData.analyticsSnapshots,
            trackedKeywords: coreData.trackedKeywords,
            technicalSnapshots: coreData.technicalSnapshots,
            seoRecommendations: coreData.seoRecommendations,
            selectedWebsiteId: 'web_gsc_ui',
            onAddWebsitePrompt: () => {},
          }),
        section === 'on-page-seo' && React.createElement('div', null, 'On-Page SEO Handoff Opened')
      );
    }

    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRootFn(container as unknown as HTMLElement);

    try {
      await React.act(async () => {
        root.render(
          React.createElement(ThemeProvider, null, React.createElement(ToastProvider, null, React.createElement(WorkspaceHarness)))
        );
      });

      await waitForCondition(() => container.textContent.includes('Sync Search Console'));

      // 1) Sync historical GSC monitoring and verify weighted metrics + weekly toggle
      await React.act(async () => {
        findButton(container, /Sync Search Console/).dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      await waitForCondition(() => container.textContent.includes('350') && container.textContent.includes('15,000'));
      await React.act(async () => {
        findButton(container, /^weekly$/i).dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      assert.ok(container.textContent.includes('Wk '));

      // 2) Inspect Opportunities tab & candidate cannibalization note
      await React.act(async () => {
        findButton(container, /^Opportunities/).dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      await waitForCondition(() => /Candidate Cannibalization/i.test(container.textContent));

      // 3) Inspect Alerts tab & Acknowledge an active alert
      await React.act(async () => {
        findButton(container, /^Alerts/).dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      await waitForCondition(() => container.textContent.includes('Acknowledge'));
      await React.act(async () => {
        findButton(container, 'Acknowledge').dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      await waitForCondition(() => container.textContent.includes('acknowledged'));

      // 4) Landing Pages tab + confirmation-gated handoff to On-Page SEO
      await React.act(async () => {
        findButton(container, /^Landing Pages/).dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      await waitForCondition(() => container.textContent.includes('/alpine-pack'));
      await React.act(async () => {
        findButton(container, /^On-Page$/).dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      await waitForCondition(() => container.textContent.includes('Confirm & Open'));
      await React.act(async () => {
        findButton(container, 'Cancel').dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      assert.equal(launchedOnPage.length, 0);

      await React.act(async () => {
        findButton(container, /^On-Page$/).dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      await waitForCondition(() => container.textContent.includes('Confirm & Open'));
      await React.act(async () => {
        findButton(container, 'Confirm & Open').dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      await waitForCondition(() => container.textContent.includes('On-Page SEO Handoff Opened'));
      assert.equal(launchedOnPage.length, 1);

      // 5) Rank Tracker shows position distribution buckets & promotes GSC Verified query
      await React.act(async () => {
        navExternal('rank-tracker');
      });
      await waitForCondition(() => container.textContent.includes('Top 3'));
      await React.act(async () => {
        findButton(container, /GSC Verified Queries/).dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      await waitForCondition(() => container.textContent.includes('trekking stove'));
      await React.act(async () => {
        const trackButtons = walkElements(container).filter(
          (el) => el.tagName === 'BUTTON' && el.textContent.trim().includes('Track Keyword')
        );
        const rowTrackBtn = trackButtons[trackButtons.length - 1];
        assert.ok(rowTrackBtn, 'Expected Track Keyword button in GSC verified queries table');
        rowTrackBtn.dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      assert.ok(promotedKeywords.includes('trekking stove'));

      // 6) Dashboard displays weighted GSC KPI + active alert banner
      await React.act(async () => {
        navExternal('dashboard');
      });
      await waitForCondition(() => container.textContent.includes('Weighted Avg Position'));
      assert.ok(container.textContent.includes('Review GSC Alerts'));

      // 7) Reports displays Search Console Monitoring section + data lag notice
      await React.act(async () => {
        navExternal('seo-reports');
      });
      await waitForCondition(() => container.textContent.includes('Search Console Monitoring'));
      assert.ok(container.textContent.includes('Top GSC Landing Page'));
    } finally {
      await React.act(async () => {
        root.unmount();
      });
      for (const h of activeTimers) realClearTimeout(h);
      activeTimers.clear();
    }
  });

  it('isolates Phase 2.2 Firestore permission-denied errors from DashboardView and cleans up subscriptions', async () => {
    const req = createRequire(import.meta.url);
    const { ThemeProvider } = req('../src/context/ThemeContext.tsx');
    const { ToastProvider } = req('../src/context/ToastContext.tsx');
    const { AppShell } = req('../src/components/layout/AppShell.tsx');
    const { DashboardView } = req('../src/views/DashboardView.tsx');
    const { SearchConsoleView } = req('../src/views/SearchConsoleView.tsx');
    const { useWorkspaceData } = req('../src/hooks/useWorkspaceData.ts');
    const { useSearchConsoleData } = req('../src/hooks/useSearchConsoleData.ts');

    denyGscMonitoringRead = true;
    let coreError: string | null = null;
    let navExternal!: (s: NavSection) => void;

    function IsolationHarness() {
      const [section, setSection] = React.useState<NavSection>('dashboard');
      navExternal = setSection;
      const coreData = useWorkspaceData();
      coreError = coreData.error;
      const scData = useSearchConsoleData({ enabled: section === 'search-console' });

      return React.createElement(
        AppShell,
        {
          activeSection: section,
          onNavigate: setSection,
          websites: coreData.websites,
          selectedWebsiteId: 'all',
          onSelectWebsite: () => {},
          onQuickAddWebsite: () => {},
        },
        section === 'dashboard' &&
          React.createElement(DashboardView, {
            websites: coreData.websites,
            seoAudits: coreData.seoAudits,
            siteCrawls: coreData.siteCrawls,
            seoOptimizations: coreData.seoOptimizations,
            gscSnapshots: coreData.gscSnapshots,
            gscHistoricalSnapshots: scData.historicalSnapshots,
            gscPerformanceAlerts: scData.alerts,
            analyticsSnapshots: coreData.analyticsSnapshots,
            trackedKeywords: coreData.trackedKeywords,
            technicalSnapshots: coreData.technicalSnapshots,
            seoRecommendations: coreData.seoRecommendations,
            selectedWebsiteId: 'all',
            loading: coreData.loading,
            error: coreData.error,
            onNavigate: setSection,
            onAddWebsite: () => {},
          }),
        section === 'search-console' &&
          React.createElement(SearchConsoleView, {
            websites: coreData.websites,
            gscSnapshots: coreData.gscSnapshots,
            historicalSnapshots: scData.historicalSnapshots,
            propertyMappings: scData.propertyMappings,
            alerts: scData.alerts,
            monitoringLoading: scData.loading,
            monitoringError: scData.error,
            monitoringPermissionDenied: scData.permissionDenied,
            onRetryMonitoring: scData.retry,
            selectedWebsiteId: 'all',
            onAddWebsitePrompt: () => {},
            onOptimizeUrl: () => {},
            onTrackKeyword: async () => {},
          })
      );
    }

    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRootFn(container as unknown as HTMLElement);

    try {
      await React.act(async () => {
        root.render(
          React.createElement(ThemeProvider, null, React.createElement(ToastProvider, null, React.createElement(IsolationHarness)))
        );
      });
      await waitForCondition(() => container.textContent.includes('Weighted Avg Position'));
      assert.equal(activeSubscriptions.get('gscHistoricalSnapshots') || 0, 0);
      assert.equal(coreError, null);

      await React.act(async () => {
        navExternal('search-console');
      });
      await waitForCondition(() =>
        container.textContent.includes('Advanced Search Console monitoring history is currently unavailable')
      );
      assert.equal(coreError, null);

      await React.act(async () => {
        navExternal('dashboard');
      });
      await waitForCondition(
        () =>
          (activeSubscriptions.get('gscHistoricalSnapshots') || 0) === 0 &&
          container.textContent.includes('Weighted Avg Position')
      );
      assert.ok((totalUnsubs.get('gscHistoricalSnapshots') || 0) >= 1);
      assert.equal(coreError, null);
    } finally {
      denyGscMonitoringRead = false;
      await React.act(async () => {
        root.unmount();
      });
      for (const h of activeTimers) realClearTimeout(h);
      activeTimers.clear();
    }
  });
});
