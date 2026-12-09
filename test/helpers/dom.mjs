import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import vm from 'node:vm';
import { repoDir } from './zip.mjs';

// A deliberately small DOM: enough of the element/selector/event surface for
// the pane's scripts (ui/) to boot from the real index.html and render into it, with no
// dependencies. Not a general HTML parser — it only needs to read our markup.

const VOID_TAGS = new Set(['meta', 'link', 'br', 'img', 'input', 'hr']);
const SVG_TAGS = new Set([
  'svg', 'g', 'path', 'line', 'circle', 'rect', 'text', 'polygon', 'defs', 'linearGradient', 'stop', 'title',
]);

const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const kebab = (s) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

class TextNode {
  constructor(text) {
    this.nodeType = 3;
    this.text = text;
    this.parentNode = null;
  }
  get textContent() {
    return this.text;
  }
}

class ClassList {
  constructor(el) {
    this.el = el;
  }
  #list() {
    return (this.el.getAttribute('class') || '').split(/\s+/).filter(Boolean);
  }
  #write(list) {
    this.el.setAttribute('class', list.join(' '));
  }
  contains(c) {
    return this.#list().includes(c);
  }
  add(...cs) {
    const list = this.#list();
    for (const c of cs) if (!list.includes(c)) list.push(c);
    this.#write(list);
  }
  remove(...cs) {
    this.#write(this.#list().filter((c) => !cs.includes(c)));
  }
  toggle(c, force) {
    const on = force === undefined ? !this.contains(c) : Boolean(force);
    if (on) this.add(c);
    else this.remove(c);
    return on;
  }
  get length() {
    return this.#list().length;
  }
  toString() {
    return this.#list().join(' ');
  }
}

export class Element {
  constructor(doc, tagName, ns = null) {
    this.nodeType = 1;
    this.ownerDocument = doc;
    this.tagName = tagName;
    this.namespaceURI = ns;
    this.attrs = new Map();
    this.childNodes = [];
    this.parentNode = null;
    this.listeners = new Map();
    this.style = {};
    this.classList = new ClassList(this);
    this.clientWidth = 0;
    this.clientHeight = 0;
    const self = this;
    this.dataset = new Proxy(
      {},
      {
        get: (_t, k) => (typeof k === 'string' ? self.getAttribute(`data-${kebab(k)}`) ?? undefined : undefined),
        set: (_t, k, v) => {
          self.setAttribute(`data-${kebab(k)}`, String(v));
          return true;
        },
        deleteProperty: (_t, k) => {
          self.removeAttribute(`data-${kebab(k)}`);
          return true;
        },
        has: (_t, k) => self.hasAttribute(`data-${kebab(k)}`),
        ownKeys: () => [...self.attrs.keys()].filter((a) => a.startsWith('data-')).map((a) => camel(a.slice(5))),
        getOwnPropertyDescriptor: (_t, k) =>
          self.hasAttribute(`data-${kebab(k)}`)
            ? { enumerable: true, configurable: true, value: self.getAttribute(`data-${kebab(k)}`) }
            : undefined,
      },
    );
  }

  get id() {
    return this.getAttribute('id') || '';
  }
  get className() {
    return this.getAttribute('class') || '';
  }
  set className(v) {
    this.setAttribute('class', v);
  }
  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }
  get firstChild() {
    return this.childNodes[0] || null;
  }
  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }
  get title() {
    return this.getAttribute('title') || '';
  }
  set title(v) {
    this.setAttribute('title', v);
  }
  get type() {
    return this.getAttribute('type') || '';
  }
  set type(v) {
    this.setAttribute('type', v);
  }
  get tabIndex() {
    const v = this.getAttribute('tabindex');
    return v == null ? -1 : Number(v);
  }
  set tabIndex(v) {
    this.setAttribute('tabindex', String(v));
  }
  get media() {
    return this.getAttribute('media') || '';
  }
  set media(v) {
    this.setAttribute('media', v);
  }

  getAttribute(name) {
    return this.attrs.has(name) ? this.attrs.get(name) : null;
  }
  setAttribute(name, value) {
    this.attrs.set(name, String(value));
  }
  removeAttribute(name) {
    this.attrs.delete(name);
  }
  hasAttribute(name) {
    return this.attrs.has(name);
  }

  get textContent() {
    return this.childNodes.map((n) => n.textContent).join('');
  }
  set textContent(v) {
    for (const n of this.childNodes) n.parentNode = null;
    this.childNodes = [];
    const s = String(v ?? '');
    if (s) this.appendChild(new TextNode(s));
  }
  set innerHTML(v) {
    if (String(v) !== '') throw new Error('fake DOM only supports clearing innerHTML');
    this.textContent = '';
  }
  get innerHTML() {
    return this.textContent;
  }

  appendChild(node) {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }
  append(...nodes) {
    for (const n of nodes) this.appendChild(typeof n === 'string' ? new TextNode(n) : n);
  }
  removeChild(node) {
    const i = this.childNodes.indexOf(node);
    if (i >= 0) this.childNodes.splice(i, 1);
    node.parentNode = null;
    return node;
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  contains(node) {
    for (let n = node; n; n = n.parentNode) if (n === this) return true;
    return false;
  }

  matches(selector) {
    return selector.split(',').some((s) => matchesComplex(this, s.trim()));
  }
  closest(selector) {
    for (let n = this; n && n.nodeType === 1; n = n.parentNode) if (n.matches(selector)) return n;
    return null;
  }
  *descendants() {
    for (const c of this.children) {
      yield c;
      yield* c.descendants();
    }
  }
  querySelectorAll(selector) {
    return [...this.descendants()].filter((el) => el.matches(selector));
  }
  querySelector(selector) {
    for (const el of this.descendants()) if (el.matches(selector)) return el;
    return null;
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const arr = this.listeners.get(type) || [];
    const i = arr.indexOf(fn);
    if (i >= 0) arr.splice(i, 1);
  }
  dispatchEvent(event) {
    event.target ??= this;
    event.defaultPrevented ??= false;
    event.preventDefault ??= function preventDefault() {
      this.defaultPrevented = true;
    };
    let stopped = false;
    event.stopPropagation ??= () => {
      stopped = true;
    };
    let n = this;
    let root = this;
    for (; n && !stopped; n = n.parentNode) {
      root = n;
      event.currentTarget = n;
      for (const fn of [...(n.listeners?.get(event.type) || [])]) fn.call(n, event);
      if (event.bubbles === false) break;
    }
    // Like a browser, bubbling from an attached element ends at the document.
    if (!n && !stopped && root === this.ownerDocument?.documentElement) {
      for (const fn of [...(this.ownerDocument.listeners.get(event.type) || [])]) fn.call(this.ownerDocument, event);
    }
    return !event.defaultPrevented;
  }
  click() {
    this.dispatchEvent({ type: 'click' });
  }
  focus() {
    const prev = this.ownerDocument.activeElement;
    if (prev === this) return;
    this.ownerDocument.activeElement = this;
    // Like a browser: focusout (bubbling, naming where focus went) first.
    prev?.dispatchEvent?.({ type: 'focusout', relatedTarget: this });
    this.dispatchEvent({ type: 'focus', bubbles: false });
    this.dispatchEvent({ type: 'focusin', relatedTarget: prev || null });
  }
  blur() {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
    this.dispatchEvent({ type: 'blur', bubbles: false });
  }
  getBoundingClientRect() {
    const width = this.clientWidth || 0;
    const height = this.clientHeight || 0;
    return { left: 0, top: 0, right: width, bottom: height, width, height, x: 0, y: 0 };
  }
}

function parseCompound(src) {
  const parts = { tag: null, id: null, classes: [], attrs: [] };
  const re = /([a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g;
  let m;
  let consumed = 0;
  while ((m = re.exec(src))) {
    if (m.index !== consumed) throw new Error(`fake DOM: unsupported selector "${src}"`);
    consumed = re.lastIndex;
    if (m[1]) parts.tag = m[1].toLowerCase();
    else if (m[2]) parts.id = m[2];
    else if (m[3]) parts.classes.push(m[3]);
    else parts.attrs.push([m[4], m[5]]);
  }
  if (consumed !== src.length) throw new Error(`fake DOM: unsupported selector "${src}"`);
  return parts;
}

function matchesCompound(el, c) {
  if (c.tag && el.tagName.toLowerCase() !== c.tag) return false;
  if (c.id && el.id !== c.id) return false;
  for (const cls of c.classes) if (!el.classList.contains(cls)) return false;
  for (const [name, val] of c.attrs) {
    if (!el.hasAttribute(name)) return false;
    if (val !== undefined && el.getAttribute(name) !== val) return false;
  }
  return true;
}

function matchesComplex(el, selector) {
  const chain = selector.split(/\s+/).filter(Boolean).map(parseCompound);
  if (!matchesCompound(el, chain[chain.length - 1])) return false;
  let node = el.parentElement;
  for (let i = chain.length - 2; i >= 0; i--) {
    while (node && !matchesCompound(node, chain[i])) node = node.parentElement;
    if (!node) return false;
    node = node.parentElement;
  }
  return true;
}

function parseAttrs(src) {
  const attrs = [];
  const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let m;
  while ((m = re.exec(src))) attrs.push([m[1], m[2] ?? m[3] ?? m[4] ?? '']);
  return attrs;
}

function decodeEntities(s) {
  return s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e]);
}

export class Document {
  constructor(html) {
    this.activeElement = null;
    this.hidden = false;
    this.listeners = new Map();
    this.documentElement = new Element(this, 'html');
    this.head = null;
    this.body = null;
    this.#parse(html);
    this.head ??= this.documentElement.appendChild(new Element(this, 'head'));
    this.body ??= this.documentElement.appendChild(new Element(this, 'body'));
  }

  #parse(html) {
    const stack = [this.documentElement];
    const re = /<!--[\s\S]*?-->|<!DOCTYPE[^>]*>|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>|([^<]+)/gi;
    let m;
    while ((m = re.exec(html))) {
      const top = stack[stack.length - 1];
      if (m[1]) {
        const name = m[1];
        const idx = stack.findLastIndex((el) => el.tagName === name);
        if (idx > 0) stack.length = idx;
      } else if (m[2]) {
        const name = m[2];
        if (name.toLowerCase() === 'html') {
          for (const [k, v] of parseAttrs(m[3])) this.documentElement.setAttribute(k, v);
          continue;
        }
        const el = new Element(this, name, SVG_TAGS.has(name) ? 'http://www.w3.org/2000/svg' : null);
        let attrSrc = m[3];
        const selfClosing = /\/\s*$/.test(attrSrc);
        if (selfClosing) attrSrc = attrSrc.replace(/\/\s*$/, '');
        for (const [k, v] of parseAttrs(attrSrc)) el.setAttribute(k, decodeEntities(v));
        top.appendChild(el);
        if (name === 'head') this.head = el;
        if (name === 'body') this.body = el;
        if (!selfClosing && !VOID_TAGS.has(name.toLowerCase())) stack.push(el);
      } else if (m[4] && top !== this.documentElement && m[4].trim()) {
        top.appendChild(new TextNode(decodeEntities(m[4])));
      }
    }
  }

  getElementById(id) {
    if (this.documentElement.id === id) return this.documentElement;
    for (const el of this.documentElement.descendants()) if (el.id === id) return el;
    return null;
  }
  querySelectorAll(sel) {
    return this.documentElement.querySelectorAll(sel);
  }
  querySelector(sel) {
    return this.documentElement.querySelector(sel);
  }
  createElement(tag) {
    return new Element(this, tag);
  }
  createElementNS(ns, tag) {
    return new Element(this, tag, ns);
  }
  createTextNode(text) {
    return new TextNode(String(text));
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener() {}
  dispatchEvent(event) {
    for (const fn of [...(this.listeners.get(event.type) || [])]) fn(event);
  }
}

/**
 * The pane's scripts in the order index.html loads them, with their source.
 * @returns {{ file: string, code: string }[]} `file` relative to the sidecar folder (ui/<name>.js).
 */
export function uiScripts() {
  const dir = join(repoDir, 'sidecars', 'context_monitor');
  const html = readFileSync(join(dir, 'index.html'), 'utf-8');
  const files = [...html.matchAll(/<script src="\/(ui\/[\w-]+\.js)" defer><\/script>/g)].map((m) => m[1]);
  assert.ok(files.length > 0, 'index.html loads the ui/ scripts');
  return files.map((file) => ({ file, code: readFileSync(join(dir, file), 'utf-8') }));
}

/**
 * Boot the pane's real scripts (ui/, in index.html's order) against the real
 * index.html in an isolated VM context.
 *
 * `scripts` replaces the scripts run, as { file, code } in order.
 * `snapshot` (or `respond(query)`) answers `/api/context`. Timers are captured
 * rather than run, so tests decide when a poll happens via `pollNow()`.
 */
export async function bootApp({
  snapshot = null,
  respond,
  search = '?conversationId=aaaaaaaa-1111-2222-3333-444444444444',
  chartWidth = 320,
  curveWidth = 320,
  storage = {},
  theme = 'dark',
  extraWindow = {},
  beta = {},
  betaFails = false,
  updateStatus = null,
  updateResult = null,
  sessions = null,
  host,
  scripts = uiScripts(),
} = {}) {
  const dir = join(repoDir, 'sidecars', 'context_monitor');
  const html = readFileSync(join(dir, 'index.html'), 'utf-8');
  const doc = new Document(html);
  if (theme) doc.body.classList.add(theme === 'light' ? 'vscode-light' : 'vscode-dark');

  for (const [id, w] of [
    ['history-chart', chartWidth],
    ['curve-chart', curveWidth],
  ]) {
    const el = doc.getElementById(id);
    el.clientWidth = w;
    el.clientHeight = id === 'curve-chart' ? 148 : 132;
  }

  const requests = [];
  // Models the server's /api/beta-config (kept out of `requests`, which tracks /api/context).
  const betaRequests = [];
  const betaStore = { ...beta };
  // Models /api/update-status and /api/update (also kept out of `requests`).
  const updateRequests = [];
  const updateBodies = [];
  // Models /api/sessions: `sessions` is a reply, or a function of
  // { method, body, query } returning one (or a promise of one); null answers 404
  // (an older host).
  const sessionRequests = [];
  // Handlers the page registers with sidecar.onRefresh (the host's forceRefresh).
  const refreshHandlers = [];
  let current = snapshot;
  const timeouts = [];
  const intervals = [];
  const store = new Map(Object.entries(storage));
  const hooks = {};

  const win = {
    document: doc,
    location: {
      search,
      reloads: 0,
      reload() {
        this.reloads += 1;
      },
    },
    __agyCtxTestHooks: hooks,
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
    },
    sidecar: {
      host,
      onRefresh: (cb) => refreshHandlers.push(cb),
      fetch: async (url, init = {}) => {
        const parsed = new URL(url, 'http://local');
        if (parsed.pathname === '/api/beta-config') {
          const method = init.method || 'GET';
          const body = init.body ? JSON.parse(init.body) : null;
          betaRequests.push({ method, body });
          if (betaFails) return { ok: false, status: 500, json: async () => ({ error: 'boom' }) };
          if (method === 'POST') Object.assign(betaStore, body);
          return { ok: true, status: 200, json: async () => ({ ...betaStore }) };
        }
        if (parsed.pathname === '/api/sessions') {
          const req = {
            method: init.method || 'GET',
            body: init.body ? JSON.parse(init.body) : null,
            query: Object.fromEntries(parsed.searchParams),
          };
          sessionRequests.push(req);
          // A function may return a promise, to hold the reply back.
          const data = await (typeof sessions === 'function' ? sessions(req) : sessions);
          if (!data) return { ok: false, status: 404, json: async () => ({}) };
          return { ok: true, status: 200, json: async () => structuredClone(data) };
        }
        if (parsed.pathname === '/api/update-status' || parsed.pathname === '/api/update') {
          const method = init.method || 'GET';
          updateRequests.push({ path: parsed.pathname, method, force: parsed.searchParams.get('force') });
          if (init.body) updateBodies.push(JSON.parse(init.body));
          const data = parsed.pathname === '/api/update' ? updateResult : updateStatus;
          if (!data) return { ok: false, status: 404, json: async () => ({}) };
          return { ok: true, status: 200, json: async () => structuredClone(data) };
        }
        const q = parsed.searchParams;
        requests.push(Object.fromEntries(q));
        const data = respond ? respond(Object.fromEntries(q)) : current;
        return { ok: true, status: 200, json: async () => structuredClone(data) };
      },
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: (fn) => {
      fn();
      return 0;
    },
    getComputedStyle: () => ({ color: theme === 'light' ? 'rgb(247, 247, 248)' : 'rgb(14, 14, 16)' }),
    setTimeout: (fn, ms) => {
      timeouts.push({ fn, ms });
      return timeouts.length;
    },
    clearTimeout: () => {},
    setInterval: (fn, ms) => {
      intervals.push({ fn, ms });
      return { unref() {} };
    },
    clearInterval: () => {},
    URLSearchParams,
    URL,
    Math,
    Date,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
    JSON,
    Error,
    Promise,
    Infinity,
    NaN,
    console,
  };
  Object.assign(win, extraWindow);
  win.window = win;
  win.globalThis = win;
  const context = vm.createContext(win);
  // Run in order in one context, so they share one scope as they do in a page.
  for (const { file, code } of scripts) vm.runInContext(code, context, { filename: file });
  await flush();

  return {
    doc,
    win,
    hooks,
    requests,
    betaRequests,
    betaStore,
    updateRequests,
    updateBodies,
    sessionRequests,
    store,
    intervals,
    timeouts,
    $: (id) => doc.getElementById(id),
    setSnapshot(next) {
      current = next;
    },
    /** Run the page's onRefresh handlers, as a host forceRefresh would. */
    async hostRefresh() {
      for (const cb of refreshHandlers) cb();
      await flush();
    },
    async pollNow() {
      await hooks.poll();
      await flush();
    },
    tick() {
      for (const { fn } of intervals) fn();
    },
  };
}

export async function flush() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

/** Text of every <text> child under an element, in document order. */
export function texts(el) {
  return el.querySelectorAll('text').map((t) => t.textContent);
}

export function pointer(el, type, clientX, clientY = 0) {
  el.dispatchEvent({ type, clientX, clientY });
}

export function key(el, k) {
  const ev = { type: 'keydown', key: k };
  el.dispatchEvent(ev);
  return ev;
}
