// Isolated frontend + integration smoke test suite for Phase 1.2: SEO Content Calendar
// Uses synthetic data, mocked Firebase auth/Firestore client modules strictly inside the test process,
// and an in-process React 19 DOM harness backed by the real Express routes.
// Run with: npx tsx --test tests/content-calendar-frontend-smoke.test.ts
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
import { getFirebaseConfig } from '../server/firebaseAuth.ts';
import { addDaysIso, getTodayIsoDate } from '../src/lib/contentCalendar.ts';
import type {
  ContentCalendarItem,
  KeywordProject,
  NavSection,
  SeoArticle,
  SeoAudit,
  Website,
} from '../src/types/index.ts';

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
  dataTransfer?: { setData: (k: string, v: string) => void; getData: (k: string) => string };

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
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  listeners = new Map<string, ListenerEntry[]>();
  _value = '';
  _checked = false;
  selected = false;
  disabled = false;
  readOnly = false;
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
    if (
      event.type === 'click' &&
      !event.defaultPrevented &&
      this.tagName === 'BUTTON' &&
      !this.disabled
    ) {
      const btnType = (this.getAttribute('type') || 'submit').toLowerCase();
      if (btnType === 'submit') {
        let ancestor: MockNode | null = this.parentNode;
        while (ancestor) {
          if (ancestor instanceof MockElement && ancestor.tagName === 'FORM') {
            ancestor.dispatchEvent(new MockEvent('submit', { bubbles: true, cancelable: true }));
            break;
          }
          ancestor = ancestor.parentNode;
        }
      }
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

function setControlledValue(el: MockElement, val: string) {
  const tracker = (el as unknown as { _valueTracker?: { setValue: (v: string) => void } })
    ._valueTracker;
  const prev = el.value;
  el.value = val;
  tracker?.setValue(prev);
  el.dispatchEvent(new MockEvent('input', { bubbles: true, cancelable: true }));
  el.dispatchEvent(new MockEvent('change', { bubbles: true, cancelable: true }));
}

const testCertRegistry: Record<string, string> = {};

function createTestAuth(projectId: string, uid: string) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const kid = `cal-ui-kid-${crypto.randomUUID().slice(0, 8)}`;
  testCertRegistry[kid] = pubPem;

  const now = Math.floor(Date.now() / 1000);
  const b64url = (obj: unknown) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const headerB64 = b64url({ alg: 'RS256', kid });
  const payloadB64 = b64url({
    aud: projectId,
    iss: `https://securetoken.google.com/${projectId}`,
    sub: uid,
    iat: now - 10,
    auth_time: now - 10,
    exp: now + 3600,
    email: `${uid}@example.com`,
    email_verified: true,
  });
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${headerB64}.${payloadB64}`);
  signer.end();
  const sig = signer.sign(privPem).toString('base64url');
  return `${headerB64}.${payloadB64}.${sig}`;
}

function makeMemoryStore() {
  const docs = new Map<string, { data: Record<string, unknown>; updateTime: string }>();
  let seq = 1;
  const nextTs = () => `2026-12-10T07:00:${String(seq++).padStart(2, '0')}.000Z`;

  const fsGetDocWithMeta = async <T>(
    _idToken: string,
    collectionPath: string,
    docId: string
  ): Promise<{ data: T & { id: string }; updateTime: string } | null> => {
    const rec = docs.get(`${collectionPath}/${docId}`);
    if (!rec) return null;
    return { data: structuredClone(rec.data) as T & { id: string }, updateTime: rec.updateTime };
  };

  const fsGetDoc = async <T>(
    idToken: string,
    collectionPath: string,
    docId: string
  ): Promise<(T & { id: string }) | null> => {
    const meta = await fsGetDocWithMeta<T>(idToken, collectionPath, docId);
    return meta ? meta.data : null;
  };

  const fsCreateDoc = async (
    _idToken: string,
    collectionPath: string,
    docId: string,
    data: Record<string, unknown>
  ) => {
    const key = `${collectionPath}/${docId}`;
    if (docs.has(key)) throw Object.assign(new Error('ALREADY_EXISTS'), { status: 409 });
    const ts = nextTs();
    docs.set(key, {
      data: { ...structuredClone(data), id: docId, createdAt: ts, updatedAt: ts },
      updateTime: ts,
    });
  };

  const fsUpdateDoc = async (
    _idToken: string,
    collectionPath: string,
    docId: string,
    fields: Record<string, unknown>,
    setUpdatedAtOrOptions?: boolean | { setUpdatedAt?: boolean; requireUpdateTime?: boolean; expectedUpdateTime?: string }
  ) => {
    const options =
      typeof setUpdatedAtOrOptions === 'object' && setUpdatedAtOrOptions !== null
        ? setUpdatedAtOrOptions
        : undefined;
    const key = `${collectionPath}/${docId}`;
    const existing = docs.get(key);
    if (!existing) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    if (options?.expectedUpdateTime && existing.updateTime !== options.expectedUpdateTime) {
      throw Object.assign(new Error('FAILED_PRECONDITION'), { status: 400 });
    }
    const ts = nextTs();
    docs.set(key, {
      data: { ...existing.data, ...structuredClone(fields), updatedAt: ts },
      updateTime: ts,
    });
  };

  const fsDeleteDoc = async (
    _idToken: string,
    collectionPath: string,
    docId: string,
    options?: { expectedUpdateTime?: string }
  ) => {
    const key = `${collectionPath}/${docId}`;
    const existing = docs.get(key);
    if (!existing) return;
    if (options?.expectedUpdateTime && existing.updateTime !== options.expectedUpdateTime) {
      throw Object.assign(new Error('FAILED_PRECONDITION'), { status: 400 });
    }
    docs.delete(key);
  };

  const fsQueryByOwnerPaginated = async <T>(
    _idToken: string,
    collectionPath: string,
    ownerUid: string
  ): Promise<Array<T & { id: string }>> => {
    const prefix = `${collectionPath}/`;
    const out: Array<T & { id: string }> = [];
    for (const [k, v] of docs.entries()) {
      if (k.startsWith(prefix) && v.data.ownerId === ownerUid) {
        out.push(structuredClone(v.data) as T & { id: string });
      }
    }
    return out;
  };

  return {
    docs,
    fsGetDoc,
    fsGetDocWithMeta,
    fsCreateDoc,
    fsUpdateDoc,
    fsDeleteDoc,
    fsQueryByOwnerPaginated,
  };
}

describe('Phase 1.2 SEO Content Calendar — Frontend Workflow, Integrations & Permission Isolation Smoke Suite', () => {
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const origLoad = (Module as unknown as { _load: Function })._load;
  const savedGlobals: Record<string, unknown> = {};
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();

  async function waitForCondition(predicate: () => boolean, timeoutMs = 800): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await React.act(async () => {
        await new Promise((r) => realSetTimeout(r, 12));
      });
      if (predicate()) return;
    }
  }

  let React!: typeof ReactNS;
  let createRootFn!: (el: HTMLElement) => Root;
  let doc!: MockDocument;
  let server!: http.Server;
  let baseUrl = '';
  let idToken = '';
  const mem = makeMemoryStore();

  let activeSubscriptions = new Map<string, number>();
  let totalUnsubsByCollection = new Map<string, number>();
  let denyCalendarRead = false;
  let forceApi403 = false;

  const sampleWebsite: Website = {
    id: 'web_cal_1',
    ownerId: 'uid_cal_ui',
    name: 'RankPilot Demo Shop',
    url: 'https://demoshop.example.com',
    domain: 'demoshop.example.com',
    industry: 'Ecommerce',
    trackingId: 'trk_cal_123456',
    seoScore: 88,
    pagesScanned: 18,
    status: 'active',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };

  const stubAuthContextValue = {
    user: {
      uid: 'uid_cal_ui',
      email: 'cal@example.com',
      emailVerified: true,
      getIdToken: async () => idToken,
    },
    profile: {
      uid: 'uid_cal_ui',
      email: 'cal@example.com',
      displayName: 'Editorial Lead',
      role: 'member',
      plan: 'free',
    },
    authReady: true,
    authRedirectError: null,
    clearAuthRedirectError: () => {},
    loginWithEmail: async () => {},
    signupWithEmail: async () => {},
    loginWithGoogle: async () => {},
    logout: async () => {},
    resendVerification: async () => {},
    reloadUser: async () => {},
    resetPassword: async () => {},
    updateProfileName: async () => {},
  };

  before(async () => {
    const fbCfg = getFirebaseConfig();
    idToken = createTestAuth(fbCfg.projectId, 'uid_cal_ui');

    mem.docs.set('websites/web_cal_1', {
      data: sampleWebsite as unknown as Record<string, unknown>,
      updateTime: '2026-12-10T04:00:00.000Z',
    });
    mem.docs.set('articles/art_existing_1', {
      data: {
        id: 'art_existing_1',
        ownerId: 'uid_cal_ui',
        websiteId: 'web_cal_1',
        title: 'Existing Technical SEO Audit Article',
        primaryKeyword: 'technical seo checklist',
        secondaryKeywords: ['crawl budget'],
        configuration: {
          websiteId: 'web_cal_1',
          primaryKeyword: 'technical seo checklist',
          secondaryKeywords: ['crawl budget'],
          topic: 'Existing Technical SEO Audit Article',
          targetAudience: 'Store owners',
          country: 'US',
          language: 'en',
          searchIntent: 'informational',
          tone: 'professional',
          articleType: 'how_to_guide',
          targetWordCount: 1500,
        },
        brief: null,
        outline: null,
        content: '# Existing Technical SEO Audit Article\n\nBody copy ready for review.',
        seoMetadata: {
          seoTitle: 'Technical SEO Audit',
          metaDescription: 'Checklist.',
          slug: 'technical-seo-audit',
          focusKeyword: 'technical seo checklist',
          suggestedExcerpt: '',
          relatedKeywords: [],
          faqs: [],
        },
        seoAnalysis: {
          overallScore: 84,
          wordCount: 9,
          readingTimeMinutes: 1,
          keywordOccurrences: 1,
          keywordDensityPct: 2,
          checks: [],
          recommendations: [],
          methodologyNote: 'Test',
        },
        wordCount: 9,
        status: 'completed',
        revision: 1,
        generationProgress: { state: 'completed', completedSections: 1, totalSections: 1 },
        createdAt: '2026-12-10T03:00:00.000Z',
        updatedAt: '2026-12-10T03:00:00.000Z',
      },
      updateTime: '2026-12-10T03:00:00.000Z',
    });

    const mockGemini = {
      models: {
        generateContent: async () => ({
          text: JSON.stringify({
            suggestions: [
              {
                title: 'AI Planned Core Web Vitals Guide',
                description: 'Improve LCP & CLS scores cleanly.',
                primaryKeyword: 'core web vitals checklist',
                secondaryKeywords: ['lcp', 'cls'],
                searchIntent: 'informational',
                recommendedAngle: 'Field measurement prioritization',
                contentType: 'how_to_guide',
                targetWordCount: 1600,
                priority: 'High',
                recommendedDate: addDaysIso(getTodayIsoDate(), 2),
                clusterName: 'Speed Optimization',
                telemetryBasis: 'AI editorial recommendation',
              },
              {
                title: 'Rejected Topic Idea',
                description: 'Second planned entry to test reject toggle.',
                primaryKeyword: 'internal linking framework',
                secondaryKeywords: ['anchor text'],
                searchIntent: 'informational',
                recommendedAngle: 'Hub and spoke',
                contentType: 'blog_post',
                targetWordCount: 1400,
                priority: 'Medium',
                recommendedDate: addDaysIso(getTodayIsoDate(), 5),
                clusterName: 'Site Architecture',
                telemetryBasis: 'AI editorial recommendation',
              },
            ],
          }),
        }),
      },
    } as unknown as GoogleGenAI;

    const app = createApp({
      calendarDeps: {
        geminiClient: mockGemini,
        fsGetDoc: mem.fsGetDoc as never,
        fsGetDocWithMeta: mem.fsGetDocWithMeta as never,
        fsCreateDoc: mem.fsCreateDoc as never,
        fsUpdateDoc: mem.fsUpdateDoc as never,
        fsDeleteDoc: mem.fsDeleteDoc as never,
        fsQueryByOwnerPaginated: mem.fsQueryByOwnerPaginated as never,
      },
      articleDeps: {
        geminiClient: mockGemini,
        fsGetDoc: mem.fsGetDoc as never,
        fsGetDocWithMeta: mem.fsGetDocWithMeta as never,
        fsCreateDoc: mem.fsCreateDoc as never,
        fsUpdateDoc: mem.fsUpdateDoc as never,
        fsDeleteDoc: mem.fsDeleteDoc as never,
        fsQueryByOwnerPaginated: mem.fsQueryByOwnerPaginated as never,
      },
    });
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    baseUrl = `http://127.0.0.1:${addr.port}`;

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
      setItem: (k: string, v: string) => store.set(k, String(v)),
      removeItem: (k: string) => store.delete(k),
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
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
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
      const handle = realSetTimeout(() => {
        activeTimers.delete(handle);
        fn(...args);
      }, delay);
      activeTimers.add(handle);
      return handle;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
      if (handle !== undefined) activeTimers.delete(handle);
      return realClearTimeout(handle);
    }) as typeof clearTimeout;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.startsWith('https://www.googleapis.com/robot/v1/metadata/x509/')) {
        return new Response(JSON.stringify(testCertRegistry), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=3600' },
        });
      }
      if (urlStr.startsWith('/api/calendar') && forceApi403) {
        return new Response(
          JSON.stringify({
            error: 'Missing or insufficient permissions.',
            code: 'CALENDAR_PERMISSION_DENIED',
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.startsWith('/api/')) {
        return realFetch(`${baseUrl}${urlStr}`, init);
      }
      return realFetch(input, init);
    }) as typeof fetch;

    const req = createRequire(import.meta.url);
    React = req('react');
    createRootFn = req('react-dom/client').createRoot;

    const authCtxPath = path.resolve(process.cwd(), 'src/context/AuthContext.tsx');
    const firebaseLibPath = path.resolve(process.cwd(), 'src/lib/firebase.ts');

    (Module as unknown as { _load: Function })._load = function patchedLoad(
      request: string,
      parent: NodeModule | undefined,
      isMain: boolean
    ) {
      if (request === 'firebase/firestore') {
        return {
          collection: (_db: unknown, name: string) => ({ __collectionName: name }),
          where: () => ({}),
          query: (colRef: { __collectionName: string }) => colRef,
          onSnapshot: (
            colRef: { __collectionName: string },
            onNext: (snap: { docs: Array<{ id: string; data: () => Record<string, unknown> }> }) => void,
            onError: (err: unknown) => void
          ) => {
            const name = colRef.__collectionName;
            activeSubscriptions.set(name, (activeSubscriptions.get(name) || 0) + 1);
            const t = setTimeout(() => {
              if (name === 'contentCalendarItems' && denyCalendarRead) {
                onError(
                  Object.assign(new Error('Missing or insufficient permissions.'), {
                    code: 'permission-denied',
                  })
                );
                return;
              }
              const prefix = `${name}/`;
              const matched: Array<{ id: string; data: () => Record<string, unknown> }> = [];
              for (const [k, v] of mem.docs.entries()) {
                if (k.startsWith(prefix)) {
                  const id = k.slice(prefix.length);
                  matched.push({ id, data: () => structuredClone(v.data) });
                }
              }
              onNext({ docs: matched });
            }, 0);
            return () => {
              clearTimeout(t);
              activeSubscriptions.set(name, Math.max(0, (activeSubscriptions.get(name) || 1) - 1));
              totalUnsubsByCollection.set(name, (totalUnsubsByCollection.get(name) || 0) + 1);
            };
          },
        };
      }
      const resolved = request.startsWith('.') && parent?.filename
        ? path.resolve(path.dirname(parent.filename), request)
        : request;
      if (
        resolved === authCtxPath ||
        resolved === authCtxPath.replace(/\.tsx$/, '') ||
        request.endsWith('/context/AuthContext') ||
        request.endsWith('/context/AuthContext.tsx')
      ) {
        return {
          useAuth: () => stubAuthContextValue,
          AuthProvider: ({ children }: { children: ReactNS.ReactNode }) => children,
        };
      }
      if (
        resolved === firebaseLibPath ||
        resolved === firebaseLibPath.replace(/\.ts$/, '') ||
        request.endsWith('/lib/firebase') ||
        request.endsWith('/lib/firebase.ts')
      ) {
        return {
          auth: { currentUser: stubAuthContextValue.user },
          db: { __mock: true },
          OperationType: { LIST: 'list', CREATE: 'create', UPDATE: 'update', DELETE: 'delete' },
          handleFirestoreError: (err: unknown) => {
            throw err;
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };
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

  it('executes Monthly/Weekly/List, Create, Duplicate Warning, Drag-Drop Reschedule, AI Plan Review/Save, Keyword Research & Article Writer Integration, and Confirm Delete preserving Article', async () => {
    const req = createRequire(import.meta.url);
    const { ThemeProvider } = req('../src/context/ThemeContext.tsx');
    const { ToastProvider } = req('../src/context/ToastContext.tsx');
    const { AppShell } = req('../src/components/layout/AppShell.tsx');
    const { ContentCalendarView } = req('../src/views/ContentCalendarView.tsx');
    const { KeywordResearchView } = req('../src/views/KeywordResearchView.tsx');
    const { ArticleWriterView } = req('../src/views/ArticleWriterView.tsx');
    const { useContentCalendarData } = req('../src/hooks/useContentCalendarData.ts');

    const today = getTodayIsoDate();
    const targetDropDate = addDaysIso(today, 1);

    // Seed an overdue item directly into memory store so reminders + stats display real values
    mem.docs.set('contentCalendarItems/cal_seed_overdue', {
      data: {
        id: 'cal_seed_overdue',
        ownerId: 'uid_cal_ui',
        websiteId: 'web_cal_1',
        title: 'Overdue Technical Schema Guide',
        description: 'Need schema markup examples',
        primaryKeyword: 'technical seo checklist',
        secondaryKeywords: ['schema markup'],
        contentType: 'how_to_guide',
        targetWordCount: 1500,
        language: 'en',
        country: 'US',
        searchIntent: 'informational',
        priority: 'Urgent',
        status: 'Planned',
        plannedDate: addDaysIso(today, -3),
        deadlineDate: addDaysIso(today, -1),
        editorialNotes: '',
        clusterName: 'Technical SEO',
        origin: 'manual',
        sourceNotice: '',
        linkedArticleId: 'art_existing_1',
        linkedArticleTitle: 'Existing Technical SEO Audit Article',
        linkedArticleStatus: 'completed',
        linkedArticleSeoScore: 84,
        linkedArticleWordCount: 9,
        revision: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
      updateTime: '2026-12-10T04:00:00.000Z',
    });

    const sampleKeywordProject: KeywordProject = {
      id: 'kwp_ui_1',
      ownerId: 'uid_cal_ui',
      websiteId: 'web_cal_1',
      seedKeyword: 'technical seo checklist',
      country: 'PK',
      language: 'en',
      relatedKeywords: [
        {
          keyword: 'technical seo checklist',
          intent: 'Informational',
          competitionEstimate: 'Medium',
          rationale: 'Core audit keyword',
        },
      ],
      longTailKeywords: [
        {
          keyword: 'ecommerce crawl audit',
          intent: 'Commercial',
          funnelStage: 'MOFU',
        },
      ],
      clusters: [
        {
          clusterName: 'Crawl Optimization',
          pillarTopic: 'Technical Crawl Control',
          keywords: ['technical seo checklist', 'robots txt rules'],
          recommendedPrimaryKeyword: 'technical seo checklist',
        },
      ],
      contentIdeas: [
        {
          title: 'Complete Store Crawl Checklist',
          targetKeyword: 'ecommerce crawl audit',
          format: 'Guide',
          angle: 'Step-by-step ecommerce checklist',
        },
      ],
      suggestedTitles: ['Complete Store Crawl Checklist'],
      dataNotice: 'Keyword discovery session for PK/en.',
      createdAt: '2026-12-05T00:00:00.000Z',
    };

    const openedPrefills: Array<Record<string, unknown>> = [];

    function Harness() {
      const [section, setSection] = React.useState<NavSection>('keyword-research');
      const [calPrefill, setCalPrefill] = React.useState<Record<string, unknown> | null>(null);
      const [artPrefill, setArtPrefill] = React.useState<Record<string, unknown> | null>(null);
      const calData = useContentCalendarData({ enabled: section === 'content-calendar' });

      return React.createElement(
        AppShell,
        {
          activeSection: section,
          onNavigate: setSection,
          websites: [sampleWebsite],
          selectedWebsiteId: 'all',
          onSelectWebsite: () => {},
          onQuickAddWebsite: () => {},
        },
        section === 'keyword-research' &&
          React.createElement(KeywordResearchView, {
            websites: [sampleWebsite],
            keywordProjects: [sampleKeywordProject],
            siteCrawls: [],
            wpEntities: [],
            selectedWebsiteId: 'all',
            onSaveProject: async () => 'kwp_ui_1',
            onAssignKeywordToPage: async () => {},
            onDeleteProject: async () => {},
            onSendToOnPageSeo: () => {},
            onAddToCalendar: (prefill: Record<string, unknown>) => {
              setCalPrefill(prefill);
              setSection('content-calendar');
            },
            onAddTrackedKeyword: async () => 'tk_1',
          }),
        section === 'content-calendar' &&
          React.createElement(ContentCalendarView, {
            websites: [sampleWebsite],
            items: calData.items,
            selectedWebsiteId: 'all',
            loading: calData.loading,
            error: calData.error,
            permissionDenied: calData.permissionDenied,
            onRetryLoad: calData.retry,
            onItemSynced: calData.upsertLocalItem,
            onItemDeleted: calData.removeLocalItem,
            prefill: calPrefill as never,
            onClearPrefill: () => setCalPrefill(null),
            onWriteArticle: (item: ContentCalendarItem) => {
              const p = {
                keyword: item.primaryKeyword,
                topic: item.title,
                websiteId: item.websiteId,
                calendarItemId: item.id,
                ...(item.linkedArticleId ? { existingArticleId: item.linkedArticleId } : {}),
              };
              openedPrefills.push(p);
              setArtPrefill(p);
              setSection('article-writer');
            },
          }),
        section === 'article-writer' &&
          React.createElement(ArticleWriterView, {
            websites: [sampleWebsite],
            articles: [],
            keywordProjects: [sampleKeywordProject],
            trackedKeywords: [],
            wpEntities: [],
            siteCrawls: [],
            selectedWebsiteId: 'all',
            prefill: artPrefill as never,
            onClearPrefill: () => setArtPrefill(null),
          })
      );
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
      await waitForCondition(() => container.textContent.includes('technical seo checklist'));

      // 1) Verify AppShell shows "SEO Content Calendar" nav link and trigger Keyword Research -> Add to Calendar on "technical seo checklist"
      findButton(container, 'SEO Content Calendar');
      await React.act(async () => {
        const checklistRow = walkElements(container).find(
          (el) => el.tagName === 'TR' && el.textContent.includes('technical seo checklist')
        );
        assert.ok(checklistRow, 'Expected table row for technical seo checklist');
        findButton(checklistRow, 'Add to Calendar').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await waitForCondition(
        () =>
          container.textContent.includes('Schedule SEO Content Item') &&
          container.textContent.includes('Duplicate or Overlapping Target Keyword Detected')
      );

      // Verify modal pre-opened with duplicate warning for "technical seo checklist" and preserved country PK
      assert.ok(container.textContent.includes('Schedule SEO Content Item'));
      assert.ok(
        container.textContent.includes('Duplicate or Overlapping Target Keyword Detected'),
        'Should warn about duplicate target keyword against existing calendar item'
      );

      // Save the prefilled item to Calendar
      await React.act(async () => {
        findButton(container, 'Save to Calendar').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await waitForCondition(
        () =>
          container.textContent.includes('Overdue Technical Schema Guide') &&
          container.textContent.includes('Editorial Reminders & Actionable Tasks')
      );
      assert.ok(container.textContent.includes('Overdue Technical Schema Guide'));
      assert.ok(container.textContent.includes('Editorial Reminders & Actionable Tasks'));

      // 2) Switch Monthly -> Weekly -> List view and filter by search
      await React.act(async () => {
        findButton(container, 'Weekly').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await React.act(async () => {
        findButton(container, 'List').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      assert.ok(container.textContent.includes('Scheduled SEO Content'));

      // Switch back to Monthly and drag-and-drop reschedule cal_seed_overdue -> targetDropDate
      await React.act(async () => {
        findButton(container, 'Monthly').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      const draggableCard = walkElements(container).find(
        (el) => el.getAttribute('draggable') === 'true' && el.textContent.includes('Overdue Technical Schema Guide')
      );
      const dropCell = walkElements(container).find(
        (el) => el.getAttribute('data-calendar-date') === targetDropDate
      );
      assert.ok(draggableCard && dropCell, 'Expected draggable item card and target date cell');

      await React.act(async () => {
        draggableCard.dispatchEvent(new MockEvent('dragstart', { bubbles: true, cancelable: true }));
      });
      await React.act(async () => {
        dropCell.dispatchEvent(new MockEvent('dragover', { bubbles: true, cancelable: true }));
        dropCell.dispatchEvent(new MockEvent('drop', { bubbles: true, cancelable: true }));
      });
      await waitForCondition(
        () => mem.docs.get('contentCalendarItems/cal_seed_overdue')?.data.plannedDate === targetDropDate
      );
      const movedDoc = mem.docs.get('contentCalendarItems/cal_seed_overdue')?.data;
      assert.equal(movedDoc?.plannedDate, targetDropDate, 'Drag-and-drop must reschedule plannedDate');

      // 3) AI Content Plan modal -> Generate -> Edit -> Reject 1 item -> Batch Save remaining 1 item
      await React.act(async () => {
        findButton(container, 'AI Content Plan').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await React.act(async () => {
        findButton(container, '7 Days').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await React.act(async () => {
        findButton(container, /Generate 7-Day AI Content Plan/).dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await waitForCondition(() =>
        walkElements(container).some(
          (el) =>
            el.tagName === 'INPUT' &&
            el.getAttribute('aria-label') === 'Edit suggestion title' &&
            el.value === 'AI Planned Core Web Vitals Guide'
        )
      );
      const titleInputs = walkElements(container).filter(
        (el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === 'Edit suggestion title'
      );
      assert.ok(
        titleInputs.some((el) => el.value === 'AI Planned Core Web Vitals Guide'),
        'Expected editable AI plan suggestion title input'
      );

      // Reject second suggestion & edit title of first suggestion
      await React.act(async () => {
        const rejectBtn = walkElements(container).find(
          (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label')?.includes('Rejected Topic Idea')
        );
        assert.ok(rejectBtn);
        rejectBtn.dispatchEvent(new MockEvent('click', { bubbles: true, cancelable: true }));
      });
      await React.act(async () => {
        const titleEdit = walkElements(container).find(
          (el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === 'Edit suggestion title'
        );
        assert.ok(titleEdit);
        setControlledValue(titleEdit, 'Edited CWV Guide');
      });
      await React.act(async () => {
        findButton(container, 'Save Selected to Calendar (1)').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await waitForCondition(() => container.textContent.includes('Edited CWV Guide'));
      assert.ok(container.textContent.includes('Edited CWV Guide'));

      // 4) Delete calendar item via List view confirmation -> preserves linked article art_existing_1
      await React.act(async () => {
        findButton(container, 'List').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await React.act(async () => {
        const delBtn = walkElements(container).find(
          (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === 'Delete Overdue Technical Schema Guide'
        );
        assert.ok(delBtn);
        delBtn.dispatchEvent(new MockEvent('click', { bubbles: true, cancelable: true }));
      });
      await React.act(async () => {
        findButton(container, 'Confirm').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await waitForCondition(() => !mem.docs.has('contentCalendarItems/cal_seed_overdue'));
      assert.equal(mem.docs.has('contentCalendarItems/cal_seed_overdue'), false);
      assert.equal(mem.docs.has('articles/art_existing_1'), true, 'Deleting calendar item must preserve linked article');

      // 5) Rapid double-click on "Write Article" opens Article Writer once with calendarItemId
      const writeBtn = findButton(container, 'Write Article');
      await React.act(async () => {
        writeBtn.dispatchEvent(new MockEvent('click', { bubbles: true, cancelable: true }));
        writeBtn.dispatchEvent(new MockEvent('click', { bubbles: true, cancelable: true }));
      });
      await waitForCondition(
        () =>
          openedPrefills.length >= 1 &&
          (container.textContent.includes('AI Article Writer') || container.textContent.includes('Article Brief'))
      );
      assert.equal(openedPrefills.length, 1, 'Double click guard prevents duplicate article launch');
      assert.ok(container.textContent.includes('AI Article Writer') || container.textContent.includes('Article Brief'));
    } finally {
      await React.act(async () => {
        root.unmount();
      });
      for (const h of activeTimers) realClearTimeout(h);
      activeTimers.clear();
    }
  });

  it('isolates Calendar permission-denied errors from SEO Dashboard and Article Writer while never faking writes', async () => {
    const req = createRequire(import.meta.url);
    const { ThemeProvider } = req('../src/context/ThemeContext.tsx');
    const { ToastProvider } = req('../src/context/ToastContext.tsx');
    const { AppShell } = req('../src/components/layout/AppShell.tsx');
    const { DashboardView } = req('../src/views/DashboardView.tsx');
    const { ContentCalendarView } = req('../src/views/ContentCalendarView.tsx');
    const { useWorkspaceData } = req('../src/hooks/useWorkspaceData.ts');
    const { useContentCalendarData } = req('../src/hooks/useContentCalendarData.ts');

    denyCalendarRead = true;
    forceApi403 = true;

    const sampleAudit: SeoAudit = {
      id: 'aud_iso_1',
      ownerId: 'uid_cal_ui',
      websiteId: 'web_cal_1',
      url: 'https://demoshop.example.com',
      score: 91,
      loadTimeMs: 420,
      httpStatus: 200,
      title: 'Demo Shop',
      metaDescription: 'Shop',
      h1Count: 1,
      h2Count: 4,
      h3Count: 2,
      wordCount: 900,
      totalImages: 3,
      missingAltCount: 0,
      internalLinks: 8,
      externalLinks: 1,
      brokenLinksCount: 0,
      hasViewport: true,
      hasCanonical: true,
      hasOpenGraph: true,
      mobileFriendly: true,
      issues: [],
      recommendations: [],
      summary: 'Healthy.',
      createdAt: '2026-12-10T01:00:00.000Z',
    };
    mem.docs.set('seoAudits/aud_iso_1', {
      data: sampleAudit as unknown as Record<string, unknown>,
      updateTime: '2026-12-10T01:00:00.000Z',
    });

    let latestWorkspaceError: string | null = null;
    let navigateExternal!: (s: NavSection) => void;

    function IsolationHarness() {
      const [section, setSection] = React.useState<NavSection>('dashboard');
      navigateExternal = setSection;
      const coreData = useWorkspaceData();
      latestWorkspaceError = coreData.error;
      const calData = useContentCalendarData({ enabled: section === 'content-calendar' });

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
        section === 'content-calendar' &&
          React.createElement(ContentCalendarView, {
            websites: coreData.websites,
            items: calData.items,
            selectedWebsiteId: 'all',
            loading: calData.loading,
            error: calData.error,
            permissionDenied: calData.permissionDenied,
            onRetryLoad: calData.retry,
            onItemSynced: calData.upsertLocalItem,
            onItemDeleted: calData.removeLocalItem,
            onWriteArticle: () => {},
          })
      );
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
            React.createElement(ToastProvider, null, React.createElement(IsolationHarness))
          )
        );
      });
      await waitForCondition(() => container.textContent.includes('91/100'));

      assert.equal(activeSubscriptions.get('contentCalendarItems') || 0, 0);
      assert.equal(latestWorkspaceError, null);
      assert.ok(container.textContent.includes('91/100'));

      // Enter Content Calendar -> shows isolated permission-denied error, Dashboard stays unaffected
      await React.act(async () => {
        navigateExternal('content-calendar');
      });
      await waitForCondition(() =>
        container.textContent.includes('SEO Content Calendar persistence is currently unavailable')
      );
      assert.equal(latestWorkspaceError, null);
      assert.ok(
        container.textContent.includes('SEO Content Calendar persistence is currently unavailable'),
        'Should display clear isolated calendar permission error'
      );

      // Attempting a 403 write must show failure toast/banner and NOT pretend item saved
      await React.act(async () => {
        findButton(container, 'Schedule Content').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await React.act(async () => {
        const titleInput = findInput(container, 'Technical SEO Audit Checklist');
        const kwInput = findInput(container, 'technical seo checklist');
        setControlledValue(titleInput, 'Blocked Schedule Attempt');
        setControlledValue(kwInput, 'blocked seo keyword');
      });
      await React.act(async () => {
        findButton(container, 'Save to Calendar').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await waitForCondition(
        () =>
          container.textContent.includes('Save failed') &&
          container.textContent.includes('Missing or insufficient permissions')
      );
      assert.ok(!container.textContent.includes('Scheduled on calendar'));
      assert.ok(container.textContent.includes('Save failed'));
      assert.ok(container.textContent.includes('Missing or insufficient permissions'));

      // Leave Calendar -> listener unsubscribes cleanly & Dashboard stays healthy
      await React.act(async () => {
        navigateExternal('dashboard');
      });
      await waitForCondition(
        () =>
          (activeSubscriptions.get('contentCalendarItems') || 0) === 0 &&
          container.textContent.includes('91/100')
      );
      assert.equal(activeSubscriptions.get('contentCalendarItems') || 0, 0);
      assert.ok((totalUnsubsByCollection.get('contentCalendarItems') || 0) >= 1);
      assert.equal(latestWorkspaceError, null);
      assert.ok(container.textContent.includes('91/100'));
    } finally {
      denyCalendarRead = false;
      forceApi403 = false;
      await React.act(async () => {
        root.unmount();
      });
      for (const h of activeTimers) realClearTimeout(h);
      activeTimers.clear();
    }
  });
});
