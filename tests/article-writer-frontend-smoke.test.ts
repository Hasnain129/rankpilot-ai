// Isolated frontend + full-workflow UI smoke test suite for Phase 1.1: AI Article Writer
// Uses synthetic data, mocked Firebase auth/modules strictly inside the test process,
// and an in-process React 19 DOM harness backed by the real Express routes.
// Run with: npx tsx --test tests/article-writer-frontend-smoke.test.ts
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
import type {
  KeywordProject,
  NavSection,
  SeoArticle,
  SiteCrawl,
  TrackedKeyword,
  Website,
  WpEntity,
} from '../src/types/index.ts';

// ---------------------------------------------------------------------------
// 1. Minimal Standards-Aligned DOM Shim for React 19 Interactive Mounting
// ---------------------------------------------------------------------------
class MockEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented = false;
  target: MockNode | null = null;
  currentTarget: MockNode | null = null;
  _stopPropagation = false;

  constructor(type: string, init: { bubbles?: boolean; cancelable?: boolean } = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles ?? true);
    this.cancelable = Boolean(init.cancelable ?? true);
  }
  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }
  stopPropagation() {
    this._stopPropagation = true;
  }
}

class MockNode {
  nodeType: number;
  nodeName: string;
  parentNode: MockNode | null = null;
  childNodes: MockNode[] = [];
  ownerDocument: MockDocument;

  constructor(nodeType: number, nodeName: string, ownerDocument: MockDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): MockNode | null {
    return this.childNodes[0] || null;
  }
  get lastChild(): MockNode | null {
    return this.childNodes[this.childNodes.length - 1] || null;
  }
  get nextSibling(): MockNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx < this.parentNode.childNodes.length - 1
      ? this.parentNode.childNodes[idx + 1]
      : null;
  }
  get previousSibling(): MockNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
  }

  appendChild<T extends MockNode>(child: T): T {
    if (child.nodeType === 11) {
      for (const grand of [...child.childNodes]) {
        this.appendChild(grand);
      }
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
      for (const grand of [...newNode.childNodes]) {
        this.insertBefore(grand, refNode);
      }
      return newNode;
    }
    if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
    const idx = this.childNodes.indexOf(refNode);
    newNode.parentNode = this;
    if (idx === -1) this.childNodes.push(newNode);
    else this.childNodes.splice(idx, 0, newNode);
    return newNode;
  }

  removeChild<T extends MockNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  contains(other: MockNode | null): boolean {
    let cur: MockNode | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(val: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (val) {
      this.appendChild(this.ownerDocument.createTextNode(String(val)));
    }
  }
}

class MockTextNode extends MockNode {
  private _data: string;
  constructor(text: string, doc: MockDocument) {
    super(3, '#text', doc);
    this._data = String(text ?? '');
  }
  get nodeValue(): string {
    return this._data;
  }
  set nodeValue(val: string) {
    this._data = String(val ?? '');
  }
  get data(): string {
    return this._data;
  }
  set data(val: string) {
    this._data = String(val ?? '');
  }
  override get textContent(): string {
    return this._data;
  }
  override set textContent(val: string) {
    this._data = String(val ?? '');
  }
}

class MockCommentNode extends MockNode {
  data: string;
  constructor(text: string, doc: MockDocument) {
    super(8, '#comment', doc);
    this.data = String(text ?? '');
  }
  override get textContent(): string {
    return '';
  }
}

class MockElement extends MockNode {
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  listeners = new Map<string, Array<{ fn: (e: MockEvent) => void; capture: boolean }>>();
  selectionStart = 0;
  selectionEnd = 0;
  private _innerHTML = '';
  private _value = '';
  checked = false;
  selected = false;
  defaultSelected = false;
  multiple = false;
  disabled = false;
  readOnly = false;
  tabIndex = 0;

  constructor(tagName: string, doc: MockDocument, ns = 'http://www.w3.org/1999/xhtml') {
    const upper = ns === 'http://www.w3.org/1999/xhtml' ? tagName.toUpperCase() : tagName;
    super(1, upper, doc);
    this.tagName = upper;
    this.namespaceURI = ns;
  }

  get options(): MockElement[] {
    return walkElements(this).filter((c) => c.tagName === 'OPTION');
  }
  get selectedOptions(): MockElement[] {
    return this.options.filter((o) => o.selected);
  }
  get selectedIndex(): number {
    return this.options.findIndex((o) => o.selected);
  }
  set selectedIndex(idx: number) {
    this.options.forEach((o, i) => {
      o.selected = i === idx;
    });
  }

  get id(): string {
    return this.attrs.get('id') || '';
  }
  set id(v: string) {
    this.setAttribute('id', v);
  }
  get className(): string {
    return this.attrs.get('class') || '';
  }
  set className(v: string) {
    this.setAttribute('class', v);
  }
  get htmlFor(): string {
    return this.attrs.get('for') || '';
  }
  set htmlFor(v: string) {
    this.setAttribute('for', v);
  }
  get type(): string {
    if (this.tagName === 'SELECT') return this.multiple ? 'select-multiple' : 'select-one';
    return this.attrs.get('type') || (this.tagName === 'BUTTON' ? 'submit' : 'text');
  }
  set type(v: string) {
    this.setAttribute('type', v);
  }
  get placeholder(): string {
    return this.attrs.get('placeholder') || '';
  }
  set placeholder(v: string) {
    this.setAttribute('placeholder', v);
  }
  get title(): string {
    return this.attrs.get('title') || '';
  }
  set title(v: string) {
    this.setAttribute('title', v);
  }
  get value(): string {
    return this._value;
  }
  set value(v: string) {
    this._value = String(v ?? '');
    if (this.tagName === 'SELECT') {
      const next = this._value;
      this.options.forEach((o) => {
        o.selected = o.value === next;
      });
    }
    if (this.tagName === 'TEXTAREA') {
      this.selectionStart = this._value.length;
      this.selectionEnd = this._value.length;
    }
  }
  get defaultValue(): string {
    return this._value;
  }
  set defaultValue(v: string) {
    this._value = String(v ?? '');
  }
  get innerHTML(): string {
    return this._innerHTML;
  }
  set innerHTML(val: string) {
    this._innerHTML = String(val ?? '');
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
  }
  get children(): MockElement[] {
    return this.childNodes.filter((c): c is MockElement => c.nodeType === 1);
  }
  get classList() {
    const getSet = () =>
      new Set(
        (this.attrs.get('class') || '')
          .split(/\s+/)
          .map((s) => s.trim())
          .filter(Boolean)
      );
    return {
      add: (...tokens: string[]) => {
        const s = getSet();
        tokens.forEach((t) => s.add(t));
        this.attrs.set('class', [...s].join(' '));
      },
      remove: (...tokens: string[]) => {
        const s = getSet();
        tokens.forEach((t) => s.delete(t));
        this.attrs.set('class', [...s].join(' '));
      },
      toggle: (token: string, force?: boolean) => {
        const s = getSet();
        const shouldAdd = force ?? !s.has(token);
        if (shouldAdd) s.add(token);
        else s.delete(token);
        this.attrs.set('class', [...s].join(' '));
        return shouldAdd;
      },
      contains: (token: string) => getSet().has(token),
    };
  }

  setAttribute(name: string, val: string) {
    const str = String(val ?? '');
    this.attrs.set(name, str);
    if (name === 'disabled') this.disabled = true;
    if (name === 'value') this._value = str;
  }
  setAttributeNS(_ns: string | null, name: string, val: string) {
    this.setAttribute(name, val);
  }
  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? this.attrs.get(name)! : null;
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  removeAttribute(name: string) {
    this.attrs.delete(name);
    if (name === 'disabled') this.disabled = false;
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
      arr.filter((item) => item.fn !== fn || item.capture !== capture)
    );
  }
  dispatchEvent(ev: MockEvent): boolean {
    ev.target = this;
    const bubblePath: MockNode[] = [];
    let cur: MockNode | null = this;
    while (cur) {
      bubblePath.push(cur);
      cur = cur.parentNode;
    }
    const capturePath = [...bubblePath].reverse();
    // Capture phase
    for (const node of capturePath) {
      if (ev._stopPropagation) break;
      ev.currentTarget = node;
      const map = (node as MockElement).listeners;
      const handlers = (map?.get(ev.type) || []).filter((h) => h.capture);
      for (const h of [...handlers]) {
        h.fn.call(node, ev);
      }
    }
    // Bubble phase
    for (let i = 0; i < bubblePath.length; i++) {
      if (ev._stopPropagation) break;
      const node = bubblePath[i];
      ev.currentTarget = node;
      const map = (node as MockElement).listeners;
      const handlers = (map?.get(ev.type) || []).filter((h) => !h.capture);
      for (const h of [...handlers]) {
        h.fn.call(node, ev);
      }
      if (!ev.bubbles && i === 0) break;
    }
    return !ev.defaultPrevented;
  }

  click() {
    if (this.disabled) return;
    this.dispatchEvent(new MockEvent('click', { bubbles: true, cancelable: true }));
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  blur() {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }
  setSelectionRange(start: number, end: number) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, bottom: 0, right: 0, width: 100, height: 24 };
  }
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
  listeners = new Map<string, Array<{ fn: (e: MockEvent) => void; capture: boolean }>>();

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
  addEventListener(
    type: string,
    fn: (e: MockEvent) => void,
    opts?: boolean | { capture?: boolean }
  ) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const arr = this.listeners.get(type) || [];
    arr.push({ fn, capture });
    this.listeners.set(type, arr);
  }
  removeEventListener(
    type: string,
    fn: (e: MockEvent) => void,
    opts?: boolean | { capture?: boolean }
  ) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const arr = this.listeners.get(type) || [];
    this.listeners.set(
      type,
      arr.filter((entry) => entry.fn !== fn || entry.capture !== capture)
    );
  }
}

let React!: typeof ReactNS;
let createRootFn!: (el: HTMLElement) => Root;

function walkElements(root: MockNode, out: MockElement[] = []): MockElement[] {
  for (const child of root.childNodes) {
    if (child instanceof MockElement) {
      out.push(child);
      walkElements(child, out);
    }
  }
  return out;
}

function findButton(root: MockNode, matcher: string | RegExp): MockElement | undefined {
  const buttons = walkElements(root).filter((el) => el.tagName === 'BUTTON');
  return buttons.find((b) => {
    const text = b.textContent.trim();
    const aria = (b.getAttribute('aria-label') || '').trim();
    const title = (b.getAttribute('title') || '').trim();
    if (typeof matcher === 'string') {
      return `${text} ${aria} ${title}`.includes(matcher);
    }
    return matcher.test(text) || matcher.test(aria) || matcher.test(title);
  });
}

function findInputByPlaceholder(root: MockNode, needle: string): MockElement | undefined {
  return walkElements(root).find(
    (el) =>
      (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') &&
      el.placeholder.toLowerCase().includes(needle.toLowerCase())
  );
}

function findSelectByAriaOrOption(root: MockNode, matcher: string | RegExp): MockElement | undefined {
  return walkElements(root).find((el) => {
    if (el.tagName !== 'SELECT') return false;
    const aria = el.getAttribute('aria-label') || '';
    const txt = `${aria} ${el.textContent}`;
    return typeof matcher === 'string' ? txt.includes(matcher) : matcher.test(txt);
  });
}

async function setReactControlValue(el: MockElement, nextVal: string) {
  await React.act(async () => {
    const prevVal = el.value;
    const protoSetter = Object.getOwnPropertyDescriptor(MockElement.prototype, 'value')?.set;
    if (protoSetter) {
      protoSetter.call(el, nextVal);
    } else {
      el.value = nextVal;
    }
    const tracker = (el as unknown as { _valueTracker?: { setValue: (v: string) => void } })
      ._valueTracker;
    tracker?.setValue(prevVal);
    const eventName = el.tagName === 'SELECT' ? 'change' : 'input';
    el.dispatchEvent(new MockEvent(eventName, { bubbles: true }));
    if (eventName !== 'change') {
      el.dispatchEvent(new MockEvent('change', { bubbles: true }));
    }
  });
}

async function clickElement(el: MockElement | undefined, labelForErr: string) {
  assert.ok(el, `Expected element to exist: ${labelForErr}`);
  assert.equal(el.disabled, false, `Expected element "${labelForErr}" to be enabled`);
  await React.act(async () => {
    el.click();
  });
}

async function waitForCondition(
  predicate: () => boolean,
  failureMessage: string,
  timeoutMs = 3000
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      assert.fail(`Timed out waiting for condition: ${failureMessage}`);
    }
    await React.act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
}

// ---------------------------------------------------------------------------
// 2. Test Environment Globals, Module Mocks & Loopback API Server
// ---------------------------------------------------------------------------
const testCertRegistry: Record<string, string> = {};
function createTestAuthToken(projectId: string, uid: string): string {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = `ui-kid-${crypto.randomUUID().slice(0, 8)}`;
  testCertRegistry[kid] = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const now = Math.floor(Date.now() / 1000);
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64url');
  const h = b64({ alg: 'RS256', kid });
  const p = b64({
    aud: projectId,
    iss: `https://securetoken.google.com/${projectId}`,
    sub: uid,
    iat: now - 10,
    auth_time: now - 10,
    exp: now + 3600,
    email: `${uid}@rankpilot.test`,
    email_verified: true,
  });
  const s = crypto.createSign('RSA-SHA256');
  s.update(`${h}.${p}`);
  s.end();
  return `${h}.${p}.${s.sign(privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()).toString('base64url')}`;
}

function makeMemoryFirestore() {
  const docs = new Map<string, { data: Record<string, unknown>; updateTime: string }>();
  let seq = 1;
  const nextTs = () => `2026-12-10T05:00:${String(seq++).padStart(2, '0')}.000Z`;

  return {
    docs,
    fsGetDocWithMeta: async <T,>(_t: string, col: string, id: string) => {
      const rec = docs.get(`${col}/${id}`);
      return rec
        ? { data: structuredClone(rec.data) as T & { id: string }, updateTime: rec.updateTime }
        : null;
    },
    fsGetDoc: async <T,>(_t: string, col: string, id: string) => {
      const rec = docs.get(`${col}/${id}`);
      return rec ? (structuredClone(rec.data) as T & { id: string }) : null;
    },
    fsCreateDoc: async (_t: string, col: string, id: string, data: Record<string, unknown>) => {
      const key = `${col}/${id}`;
      if (docs.has(key)) throw Object.assign(new Error('ALREADY_EXISTS'), { status: 409, statusCode: 409 });
      const ts = nextTs();
      docs.set(key, {
        data: { ...structuredClone(data), id, createdAt: ts, updatedAt: ts },
        updateTime: ts,
      });
    },
    fsUpdateDoc: async (
      _t: string,
      col: string,
      id: string,
      fields: Record<string, unknown>,
      opts?: { setUpdatedAt?: boolean; expectedUpdateTime?: string }
    ) => {
      const key = `${col}/${id}`;
      const existing = docs.get(key);
      if (!existing) throw Object.assign(new Error('NOT_FOUND'), { status: 404, statusCode: 404 });
      if (opts?.expectedUpdateTime && existing.updateTime !== opts.expectedUpdateTime) {
        throw Object.assign(new Error('FAILED_PRECONDITION'), { status: 400, statusCode: 400 });
      }
      const ts = nextTs();
      docs.set(key, {
        data: {
          ...existing.data,
          ...structuredClone(fields),
          ...(opts?.setUpdatedAt ? { updatedAt: ts } : {}),
        },
        updateTime: ts,
      });
    },
    fsDeleteDoc: async (_t: string, col: string, id: string) => {
      docs.delete(`${col}/${id}`);
    },
    fsQueryByOwnerPaginated: async <T,>(_t: string, col: string, ownerUid: string) => {
      const out: Array<T & { id: string }> = [];
      for (const [k, v] of docs.entries()) {
        if (k.startsWith(`${col}/`) && v.data.ownerId === ownerUid) {
          out.push(structuredClone(v.data) as T & { id: string });
        }
      }
      return out;
    },
  };
}

describe('Phase 1.1 AI Article Writer — Isolated Frontend & End-to-End UI Workflow Smoke Tests', () => {
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const origLoad = (Module as unknown as { _load: Function })._load;
  const savedGlobals: Record<string, unknown> = {};
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();

  let doc!: MockDocument;
  let server!: http.Server;
  let baseUrl = '';
  let uid = 'user_art_ui_1';
  let idToken = '';
  let mem!: ReturnType<typeof makeMemoryFirestore>;
  let slowSectionDelayMs = 0;

  const mockUser = {
    uid,
    email: `${uid}@rankpilot.test`,
    emailVerified: true,
    displayName: 'QA Tester',
    getIdToken: async () => idToken,
  };

  before(async () => {
    const fbCfg = getFirebaseConfig();
    idToken = createTestAuthToken(fbCfg.projectId, uid);
    mem = makeMemoryFirestore();

    // Seed synthetic workspace websites, WP catalog, and crawl pages
    mem.docs.set('websites/web_ui_1', {
      data: {
        id: 'web_ui_1',
        ownerId: uid,
        name: 'Acme Commerce',
        url: 'https://acme-ui.io',
        domain: 'acme-ui.io',
        industry: 'Ecommerce',
        seoScore: 78,
        pagesScanned: 12,
        status: 'active',
      },
      updateTime: '2026-12-10T04:00:00.000Z',
    });
    mem.docs.set('websites/web_ui_2', {
      data: {
        id: 'web_ui_2',
        ownerId: uid,
        name: 'Bravo Guides',
        url: 'https://bravo-guides.io',
        domain: 'bravo-guides.io',
        industry: 'Media',
        seoScore: 84,
        pagesScanned: 6,
        status: 'active',
      },
      updateTime: '2026-12-10T04:00:00.000Z',
    });
    mem.docs.set('wpEntities/wp_1', {
      data: {
        id: 'wp_1',
        ownerId: uid,
        websiteId: 'web_ui_1',
        remoteId: 101,
        entityType: 'post',
        title: 'Technical SEO Pillar Guide',
        url: 'https://acme-ui.io/technical-seo-pillar',
        seoPlugin: 'yoast',
        imagesCount: 2,
        missingAltCount: 0,
        focusKeyword: 'technical seo',
      },
      updateTime: '2026-12-10T04:00:00.000Z',
    });

    const mockGemini: GoogleGenAI = {
      models: {
        generateContent: async ({ contents, config }: { contents: unknown; config?: Record<string, unknown> }) => {
          const prompt = String(contents || '');
          const sig = config?.abortSignal as AbortSignal | undefined;
          if (prompt.includes('Write ONE complete section') && slowSectionDelayMs > 0) {
            await new Promise<void>((resolve, reject) => {
              const t = setTimeout(resolve, slowSectionDelayMs);
              sig?.addEventListener(
                'abort',
                () => {
                  clearTimeout(t);
                  reject(new DOMException('Cancelled', 'AbortError'));
                },
                { once: true }
              );
            });
          }
          if (prompt.includes('SEO Content Brief')) {
            return {
              text: JSON.stringify({
                supportingKeywords: ['guía de rastreo', 'indexación ecommerce'],
                semanticKeywords: ['arquitectura web', 'datos estructurados'],
                searchIntentAnalysis: 'Guía práctica paso a paso en español.',
                recommendedAngle: 'Lista de verificación accionable para tiendas.',
                targetAudienceNeeds: ['Auditar rastreo e indexación'],
                importantQuestions: ['¿Cómo priorizar errores de rastreo?'],
                recommendedWordCount: 1500,
                suggestedStructureNotes: ['Usar ejemplos concretos'],
                relatedTopics: ['Core Web Vitals'],
                internalLinkingOpportunities: [
                  {
                    targetUrl: 'https://acme-ui.io/technical-seo-pillar',
                    title: 'Technical SEO Pillar Guide',
                    anchorSuggestion: 'guía pilar de SEO técnico',
                    reason: 'Enlace interno verificado',
                  },
                  {
                    targetUrl: 'https://acme-ui.io/invented-hallucination',
                    title: 'Fabricated Page',
                    anchorSuggestion: 'inventado',
                    reason: 'Must be filtered by server catalog guard',
                  },
                ],
              }),
            };
          }
          if (prompt.includes('Article Outline')) {
            return {
              text: JSON.stringify({
                h1Title: 'Guía Completa de SEO Técnico Ecommerce',
                introductionPlan: 'Explicar por qué la salud técnica impulsa el tráfico orgánico.',
                sections: [
                  {
                    heading: 'Rastreo e Indexación Limpia',
                    subheadings: ['Mapa del sitio XML'],
                    keyPoints: 'Configurar robots.txt y sitemaps canónicos.',
                    estimatedWords: 450,
                  },
                  {
                    heading: 'Velocidad y Core Web Vitals',
                    subheadings: ['Optimización de LCP'],
                    keyPoints: 'Reducir JavaScript bloqueante en fichas de producto.',
                    estimatedWords: 450,
                  },
                ],
                conclusionPlan: 'Checklist trimestral de mantenimiento técnico.',
                faqs: [{ question: '¿Cada cuánto auditar el sitio?', answerFocus: 'Cada trimestre.' }],
              }),
            };
          }
          if (prompt.includes('opening introduction')) {
            return {
              text: JSON.stringify({
                markdown:
                  'Implementar seo tecnico ecommerce desde el primer día ayuda a posicionar catálogos grandes sin desperdiciar presupuesto de rastreo.',
              }),
            };
          }
          if (prompt.includes('concluding section')) {
            return {
              text: JSON.stringify({
                conclusionMarkdown:
                  '## Conclusión\n\nAplica este plan de seo tecnico ecommerce para mantener tus páginas rentables indexadas.',
                faqs: [{ question: '¿Cada cuánto auditar el sitio?', answer: 'Cada trimestre o tras migraciones.' }],
                seoTitle: 'Guía Completa de SEO Técnico Ecommerce 2026',
                metaDescription:
                  'Domina el seo tecnico ecommerce con esta guía práctica sobre rastreo, indexación, velocidad web y datos estructurados.',
                slug: 'guia-completa-seo-tecnico-ecommerce',
                suggestedExcerpt: 'Checklist completo de SEO técnico para tiendas online.',
              }),
            };
          }
          if (prompt.includes('Perform editorial revision')) {
            return {
              text: JSON.stringify({
                suggestedText:
                  '# Guía Completa de SEO Técnico Ecommerce\n\nTexto revisado para mayor claridad con [guía pilar](https://acme-ui.io/technical-seo-pillar) y seo tecnico ecommerce.',
                summaryNote: 'Lectura simplificada y fluidez mejorada.',
              }),
            };
          }
          return {
            text: JSON.stringify({
              markdown:
                'El seo tecnico ecommerce requiere revisar códigos de estado, enlaces internos hacia [nuestra guía pilar](https://acme-ui.io/technical-seo-pillar) y estructura semántica clara.',
            }),
          };
        },
      },
    } as unknown as GoogleGenAI;

    const app = createApp({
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

    // Install minimal DOM globals strictly for the test suite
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
      location: { pathname: '/dashboard', search: '', hostname: '127.0.0.1', href: baseUrl },
      top: null as unknown,
      self: null as unknown,
    };
    winRef.top = winRef;
    winRef.self = winRef;
    doc.defaultView = winRef;
    setGlobal('window', winRef);
    setGlobal('self', winRef);
    setGlobal('Blob', globalThis.Blob);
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
    if (!globalThis.URL.createObjectURL) {
      (globalThis.URL as unknown as Record<string, unknown>).createObjectURL = () => 'blob:mock-url';
      (globalThis.URL as unknown as Record<string, unknown>).revokeObjectURL = () => {};
    }

    // Route Google cert fetches + UI /api/* calls to loopback test Express server
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.startsWith('https://www.googleapis.com/robot/v1/metadata/x509/')) {
        return new Response(JSON.stringify(testCertRegistry), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=3600' },
        });
      }
      if (urlStr.startsWith('/api/')) {
        return realFetch(`${baseUrl}${urlStr}`, init);
      }
      if (urlStr.startsWith('http://127.0.0.1:')) {
        return realFetch(input, init);
      }
      throw new Error(`Unexpected fetch inside UI smoke test: ${urlStr}`);
    }) as typeof fetch;

    // Mock Firebase + AuthContext strictly in module loader for isolated frontend tests
    const stubFirebaseModule = {
      auth: { currentUser: mockUser },
      db: {},
      googleProvider: {},
      firebaseConfigSummary: {
        projectId: fbCfg.projectId,
        authDomain: '127.0.0.1',
        defaultAuthDomain: `${fbCfg.projectId}.firebaseapp.com`,
        firestoreDatabaseId: fbCfg.firestoreDatabaseId,
        oAuthClientId: '',
        usingSameOriginAuthProxy: false,
      },
      OperationType: {
        CREATE: 'create',
        UPDATE: 'update',
        DELETE: 'delete',
        LIST: 'list',
        GET: 'get',
        WRITE: 'write',
      },
      handleFirestoreError: (err: unknown) => {
        throw err instanceof Error ? err : new Error(String(err));
      },
    };
    const stubAuthModule = {
      AuthProvider: ({ children }: { children: ReactNS.ReactNode }) => children,
      useAuth: () => ({
        user: mockUser,
        profile: {
          uid,
          email: mockUser.email,
          displayName: 'QA Tester',
          companyName: 'RankPilot QA',
          role: 'member',
          plan: 'pro',
        },
        authReady: true,
        loading: false,
        logout: async () => {},
        resendVerification: async () => {},
        reloadUser: async () => true,
      }),
    };

    const resolvedFirebaseBase = path.resolve(process.cwd(), 'src/lib/firebase');
    const resolvedAuthBase = path.resolve(process.cwd(), 'src/context/AuthContext');

    (Module as unknown as { _load: Function })._load = function (
      request: string,
      parent: { filename?: string } | undefined,
      isMain: boolean
    ) {
      if (parent?.filename && request.startsWith('.')) {
        const target = path.resolve(path.dirname(parent.filename), request);
        const stripExt = (p: string) => p.replace(/\.(tsx?|jsx?)$/, '');
        if (stripExt(target) === resolvedFirebaseBase) {
          return stubFirebaseModule;
        }
        if (stripExt(target) === resolvedAuthBase) {
          return stubAuthModule;
        }
      }
      return origLoad.call(this, request, parent, isMain);
    };

    const req = createRequire(import.meta.url);
    React = req('react') as typeof ReactNS;
    createRootFn = (req('react-dom/client') as { createRoot: typeof createRootFn }).createRoot;
  });

  after(async () => {
    (Module as unknown as { _load: Function })._load = origLoad;
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    for (const handle of activeTimers) realClearTimeout(handle);
    activeTimers.clear();
    for (const [k, v] of Object.entries(savedGlobals)) {
      if (v === undefined) delete (globalThis as Record<string, unknown>)[k];
      else (globalThis as Record<string, unknown>)[k] = v;
    }
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('verifies navigation, Keyword Research handoff, dashboard filtering, wizard, brief, outline gate, generation cancel/resume, editor, SEO scoring, save/reopen/409 recovery, and export', async () => {
    const req = createRequire(import.meta.url);
    const { ThemeProvider } = req('../src/context/ThemeContext.tsx');
    const { ToastProvider } = req('../src/context/ToastContext.tsx');
    const { AppShell } = req('../src/components/layout/AppShell.tsx');
    const { KeywordResearchView } = req('../src/views/KeywordResearchView.tsx');
    const { ArticleWriterView } = req('../src/views/ArticleWriterView.tsx');

    const websites: Website[] = [
      mem.docs.get('websites/web_ui_1')!.data as unknown as Website,
      mem.docs.get('websites/web_ui_2')!.data as unknown as Website,
    ];
    const wpEntities: WpEntity[] = [mem.docs.get('wpEntities/wp_1')!.data as unknown as WpEntity];
    const siteCrawls: SiteCrawl[] = [];
    const trackedKeywords: TrackedKeyword[] = [];
    const keywordProjects: KeywordProject[] = [
      {
        id: 'kp_1',
        ownerId: uid,
        websiteId: 'web_ui_1',
        seedKeyword: 'seo tecnico ecommerce',
        country: 'ES',
        language: 'es',
        sourceType: 'keyword',
        relatedKeywords: [
          {
            keyword: 'auditoria seo tecnico',
            intent: 'informational',
            competitionEstimate: 'medium',
            rationale: 'Core audit cluster term',
          },
        ],
        longTailKeywords: [
          {
            keyword: 'como optimizar rastreo ecommerce',
            intent: 'informational',
            funnelStage: 'awareness',
          },
        ],
        keywordItems: [
          {
            keyword: 'seo tecnico ecommerce',
            category: 'commercial',
            intent: 'informational',
            country: 'ES',
            language: 'es',
            searchVolume: 1200,
            keywordDifficulty: 32,
            cpc: 1.4,
            competition: 'medium',
            competitionEstimate: 'medium',
            opportunityScore: 81,
            opportunityTier: 'high',
            rationale: 'Strong commercial search volume',
            dataSource: 'ai_estimate',
          },
        ],
        clusters: [],
        contentIdeas: [
          {
            title: 'Guía Práctica de SEO Técnico',
            targetKeyword: 'seo tecnico ecommerce',
            format: 'guide',
            angle: 'Checklist completo',
          },
        ],
        suggestedTitles: ['Guía Práctica de SEO Técnico'],
        createdAt: '2026-12-10T04:00:00.000Z',
      },
    ];

    // Seed two initial synthetic articles across websites so dashboard filters & cards exercise immediately
    const initialArticles: SeoArticle[] = [
      {
        id: 'art_seed_other',
        ownerId: uid,
        websiteId: 'web_ui_2',
        title: 'Bravo Content Strategy Playbook',
        primaryKeyword: 'content strategy',
        secondaryKeywords: ['editorial calendar'],
        configuration: {
          websiteId: 'web_ui_2',
          primaryKeyword: 'content strategy',
          secondaryKeywords: ['editorial calendar'],
          topic: 'Bravo Content Strategy Playbook',
          targetAudience: 'Content leads',
          country: 'US',
          language: 'en',
          searchIntent: 'informational',
          tone: 'professional',
          articleType: 'how_to_guide',
          targetWordCount: 1500,
        },
        brief: null,
        outline: null,
        content: '# Bravo Content Strategy Playbook\n\nDetailed editorial workflow.',
        seoMetadata: {
          seoTitle: 'Bravo Content Strategy Playbook',
          metaDescription: 'Editorial framework for content leads.',
          slug: 'bravo-content-strategy',
          focusKeyword: 'content strategy',
          suggestedExcerpt: '',
          relatedKeywords: [],
          faqs: [],
        },
        seoAnalysis: {
          overallScore: 82,
          wordCount: 920,
          readingTimeMinutes: 5,
          keywordOccurrences: 4,
          keywordDensityPct: 0.9,
          checks: [],
          recommendations: [],
          methodologyNote: 'Heuristic check',
        },
        wordCount: 920,
        status: 'completed',
        generationProgress: { state: 'completed', completedSections: 3, totalSections: 3 },
        revision: 1,
        createdAt: '2026-12-10T03:00:00.000Z',
        updatedAt: '2026-12-10T03:00:00.000Z',
      },
    ];

    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root: Root = createRootFn(container as unknown as HTMLElement);

    // Lightweight WorkspaceApp-like test harness simulating live Firestore articles updates
    // whenever backend /api/articles writes succeed in `mem.docs`.
    let externalRefreshArticles!: () => Promise<void>;

    function SmokeHarness() {
      const [section, setSection] = React.useState<NavSection>('dashboard');
      const [selectedWebsiteId, setSelectedWebsiteId] = React.useState<string>('all');
      const [prefill, setPrefill] = React.useState<{
        keyword: string;
        topic?: string;
        websiteId?: string | null;
      } | null>(null);
      const [articles, setArticles] = React.useState<SeoArticle[]>(initialArticles);

      externalRefreshArticles = async () => {
        const res = await fetch('/api/articles', {
          headers: { Authorization: `Bearer ${idToken}` },
        });
        if (res.ok) {
          const body = (await res.json()) as { articles: SeoArticle[] };
          const map = new Map<string, SeoArticle>();
          for (const a of initialArticles) map.set(a.id, a);
          for (const a of body.articles) map.set(a.id, a);
          // Remove deleted docs if absent from mem.docs when present initially
          for (const a of initialArticles) {
            if (!mem.docs.has(`articles/${a.id}`) && a.id !== 'art_seed_other') map.delete(a.id);
          }
          setArticles([...map.values()]);
        }
      };

      return React.createElement(
        ThemeProvider,
        null,
        React.createElement(
          ToastProvider,
          null,
          React.createElement(
            AppShell,
            {
              activeSection: section,
              onNavigate: setSection,
              websites,
              selectedWebsiteId,
              onSelectWebsite: setSelectedWebsiteId,
              onQuickAddWebsite: () => {},
            },
            section === 'keyword-research'
              ? React.createElement(KeywordResearchView, {
                  websites,
                  keywordProjects,
                  siteCrawls,
                  wpEntities,
                  selectedWebsiteId,
                  onSaveProject: async () => {},
                  onAssignKeywordToPage: async () => {},
                  onDeleteProject: async () => {},
                  onSendToOnPageSeo: () => {},
                  onWriteArticleWithKeyword: (keyword: string, suggestedTitle?: string) => {
                    setPrefill({
                      keyword,
                      topic: suggestedTitle || keyword,
                      websiteId: selectedWebsiteId !== 'all' ? selectedWebsiteId : websites[0]?.id || null,
                    });
                    setSection('article-writer');
                  },
                  onAddTrackedKeyword: async () => 'tk_1',
                })
              : null,
            section === 'article-writer'
              ? React.createElement(ArticleWriterView, {
                  websites,
                  articles,
                  keywordProjects,
                  trackedKeywords,
                  wpEntities,
                  siteCrawls,
                  selectedWebsiteId,
                  loading: false,
                  error: null,
                  prefill,
                  onClearPrefill: () => setPrefill(null),
                })
              : null
          )
        )
      );
    }

    try {
      await React.act(async () => {
        root.render(React.createElement(SmokeHarness));
      });

      // 1) Navigation via AppShell sidebar to AI Article Writer
      await clickElement(findButton(container, 'AI Article Writer'), 'Sidebar AI Article Writer');
      assert.ok(
        container.textContent.includes('AI Article Writer & SEO Content Studio'),
        'ArticleDashboard rendered upon clicking sidebar nav item'
      );
      assert.ok(container.textContent.includes('Bravo Content Strategy Playbook'));

      // 2) Dashboard search, status filter, and workspace scope sync
      const searchInput = findInputByPlaceholder(container, 'Search by article title');
      await setReactControlValue(searchInput!, 'nonexistent-keyword');
      assert.ok(container.textContent.includes('No Articles Match Current Filters'));
      await setReactControlValue(searchInput!, '');
      assert.ok(container.textContent.includes('Bravo Content Strategy Playbook'));

      const statusSel = findSelectByAriaOrOption(container, 'Filter articles by status');
      await setReactControlValue(statusSel!, 'draft');
      assert.ok(container.textContent.includes('No Articles Match Current Filters'));
      await setReactControlValue(statusSel!, 'all');

      const scopeSel = findSelectByAriaOrOption(container, 'All Websites (2)');
      await setReactControlValue(scopeSel!, 'web_ui_1');
      assert.ok(
        !container.textContent.includes('Bravo Content Strategy Playbook'),
        'Website scope filter hides web_ui_2 article inside ArticleDashboard'
      );
      await setReactControlValue(scopeSel!, 'all');

      // 3) Keyword Research -> "Write Article" prefill integration
      await clickElement(findButton(container, 'Keyword Research'), 'Sidebar Keyword Research');
      await clickElement(findButton(container, 'Write Article'), 'Keyword Research Write Article button');

      assert.ok(container.textContent.includes('Step 1: Article Configuration'));
      const kwInput = findInputByPlaceholder(container, 'technical seo checklist');
      assert.equal(kwInput?.value, 'seo tecnico ecommerce', 'Keyword Research prefilled Primary Keyword');

      // Customize language to Spanish ('es') in Step 1 so language consistency runs through UI
      const langSel = findSelectByAriaOrOption(container, 'Spanish');
      await setReactControlValue(langSel!, 'es');

      // 4) Step 1 -> Step 2 (Brief generation)
      await clickElement(findButton(container, 'Generate AI SEO Brief'), 'Generate AI SEO Brief');
      await waitForCondition(
        () => container.textContent.includes('Step 2: SEO Content Brief'),
        'Step 2: SEO Content Brief should render'
      );
      assert.ok(container.textContent.includes('https://acme-ui.io/technical-seo-pillar'));
      assert.ok(
        !container.textContent.includes('invented-hallucination'),
        'Hallucinated URL must not appear in UI brief'
      );

      // 5) Step 2 -> Step 3 (Outline & Mandatory Approval Gate)
      await clickElement(findButton(container, 'Generate Article Outline'), 'Generate Article Outline');
      await waitForCondition(
        () => container.textContent.includes('Step 3: Interactive Article Outline'),
        'Step 3: Interactive Article Outline should render'
      );

      const proceedBtnBefore = findButton(container, 'Proceed to Full Generation');
      assert.equal(
        proceedBtnBefore?.disabled,
        true,
        'Outline approval gate must keep Proceed button disabled before approval'
      );

      await clickElement(
        findButton(container, 'Approve Outline & Unlock Generation'),
        'Approve Outline & Unlock Generation'
      );
      await waitForCondition(
        () => findButton(container, 'Proceed to Full Generation')?.disabled === false,
        'Approving outline unlocks Proceed to Full Generation button'
      );
      const proceedBtnAfter = findButton(container, 'Proceed to Full Generation');

      // 6) Step 4: Start Generation -> Cancel Mid-Flight -> Resume Remaining -> Complete
      await clickElement(proceedBtnAfter, 'Proceed to Full Generation');
      assert.ok(container.textContent.includes('Step 4: Section-by-Section Article Generation'));

      slowSectionDelayMs = 400;
      await React.act(async () => {
        findButton(container, 'Start Full Article Generation')?.click();
      });
      await waitForCondition(
        () =>
          container.textContent.includes('Generated (') &&
          Boolean(findButton(container, 'Cancel Generation')),
        'Intro finishes and Cancel Generation button appears while body section is in flight'
      );
      await React.act(async () => {
        findButton(container, 'Cancel Generation')?.click();
      });
      slowSectionDelayMs = 0;

      await waitForCondition(
        () => container.textContent.includes('Resume Remaining'),
        'Cancelled generation preserves completed intro and displays Resume Remaining action'
      );

      await clickElement(findButton(container, 'Resume Remaining'), 'Resume Remaining');
      await waitForCondition(
        () => Boolean(findButton(container, 'Open in SEO Editor')),
        'Completed generation enables Open in SEO Editor'
      );
      const openEditorBtn = findButton(container, 'Open in SEO Editor');

      // 7) Open Editor -> Live SEO score, XSS-safe preview, Verified Internal Link, AI Revise Accept, Manual Save
      await clickElement(openEditorBtn, 'Open in SEO Editor');
      assert.ok(container.textContent.includes('SEO Content Score'));
      assert.ok(container.textContent.includes('Verified Internal Links'));

      const editorTextarea = findInputByPlaceholder(container, 'Start writing or use the AI Wizard');
      assert.ok(editorTextarea && editorTextarea.value.includes('Guía Completa de SEO Técnico Ecommerce'));

      // Edit content directly + inject XSS probe + switch to Safe HTML Preview
      const editedWithXss = `${editorTextarea.value}\n\n<script>window.__xss=1</script>\n\nMás detalles de seo tecnico ecommerce.`;
      await setReactControlValue(editorTextarea, editedWithXss);

      await clickElement(findButton(container, 'Safe HTML Preview'), 'Safe HTML Preview tab');
      const previewHtmlNode = walkElements(container).find((el) =>
        el.innerHTML.includes('Guía Completa de SEO Técnico Ecommerce')
      );
      assert.ok(previewHtmlNode, 'Safe HTML preview renders sanitized article HTML');
      assert.ok(!previewHtmlNode.innerHTML.includes('<script'), 'Safe HTML preview strips script tags');

      // Switch back to Write tab and insert verified internal link
      await clickElement(findButton(container, 'Markdown Editor'), 'Markdown Editor tab');
      await clickElement(findButton(container, 'Insert'), 'Insert verified catalog link button');
      assert.ok(
        findInputByPlaceholder(container, 'Start writing or use the AI Wizard')!.value.includes(
          'https://acme-ui.io/technical-seo-pillar'
        )
      );

      // AI Revision Review-Before-Accept workflow
      await clickElement(findButton(container, 'Improve Readability'), 'AI Revise Improve Readability');
      await waitForCondition(
        () => container.textContent.includes('AI Suggestion Ready for Review'),
        'AI Suggestion Ready for Review diff card renders'
      );
      await clickElement(findButton(container, 'Accept & Apply'), 'Accept & Apply AI suggestion');
      assert.ok(!container.textContent.includes('AI Suggestion Ready for Review'));

      // Manual Save
      await clickElement(findButton(container, /^Save$/), 'Save article');
      await waitForCondition(
        () => !container.textContent.includes('Saving...') && !container.textContent.includes('Unsaved changes'),
        'Manual save finishes cleanly'
      );
      await React.act(async () => {
        await externalRefreshArticles();
      });

      // 8) Reopen saved article from Dashboard & verify persistence
      await clickElement(findButton(container, 'Articles'), 'Back to Articles dashboard');
      assert.ok(container.textContent.includes('Guía Completa de SEO Técnico Ecommerce'));
      await clickElement(findButton(container, 'Open Editor'), 'Reopen saved article in editor');
      await waitForCondition(
        () =>
          Boolean(
            findInputByPlaceholder(container, 'Start writing or use the AI Wizard')?.value.includes(
              'Texto revisado para mayor claridad'
            )
          ),
        'Reopened article retains saved AI-revised body'
      );

      // 9) Optimistic Concurrency Conflict (409 ARTICLE_CONFLICT) & Reload Latest Revision
      const savedEntry = [...mem.docs.entries()].find(([k]) => k.startsWith('articles/'));
      assert.ok(savedEntry, 'Saved article exists in backing store');
      const [savedKey, savedDoc] = savedEntry;
      // Simulate concurrent modification in another browser tab
      mem.docs.set(savedKey, {
        data: {
          ...savedDoc.data,
          title: 'Concurrent Remote Title',
          revision: Number(savedDoc.data.revision || 1) + 1,
        },
        updateTime: '2026-12-10T06:59:59.000Z',
      });

      await clickElement(findButton(container, /^Save$/), 'Trigger conflict save');
      await waitForCondition(
        () => container.textContent.includes('Concurrent Edit Conflict Detected'),
        'Concurrent Edit Conflict Detected banner appears on 409'
      );
      await clickElement(findButton(container, 'Reload Latest Revision'), 'Reload Latest Revision');
      await waitForCondition(
        () => !container.textContent.includes('Concurrent Edit Conflict Detected'),
        'Reload Latest Revision clears conflict banner'
      );

      // 10) Export Modal: Markdown, Clean HTML, Full HTML, Plain Text, WordPress Draft Preview
      await clickElement(findButton(container, 'Export'), 'Open Export modal');
      assert.ok(container.textContent.includes('Export SEO Article'));

      await clickElement(findButton(container, 'Full HTML Doc'), 'Full HTML Doc tab');
      assert.ok(container.textContent.includes('<html lang="es">'));

      await clickElement(findButton(container, 'Plain Text'), 'Plain Text tab');
      assert.ok(container.textContent.includes('Texto revisado para mayor claridad'));

      await clickElement(findButton(container, 'WordPress Draft Preview'), 'WordPress Draft Preview tab');
      assert.ok(container.textContent.includes('Draft Preview Only:'));
      assert.ok(container.textContent.includes('disabled'));

      await clickElement(findButton(container, 'Close export modal'), 'Close export modal');

      // 11) Dashboard Duplicate & Delete flows
      await React.act(async () => {
        await externalRefreshArticles();
      });
      await clickElement(findButton(container, 'Articles'), 'Back to Dashboard for Duplicate/Delete');
      const beforeDupCount = [...mem.docs.keys()].filter((k) => k.startsWith('articles/')).length;
      await clickElement(findButton(container, 'Duplicate Article'), 'Duplicate Article button');
      await waitForCondition(
        () => [...mem.docs.keys()].filter((k) => k.startsWith('articles/')).length === beforeDupCount + 1,
        'Duplicate endpoint persists new draft copy'
      );
      await React.act(async () => {
        await externalRefreshArticles();
      });
      assert.ok(container.textContent.includes('(Copy)'), 'Duplicated draft appears on dashboard');

      const deleteButtons = walkElements(container).filter(
        (el) => el.tagName === 'BUTTON' && el.getAttribute('title') === 'Delete Article'
      );
      await clickElement(deleteButtons[0], 'First Delete Article button');
      await clickElement(findButton(container, 'Confirm'), 'Confirm Delete button');
      await waitForCondition(
        () => [...mem.docs.keys()].filter((k) => k.startsWith('articles/')).length === beforeDupCount,
        'Delete removes duplicated/selected article from store'
      );
      await React.act(async () => {
        await externalRefreshArticles();
      });
    } finally {
      try {
        await React.act(async () => {
          root.unmount();
        });
      } catch {
        // Ignore cleanup noise if an earlier assertion threw
      }
      for (const handle of activeTimers) {
        realClearTimeout(handle);
      }
      activeTimers.clear();
    }
  });
});
