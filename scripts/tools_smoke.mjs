#!/usr/bin/env node
/* global process, console, setTimeout, Response, Buffer, URL, document */
/**
 * Tool tests: the real components in a simulated page (jsdom), with a fake AI service and
 * fake storage. One case per tool that used to fail as shipped. No network, no keys.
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

/** Results are blob: addresses, readable only inside the page that made them. */
const blobs = new Map();
URL.createObjectURL = (blob) => {
  const url = `blob:https://app.test/${blobs.size + 1}`;
  blobs.set(url, blob);
  return url;
};
URL.revokeObjectURL = () => {};
const requests = [];
globalThis.fetch = window.fetch = async (input, init) => {
  const url = String(input);
  if (blobs.has(url)) return { ok: true, blob: async () => blobs.get(url) };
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
      export { AVAILABLE_IMAGE_MODELS, AVAILABLE_VIDEO_MODELS, NORMAL_CHAT_APP_FEATURES_CONTEXT } from './types';
    `,
  },
  bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'error', jsx: 'automatic',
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
const render = async (element) => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = app.createRoot(host);
  await React.act(async () => root.render(element));
  await wait();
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
const chutesService = new Proxy({}, {
  get: (_, name) => async (request) => {
    calls.push({ name, request });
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

// ---------- the cases ----------
const cases = {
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
};

let failed = 0;
for (const [name, run] of Object.entries(cases)) {
  calls.length = 0;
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
