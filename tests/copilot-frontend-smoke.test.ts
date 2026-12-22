// Isolated frontend + integration smoke test suite for Phase 2.1: AI SEO Copilot
// Uses synthetic data, mocked Firebase auth/Firestore client modules strictly inside the test process,
// and an in-process React 19 DOM harness backed by the real Express routes.
// Run with: npx tsx --test tests/copilot-frontend-smoke.test.ts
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
  CopilotModuleAction,
  GscSnapshot,
  NavSection,
  SeoAudit,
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
  oninput: unknown = null;
  onchange: unknown = null;
  onclick: unknown = null;
  onselectionchange: unknown = null;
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

function findByAriaLabel(root: MockNode, label: string | RegExp): MockElement {
  const els = walkElements(root);
  const found = els.find((el) => {
    const al = el.getAttribute('aria-label') || '';
    return typeof label === 'string' ? al === label : label.test(al);
  });
  if (!found) {
    throw new Error(`Element aria-label="${label}" not found.`);
  }
  return found;
}

function setControlledValue(el: MockElement, nextVal: string) {
  const tracker = (el as unknown as { _valueTracker?: { setValue: (v: string) => void } })._valueTracker;
  const prev = el.value;
  el.value = nextVal;
  tracker?.setValue(prev);
  el.dispatchEvent(new MockEvent('input', { bubbles: true, cancelable: true }));
  el.dispatchEvent(new MockEvent('change', { bubbles: true, cancelable: true }));
}

describe('Phase 2.1 AI SEO Copilot — Isolated Frontend Smoke & Module Error Isolation', () => {
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const origLoad = (Module as unknown as { _load: Function })._load;
  const savedGlobals: Record<string, unknown> = {};
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();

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

  let React: typeof ReactNS;
  let createRootFn: (c: HTMLElement) => Root;
  let server: http.Server;
  let baseUrl = '';
  let doc: MockDocument;

  const mem = {
    docs: new Map<string, { data: Record<string, unknown>; updateTime: string }>(),
  };
  const activeSubscriptions = new Map<string, number>();
  const totalUnsubs = new Map<string, number>();
  let denyCopilotRead = false;
  let geminiMode: 'ok' | 'slow_fail' = 'ok';
  let slowModeCallCount = 0;

  const sampleWebsite: Website = {
    id: 'web_cop_ui',
    ownerId: 'uid_cop_ui',
    name: 'GearLab Outdoor',
    url: 'https://gearlab.example.com',
    domain: 'gearlab.example.com',
    industry: 'Outdoor',
    trackingId: 'trk_cop_1',
    seoScore: 79,
    pagesScanned: 16,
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
      'IS_REACT_ACT_ENVIRONMENT',
    ];
    for (const k of keys) savedGlobals[k] = (globalThis as Record<string, unknown>)[k];

    class MockIFrameElement extends MockElement {}
    doc = new MockDocument();
    const localStorageMap = new Map<string, string>();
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
      navigator: { clipboard: { writeText: async () => {} } },
    };
    Object.setPrototypeOf(fakeWin, globalThis);
    fakeWin.top = fakeWin;
    fakeWin.self = fakeWin;
    (doc as unknown as { defaultView?: unknown }).defaultView = fakeWin;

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
    const kid = `cop-ui-${crypto.randomUUID().slice(0, 8)}`;
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const { projectId } = getFirebaseConfig();
    const now = Math.floor(Date.now() / 1000);
    const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const hdr = b64url({ alg: 'RS256', kid });
    const pl = b64url({
      aud: projectId,
      iss: `https://securetoken.google.com/${projectId}`,
      sub: 'uid_cop_ui',
      iat: now - 10,
      auth_time: now - 10,
      exp: now + 3600,
      email: 'copui@example.com',
      email_verified: true,
    });
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(`${hdr}.${pl}`);
    signer.end();
    const token = `${hdr}.${pl}.${signer.sign(privPem).toString('base64url')}`;

    let seq = 1;
    const nextTs = () => `2026-12-15T10:00:${String(seq++).padStart(2, '0')}.000Z`;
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
    const fsDeleteDoc = async (_tok: string, col: string, id: string) => {
      mem.docs.delete(`${col}/${id}`);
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
        generateContent: async (req: { config?: { abortSignal?: AbortSignal } }) => {
          if (geminiMode === 'slow_fail') {
            slowModeCallCount += 1;
            if (slowModeCallCount === 1) {
              await new Promise<void>((resolve, reject) => {
                const t = realSetTimeout(resolve, 2500);
                req.config?.abortSignal?.addEventListener(
                  'abort',
                  () => {
                    realClearTimeout(t);
                    reject(new DOMException('Cancelled', 'AbortError'));
                  },
                  { once: true }
                );
              });
            }
          }
          return {
            text: JSON.stringify({
              answerMarkdown:
                '## Top SEO Priorities for GearLab Outdoor\n\n| Issue | Impact |\n| --- | --- |\n| Low CTR on trail queries | High |\n\nInspect [GearLab homepage](https://gearlab.example.com) and skip [unsafe link](javascript:alert(1)).',
              evidence: [
                {
                  sourceModule: 'Google Search Console',
                  websiteOrTarget: 'https://gearlab.example.com',
                  observedMetric: '1,900 impressions, 1.3% CTR on "ultralight tent"',
                  collectedAtOrPeriod: '2026-11-15..2026-12-14',
                  verificationType: 'verified_data',
                },
              ],
              actionPlan: [
                {
                  id: 'step_1',
                  title: 'Rewrite title tag for ultralight tent guide',
                  explanation: 'Boost CTR from 1.3% using clear buyer comparison angle.',
                  evidence: 'GSC query "ultralight tent" (1,900 impr)',
                  verificationType: 'verified_data',
                  priority: 'High',
                  estimatedEffort: 'Low',
                  expectedBenefit: 'Higher organic click volume',
                  targetUrlOrKeyword: 'ultralight tent',
                  suggestedDeadline: 'This week',
                  targetModule: 'article-writer',
                  actionLabel: 'Write Article',
                  prefill: { keyword: 'ultralight tent', topic: 'Ultralight Tent Buyer Guide' },
                },
              ],
              moduleActions: [
                {
                  id: 'mod_writer',
                  label: 'Write Article on Ultralight Tent',
                  description: 'Draft an SEO-optimized guide targeting "ultralight tent"',
                  targetModule: 'article-writer',
                  targetUrlOrKeyword: 'ultralight tent',
                  prefill: { keyword: 'ultralight tent', topic: 'Ultralight Tent Buyer Guide' },
                },
              ],
              suggestedFollowUps: ['Build a 30-day content roadmap for GearLab'],
              dataLimitations: ['PageSpeed Insights snapshot not synced yet.'],
            }),
          };
        },
      },
    } as unknown as GoogleGenAI;

    const app = createApp({
      wpLivePublishingEnabled: false,
      copilotDeps: {
        geminiClient: mockGemini,
        fsGetDoc,
        fsGetDocWithMeta,
        fsCreateDoc,
        fsUpdateDoc,
        fsDeleteDoc,
        fsQueryByOwnerPaginated,
        endpointDeadlineMs: 4000,
      },
    });

    server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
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

    mem.docs.set(`websites/${sampleWebsite.id}`, {
      data: sampleWebsite as unknown as Record<string, unknown>,
      updateTime: nextTs(),
    });
    const sampleAudit: SeoAudit = {
      id: 'aud_cop_ui_1',
      ownerId: 'uid_cop_ui',
      websiteId: sampleWebsite.id,
      url: sampleWebsite.url,
      score: 88,
      loadTimeMs: 420,
      httpStatus: 200,
      title: 'GearLab Home',
      metaDescription: 'Gear reviews',
      h1Count: 1,
      h2Count: 4,
      h3Count: 2,
      wordCount: 950,
      totalImages: 6,
      missingAltCount: 0,
      internalLinks: 10,
      externalLinks: 2,
      brokenLinksCount: 0,
      hasViewport: true,
      hasCanonical: true,
      hasOpenGraph: true,
      mobileFriendly: true,
      issues: [],
      recommendations: [],
      summary: 'Good technical health.',
      createdAt: '2026-12-14T00:00:00.000Z',
    };
    mem.docs.set('seoAudits/aud_cop_ui_1', {
      data: sampleAudit as unknown as Record<string, unknown>,
      updateTime: nextTs(),
    });
    const sampleGsc: Partial<GscSnapshot> = {
      id: 'gsc_cop_ui_1',
      ownerId: 'uid_cop_ui',
      websiteId: sampleWebsite.id,
      propertyUrl: sampleWebsite.url,
      dateRangeStart: '2026-11-15',
      dateRangeEnd: '2026-12-14',
      totalClicks: 180,
      totalImpressions: 8200,
      avgCtr: 0.0219,
      avgPosition: 10.2,
      topQueries: [{ query: 'ultralight tent', clicks: 25, impressions: 1900, ctr: 0.0131, position: 8.4 }],
      topPages: [],
      dailySeries: [],
      createdAt: '2026-12-14T01:00:00.000Z',
    };
    mem.docs.set('gscSnapshots/gsc_cop_ui_1', {
      data: sampleGsc as Record<string, unknown>,
      updateTime: nextTs(),
    });

    const stubAuth = {
      user: { uid: 'uid_cop_ui', email: 'copui@example.com', emailVerified: true, getIdToken: async () => token },
      profile: { uid: 'uid_cop_ui', email: 'copui@example.com', displayName: 'Copilot Tester', role: 'member', plan: 'free' },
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
          query: (c: { __col: string }) => c,
          onSnapshot: (
            c: { __col: string },
            onNext: (snap: { docs: Array<{ id: string; data: () => Record<string, unknown> }> }) => void,
            onErr: (e: unknown) => void
          ) => {
            const name = c.__col;
            activeSubscriptions.set(name, (activeSubscriptions.get(name) || 0) + 1);
            const t = realSetTimeout(() => {
              if ((name === 'copilotConversations' || name === 'copilotMessages') && denyCopilotRead) {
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

  it('navigates AI SEO Copilot, supports cancel/retry, XSS-safe Markdown, editable action plan, confirmation-gated module launch, rename, and delete', async () => {
    const req = createRequire(import.meta.url);
    const { ThemeProvider } = req('../src/context/ThemeContext.tsx');
    const { ToastProvider } = req('../src/context/ToastContext.tsx');
    const { AppShell } = req('../src/components/layout/AppShell.tsx');
    const { AiCopilotView } = req('../src/views/AiCopilotView.tsx');
    const { useWorkspaceData } = req('../src/hooks/useWorkspaceData.ts');
    const { useCopilotData } = req('../src/hooks/useCopilotData.ts');

    const launchedActions: Array<{ action: CopilotModuleAction; websiteId: string }> = [];

    function Harness() {
      const [section, setSection] = React.useState<NavSection>('ai-copilot');
      const [websiteScope, setWebsiteScope] = React.useState<string>('web_cop_ui');
      const coreData = useWorkspaceData();
      const copilotData = useCopilotData({ enabled: section === 'ai-copilot' });

      return React.createElement(
        AppShell,
        {
          activeSection: section,
          onNavigate: setSection,
          websites: coreData.websites,
          selectedWebsiteId: websiteScope,
          onSelectWebsite: setWebsiteScope,
          onQuickAddWebsite: () => {},
        },
        section === 'ai-copilot' &&
          React.createElement(AiCopilotView, {
            websites: coreData.websites,
            conversations: copilotData.conversations,
            messagesByConversation: copilotData.messagesByConversation,
            selectedWebsiteId: websiteScope,
            onSelectWebsite: setWebsiteScope,
            loading: copilotData.loading,
            error: copilotData.error,
            permissionDenied: copilotData.permissionDenied,
            onRetryLoad: copilotData.retry,
            onConversationSynced: copilotData.upsertLocalConversation,
            onConversationRemoved: copilotData.removeLocalConversation,
            onSetConversationMessages: copilotData.setConversationMessages,
            onMessageSynced: copilotData.upsertLocalMessage,
            onLaunchModuleAction: (act: CopilotModuleAction, wid: string) => {
              launchedActions.push({ action: act, websiteId: wid });
              setSection(act.targetModule);
            },
            onAddWebsitePrompt: () => {},
          }),
        section === 'article-writer' &&
          React.createElement('div', null, 'Article Writer Target Opened')
      );
    }

    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRootFn(container as unknown as HTMLElement);

    try {
      await React.act(async () => {
        root.render(
          React.createElement(ThemeProvider, null, React.createElement(ToastProvider, null, React.createElement(Harness)))
        );
      });

      await waitForCondition(() => container.textContent.includes('Data Coverage:'));

      // 1) Expand Data Coverage & inspect connected vs missing modules
      await React.act(async () => {
        findButton(container, /Data Coverage:/).dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      await waitForCondition(() => container.textContent.includes('Google Search Console'));
      assert.ok(container.textContent.includes('Missing'));

      // 2) Send prompt while slow -> Cancel -> Retry -> Grounded response renders
      geminiMode = 'slow_fail';
      await React.act(async () => {
        setControlledValue(findByAriaLabel(container, 'Ask AI SEO Copilot'), 'What should I fix first?');
      });
      await React.act(async () => {
        const askBtn = findButton(container, 'Ask Copilot');
        assert.equal(askBtn.disabled, false);
        const promptForm = walkElements(container).find((el) => el.tagName === 'FORM');
        assert.ok(promptForm);
        promptForm.dispatchEvent(new MockEvent('submit', { bubbles: true, cancelable: true }));
      });
      await waitForCondition(() => container.textContent.includes('Cancel') && slowModeCallCount >= 1);
      await React.act(async () => {
        findButton(container, 'Cancel').dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      await waitForCondition(() => container.textContent.includes('Retry'));

      geminiMode = 'ok';
      await React.act(async () => {
        findButton(container, 'Retry').dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      await waitForCondition(() => container.textContent.includes('Top SEO Priorities for GearLab Outdoor'));

      // 3) Verify XSS-safe Markdown blocks javascript: hrefs while allowing safe https links
      const links = walkElements(container).filter((el) => el.tagName === 'A');
      assert.ok(links.some((a) => a.getAttribute('href')?.startsWith('https://gearlab.example.com')));
      assert.equal(
        links.some((a) => String(a.getAttribute('href') || '').toLowerCase().includes('javascript:')),
        false
      );
      assert.ok(container.textContent.includes('[blocked link]'));
      assert.ok(container.textContent.includes('Verified Data'));

      // 4) Edit & Save structured SEO Action Plan
      await React.act(async () => {
        findButton(container, 'Edit Plan').dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      await waitForCondition(() => container.textContent.includes('Save Plan'));
      await React.act(async () => {
        setControlledValue(findByAriaLabel(container, 'Action title 1'), 'Updated Ultralight Tent Guide');
      });
      await React.act(async () => {
        findButton(container, 'Save Plan').dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      await waitForCondition(() => container.textContent.includes('Updated Ultralight Tent Guide'));

      // 5) Rename conversation inline, then test confirmation-gated module launch, then delete on return
      await React.act(async () => {
        findByAriaLabel(container, /^Rename /).dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      await waitForCondition(() =>
        walkElements(container).some((el) => el.getAttribute('aria-label') === 'Rename conversation title')
      );
      await React.act(async () => {
        setControlledValue(
          findByAriaLabel(container, 'Rename conversation title'),
          'Q1 GearLab Recovery Roadmap'
        );
      });
      await React.act(async () => {
        findByAriaLabel(container, 'Save conversation name').dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      await waitForCondition(() => container.textContent.includes('Q1 GearLab Recovery Roadmap'));

      // 6) Delete a separate conversation via confirmation modal
      await React.act(async () => {
        findButton(container, 'New Chat').dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      await waitForCondition(() => container.textContent.includes('SEO Strategy — gearlab.example.com'));
      await React.act(async () => {
        findByAriaLabel(container, 'Delete SEO Strategy — gearlab.example.com').dispatchEvent(
          new MockEvent('click', { bubbles: true })
        );
      });
      await waitForCondition(() => container.textContent.includes('Delete Copilot Conversation?'));
      await React.act(async () => {
        findButton(container, 'Confirm Delete').dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      await waitForCondition(() => !container.textContent.includes('Delete Copilot Conversation?'));
      await React.act(async () => {
        findButton(container, 'Q1 GearLab Recovery Roadmap').dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      await waitForCondition(() => container.textContent.includes('Write Article on Ultralight Tent'));

      // 7) Confirmation modal gates module navigation (Cancel keeps in Copilot, Confirm opens module)
      await React.act(async () => {
        findButton(container, 'Write Article on Ultralight Tent').dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      await waitForCondition(() => container.textContent.includes('Confirm & Open Module'));
      const dialog = walkElements(container).find((el) => el.getAttribute('aria-labelledby') === 'launch-action-title');
      assert.ok(dialog);
      await React.act(async () => {
        findButton(dialog, 'Cancel').dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      assert.equal(launchedActions.length, 0);

      await React.act(async () => {
        findButton(container, 'Write Article on Ultralight Tent').dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      await waitForCondition(() => container.textContent.includes('Confirm & Open Module'));
      await React.act(async () => {
        findButton(container, 'Confirm & Open Module').dispatchEvent(new MockEvent('click', { bubbles: true }));
      });
      await waitForCondition(() => container.textContent.includes('Article Writer Target Opened'));
      assert.equal(launchedActions.length, 1);
      assert.equal(launchedActions[0].action.targetModule, 'article-writer');
      assert.equal(launchedActions[0].websiteId, 'web_cop_ui');
    } finally {
      await React.act(async () => {
        root.unmount();
      });
      for (const h of activeTimers) realClearTimeout(h);
      activeTimers.clear();
    }
  });

  it('isolates Copilot Firestore permission-denied errors from SEO Dashboard without affecting sibling views', async () => {
    const req = createRequire(import.meta.url);
    const { ThemeProvider } = req('../src/context/ThemeContext.tsx');
    const { ToastProvider } = req('../src/context/ToastContext.tsx');
    const { AppShell } = req('../src/components/layout/AppShell.tsx');
    const { DashboardView } = req('../src/views/DashboardView.tsx');
    const { AiCopilotView } = req('../src/views/AiCopilotView.tsx');
    const { useWorkspaceData } = req('../src/hooks/useWorkspaceData.ts');
    const { useCopilotData } = req('../src/hooks/useCopilotData.ts');

    denyCopilotRead = true;
    let latestCoreError: string | null = null;
    let navExternal!: (s: NavSection) => void;

    function IsolationHarness() {
      const [section, setSection] = React.useState<NavSection>('dashboard');
      navExternal = setSection;
      const coreData = useWorkspaceData();
      latestCoreError = coreData.error;
      const copilotData = useCopilotData({ enabled: section === 'ai-copilot' });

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
        section === 'ai-copilot' &&
          React.createElement(AiCopilotView, {
            websites: coreData.websites,
            conversations: copilotData.conversations,
            messagesByConversation: copilotData.messagesByConversation,
            selectedWebsiteId: 'all',
            onSelectWebsite: () => {},
            loading: copilotData.loading,
            error: copilotData.error,
            permissionDenied: copilotData.permissionDenied,
            onRetryLoad: copilotData.retry,
            onConversationSynced: copilotData.upsertLocalConversation,
            onConversationRemoved: copilotData.removeLocalConversation,
            onSetConversationMessages: copilotData.setConversationMessages,
            onMessageSynced: copilotData.upsertLocalMessage,
            onLaunchModuleAction: () => {},
            onAddWebsitePrompt: () => {},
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
      await waitForCondition(() => container.textContent.includes('88/100'));
      assert.equal(activeSubscriptions.get('copilotConversations') || 0, 0);
      assert.equal(latestCoreError, null);

      await React.act(async () => {
        navExternal('ai-copilot');
      });
      await waitForCondition(() => container.textContent.includes('AI SEO Copilot persistence is currently unavailable'));
      assert.equal(latestCoreError, null);

      await React.act(async () => {
        navExternal('dashboard');
      });
      await waitForCondition(
        () =>
          (activeSubscriptions.get('copilotConversations') || 0) === 0 &&
          container.textContent.includes('88/100')
      );
      assert.ok((totalUnsubs.get('copilotConversations') || 0) >= 1);
      assert.equal(latestCoreError, null);
    } finally {
      denyCopilotRead = false;
      await React.act(async () => {
        root.unmount();
      });
      for (const h of activeTimers) realClearTimeout(h);
      activeTimers.clear();
    }
  });
});
