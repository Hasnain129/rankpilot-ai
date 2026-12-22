// Isolated frontend + integration smoke test suite for Phase 1.3: Content Management & Publishing Workflow
// Uses synthetic data, mocked Firebase auth/Firestore client modules strictly inside the test process,
// and an in-process React 19 DOM harness backed by the real Express routes.
// Run with: npx tsx --test tests/content-management-frontend-smoke.test.ts
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import type * as ReactNS from 'react';
import type { Root } from 'react-dom/client';
import { createApp } from '../server/app.ts';
import { getFirebaseConfig } from '../server/firebaseAuth.ts';
import { analyzeArticleSeo } from '../src/lib/articleWriter.ts';
import { addDaysIso, getTodayIsoDate } from '../src/lib/contentCalendar.ts';
import type {
  ContentCalendarItem,
  NavSection,
  SeoArticle,
  SeoAudit,
  Website,
  WpConnection,
  WpEntity,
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

  constructor(
    tagName: string,
    ownerDocument: MockDocument,
    namespaceURI = 'http://www.w3.org/1999/xhtml'
  ) {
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
    typeof label === 'string'
      ? b.textContent.includes(label) || (b.getAttribute('title') || '').includes(label)
      : label.test(b.textContent) || label.test(b.getAttribute('title') || '')
  );
  assert.ok(
    found,
    `Expected button matching ${String(label)}. Available: ${btns
      .map((b) => b.textContent.trim() || b.getAttribute('title') || b.getAttribute('aria-label') || '')
      .join(' | ')}`
  );
  return found;
}

function findByAriaLabel(root: MockNode, ariaLabel: string): MockElement {
  const found = walkElements(root).find((el) => el.getAttribute('aria-label') === ariaLabel);
  assert.ok(found, `Expected element with aria-label="${ariaLabel}"`);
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

function toggleCheckbox(el: MockElement, checked: boolean) {
  const tracker = (el as unknown as { _valueTracker?: { setValue: (v: string) => void } })
    ._valueTracker;
  el.checked = checked;
  tracker?.setValue(String(!checked));
  el.dispatchEvent(new MockEvent('click', { bubbles: true, cancelable: true }));
  el.dispatchEvent(new MockEvent('change', { bubbles: true, cancelable: true }));
}

const testCertRegistry: Record<string, string> = {};

function createTestAuth(projectId: string, uid: string) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const kid = `cm-ui-kid-${crypto.randomUUID().slice(0, 8)}`;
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
  const nextTs = () => `2026-12-10T09:00:${String(seq++).padStart(2, '0')}.000Z`;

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
    setUpdatedAtOrOptions?:
      | boolean
      | { setUpdatedAt?: boolean; requireUpdateTime?: boolean; expectedUpdateTime?: string }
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

function buildQualityBody(keyword: string, repeatParagraphs = 12): string {
  const paras = [
    `# Complete ${keyword} Playbook for Technical Teams`,
    `This practical guide explores ${keyword} workflows across indexing, canonical consolidation, structured internal linking, and page experience optimization.`,
    `## Why ${keyword} Matters in Modern Search`,
    `Consistent ${keyword} governance improves crawl efficiency and ensures search engines prioritize canonical product and editorial templates.`,
    `### Core Audit Checklist`,
    `Start with XML sitemaps, robots directives, internal anchor diversity, and clear canonical tags across [Core SEO Hub](https://demoshop.example.com/seo-hub).`,
  ];
  for (let i = 0; i < repeatParagraphs; i++) {
    paras.push(
      `Section ${i + 1}: Teams implementing ${keyword} should verify HTTP response status codes, avoid orphan taxonomy pages, eliminate redirect chains, compress images with descriptive alt attributes, and keep template headings clean and semantic for users and crawlers alike.`
    );
  }
  return paras.join('\n\n');
}

describe('Phase 1.3 Content Management & Publishing Workflow — Frontend Smoke Suite', () => {
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const origLoad = (Module as unknown as { _load: Function })._load;
  const savedGlobals: Record<string, unknown> = {};
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();

  async function waitForCondition(predicate: () => boolean, timeoutMs = 1200): Promise<void> {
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

  const activeSubscriptions = new Map<string, number>();
  const totalUnsubsByCollection = new Map<string, number>();
  let denyArticlesRead = false;
  let forceCmApi403 = false;

  const sampleWebsite: Website = {
    id: 'web_cm_ui',
    ownerId: 'uid_cm_ui',
    name: 'RankPilot Demo Shop',
    url: 'https://demoshop.example.com',
    domain: 'demoshop.example.com',
    industry: 'Ecommerce',
    trackingId: 'trk_cm_123456',
    seoScore: 89,
    pagesScanned: 24,
    status: 'active',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };

  const sampleWpConnection: WpConnection = {
    id: 'wpc_cm_ui',
    ownerId: 'uid_cm_ui',
    websiteId: 'web_cm_ui',
    siteUrl: 'https://demoshop.example.com',
    wpUsername: 'editorial-bot',
    hasWpAppPassword: true,
    hasWcKeys: false,
    status: 'connected',
    seoPlugin: 'yoast',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };

  const sampleWpCategories: WpEntity[] = [
    {
      id: 'wpe_cat_1',
      ownerId: 'uid_cm_ui',
      websiteId: 'web_cm_ui',
      remoteId: 12,
      entityType: 'category',
      title: 'Technical SEO',
      url: 'https://demoshop.example.com/category/technical-seo',
      slug: 'technical-seo',
      status: 'publish',
      seoTitle: 'Technical SEO',
      seoDescription: 'Technical SEO guides',
      focusKeyword: 'technical seo',
      seoPlugin: 'yoast',
      imagesCount: 0,
      missingAltCount: 0,
      lastImportedAt: '2026-12-01T00:00:00.000Z',
    },
    {
      id: 'wpe_cat_2',
      ownerId: 'uid_cm_ui',
      websiteId: 'web_cm_ui',
      remoteId: 14,
      entityType: 'category',
      title: 'Optimization Guides',
      url: 'https://demoshop.example.com/category/optimization-guides',
      slug: 'optimization-guides',
      status: 'publish',
      seoTitle: 'Optimization Guides',
      seoDescription: 'Optimization guides',
      focusKeyword: 'seo optimization',
      seoPlugin: 'yoast',
      imagesCount: 0,
      missingAltCount: 0,
      lastImportedAt: '2026-12-01T00:00:00.000Z',
    },
  ];

  const stubAuthContextValue = {
    user: {
      uid: 'uid_cm_ui',
      email: 'editor@example.com',
      emailVerified: true,
      getIdToken: async () => idToken,
    },
    profile: {
      uid: 'uid_cm_ui',
      email: 'editor@example.com',
      displayName: 'Managing Editor',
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
    idToken = createTestAuth(fbCfg.projectId, 'uid_cm_ui');

    mem.docs.set('websites/web_cm_ui', {
      data: sampleWebsite as unknown as Record<string, unknown>,
      updateTime: '2026-12-10T04:00:00.000Z',
    });

    const app = createApp({
      articleDeps: {
        fsGetDoc: mem.fsGetDoc as never,
        fsGetDocWithMeta: mem.fsGetDocWithMeta as never,
        fsCreateDoc: mem.fsCreateDoc as never,
        fsUpdateDoc: mem.fsUpdateDoc as never,
        fsDeleteDoc: mem.fsDeleteDoc as never,
        fsQueryByOwnerPaginated: mem.fsQueryByOwnerPaginated as never,
      },
      calendarDeps: {
        fsGetDoc: mem.fsGetDoc as never,
        fsGetDocWithMeta: mem.fsGetDocWithMeta as never,
        fsCreateDoc: mem.fsCreateDoc as never,
        fsUpdateDoc: mem.fsUpdateDoc as never,
        fsDeleteDoc: mem.fsDeleteDoc as never,
        fsQueryByOwnerPaginated: mem.fsQueryByOwnerPaginated as never,
      },
      contentManagementDeps: {
        fsGetDoc: mem.fsGetDoc as never,
        fsGetDocWithMeta: mem.fsGetDocWithMeta as never,
        fsCreateDoc: mem.fsCreateDoc as never,
        fsUpdateDoc: mem.fsUpdateDoc as never,
        fsDeleteDoc: mem.fsDeleteDoc as never,
        fsQueryByOwnerPaginated: mem.fsQueryByOwnerPaginated as never,
        wpLivePublishingEnabled: false,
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
      if (urlStr.startsWith('/api/content-management') && forceCmApi403) {
        return new Response(
          JSON.stringify({
            error: 'Missing or insufficient permissions.',
            code: 'PERMISSION_DENIED',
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
              if (name === 'articles' && denyArticlesRead) {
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
      const resolved =
        request.startsWith('.') && parent?.filename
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

  it('navigates Content Management, executes search/filter/bulk actions, Editorial Review, Scheduling, WordPress Prep, and Revision Restore', async () => {
    const req = createRequire(import.meta.url);
    const { ThemeProvider } = req('../src/context/ThemeContext.tsx');
    const { ToastProvider } = req('../src/context/ToastContext.tsx');
    const { AppShell } = req('../src/components/layout/AppShell.tsx');
    const { ContentManagementView } = req('../src/views/ContentManagementView.tsx');
    const { useContentManagementData } = req('../src/hooks/useContentManagementData.ts');

    const body1 = buildQualityBody('technical seo audit');
    const seoMetadata1 = {
      seoTitle: 'Technical SEO Audit Guide for Scalable Ecommerce',
      metaDescription:
        'Step-by-step technical seo audit checklist covering crawl efficiency, canonical tags, and internal link architecture.',
      slug: 'technical-seo-audit-guide',
      focusKeyword: 'technical seo audit',
      suggestedExcerpt: 'Complete technical seo audit playbook.',
      relatedKeywords: ['crawl budget', 'canonical tags'],
      faqs: [{ question: 'How often should you audit?', answer: 'Quarterly or after releases.' }],
    };
    const seoAnalysis1 = analyzeArticleSeo({
      title: 'Technical SEO Audit Guide',
      content: body1,
      configuration: {
        primaryKeyword: 'technical seo audit',
        secondaryKeywords: ['crawl budget'],
        targetWordCount: 1500,
      },
      seoMetadata: seoMetadata1,
      websiteUrl: sampleWebsite.url,
    });

    const art1: SeoArticle = {
      id: 'art_cm_ui_1',
      ownerId: 'uid_cm_ui',
      websiteId: 'web_cm_ui',
      title: 'Technical SEO Audit Guide',
      primaryKeyword: 'technical seo audit',
      secondaryKeywords: ['crawl budget'],
      configuration: {
        websiteId: 'web_cm_ui',
        primaryKeyword: 'technical seo audit',
        secondaryKeywords: ['crawl budget'],
        topic: 'Technical SEO Audit Guide',
        targetAudience: 'Ecommerce SEO Leads',
        country: 'US',
        language: 'en',
        searchIntent: 'informational',
        tone: 'professional',
        articleType: 'how_to_guide',
        targetWordCount: 1500,
      },
      brief: {
        primaryKeyword: 'technical seo audit',
        supportingKeywords: ['crawl budget'],
        semanticKeywords: ['canonical', 'robots.txt'],
        searchIntentAnalysis: 'Informational walkthrough',
        recommendedAngle: 'Actionable checklist',
        targetAudienceNeeds: ['Identify crawl inefficiencies', 'Fix canonical issues'],
        importantQuestions: ['How often should you audit?'],
        recommendedWordCount: 1500,
        suggestedStructureNotes: ['Introduction', 'Crawlability', 'FAQ'],
        relatedTopics: ['XML Sitemap'],
        internalLinkingOpportunities: [
          {
            targetUrl: 'https://demoshop.example.com/seo-hub',
            title: 'Core SEO Hub',
            anchorSuggestion: 'Core SEO Hub',
            reason: 'Internal hub reference',
          },
        ],
        aiNotice: 'Verify internal links',
      },
      outline: null,
      content: body1,
      seoMetadata: seoMetadata1,
      seoAnalysis: seoAnalysis1,
      wordCount: seoAnalysis1.wordCount,
      status: 'completed',
      editorialStatus: 'Draft',
      revision: 1,
      latestRevisionNumber: 1,
      generationProgress: { state: 'completed', completedSections: 3, totalSections: 3 },
      createdAt: '2026-12-10T02:00:00.000Z',
      updatedAt: '2026-12-10T02:00:00.000Z',
    };

    const art2: SeoArticle = {
      ...art1,
      id: 'art_cm_ui_2',
      title: 'Internal Linking Architecture Blueprint',
      primaryKeyword: 'internal linking',
      editorialStatus: 'In Progress',
      createdAt: '2026-12-09T02:00:00.000Z',
      updatedAt: '2026-12-09T02:00:00.000Z',
    };

    const calSeed: ContentCalendarItem = {
      id: 'cal_cm_ui_1',
      ownerId: 'uid_cm_ui',
      websiteId: 'web_cm_ui',
      title: 'Technical SEO Audit Guide',
      description: 'Linked editorial item',
      primaryKeyword: 'technical seo audit',
      secondaryKeywords: ['crawl budget'],
      contentType: 'how_to_guide',
      targetWordCount: 1500,
      language: 'en',
      country: 'US',
      searchIntent: 'informational',
      plannedDate: addDaysIso(getTodayIsoDate(), 4),
      deadlineDate: null,
      editorialNotes: '',
      clusterName: '',
      origin: 'manual',
      sourceNotice: '',
      status: 'Draft Ready',
      priority: 'High',
      linkedArticleId: 'art_cm_ui_1',
      linkedArticleTitle: art1.title,
      linkedArticleStatus: 'completed',
      linkedArticleSeoScore: seoAnalysis1.overallScore,
      linkedArticleWordCount: seoAnalysis1.wordCount,
      revision: 1,
      createdAt: '2026-12-10T01:00:00.000Z',
      updatedAt: '2026-12-10T01:00:00.000Z',
    };

    mem.docs.set('articles/art_cm_ui_1', {
      data: art1 as unknown as Record<string, unknown>,
      updateTime: '2026-12-10T02:00:00.000Z',
    });
    mem.docs.set('articles/art_cm_ui_2', {
      data: art2 as unknown as Record<string, unknown>,
      updateTime: '2026-12-10T02:01:00.000Z',
    });
    mem.docs.set('contentCalendarItems/cal_cm_ui_1', {
      data: calSeed as unknown as Record<string, unknown>,
      updateTime: '2026-12-10T01:00:00.000Z',
    });
    mem.docs.set('articleRevisions/rev_seed_v1', {
      data: {
        id: 'rev_seed_v1',
        ownerId: 'uid_cm_ui',
        articleId: 'art_cm_ui_1',
        websiteId: 'web_cm_ui',
        revisionNumber: 1,
        articleRevision: 1,
        changeType: 'initial',
        changeSummary: 'Initial baseline snapshot for restore testing',
        contentHash: 'seed_hash_v1',
        actorUid: 'uid_cm_ui',
        actorEmail: 'editor@example.com',
        editorialStatus: 'Draft',
        title: 'Technical SEO Audit Guide',
        primaryKeyword: 'technical seo audit',
        secondaryKeywords: ['crawl budget'],
        content: '# Technical SEO Audit Guide\n\nOriginal baseline snapshot paragraph before editorial updates.',
        seoMetadata: seoMetadata1,
        wordCount: 12,
        seoScore: seoAnalysis1.overallScore,
        restoredFromRevisionId: null,
        createdAt: '2026-12-10T02:00:00.000Z',
      },
      updateTime: '2026-12-10T02:00:00.000Z',
    });

    const openedInWriter: string[] = [];

    function Harness() {
      const [section, setSection] = React.useState<NavSection>('content-management');
      const cmData = useContentManagementData({ enabled: section === 'content-management' });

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
        section === 'content-management' &&
          React.createElement(ContentManagementView, {
            websites: [sampleWebsite],
            articles: cmData.articles,
            calendarItems: cmData.calendarItems,
            wpConnections: [sampleWpConnection],
            wpEntities: sampleWpCategories,
            selectedWebsiteId: 'all',
            loading: cmData.loading,
            error: cmData.error,
            permissionDenied: cmData.permissionDenied,
            onRetryLoad: cmData.retry,
            onArticleSynced: (article: SeoArticle, syncedCalendarItems?: ContentCalendarItem[]) => {
              cmData.upsertLocalArticle(article);
              if (syncedCalendarItems?.length) {
                cmData.upsertLocalCalendarItems(syncedCalendarItems);
              }
            },
            onArticleDeleted: (articleId: string, syncedCalendarItems?: ContentCalendarItem[]) => {
              cmData.removeLocalArticle(articleId);
              if (syncedCalendarItems?.length) {
                cmData.upsertLocalCalendarItems(syncedCalendarItems);
              }
            },
            onOpenInWriter: (article: SeoArticle) => {
              openedInWriter.push(article.id);
            },
            onNavigateToCalendar: () => setSection('content-calendar'),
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
      await waitForCondition(
        () =>
          container.textContent.includes('Technical SEO Audit Guide') &&
          container.textContent.includes('Internal Linking Architecture Blueprint')
      );

      // 1) Sidebar navigation item & initial inventory counts
      findButton(container, 'Content Management');
      findButton(container, 'AI Article Writer');
      findButton(container, 'SEO Content Calendar');
      assert.ok(container.textContent.includes('Content Management & Publishing Workflow'));

      // 2) Search filter + Card/Table toggle + Bulk Archive & Restore from Archive
      const searchEl = findByAriaLabel(container, 'Search managed content');
      await React.act(async () => {
        setControlledValue(searchEl, 'Internal Linking');
      });
      await waitForCondition(() => !container.textContent.includes('Technical SEO Audit Guide'));
      assert.ok(container.textContent.includes('Internal Linking Architecture Blueprint'));

      await React.act(async () => {
        setControlledValue(searchEl, '');
      });
      await waitForCondition(() => container.textContent.includes('Technical SEO Audit Guide'));

      // Switch to Cards view and back to Table view
      await React.act(async () => {
        findByAriaLabel(container, 'Card view').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await React.act(async () => {
        findByAriaLabel(container, 'Table view').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });

      // Bulk archive art_cm_ui_2 -> then Restore from Archive
      const chkArt2 = findByAriaLabel(container, 'Select Internal Linking Architecture Blueprint');
      await React.act(async () => {
        toggleCheckbox(chkArt2, true);
      });
      await waitForCondition(() => container.textContent.includes('1 article(s) selected'));

      await React.act(async () => {
        findButton(container, 'Archive').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await waitForCondition(
        () =>
          mem.docs.get('articles/art_cm_ui_2')?.data.editorialStatus === 'Archived' &&
          !container.textContent.includes('1 article(s) selected') &&
          container.textContent.includes('Archived')
      );
      assert.equal(mem.docs.get('articles/art_cm_ui_2')?.data.editorialStatus, 'Archived');

      await React.act(async () => {
        toggleCheckbox(
          findByAriaLabel(container, 'Select Internal Linking Architecture Blueprint'),
          true
        );
      });
      await waitForCondition(() => container.textContent.includes('Restore from Archive'));
      await React.act(async () => {
        findButton(container, 'Restore from Archive').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await waitForCondition(
        () =>
          mem.docs.get('articles/art_cm_ui_2')?.data.editorialStatus === 'In Progress' &&
          !container.textContent.includes('1 article(s) selected')
      );
      assert.equal(mem.docs.get('articles/art_cm_ui_2')?.data.editorialStatus, 'In Progress');

      // 3) Editorial Review Drawer: checklist + Submit for Review + Approve for Publish + Calendar Sync
      const art1Row = walkElements(container).find(
        (el) => el.tagName === 'TR' && el.textContent.includes('Technical SEO Audit Guide')
      );
      assert.ok(art1Row, 'Expected table row for art_cm_ui_1');
      await React.act(async () => {
        findButton(art1Row, 'Review').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await waitForCondition(
        () =>
          container.textContent.includes('Content Quality & SEO Readiness Checklist') &&
          container.textContent.includes('checks passed')
      );
      assert.ok(container.textContent.includes('checks passed'));

      await React.act(async () => {
        findButton(container, 'Submit for Review').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await waitForCondition(
        () =>
          mem.docs.get('articles/art_cm_ui_1')?.data.editorialStatus === 'Ready for Review' &&
          container.textContent.includes('Approve for Publish')
      );
      assert.equal(mem.docs.get('contentCalendarItems/cal_cm_ui_1')?.data.status, 'In Review');

      await React.act(async () => {
        findButton(container, 'Approve for Publish').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await waitForCondition(
        () =>
          mem.docs.get('articles/art_cm_ui_1')?.data.editorialStatus === 'Approved' &&
          container.textContent.includes('Approved')
      );
      assert.equal(mem.docs.get('contentCalendarItems/cal_cm_ui_1')?.data.status, 'Approved');

      await React.act(async () => {
        findByAriaLabel(container, 'Close editorial review drawer').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });

      // 4) Publishing Planner Tab: schedule approved article with explicit date, time, and IANA timezone
      await React.act(async () => {
        findButton(container, /Publishing Planner/).dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await waitForCondition(() => container.textContent.includes('Approved & Ready to Schedule'));
      await React.act(async () => {
        findButton(container, 'Schedule Slot').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });

      const targetPlanDate = addDaysIso(getTodayIsoDate(), 6);
      await React.act(async () => {
        setControlledValue(findByAriaLabel(container, 'Planned publishing date'), targetPlanDate);
        setControlledValue(findByAriaLabel(container, 'Planned publishing time'), '14:30');
        setControlledValue(findByAriaLabel(container, 'Publishing timezone'), 'America/New_York');
      });
      await React.act(async () => {
        findButton(container, 'Save Editorial Schedule').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await waitForCondition(
        () => mem.docs.get('articles/art_cm_ui_1')?.data.editorialStatus === 'Scheduled'
      );
      const savedPlan = mem.docs.get('articles/art_cm_ui_1')?.data.publishingPlan as
        | Record<string, unknown>
        | undefined;
      assert.equal(savedPlan?.plannedDate, targetPlanDate);
      assert.equal(savedPlan?.plannedTime, '14:30');
      assert.equal(savedPlan?.timezone, 'America/New_York');
      assert.equal(mem.docs.get('contentCalendarItems/cal_cm_ui_1')?.data.status, 'Scheduled');

      // 5) WordPress Publishing Prep Modal: safeguards + catalog categories (never invented) + save prep
      await React.act(async () => {
        findButton(container, 'WP Prep').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await waitForCondition(() =>
        container.textContent.includes('WordPress Publishing Preparation')
      );
      assert.ok(container.textContent.includes('draft_package_only'));
      assert.ok(container.textContent.includes('wpLivePublishingEnabled: false'));
      assert.ok(container.textContent.includes('Technical SEO'));
      assert.ok(container.textContent.includes('Optimization Guides'));

      const wpDialog = walkElements(container).find(
        (el) => el.getAttribute?.('aria-labelledby') === 'wp-prep-modal-title'
      );
      assert.ok(wpDialog, 'Expected WordPress Prep dialog');
      await React.act(async () => {
        findButton(wpDialog, 'Technical SEO').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await React.act(async () => {
        findButton(container, 'Save WordPress Draft Settings').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await waitForCondition(() => {
        const plan = mem.docs.get('articles/art_cm_ui_1')?.data.publishingPlan as
          | { wpCategories?: string[] }
          | undefined;
        return Boolean(plan?.wpCategories?.includes('Technical SEO'));
      });
      await React.act(async () => {
        findByAriaLabel(container, 'Close WordPress preparation modal').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });

      // 6) Revision History Modal: manual checkpoint, line diff, and non-destructive restore to v1
      await React.act(async () => {
        findButton(container, 'Content Inventory').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await waitForCondition(() => container.textContent.includes('Technical SEO Audit Guide'));
      const rowAfterPrep = walkElements(container).find(
        (el) => el.tagName === 'TR' && el.textContent.includes('Technical SEO Audit Guide')
      );
      assert.ok(rowAfterPrep);
      await React.act(async () => {
        findButton(rowAfterPrep, 'Revision History').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await waitForCondition(() => container.textContent.includes('Initial baseline snapshot'));

      await React.act(async () => {
        findButton(container, 'Save Manual Checkpoint').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await waitForCondition(() => container.textContent.includes('Manual editorial checkpoint'));

      // Select v1 baseline snapshot and run non-destructive restore
      await React.act(async () => {
        findButton(container, /v1 .* Initial Draft/).dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await waitForCondition(() => container.textContent.includes('Restore v1'));
      await React.act(async () => {
        findButton(container, 'Restore v1').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await waitForCondition(() => container.textContent.includes('Confirm Restore v1'));
      await React.act(async () => {
        findButton(container, 'Confirm Restore v1').dispatchEvent(
          new MockEvent('click', { bubbles: true, cancelable: true })
        );
      });
      await waitForCondition(
        () =>
          String(mem.docs.get('articles/art_cm_ui_1')?.data.content || '').includes(
            'Original baseline snapshot paragraph'
          )
      );
      const revDocsCount = Array.from(mem.docs.keys()).filter((k) =>
        k.startsWith('articleRevisions/')
      ).length;
      assert.ok(revDocsCount >= 3, 'Expected full revision history preserved plus backup and restore snapshots');
    } finally {
      await React.act(async () => {
        root.unmount();
      });
      for (const h of activeTimers) realClearTimeout(h);
      activeTimers.clear();
    }
  });

  it('isolates Content Management permission-denied errors from SEO Dashboard while never faking writes', async () => {
    const req = createRequire(import.meta.url);
    const { ThemeProvider } = req('../src/context/ThemeContext.tsx');
    const { ToastProvider } = req('../src/context/ToastContext.tsx');
    const { AppShell } = req('../src/components/layout/AppShell.tsx');
    const { DashboardView } = req('../src/views/DashboardView.tsx');
    const { ContentManagementView } = req('../src/views/ContentManagementView.tsx');
    const { useWorkspaceData } = req('../src/hooks/useWorkspaceData.ts');
    const { useContentManagementData } = req('../src/hooks/useContentManagementData.ts');

    denyArticlesRead = true;
    forceCmApi403 = true;

    const sampleAudit: SeoAudit = {
      id: 'aud_cm_iso_1',
      ownerId: 'uid_cm_ui',
      websiteId: 'web_cm_ui',
      url: 'https://demoshop.example.com',
      score: 91,
      loadTimeMs: 390,
      httpStatus: 200,
      title: 'RankPilot Demo Shop',
      metaDescription: 'Shop',
      h1Count: 1,
      h2Count: 4,
      h3Count: 2,
      wordCount: 920,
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
    mem.docs.set('seoAudits/aud_cm_iso_1', {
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
      const cmData = useContentManagementData({ enabled: section === 'content-management' });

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
        section === 'content-management' &&
          React.createElement(ContentManagementView, {
            websites: coreData.websites,
            articles: cmData.articles,
            calendarItems: cmData.calendarItems,
            wpConnections: coreData.wpConnections,
            wpEntities: coreData.wpEntities,
            selectedWebsiteId: 'all',
            loading: cmData.loading,
            error: cmData.error,
            permissionDenied: cmData.permissionDenied,
            onRetryLoad: cmData.retry,
            onArticleSynced: cmData.upsertLocalArticle,
            onArticleDeleted: cmData.removeLocalArticle,
            onOpenInWriter: () => {},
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

      assert.equal(activeSubscriptions.get('articles') || 0, 0);
      assert.equal(latestWorkspaceError, null);
      assert.ok(container.textContent.includes('91/100'));

      // Enter Content Management -> shows isolated module error, Dashboard state untouched
      await React.act(async () => {
        navigateExternal('content-management');
      });
      await waitForCondition(() =>
        container.textContent.includes('Content Management Persistence Unavailable')
      );
      assert.equal(latestWorkspaceError, null);
      assert.ok(
        container.textContent.includes('Content Management inventory is currently unavailable'),
        'Should display clear isolated permission error in Content Management'
      );

      // Leave Content Management -> listener unsubscribes cleanly & Dashboard stays healthy
      await React.act(async () => {
        navigateExternal('dashboard');
      });
      await waitForCondition(
        () =>
          (activeSubscriptions.get('articles') || 0) === 0 &&
          container.textContent.includes('91/100')
      );
      assert.equal(activeSubscriptions.get('articles') || 0, 0);
      assert.ok((totalUnsubsByCollection.get('articles') || 0) >= 1);
      assert.equal(latestWorkspaceError, null);
      assert.ok(container.textContent.includes('91/100'));
    } finally {
      denyArticlesRead = false;
      forceCmApi403 = false;
      await React.act(async () => {
        root.unmount();
      });
      for (const h of activeTimers) realClearTimeout(h);
      activeTimers.clear();
    }
  });
});
