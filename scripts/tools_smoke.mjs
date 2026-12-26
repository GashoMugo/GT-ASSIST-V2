#!/usr/bin/env node
/* global process, console, setTimeout, Response, Buffer, URL, document, localStorage */
/**
 * Tool tests: the real components in a simulated page (jsdom), with a fake AI service and
 * fake storage. One case per tool and chat behaviour.
 * No network, no keys.
 *
 * Usage: node scripts/tools_smoke.mjs
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

// ---------- the page ----------
const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://app.test/', pretendToBeVisual: true });
const { window } = dom;
for (const key of ['window', 'document', 'navigator', 'localStorage', 'sessionStorage', 'HTMLElement', 'HTMLInputElement',
  'HTMLTextAreaElement', 'HTMLCanvasElement', 'Node', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent',
  'File', 'FileReader', 'Blob', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame']) {
  Object.defineProperty(globalThis, key, { value: window[key], configurable: true, writable: true });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.ResizeObserver = window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };

// jsdom neither decodes pictures nor draws them: every picture "loads" as 800x600 and drawing is recorded.
globalThis.Image = window.Image = class {
  width = 800;
  height = 600;
  set src(value) { this.url = value; setTimeout(() => this.onload?.(), 0); }
  get src() { return this.url; }
};
const drawn = new WeakMap();
const exported = [];
window.HTMLCanvasElement.prototype.getContext = function getContext() {
  const count = () => drawn.set(this, (drawn.get(this) || 0) + 1);
  return new Proxy({}, {
    get: (target, name) => {
      if (name in target) return target[name];
      if (name === 'drawImage') return count;
      if (name === 'getImageData' || name === 'createImageData') return () => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 });
      if (name === 'measureText') return () => ({ width: 0 });
      return () => ({ addColorStop() {} });
    },
  });
};
window.HTMLCanvasElement.prototype.toBlob = function toBlob(done) {
  exported.push({ width: this.width, height: this.height, pictures: drawn.get(this) || 0 });
  done(new window.Blob(['png']));
};
window.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/png;base64,';
window.HTMLAnchorElement.prototype.click = () => {};
window.HTMLElement.prototype.scrollIntoView = () => {};
window.HTMLElement.prototype.scrollTo = () => {};
window.scrollTo = () => {};
globalThis.alert = window.alert = () => {};
// A microphone that records nothing.
globalThis.MediaRecorder = window.MediaRecorder = class {
  constructor(stream) { this.stream = stream; }
  start() {}
  stop() { this.onstop(); }
};
Object.defineProperty(window.navigator, 'mediaDevices', { value: { getUserMedia: async () => ({ getTracks: () => [] }) } });

/** Results are blob: addresses, readable only inside the page that made them. */
const blobs = new Map();
URL.createObjectURL = (blob) => {
  const url = `blob:https://app.test/${blobs.size + 1}`;
  blobs.set(url, blob);
  return url;
};
URL.revokeObjectURL = () => {};
const requests = [];
const missing = new Set();
globalThis.fetch = window.fetch = async (input, init) => {
  const url = String(input);
  if (blobs.has(url)) return { ok: !missing.has(url), status: missing.has(url) ? 404 : 200, blob: async () => blobs.get(url) };
  requests.push({ url, body: init?.body ? JSON.parse(init.body) : null });
  return new Response(JSON.stringify({ data: [{ index: 0, embedding: [0] }] }), { headers: { 'Content-Type': 'application/json' } });
};

// ---------- the app ----------
const work = mkdtempSync(join(tmpdir(), 'tools-'));
const { outputFiles } = await build({
  stdin: {
    resolveDir: process.cwd(),
    loader: 'ts',
    contents: `
      export * as React from 'react';
      export { createRoot } from 'react-dom/client';
      export { default as MediaStudio } from './components/MediaStudio';
      export { PhotoshopEditor } from './components/photoshop/PhotoshopEditor';
      export { CreditAwareButton } from './components/CreditAwareButton';
      export { ChatComposer } from './components/chat/ChatComposer';
      export { ChatQuickToolsMenu } from './components/chat/ChatQuickToolsMenu';
      export { CreditContext } from './context/CreditContext';
      export { AuthContext } from './context/AuthContext';
      export { ServicesProvider } from './context/ServicesContext';
      export { KnowledgeBaseService } from './services/knowledgeBase';
      export { default as App } from './App';
      export { default as ChatInterface } from './components/ChatInterface';
      export { AccountSettingsModal } from './components/AccountSettingsModal';
      export { SupabaseService } from './services/supabase';
      export { ApiRefusal } from './services/apiErrors';
      export { getModelCaps } from './services/modelCaps';
      export { useHistory } from './hooks/useHistory';
      export { AVAILABLE_MODELS, AVAILABLE_IMAGE_MODELS, AVAILABLE_VIDEO_MODELS, NORMAL_CHAT_APP_FEATURES_CONTEXT } from './types';
    `,
  },
  bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'error', jsx: 'automatic',
  loader: { '.css': 'empty' },
  plugins: [{
    name: 'signed-in-stand-in',
    setup(b) {
      // The app shell builds its own services; give it the test's stand-ins instead.
      b.onResolve({ filter: /appServices$/ }, (args) => (args.importer.endsWith('App.tsx') ? { path: 'services', namespace: 'app-services' } : undefined));
      b.onLoad({ filter: /.*/, namespace: 'app-services' }, () => ({ contents: 'export const getAppServices = () => globalThis.appServices;' }));
      b.onResolve({ filter: /^@clerk\/clerk-react$/ }, () => ({ path: 'clerk', namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `export const useUser = () => ({ user: null, isLoaded: true, isSignedIn: true });
          export const useClerk = () => ({ signOut() {} });
          export const useAuth = () => ({ userId: 'user_1', isLoaded: true, isSignedIn: true, getToken: async () => null });
          export const SignIn = () => null; export const SignUp = () => null; export const UserButton = () => null;`,
      }));
    },
  }],
  define: { 'import.meta.env': '{}', 'process.env.NODE_ENV': '"development"' },
  banner: { js: `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(import.meta.url)});` },
});
writeFileSync(join(work, 'app.mjs'), outputFiles[0].text);
const app = await import(pathToFileURL(join(work, 'app.mjs')));
const { React } = app;
const h = React.createElement;

// ---------- helpers ----------
const wait = () => React.act(() => new Promise((resolve) => setTimeout(resolve, 30)));
const mounted = [];
const render = async (element, onMount) => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = app.createRoot(host);
  await React.act(async () => root.render(element));
  await wait();
  onMount?.(root);
  mounted.push(() => { React.act(() => root.unmount()); host.remove(); });
  return host;
};
const buttons = (host) => [...host.querySelectorAll('button')];
const find = (host, label) => buttons(host).find((b) => (label instanceof RegExp ? label.test(b.textContent.trim()) : b.textContent.trim() === label));
const click = async (element) => {
  assert.ok(element, 'the control to click is on screen');
  await React.act(async () => element.dispatchEvent(new window.MouseEvent('click', { bubbles: true })));
  await wait();
};
const type = async (field, text) => {
  const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set;
  await React.act(async () => {
    set.call(field, text);
    field.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
};

const calls = [];
let editResult = null;
const chutesService = new Proxy({}, {
  get: (_, name) => async (request) => {
    calls.push({ name, request });
    if (name === 'editImage' && editResult) return editResult;
    return new window.Blob([name], { type: name === 'generateVideo' ? 'video/mp4' : 'image/png' });
  },
});
let gallery = [];
const supabaseService = new Proxy({}, {
  get: (_, name) => async () => (name === 'getMediaHistoryByUser' ? gallery : null),
});
const credits = (affordable = true) => ({ credits: 50, dailyCredits: 0, subscriptionTier: 'free', loading: false, canAfford: () => affordable, refetch: async () => {} });
const signedIn = { userId: 'user_1', user: null, isLoaded: true, isSignedIn: true, getToken: async () => null };
const inApp = (child, affordable = true) => h(app.AuthContext.Provider, { value: signedIn },
  h(app.CreditContext.Provider, { value: credits(affordable) },
    h(app.ServicesProvider, { services: { chutesService, supabaseService } }, child)));
const studio = () => render(inApp(h(app.MediaStudio, { settings: {}, isAuthenticated: true, onRequestAuth() {}, userId: 'user_1' })));

const upload = async (host) => {
  await click(find(host, 'Editor'));
  const input = host.querySelector('input[type="file"]');
  Object.defineProperty(input, 'files', { value: [new window.File(['source'], 'a.png', { type: 'image/png' })] });
  await React.act(async () => input.dispatchEvent(new window.Event('change', { bubbles: true })));
  await wait();
  await type(host.querySelector('textarea'), 'make it blue');
};

// ---------- the cases ----------
// ---------- chat helpers ----------
const sent = [];
let charges = 0;
let reply = async () => { throw new Error('The model provider is busy'); };
const chatService = {
  streamChat: (history, ...options) => (async function* stream() {
    sent.push(history.map((m) => [m.role, m.content]));
    let chunks;
    try {
      chunks = await reply(options[6]);
    } catch (error) {
      // Everything but a refusal by our own server has reached the model and is charged.
      if (!(error instanceof app.ApiRefusal)) charges += 1;
      throw error;
    }
    charges += 1;
    yield* chunks;
  })(),
  transcribe: async () => 'what is this',
  cleanTextForTTS: (text) => text,
};
const store = new Proxy({}, {
  get: (_, name) => async () => ({ loadMessages: [], getSessions: [], saveMessage: 'db-1' })[name] ?? null,
});
const chatTree = (database, sessionId, model = app.AVAILABLE_MODELS.find((m) => !/omni|audio/i.test(m.id)).id) => h(app.AuthContext.Provider, { value: signedIn },
  h(app.CreditContext.Provider, { value: credits() },
    h(app.ServicesProvider, { services: { chutesService: chatService, supabaseService: database } },
      h(app.ChatInterface, {
        settings: { provider: 'chutes', model, searchProvider: 'tavily', systemPrompt: '' },
        sessionId, userId: 'user_1', isAuthenticated: true,
        onSessionUpdate() {}, onSwitchSession() {}, onNewSession() {}, onRequestAuth() {}, onUpdateSettings() {},
      }))));
const chat = (database = store, model) => render(chatTree(database, 'chat-1', model));
/** A message table that keeps what it is told, so the saved list can be checked exactly. */
let rows = [];
const textOf = (content) => (typeof content === 'string' ? content : content.find((p) => p.type === 'text')?.text);
const chatDatabase = (preloaded = []) => new Proxy({}, {
  get: (_, name) => async (first, second, third, partial) => {
    if (name === 'loadMessages') return preloaded;
    if (name === 'saveMessage') {
      rows.push({ session: second, message: first, id: `row-${rows.length}-${Math.random()}`, created: Date.now(), text: textOf(first.content), partial });
      return rows.at(-1).id;
    }
    if (name === 'deleteMessagesAfter') rows = rows.filter((row) => !(row.created > second));
    return null;
  },
});
const saved = () => rows.map((row) => row.text);
const onScreen = (host) => [...host.querySelectorAll('.prose')].map((node) => node.textContent.trim());
const lastSent = () => sent.at(-1).filter(([role]) => role !== 'system').map(([, content]) => textOf(content));
const answer = (text) => async () => [{ type: 'content', text }, { type: 'done' }];
// A cancelled stream may simply end, with or without a first chunk.
const untilStopped = (partial) => async (signal) => (async function* stream() {
  if (partial) yield { type: 'content', text: partial };
  await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
})();
const broken = async () => { throw new Error('busy'); };
const dropped = (partial) => async () => (async function* stream() {
  yield { type: 'content', text: partial };
  throw new TypeError('network error');
})();
const refused = async () => { throw new app.ApiRefusal('daily_limit', 'Daily limit reached'); };
const retry = (host, row = -1) => click(buttons(host).filter((b) => b.title === 'Regenerate/Retry').at(row));
const conversation = async () => {
  rows = [];
  sent.length = 0;
  charges = 0;
  const host = await chat(chatDatabase());
  reply = answer('A1');
  await enter(host, 'Q1');
  reply = answer('A2');
  await enter(host, 'Q2');
  return host;
};
const attach = async (host, name, mime) => {
  const input = host.querySelector('input[type="file"]');
  Object.defineProperty(input, 'files', { value: [new window.File(['a'], name, { type: mime })], configurable: true });
  await React.act(async () => input.dispatchEvent(new window.Event('change', { bubbles: true })));
  await wait();
};
const enter = async (host, text) => {
  const box = host.querySelector('textarea');
  await type(box, text);
  await React.act(async () => box.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  await wait();
};
const press = async (key, extra = {}) => {
  await React.act(async () => window.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, ...extra })));
  await wait();
};

/** A database client that records what it is asked to do. */
const database = (rows = [], error = null) => {
  const deleted = [];
  const client = {
    from(table) {
      const query = new Proxy({}, {
        get: (_, name) => {
          if (name === 'then') return (done) => done({ data: rows, error });
          return () => { if (name === 'delete') deleted.push(table); return query; };
        },
      });
      return query;
    },
  };
  const service = new app.SupabaseService({ supabaseUrl: '', supabaseKey: '' });
  service.client = client;
  return { service, deleted };
};

/** A database client that keeps what is inserted and reads it back. */
const recording = () => {
  const inserted = [];
  const { service } = database(inserted);
  const { from } = service.client;
  service.client.from = (table) => new Proxy(from(table), {
    get: (target, key) => key === 'insert' ? (row) => { inserted.push({ ...row, id: 'a' }); return target; } : target[key],
  });
  return { service, inserted };
};

/** The whole app shell, signed in, over a stand-in database. */
const app_ = (handle) => {
  localStorage.setItem('chutes_app_settings', JSON.stringify({ provider: 'chutes', model: app.AVAILABLE_MODELS[0].id }));
  globalThis.appServices = {
    chutesService: chatService,
    supabaseService: new Proxy({}, { get: (_, name) => async () => (await handle(name)) ?? (name === 'loadMessages' ? [] : null) }),
  };
  return render(h(app.AuthContext.Provider, { value: signedIn },
    h(app.CreditContext.Provider, { value: credits() }, h(app.App))));
};

const BIG = () => new window.Blob(['x'.repeat(3_500_000)], { type: 'image/png' });
const PICTURE = 'https://app.test/picture.png';
const fits = (name) => {
  const { request } = calls.filter((c) => c.name === name).at(-1);
  const length = JSON.stringify(request).length;
  assert.ok(length < 4_500_000, `${name} sent ${length} characters`);
};
const uploadBig = async (host) => {
  await click(find(host, 'Editor'));
  const input = host.querySelector('input[type="file"]');
  Object.defineProperty(input, 'files', { value: [new window.File([BIG()], 'big.png', { type: 'image/png' })] });
  await React.act(async () => input.dispatchEvent(new window.Event('change', { bubbles: true })));
  await wait();
  await wait();
  await type(host.querySelector('textarea'), 'make it blue');
};
const fromGallery = async (host) => {
  await click(find(host, 'Editor'));
  await click(find(host, /Pick from Gallery/));
  const picture = [...document.querySelectorAll('img')].find((img) => img.getAttribute('src') === PICTURE);
  await click(picture);
  await wait();
};
const stored = () => {
  gallery = [{ id: 'p1', type: 'image', url: PICTURE, prompt: 'pic', createdAt: 1 }];
  blobs.set(PICTURE, BIG());
};

const stopNormal = async (switchChat, imageOnly = false) => {
  rows = [];
  charges = 0;
  let root;
  const db = chatDatabase();
  const host = await render(chatTree(db, 'first'), (mountedRoot) => { root = mountedRoot; });
  reply = async (signal) => (async function* stream() {
    if (!imageOnly) yield { type: 'content', text: 'first words' };
    yield { type: 'thinking', text: 'notes' };
    yield { type: 'tool_result', result: { type: 'image', mediaItemId: 'pic', url: PICTURE } };
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
  })();
  await enter(host, 'question');
  if (switchChat) await React.act(async () => root.render(chatTree(db, 'second')));
  else await click(find(host, 'Cancel Generation'));
  await wait();
  assert.equal(charges, 1);
  assert.deepEqual(rows.map(({ session, message }) => [session, message.role, message.content]), [
    ['first', 'user', 'question'], ['first', 'assistant', imageOnly ? '' : 'first words'],
  ]);
  assert.equal(rows[1].message.thinking, 'notes');
  assert.deepEqual(rows[1].message.media.map((item) => item.url), [PICTURE]);
  if (switchChat) assert.deepEqual(onScreen(host), []);
  else assert.ok(host.querySelector('img[alt="Generated"]'));
};

const cases = {
  'a credits refusal keeps an earlier retry notice': async () => {
    const host = await conversation();
    reply = refused;
    await enter(host, 'Q3');
    const before = onScreen(host);
    reply = async () => { throw new app.ApiRefusal('insufficient_credits', 'No credits'); };
    await enter(host, 'another question');
    assert.deepEqual(onScreen(host), before);
    assert.equal(host.querySelector('textarea').value, 'another question');
  },

  'Stop saves the partial reply once in the original chat': () => stopNormal(false),
  'switching chats saves the partial reply once in the original chat': () => stopNormal(true),
  // The app keys the chat by session, so switching unmounts it and the request runs on.
  'an answer still arriving after a chat switch is saved to its own chat': async () => {
    rows = [];
    charges = 0;
    let root;
    let finish;
    const db = chatDatabase();
    const tree = (id) => h(app.React.Fragment, { key: id }, chatTree(db, id));
    const host = await render(tree('first'), (mountedRoot) => { root = mountedRoot; });
    reply = async () => (async function* stream() {
      yield { type: 'content', text: 'first words' };
      await new Promise((resolve) => { finish = resolve; });
      yield { type: 'content', text: ', and the rest' };
    })();
    await enter(host, 'question');
    await React.act(async () => root.render(tree('second')));
    finish();
    await wait();
    assert.equal(charges, 1);
    assert.deepEqual(rows.map(({ session, message }) => [session, message.content]), [['first', 'question'], ['first', 'first words, and the rest']]);
    assert.deepEqual(onScreen(host), []);
  },

  'Stop retains a generated picture even without text': () => stopNormal(false, true),

  'partial reply details survive a storage round trip': async () => {
    const { service } = recording();
    const media = [{ id: 'p', type: 'image', url: PICTURE, prompt: 'test', createdAt: 1 }];
    await service.saveMessage({ role: 'assistant', content: 'first words', thinking: 'notes', media }, 'first', 'user_1', true);
    const [loaded] = await service.loadMessages('first', 'user_1');
    assert.equal(loaded.content, 'first words');
    assert.equal(loaded.thinking, 'notes');
    assert.deepEqual(loaded.media, media);
  },

  'gallery times use UTC for both session and user history': async () => {
    process.env.TZ = 'Africa/Nairobi';
    const { service } = database([{ id: 'pic', created_at: '2026-12-26T09:00:00' }]);
    const times = [await service.getMediaHistory('chat-1'), await service.getMediaHistoryByUser('user_1')];
    assert.deepEqual(times.map(([item]) => item.createdAt), Array(2).fill(Date.UTC(2026, 11, 26, 9)));
  },

  'the Animator upload shrinks an oversized source picture': async () => {
    const host = await studio();
    await click(find(host, 'Animator'));
    await click(find(host, /Image-to-Video/));
    const input = host.querySelector('input[type="file"][accept="image/*"]');
    Object.defineProperty(input, 'files', { value: [new window.File([BIG()], 'large.png', { type: 'image/png' })] });
    await React.act(async () => input.dispatchEvent(new window.Event('change', { bubbles: true })));
    await wait();
    await wait();
    const source = host.querySelector('img[alt="Source"]')?.src;
    assert.ok(source?.startsWith('data:image/jpeg') && source.length <= 4_000_000);
  },

  'branching from a notice copies only the conversation': async () => {
    const host = await conversation();
    reply = refused;
    await enter(host, 'Q3');
    assert.match(onScreen(host).at(-1), /^Error:/);
    await click(buttons(host).filter((b) => b.title === 'Branch from here').at(-1));
    await click(find(document.body, 'Start Branch'));
    assert.deepEqual(saved().slice(4), ['Q1', 'A1', 'Q2', 'A2']);
  },

  'a retry refused for credits keeps the question and the new draft': async () => {
    const host = await conversation();
    reply = refused;
    await enter(host, 'Q3');
    await type(host.querySelector('textarea'), 'draft');
    const before = onScreen(host);
    reply = async () => { throw new app.ApiRefusal('insufficient_credits', 'No credits'); };
    await retry(host);
    assert.deepEqual(onScreen(host), before);
    reply = answer('A3');
    await retry(host);
    assert.deepEqual(saved().slice(-2), ['Q3', 'A3']);
    assert.equal(host.querySelector('textarea').value, 'draft');
  },

  'a retry stopped before an answer keeps its notice': async () => {
    const host = await conversation();
    reply = refused;
    await enter(host, 'Q3');
    const before = onScreen(host);
    reply = untilStopped();
    await retry(host);
    await click(find(host, 'Cancel Generation'));
    assert.deepEqual(onScreen(host), before);
    assert.deepEqual(saved(), ['Q1', 'A1', 'Q2', 'A2']);
    reply = answer('A3');
    await retry(host);
    assert.deepEqual(saved().slice(-2), ['Q3', 'A3']);
  },

  'sending a refused draft again clears the previous retry': async () => {
    const host = await conversation();
    reply = refused;
    await enter(host, 'Q3');
    assert.match(onScreen(host).at(-1), /^Error:/);
    reply = answer('A3');
    await enter(host, 'Q3');
    assert.deepEqual(onScreen(host), ['Q1', 'A1', 'Q2', 'A2', 'Q3', 'A3']);
    assert.equal(charges, 3);
  },

  'switching chats before the first chunk leaves no retry in the next chat': async () => {
    let root;
    const host = await render(chatTree(store, 'first'), (mountedRoot) => { root = mountedRoot; });
    reply = untilStopped();
    await enter(host, 'first question');
    assert.ok(find(host, 'Cancel Generation'));
    await React.act(async () => root.render(chatTree(store, 'second')));
    await wait();
    assert.deepEqual(onScreen(host), []);
  },

  'stopping a partial regenerate preserves the original answer': async () => {
    const host = await conversation();
    reply = untilStopped('partial');
    await retry(host);
    assert.equal(onScreen(host).at(-1), 'partial');
    await click(find(host, 'Cancel Generation'));
    assert.deepEqual(saved(), ['Q1', 'A1', 'Q2', 'A2']);
    assert.deepEqual(onScreen(host), saved());
  },

  'a retry of a refused send stopped part-way keeps the partial reply': async () => {
    const host = await conversation();
    reply = refused;
    await enter(host, 'Q3');
    reply = untilStopped('partial');
    await retry(host);
    await click(find(host, 'Cancel Generation'));
    await wait();
    assert.deepEqual(saved(), ['Q1', 'A1', 'Q2', 'A2', 'Q3', 'partial']);
  },

  'a retry replacing an unanswered question keeps the partial reply on Stop': async () => {
    const host = await conversation();
    reply = broken;
    await enter(host, 'Q3');
    reply = untilStopped();
    await retry(host);
    await click(find(host, 'Cancel Generation'));
    assert.deepEqual(saved(), ['Q1', 'A1', 'Q2', 'A2', 'Q3']);
    assert.match(onScreen(host).at(-1), /^Error:/);
    reply = untilStopped('partial');
    await retry(host);
    await click(find(host, 'Cancel Generation'));
    await wait();
    assert.deepEqual(saved(), ['Q1', 'A1', 'Q2', 'A2', 'Q3', 'partial']);
  },

  'a stopped text reply is stored as plain text': async () => {
    const { service, inserted } = recording();
    await service.saveMessage({ role: 'assistant', content: 'first words', thinking: 'notes' }, 'first', 'user_1', true);
    assert.equal(inserted[0].content, 'first words');
  },

  'temporary picture addresses are never stored': async () => {
    const { service, inserted } = recording();
    const temporary = { id: 't', type: 'image', url: 'blob:https://app.test/1', prompt: '', createdAt: 1 };
    const kept = { ...temporary, id: 'k', url: PICTURE };
    await service.saveMessage({ role: 'assistant', content: 'words', media: [temporary] }, 'first', 'user_1', true);
    await service.saveMessage({ role: 'assistant', content: '', media: [temporary, kept] }, 'first', 'user_1', true);
    await service.saveMessage({ role: 'assistant', content: '', media: [temporary] }, 'first', 'user_1', true);
    assert.equal(inserted.length, 2);
    assert.equal(inserted[0].content, 'words');
    assert.deepEqual(inserted[1].content.media, [kept]);
  },

  'branching keeps the picture of a stopped reply': async () => {
    rows = [];
    const host = await render(chatTree(chatDatabase(), 'first'));
    reply = async (signal) => (async function* stream() {
      yield { type: 'tool_result', result: { type: 'image', mediaItemId: 'pic', url: PICTURE } };
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    })();
    await enter(host, 'question');
    await click(find(host, 'Cancel Generation'));
    await wait();
    await click(buttons(host).filter((b) => b.title === 'Branch from here').at(-1));
    await click(find(document.body, 'Start Branch'));
    const copy = rows.at(-1);
    assert.notEqual(copy.session, 'first');
    assert.equal(copy.partial, true, 'saved in the form that carries pictures');
    assert.deepEqual(copy.message.media.map((item) => item.url), [PICTURE]);
  },

  'a reply that reads like the stored format is shown as text': async () => {
    const content = JSON.stringify({ kind: 'partial-reply-v1', text: 'first words', media: [{ id: 'p', type: 'image', url: PICTURE }] });
    const { service } = database([{ id: 'a', role: 'assistant', content, created_at: '2026-12-26T09:00:00' }]);
    const [loaded] = await service.loadMessages('first', 'user_1');
    assert.equal(loaded.content, content);
    assert.equal(loaded.media, undefined);
  },

  'a stored reply with unusable picture data still opens': async () => {
    for (const media of ['not a list', { id: 'p' }, 5, [null]]) {
      const content = { kind: 'partial-reply-v1', text: 'first words', media };
      const { service } = database([{ id: 'a', role: 'assistant', content, created_at: '2026-12-26T09:00:00' }]);
      const loaded = await service.loadMessages('first', 'user_1');
      assert.equal(loaded[0].content, 'first words');
      const host = await chat(chatDatabase(loaded));
      assert.deepEqual(onScreen(host), ['first words']);
    }
  },

  'a dropped connection saves the partial reply once, and Retry replaces it': async () => {
    rows = [];
    charges = 0;
    const host = await chat(chatDatabase());
    reply = dropped('partial');
    await enter(host, 'Q1');
    assert.deepEqual(saved(), ['Q1', 'partial']);
    assert.deepEqual(onScreen(host), ['Q1', 'partial', 'Error: network error']);
    assert.equal(charges, 1);
    reply = answer('A1');
    await retry(host);
    assert.deepEqual(saved(), ['Q1', 'A1']);
    assert.deepEqual(onScreen(host), ['Q1', 'A1']);
  },

  'a connection dropped after a chat switch saves the partial reply to its own chat': async () => {
    rows = [];
    let root;
    let drop;
    const db = chatDatabase();
    const tree = (id) => h(app.React.Fragment, { key: id }, chatTree(db, id));
    const host = await render(tree('first'), (mountedRoot) => { root = mountedRoot; });
    reply = async () => (async function* stream() {
      yield { type: 'content', text: 'partial' };
      await new Promise((resolve) => { drop = resolve; });
      throw new TypeError('network error');
    })();
    await enter(host, 'question');
    await React.act(async () => root.render(tree('second')));
    drop();
    await wait();
    assert.deepEqual(rows.map(({ session, text }) => [session, text]), [['first', 'question'], ['first', 'partial']]);
    assert.deepEqual(onScreen(host), []);
  },

  'a dropped connection keeps a picture that had arrived': async () => {
    rows = [];
    const host = await chat(chatDatabase());
    reply = async () => (async function* stream() {
      yield { type: 'tool_result', result: { type: 'image', mediaItemId: 'pic', url: PICTURE } };
      throw new TypeError('network error');
    })();
    await enter(host, 'question');
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[1].message.media.map((item) => item.url), [PICTURE]);
    assert.ok(host.querySelector('img[alt="Generated"]'));
  },

  'a retried question whose connection drops keeps the partial reply': async () => {
    const host = await conversation();
    reply = broken;
    await enter(host, 'Q3');
    reply = dropped('partial');
    await retry(host);
    assert.deepEqual(saved(), ['Q1', 'A1', 'Q2', 'A2', 'Q3', 'partial']);
  },

  'a regenerate whose connection drops keeps the original answer': async () => {
    const host = await conversation();
    reply = dropped('partial');
    await retry(host);
    assert.deepEqual(saved(), ['Q1', 'A1', 'Q2', 'A2']);
    assert.deepEqual(onScreen(host).slice(0, -1), saved());
  },

  'a refusal part-way saves no partial reply': async () => {
    rows = [];
    const host = await chat(chatDatabase());
    reply = async () => (async function* stream() {
      yield { type: 'content', text: 'partial' };
      throw new app.ApiRefusal('insufficient_credits', 'No credits');
    })();
    await enter(host, 'Q1');
    assert.deepEqual(saved(), ['Q1']);
  },

  'the Image tab generates without choosing a model first': async () => {
    const host = await studio();
    await type(host.querySelector('textarea'), 'a red bicycle');
    await click(find(host, /Generate Image/));
    const sent = calls.find((c) => c.name === 'generateImage').request;
    assert.equal(sent.modelUrl, app.AVAILABLE_IMAGE_MODELS[0].url);
    assert.ok(find(host, app.AVAILABLE_IMAGE_MODELS[0].name), 'the picker names the model');
  },

  'Text-to-Video starts on a model that works': async () => {
    const host = await studio();
    await click(find(host, 'Animator'));
    await click(find(host, /Text-to-Video/));
    assert.ok(!host.textContent.includes('Coming Soon'), 'the unavailable model is not selected');
    await type(host.querySelector('textarea'), 'clouds moving');
    await click(find(host, /Animate Video|Generate Video/));
    const sent = calls.find((c) => c.name === 'generateVideo').request;
    assert.equal(app.AVAILABLE_VIDEO_MODELS.find((m) => m.id === sent.modelId).disabled, undefined);
  },

  'Export PNG in the export dialog draws the picture': async () => {
    const host = await render(inApp(h(app.PhotoshopEditor, { initialImageUrl: 'data:image/png;base64,AAAA', isAuthenticated: true, onRequestAuth() {}, userId: 'user_1' })));
    await click(find(host, 'Export'));
    await click(find(document.body, /^(Export|Download)( as)? PNG/i));
    const file = exported.at(-1);
    assert.deepEqual([file.width, file.height], [800, 600], 'the file has the size of the open picture');
    assert.equal(file.pictures, 1, 'the picture is in the file');
  },

  'the Knowledge Base does not send the placeholder as a key': async () => {
    const embed = async (apiKey) => {
      requests.length = 0;
      await new app.KnowledgeBaseService({ apiKey }).embedRequest('hello');
      return requests.find((r) => r.url === '/api/chutes').body.userKey;
    };
    assert.equal(await embed('internal'), undefined);
    assert.equal(await embed('their-own-key'), 'their-own-key', 'a real key is still passed on');
  },

  'every upgrade button opens pricing': async () => {
    const opened = [];
    const listen = (event) => opened.push(event.detail);
    window.addEventListener('open-view', listen);
    const nothing = () => {};
    const menu = { isOpen: true, onClose: nothing, isHoverPointer: true, fileInputRef: { current: null }, isAuthenticated: true, userId: 'user_1', subscriptionTier: 'free', chatMode: 'brand', onToggleBrandTools: nothing, onRequestAuth: nothing };

    const credit = await render(inApp(h(app.CreditAwareButton, { action: 'image', model: 'x', onClick: nothing }, 'Generate'), false));
    await click(find(credit, /Need Credits/));
    assert.deepEqual(opened.splice(0), ['pricing'], '"Need Credits"');

    const quick = await render(inApp(h(app.ChatQuickToolsMenu, menu)));
    await click(find(quick, /Brand/));
    assert.deepEqual(opened.splice(0), ['pricing'], 'the quick tools menu');

    const composer = await render(inApp(h(app.ChatComposer, {
      ...menu, settings: { model: 'x' }, isQuickToolsOpen: false, setIsQuickToolsOpen: nothing, brandToolsEnabled: true,
      onFileSelect: nothing, attachment: null, inputValue: '', setInputValue: nothing, textareaRef: { current: null },
      isLoading: false, canAfford: () => true, onSend: nothing, isRecording: false, onVoiceInput: nothing,
    })));
    const locked = buttons(composer).find((b) => b.querySelector('.bg-amber-500'));
    await click(locked);
    assert.deepEqual(opened.splice(0), ['pricing'], 'the brand tools button beside the message box');
    window.removeEventListener('open-view', listen);
  },

  'Edit Again sends the picture, not an address only this tab can read': async () => {
    const host = await studio();
    await click(find(host, 'Editor'));
    const input = host.querySelector('input[type="file"]');
    Object.defineProperty(input, 'files', { value: [new window.File(['source'], 'a.png', { type: 'image/png' })] });
    await React.act(async () => input.dispatchEvent(new window.Event('change', { bubbles: true })));
    await wait();
    await type(host.querySelector('textarea'), 'make it blue');
    await click(find(host, 'Apply Edits'));
    await click(find(host, /^Edit Again/));
    await click(find(host, 'Apply Edits'));
    const [, second] = calls.filter((c) => c.name === 'editImage');
    assert.equal(second.request.image_b64, `data:image/png;base64,${Buffer.from('editImage').toString('base64')}`);
  },

  'Lip Sync is not offered': async () => {
    gallery = [{ id: 'v1', type: 'video', url: 'https://app.test/v.mp4', prompt: 'clip', createdAt: 1 }];
    const host = await studio();
    await click(find(host, 'Animator'));
    assert.ok(!find(host, /Lip Sync/), 'no Lip Sync tool');
    await click(find(host, /Text-to-Video/));
    await type(host.querySelector('textarea'), 'waves');
    await click(find(host, /Animate Video|Generate Video/));
    assert.ok(host.textContent.includes('Extend Video'), 'the finished video is on screen');
    assert.ok(!find(host, /Lip Sync/), 'no Lip Sync action on a finished video');
    await click(find(host, 'Gallery'));
    await click(host.querySelector('.cursor-pointer.aspect-square'));
    assert.ok(find(document.body, /Capture Frame/), 'the saved video is open');
    assert.ok(!find(document.body, /Lip Sync/), 'no Lip Sync action on a saved video');
    assert.ok(!app.NORMAL_CHAT_APP_FEATURES_CONTEXT.includes('Lip Sync'), 'the assistant no longer points users to it');
  },

  'CI builds the whole app': async () => {
    const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
    const step = workflow.slice(workflow.indexOf('- name: Build'));
    assert.match(step, /VITE_CLERK_PUBLISHABLE_KEY: pk_test_\w+/, 'without a key the build leaves the app out');
  },

  'message times saved in UTC are not read as local time': async () => {
    process.env.TZ = 'Africa/Nairobi';
    const row = (created_at) => ({ id: 1, role: 'user', content: 'hi', created_at });
    const { service } = database([row('2026-12-26T09:00:00'), row('2026-12-26T09:00:00+00:00')]);
    const times = (await service.loadMessages('chat-1')).map((m) => m.timestamp);
    assert.deepEqual(times, [Date.UTC(2026, 11, 26, 9), Date.UTC(2026, 11, 26, 9)]);
  },

  'deleting a chat keeps its images and videos': async () => {
    const { service, deleted } = database();
    await service.deleteSession('chat-1');
    assert.deepEqual(deleted, ['messages', 'chat_sessions']);
  },

  'Retry on an error bubble resends the question': async () => {
    reply = async () => { throw new Error('The model provider is busy'); };
    sent.length = 0;
    const host = await chat();
    await enter(host, 'hello there');
    assert.ok(host.textContent.includes('The model provider is busy'), 'the error is shown');
    await click(buttons(host).filter((b) => b.title === 'Regenerate/Retry').at(-1));
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1].at(-1), ['user', 'hello there']);
  },

  'Enter does nothing while an answer is streaming': async () => {
    sent.length = 0;
    reply = () => new Promise(() => {});
    const host = await chat();
    await enter(host, 'first');
    await enter(host, 'second');
    reply = async () => { throw new Error('busy'); };
    assert.equal(sent.length, 1);
  },

  'a voice message that is not sent leaves the chat usable': async () => {
    const host = await chat();
    const input = host.querySelector('input[type="file"]');
    Object.defineProperty(input, 'files', { value: [new window.File(['a'], 'a.mp3', { type: 'audio/mpeg' })] });
    await React.act(async () => input.dispatchEvent(new window.Event('change', { bubbles: true })));
    await wait();
    const mic = () => buttons(host).find((b) => b.title === 'Voice Input');
    await click(mic());
    await click(mic());
    assert.match(host.textContent, /can't take audio input/);
    assert.ok(buttons(host).some((b) => b.title === 'Delete message'), 'the chat is no longer busy');
  },

  'Undo goes back one step at a time': async () => {
    let history;
    const Probe = () => { history = app.useHistory(); return null; };
    await render(h(Probe));
    const step = async (run) => { let result; await React.act(async () => { result = run(); }); return result?.[0].name; };
    const layers = (name) => [{ name, visible: true, opacity: 1 }];
    await step(() => history.pushSnapshot(layers('start'), 'one'));
    await step(() => history.pushSnapshot(layers('after first edit'), 'two'));
    assert.equal(await step(() => history.undo(layers('after second edit'))), 'after first edit');
    assert.equal(await step(() => history.undo(layers('after first edit'))), 'start');
    assert.equal(await step(() => history.redo()), 'after first edit');
    assert.equal(await step(() => history.redo()), 'after second edit');
    assert.equal(history.canRedo, false);
  },

  'a deleted layer comes back with Undo': async () => {
    const host = await render(inApp(h(app.PhotoshopEditor, { initialImageUrl: 'data:image/png;base64,AAAA', isAuthenticated: true, onRequestAuth() {}, userId: 'user_1' })));
    assert.match(host.textContent, /1 layers/);
    await press('Delete');
    assert.match(host.textContent, /0 layers/);
    await press('z', { ctrlKey: true });
    assert.match(host.textContent, /1 layers/);
  },

  'a chat list that fails to load is not replaced by a new empty chat': async () => {
    const { service } = database(null, { message: 'offline' });
    await assert.rejects(service.getSessions('user_1'), 'the failure reaches the app');
    const made = [];
    let fail = true;
    const sessionsStore = new Proxy({}, {
      get: (_, name) => async () => {
        if (name === 'getSessions') {
          if (fail) throw new Error('offline');
          return [{ id: 'chat-1', title: 'My old chat', updatedAt: 1, preview: '' }];
        }
        if (name === 'upsertSession') made.push(name);
        return name === 'loadMessages' ? [] : null;
      },
    });
    globalThis.appServices = { chutesService: chatService, supabaseService: sessionsStore };
    const host = await render(h(app.AuthContext.Provider, { value: signedIn },
      h(app.CreditContext.Provider, { value: credits() }, h(app.App))));
    assert.match(host.textContent, /Your chats did not load/);
    assert.equal(made.length, 0, 'no chat was created');
    fail = false;
    await click(find(host, 'Try again'));
    assert.ok(!host.textContent.includes('Your chats did not load'));
    await click(buttons(host).find((b) => b.title === 'Open sidebar'));
    assert.match(document.body.textContent, /My old chat/);
    assert.equal(made.length, 0, 'still no new chat');
  },

  'the settings screen has no outdated sync line': async () => {
    const source = readFileSync('components/AccountSettingsModal.tsx', 'utf8');
    assert.ok(!/sync active/i.test(source));
  },

  'an image that does not load is reported, not sent': async () => {
    const host = await studio();
    await upload(host);
    await click(find(host, 'Apply Edits'));
    for (const url of blobs.keys()) missing.add(url);
    await click(find(host, /^Edit Again/));
    assert.match(host.textContent, /Failed to load image for editing/);
  },

  'Edit Again shrinks a picture that is too big for the proxy': async () => {
    const real = window.HTMLCanvasElement.prototype.toDataURL;
    window.HTMLCanvasElement.prototype.toDataURL = (kind) => `data:${kind || 'image/png'};base64,small`;
    editResult = new window.Blob(['x'.repeat(3_500_000)], { type: 'image/png' });
    const host = await studio();
    await upload(host);
    await click(find(host, 'Apply Edits'));
    await click(find(host, /^Edit Again/));
    await wait();
    await click(find(host, 'Apply Edits'));
    window.HTMLCanvasElement.prototype.toDataURL = real;
    editResult = null;
    const [, second] = calls.filter((c) => c.name === 'editImage');
    assert.ok(second.request.image_b64.length < 4_500_000, `sent ${second.request.image_b64.length} characters`);
  },

  'Retry after a failed regenerate replaces that answer': async () => {
    const host = await conversation();
    reply = broken;
    await retry(host);
    reply = answer('A2 again');
    await retry(host);
    assert.deepEqual(saved(), ['Q1', 'A1', 'Q2', 'A2 again']);
    assert.deepEqual(onScreen(host), ['Q1', 'A1', 'Q2', 'A2 again']);
    assert.deepEqual(lastSent(), ['Q1', 'A1', 'Q2']);
    assert.equal(charges, 4);
  },

  'Retry after a failed edit sends the edit': async () => {
    const host = await conversation();
    reply = broken;
    await click(buttons(host).find((b) => b.title === 'Edit'));
    await type([...document.querySelectorAll('textarea')].find((t) => t.value === 'Q1'), 'Q1 edited');
    await click(find(document.body, 'Save & Resend'));
    reply = answer('B1');
    await retry(host);
    assert.deepEqual(saved(), ['Q1 edited', 'B1']);
    assert.deepEqual(onScreen(host), ['Q1 edited', 'B1']);
    assert.deepEqual(lastSent(), ['Q1 edited']);
    assert.equal(charges, 4);
  },

  'Retry after a refused send sends that message once': async () => {
    const host = await conversation();
    const box = () => host.querySelector('textarea');
    reply = refused;
    await enter(host, 'Q3');
    assert.equal(box().value, 'Q3', 'the draft is restored');
    assert.equal(charges, 2);
    reply = answer('A3');
    await retry(host);
    assert.deepEqual(saved(), ['Q1', 'A1', 'Q2', 'A2', 'Q3', 'A3']);
    assert.deepEqual(onScreen(host), ['Q1', 'A1', 'Q2', 'A2', 'Q3', 'A3']);
    assert.deepEqual(lastSent(), ['Q1', 'A1', 'Q2', 'A2', 'Q3']);
    assert.equal(charges, 3);
    assert.equal(box().value, '', 'the sent draft is gone');

    reply = refused;
    await enter(host, 'Q4');
    await type(box(), 'something else');
    reply = answer('A4');
    await retry(host);
    assert.deepEqual(saved().slice(-2), ['Q4', 'A4']);
    assert.equal(box().value, 'something else', 'a new draft is left alone');
    assert.equal(charges, 4);
  },

  'Retry after an unsupported attachment asks nothing else': async () => {
    const host = await conversation();
    await attach(host, 'a.mp3', 'audio/mpeg');
    await enter(host, 'listen');
    await retry(host);
    assert.equal(sent.length, 2, 'nothing more was sent');
    assert.equal(charges, 2);
    assert.deepEqual(saved(), ['Q1', 'A1', 'Q2', 'A2']);
    assert.deepEqual(onScreen(host), ['Q1', 'A1', 'Q2', 'A2', "Error: This model can't take audio input — pick another model."]);
    assert.equal(host.querySelector('textarea').value, 'listen');
    assert.ok(host.textContent.includes('a.mp3'), 'the attachment is still there');
  },

  'Retry on an old notice deletes nothing added since': async () => {
    // A new send clears notices now. Seed the older history explicitly.
    const history = ['Q1', 'A1', 'Q2', 'A2', 'Error: busy', 'Q3', 'A3'];
    const messages = history.map((content, i) => ({
      id: content, content, timestamp: i + 1, role: content.startsWith('Q') ? 'user' : 'assistant',
    }));
    Object.assign(messages[4], { role: 'system', isError: true, retry: { text: 'Q1', attachment: null, from: 1 } });
    rows = messages.filter((m) => !m.isError).map((m) => ({ text: m.content, created: m.timestamp }));
    charges = 0;
    const host = await chat(chatDatabase(messages));
    reply = answer('A1 again');
    await retry(host, 4);
    assert.deepEqual(saved(), ['Q1', 'A1', 'Q2', 'A2', 'Q3', 'A3', 'Q1', 'A1 again']);
    assert.deepEqual(onScreen(host), saved());
    assert.equal(charges, 1);
  },

  'a notice with nothing to resend does nothing': async () => {
    sent.length = 0;
    const message = (role, content, timestamp) => ({ id: content, role, content, timestamp });
    const host = await chat(chatDatabase([message('user', 'Q', 1), message('assistant', 'A', 2), message('system', 'Error: x', 3)]));
    reply = answer('unwanted');
    await retry(host);
    assert.equal(sent.length, 0);
    assert.deepEqual(onScreen(host), ['Q', 'A', 'Error: x']);
  },

  'the microphone is off while an answer is streaming': async () => {
    const nothing = () => {};
    const composer = async (isLoading, isRecording) => {
      const host = await render(inApp(h(app.ChatComposer, {
        isOpen: false, isAuthenticated: true, userId: 'user_1', subscriptionTier: 'free', chatMode: 'chat', onRequestAuth: nothing,
        settings: { model: 'x' }, isQuickToolsOpen: false, setIsQuickToolsOpen: nothing, brandToolsEnabled: false, fileInputRef: { current: null },
        onFileSelect: nothing, attachment: null, inputValue: '', setInputValue: nothing, textareaRef: { current: null },
        isLoading, canAfford: () => true, onSend: nothing, isRecording, onVoiceInput: nothing,
      })));
      return buttons(host).find((b) => b.title === 'Voice Input').disabled;
    };
    assert.equal(await composer(true, false), true);
    assert.equal(await composer(true, true), false, 'a recording can still be stopped');
    assert.equal(await composer(false, false), false);
  },

  'New chat after a failed load clears the error and saves no empty chat': async () => {
    const made = [];
    const shell = await app_(async (name) => {
      if (name === 'getSessions') throw new Error('offline');
      if (name === 'upsertSession') made.push(name);
    });
    await click(buttons(shell).find((b) => b.title === 'Open sidebar'));
    await click(find(shell, /New Chat/));
    await click(find(shell, /New Chat/));
    assert.ok(!shell.textContent.includes('Your chats did not load'));
    assert.equal(made.length, 0, 'nothing saved yet');
    reply = answer('hello');
    await enter(shell, 'first words');
    assert.ok(made.length > 0, 'the chat is saved once used');
  },

  'a chat that cannot be deleted stays and says so': async () => {
    const said = [];
    globalThis.alert = (text) => said.push(text);
    globalThis.confirm = () => true;
    const shell = await app_(async (name) => {
      if (name === 'getSessions') return [{ id: 'chat-1', title: 'Keep me', updatedAt: 1, preview: '' }];
      if (name === 'deleteSession') return false;
    });
    await click(buttons(shell).find((b) => b.title === 'Open sidebar'));
    await click(buttons(shell).find((b) => b.querySelector('[class*="lucide-trash"]')));
    globalThis.alert = () => {};
    assert.match(said.join(), /Could not delete this chat/);
    assert.match(shell.textContent, /Keep me/);
  },

  'an uploaded picture is shrunk before Edit sends it': async () => {
    const host = await studio();
    await uploadBig(host);
    await click(find(host, 'Apply Edits'));
    fits('editImage');
  },

  'a gallery picture is shrunk before Edit and Animate send it': async () => {
    stored();
    const host = await studio();
    const openItem = async () => {
      await click(find(host, 'Gallery'));
      await click(host.querySelector('.cursor-pointer.aspect-square'));
    };
    await openItem();
    await click(find(document.body, 'Edit'));
    await wait();
    await type(host.querySelector('textarea'), 'make it blue');
    await click(find(host, 'Apply Edits'));
    fits('editImage');
    await openItem();
    await click(find(document.body, 'Animate'));
    await wait();
    await type(host.querySelector('textarea'), 'move');
    await click(find(host, /Animate Video|Generate Video/));
    fits('generateVideo');
  },

  'the gallery picker shrinks the picture and reports one that does not load': async () => {
    stored();
    const host = await studio();
    await fromGallery(host);
    await type(host.querySelector('textarea'), 'make it blue');
    await click(find(host, 'Apply Edits'));
    fits('editImage');
    missing.add(PICTURE);
    await fromGallery(host);
    assert.match(host.textContent, /Failed to load image for editing/);
  },

  'a picture the canvas cannot hold is refused with a reason': async () => {
    window.HTMLCanvasElement.prototype.toDataURL = () => 'data:,';
    const host = await studio();
    await uploadBig(host);
    assert.match(host.textContent, /too large to send/);
    await click(find(host, 'Apply Edits'));
    assert.equal(calls.filter((c) => c.name === 'editImage').length, 0);
  },

  'Edit and Retry keep what was attached': async () => {
    const message = (role, content, timestamp) => ({ id: `${role}-${timestamp}`, role, content, timestamp });
    const withFile = (kind, url) => [message('user', [{ type: 'text', text: 'what is this' }, { type: kind, [kind]: { url } }], 1), message('assistant', 'A', 2)];
    const vision = app.AVAILABLE_MODELS.find((m) => app.getModelCaps('chutes', m.id).vision).id;
    sent.length = 0;
    reply = answer('seen');
    const picture = await chat(chatDatabase(withFile('image_url', 'data:image/png;base64,AAAA')), vision);
    await click(buttons(picture).find((b) => b.title === 'Edit'));
    await type([...document.querySelectorAll('textarea')].find((t) => t.value === 'what is this'), 'and this');
    await click(find(document.body, 'Save & Resend'));
    assert.deepEqual(sent.at(-1).at(-1)[1].map((part) => part.type), ['text', 'image_url']);
    while (mounted.length) mounted.pop()();
    for (const [kind, url, word] of [['audio_url', 'data:audio/mpeg;base64,AAAA', 'audio'], ['video_url', 'data:video/mp4;base64,AAAA', 'video']]) {
      sent.length = 0;
      const host = await chat(chatDatabase(withFile(kind, url)));
      await retry(host);
      assert.equal(sent.length, 0, `the ${word} was not silently dropped`);
      assert.match(host.textContent, new RegExp(`can't take ${word} input`));
      while (mounted.length) mounted.pop()();
    }
  },

  'chat list times saved in UTC are not read as local time': async () => {
    process.env.TZ = 'Africa/Nairobi';
    const { service } = database([{ id: 'c', updated_at: '2026-12-26T09:00:00' }]);
    assert.equal((await service.getSessions('user_1'))[0].updatedAt, Date.UTC(2026, 11, 26, 9));
  },
};

let failed = 0;
for (const [name, run] of Object.entries(cases)) {
  calls.length = 0;
  missing.clear();
  localStorage.clear();
  blobs.delete('https://app.test/picture.png');
  window.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/jpeg;base64,small';
  gallery = [];
  try {
    await run();
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${String(error.message).split('\n')[0]}`);
  }
  while (mounted.length) mounted.pop()();
}
rmSync(work, { recursive: true, force: true });
console.log(`tools_smoke: ${Object.keys(cases).length - failed}/${Object.keys(cases).length} passed`);
process.exit(failed ? 1 : 0);