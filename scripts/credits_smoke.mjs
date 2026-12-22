#!/usr/bin/env node
/* global process, console, fetch, AbortController, Headers, Request, Response, ReadableStream, TransformStream, TextEncoder, Buffer */
/**
 * Credit tests: the app's own services and hooks call the real api/ handlers, which charge
 * and refund through the repo's own SQL in an in-process Postgres (PGlite). Only the AI and
 * search providers are fake. No network, no keys.
 *
 * The whole list runs on two databases: just after server_side_credits.sql, and after
 * server_only_credit_changes.sql with every file applied twice.
 *
 * Usage: node scripts/credits_smoke.mjs
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { createDatabase, HOSTED, PAYMENTS, readSql, runAs } from './test_database.mjs';

const CREDITS = readSql('supabase/migrations/server_side_credits.sql');
const SERVER_ONLY = readSql('supabase/migrations/server_only_credit_changes.sql');
const DATABASE_URL = 'http://database.test';
const DAILY_LIMIT = 1000;
const work = mkdtempSync(join(tmpdir(), 'credits-'));
let db;

// ---------- the app and the handlers ----------
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
Object.assign(process.env, {
  CLERK_JWT_KEY: publicKey.export({ type: 'spki', format: 'pem' }),
  SUPABASE_URL: DATABASE_URL, SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  CHUTES_API_KEY: 'platform-chutes', OPENROUTER_API_KEY: 'platform-openrouter',
  TAVILY_API_KEY: 'platform-tavily', BRAVE_API_KEY: 'platform-brave',
});
delete process.env.CLERK_SECRET_KEY;

/** A session token, as issued to the site `azp`. */
const token = (sub, azp = 'https://create.gashotech.com') => {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const text = `${encode({ alg: 'RS256', kid: 'test', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })}.${encode({ sub, azp, iss: 'https://test.clerk.accounts.dev', iat: now - 10, nbf: now - 10, exp: now + 3600 })}`;
  return `${text}.${sign('RSA-SHA256', Buffer.from(text), privateKey).toString('base64url')}`;
};

const load = async (name, options) => {
  const { outputFiles } = await build({ bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'error',
    define: { 'import.meta.env': '{}' }, banner: { js: `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(import.meta.url)});` }, ...options });
  const file = join(work, `${name}.mjs`);
  writeFileSync(file, outputFiles[0].text);
  return import(pathToFileURL(file));
};
const HANDLERS = ['chutes', 'search', 'openrouter'];
const source = Object.fromEntries(HANDLERS.map((name) => [name, readFileSync(`api/${name}.ts`, 'utf8')]));
const loadHandlers = async (label, edit = (text) => text) => Object.fromEntries(await Promise.all(HANDLERS.map(async (name) =>
  [`/api/${name}`, await load(`${label}-${name}`, { stdin: { contents: edit(source[name]), resolveDir: 'api', loader: 'ts' } })])));

const main = await loadHandlers('main');
/** A second server instance, which also gives up on a slow provider after 1.5 seconds. */
const impatient = await loadHandlers('impatient', (text) => text.replace(/55_000|15_000/, '1_500'));
let api = main;

const app = await load('app', { stdin: { resolveDir: '.', loader: 'ts', contents: `
  export * from './types';
  export { ChutesService } from './services/chutes';
  export { OpenRouterService } from './services/openrouter';
  export { SearchAgent } from './services/searchAgent';
  export { createBrandStudioToolRuntime } from './services/brandStudioToolRuntime';
  export { AI_ACTION_MODELS } from './services/aiPhotoService';
  export { setAuthTokenGetter } from './services/authToken';
  export { getCreditCost } from './services/creditCosts';
  export { useChatSendMessage } from './components/chat/hooks/useChatSendMessage';
  export { useMediaHandlers } from './components/media/hooks/useMediaHandlers';
  export { createElement } from 'react';
  export { renderToString } from 'react-dom/server';` } });

/** Calls a hook outside a page and returns what it returns. */
const useHook = (hook, props) => {
  let result;
  app.renderToString(app.createElement(() => { result = hook(props); return null; }));
  return result;
};

// ---------- the outside world ----------
const chunk = (delta, extra) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, ...extra }] })}\n\n`;
const DONE = 'data: [DONE]\n\n';
/** A streamed chat answer. Ends with a dropped connection when a part is an Error. */
const stream = (...parts) => new Response(new ReadableStream({
  pull(controller) {
    const part = parts.shift();
    if (part === undefined) controller.close();
    else if (part instanceof Error) controller.error(part);
    else controller.enqueue(new TextEncoder().encode(part));
  },
}), { headers: { 'Content-Type': 'text/event-stream' } });
/** A streamed chat answer that sends one part and then stays open. */
const waiting = (part) => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(part)); } }),
  { headers: { 'Content-Type': 'text/event-stream' } });
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

const isChat = (url) => url.endsWith('/chat/completions');
const works = (url) => {
  if (isChat(url)) return stream(chunk({ content: 'Hello' }), DONE);
  if (/tavily|brave/.test(url)) return json({ results: [{ title: 'T', url: 'https://a.test', content: 'C', score: 1 }], web: { results: [{ title: 'T', url: 'https://a.test', description: 'C' }] } });
  if (url.endsWith('/embeddings')) return json({ data: [{ embedding: [0] }] });
  if (url.endsWith('/stt/whisper')) return json({ text: 'spoken words' });
  return new Response('file-bytes', { headers: { 'Content-Type': 'image/png' } });
};
let provider;
let providerCalls;
let databaseFetch;

/** Waits like a real connection: aborting the request ends it. */
const withSignal = (promise, signal) => new Promise((resolve, reject) => {
  const abort = () => reject(signal.reason);
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort, { once: true });
  Promise.resolve(promise).then(resolve, reject);
});

const rpc = async (url, init) => {
  if (init.headers.Authorization !== 'Bearer service-key') return json({}, 401);
  const args = JSON.parse(init.body);
  const keys = Object.keys(args);
  const name = url.split('/').pop();
  const [row] = await runAs(db, 'service_role', undefined,
    `SELECT ${name}(${keys.map((key, i) => `${key} => $${i + 1}`)}) AS result`, Object.values(args));
  return json(row.result);
};

let nextIp = 0;
globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  if (url.startsWith('/api/')) {
    const method = init.method || 'GET';
    // Stopping a request ends it for the browser at once. The server may still finish it.
    const response = await withSignal(api[url.split('?')[0]][method](new Request(`http://app.test${url}`, {
      ...init, signal: undefined, headers: { ...init.headers, 'x-forwarded-for': `10.0.0.${nextIp++}` } })), init.signal);
    return init.signal ? new Response(response.body.pipeThrough(new TransformStream(), { signal: init.signal }), response) : response;
  }
  if (url.startsWith(DATABASE_URL)) return databaseFetch(url, init);
  if (url === 'https://openrouter.ai/api/v1/models') return json({ data: [{ id: 'free/model:free', supported_parameters: ['tools'] }] });
  providerCalls.push({ url, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
  return withSignal(provider(url, init), init.signal);
};

// The browser waits 1-8 seconds between retries. Shorten that here.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms >= 1000 && ms < 1400 || ms > 1600 && ms < 15_000 ? 1 : ms, ...rest);

const stored = {};
globalThis.localStorage = { getItem: (key) => stored[key] ?? null, setItem: (key, value) => { stored[key] = value; }, removeItem: (key) => { delete stored[key]; } };
let alerts;
globalThis.alert = (text) => alerts.push(text);

// ---------- helpers ----------
const waitFor = async (ready) => {
  for (let i = 0; i < 1000 && !ready(); i += 1) await new Promise((resolve) => realSetTimeout(resolve, 5));
  assert.ok(ready(), 'gave up waiting');
};
const rows = async (sql, params) => (await db.query(sql, params)).rows;
const account = async (user) => (await rows('SELECT credits, daily_credits AS daily FROM users WHERE id = $1', [user]))[0];
const setCredits = (user, credits, daily = 0, tier = 'free') =>
  db.query('UPDATE users SET credits = $2, daily_credits = $3, subscription_tier = $4, last_credit_reset = now() WHERE id = $1', [user, credits, daily, tier]);
const ledger = (user) => rows(`SELECT id, amount, action, model_used AS model, metadata FROM credits_log WHERE user_id = $1 AND amount <> 0 ORDER BY created_at, amount`, [user]);
const signIn = async (user) => {
  await runAs(db, 'authenticated', user, 'SELECT sync_user_profile($1, $2)', [user, `${user}@example.test`]);
  app.setAuthTokenGetter(async () => token(user));
};
const post = (route, body, headers) => fetch(`/api/${route}`, { method: 'POST', body: JSON.stringify(body),
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token(post.user)}`, ...headers } });
const CHAT_URL = 'https://llm.chutes.ai/v1/chat/completions';
const chatRequest = (extra) => ({ targetUrl: CHAT_URL, body: { model: 'm', messages: [], stream: true }, ...extra });

/** Every charge has exactly one refund that names it, and no refund stands alone. */
const assertAllRefunded = async (user, label) => {
  const entries = await ledger(user);
  const charges = entries.filter((row) => row.amount < 0);
  const refunds = entries.filter((row) => row.action === 'refund');
  assert.ok(charges.length > 0, `${label}: was charged first`);
  assert.deepEqual(refunds.map((row) => row.metadata.refund_of).sort(), charges.map((row) => row.id).sort(), `${label}: one refund per charge`);
};

// ---------- the tools, called the way the app calls them ----------
const chutes = new app.ChutesService('internal');
const openrouter = new app.OpenRouterService('');
const say = async (service, model, search, tools) => {
  let text = '';
  for await (const part of service.streamChat([{ role: 'user', content: 'hi' }], '', model, search, tools)) {
    if (part.type === 'content') text += part.text;
    if (part.type === 'tool_result' && part.result.type === 'error') throw new Error(part.result.message);
  }
  if (!text) throw new Error('no answer');
};
const brand = (user) => app.createBrandStudioToolRuntime({ chutesService: chutes, subscriptionTier: 'plus', userId: user, sessionId: 's',
  supabaseService: { saveMediaItem: async () => {}, getMediaHistory: async () => [] } });
const brandTool = async (user, name, args) => {
  const result = await brand(user).executeTool(name, args);
  if (result.type === 'error') throw new Error(result.message);
};
const IMAGE = 'data:image/png;base64,AAAA';
const EDIT = app.AVAILABLE_EDIT_MODELS[0];
const cost = app.getCreditCost;
const VIDEOS = app.AVAILABLE_VIDEO_MODELS.filter((model) => !model.disabled);

/** name: [ledger action, price shown in the app, call] */
const TOOLS = {
  'chat (Chutes)': ['chat', cost('chat', 'Qwen/Qwen3-32B-TEE'), () => say(chutes, 'Qwen/Qwen3-32B-TEE')],
  'chat (OpenRouter)': ['chat', cost('chat', 'free/model:free'), () => say(openrouter, 'free/model:free')],
  'Magic Enhance': ['chat', 1, async () => { if (!await chutes.enhancePrompt('p')) throw new Error('no answer'); }],
  ...Object.fromEntries(app.AVAILABLE_IMAGE_MODELS.map((model) => [`image (${model.id})`,
    ['image', cost('image', model.id), () => chutes.generateImage({ prompt: 'p', modelUrl: model.url, modelId: model.id })]])),
  edit: ['edit', cost('edit', EDIT.id), () => chutes.editImage({ prompt: 'p', image_b64: IMAGE, modelUrl: EDIT.url })],
  'edit (remove background)': ['edit', cost('edit', 'remove_bg'), () => chutes.editImageAdvanced({ prompt: '', image_b64: IMAGE, modelUrl: EDIT.url, editMode: 'remove_bg' })],
  'edit (upscale)': ['edit', cost('edit', 'upscale'), () => chutes.editImageAdvanced({ prompt: '', image_b64: IMAGE, modelUrl: EDIT.url, editMode: 'upscale' })],
  ...Object.fromEntries(VIDEOS.map((model) => [`video (${model.id})`,
    ['video', cost('video', model.id), () => chutes.generateVideo({ prompt: 'p', image: IMAGE, modelUrl: model.url, modelId: model.id, ltx25Params: { settings: {} } })]])),
  'lip sync': ['video', cost('video', 'musetalk'), () => chutes.generateLipSync({ audio_input: IMAGE, video_input: IMAGE })],
  'Brand Studio image': ['image', cost('image', 'qwen-image-2512'), (user) => brandTool(user, 'generate_image', { prompt: 'p' })],
  'Brand Studio edit': ['edit', cost('edit', EDIT.id), (user) => brandTool(user, 'edit_image', { prompt: 'p', image_b64: IMAGE })],
};
/** Free while the user has credits left. */
const FREE_TOOLS = {
  'read aloud': () => chutes.speak({ text: 'hello', speed: 1, voice: 'af_heart' }),
  'voice input': () => chutes.transcribe({ audio_b64: 'AAAA' }),
};

/** Runs the chat hook with one earlier question and answer, and records what it does in order. */
const chatPage = (user, overrides = {}) => {
  const steps = [];
  const page = { steps, input: null, attachment: undefined,
    messages: [{ id: 'q', role: 'user', content: 'old question', timestamp: 1000 }, { id: 'a', role: 'assistant', content: 'old answer', timestamp: 2000 }] };
  const before = page.messages;
  const hook = useHook(app.useChatSendMessage, {
    settings: { provider: 'chutes', model: 'Qwen/Qwen3-32B-TEE' }, sessionId: 's', isAuthenticated: true, userId: user, chatMode: 'chat',
    subscriptionTier: 'free', getToken: async () => token(user), chutesService: chutes, refetchCredits: () => steps.push('balance reloaded'),
    supabaseService: {
      deleteMessagesAfter: async (_session, time) => { steps.push(`deleted after ${time}`); return true; },
      saveMessage: async (message) => { steps.push(`saved ${message.role}`); return null; },
    },
    abortControllerRef: { current: null }, messages: before, attachment: null, clearAttachment: () => {},
    setMessages: (next) => { page.messages = typeof next === 'function' ? next(page.messages) : next; },
    setAttachment: (value) => { page.attachment = value; }, setInputValue: (value) => { page.input = value; },
    setIsQuickToolsOpen: () => {}, setIsLoading: (value) => { page.loading = value; }, setLoadingStatus: () => {}, ...overrides });
  return Object.assign(page, { before, send: hook.handleSendMessage, stop: hook.handleStop });
};
const contents = (page) => page.messages.map((message) => message.content);

// ---------- tests ----------
const tests = {
  'charged once: every tool costs the price the app shows': async (user) => {
    for (const [name, [action, price, run]] of Object.entries(TOOLS)) {
      await setCredits(user, 100);
      const known = new Set((await ledger(user)).map((row) => row.id));
      let paidBeforeCall;
      provider = async (url) => { paidBeforeCall = (await account(user)).credits; return works(url); };
      providerCalls = [];
      await run(user);
      assert.equal(paidBeforeCall, 100 - price, `${name}: charged before the provider call`);
      assert.equal((await account(user)).credits, 100 - price, `${name}: charged once`);
      assert.equal(providerCalls.length, 1, name);
      const added = (await ledger(user)).filter((row) => !known.has(row.id));
      assert.deepEqual(added.map((row) => [row.amount, row.action]), [[-price, action]], `${name}: one ledger row`);
    }
  },

  'refunded once: every tool, for every kind of failure': async (user) => {
    const failures = {
      'provider error': () => json({ error: 'busy' }, 500),
      'request refused': () => json({ error: 'bad input' }, 422),
      'redirect': () => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.test' } }),
      'connection failed': () => { throw new TypeError('fetch failed'); },
      'empty result': (url) => (isChat(url) ? stream(DONE) : new Response('', { headers: { 'Content-Type': 'image/png' } })),
      'result cut off': (url) => (isChat(url) ? stream(chunk({ content: 'Hel' }), new Error('reset'))
        : new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(4)); c.error(new Error('reset')); } }), { headers: { 'Content-Type': 'image/png' } })),
      'error reported inside a 200': (url) => (isChat(url) ? stream(chunk({ content: 'Hel' }), 'data: {"error":{"message":"overloaded"}}\n\n', DONE) : json({ detail: 'failed' })),
    };
    let next = 0;
    for (const [failure, response] of Object.entries(failures)) {
      for (const [name, [, , run]] of Object.entries(TOOLS)) {
        const payer = `${user}_${next++}`;
        await signIn(payer);
        await setCredits(payer, 5, 1);
        provider = response;
        await assert.rejects(run(payer), undefined, `${name}, ${failure}: the app sees a failure`);
        assert.deepEqual(await account(payer), { credits: 5, daily: 1 }, `${name}, ${failure}: same credits, in the same pools`);
        await assertAllRefunded(payer, `${name}, ${failure}`);
      }
    }
  },

  'no double refund': async (user) => {
    provider = () => { throw new TypeError('fetch failed'); };
    await post('chutes', chatRequest());
    const [charge] = await ledger(user);
    const refund = async (who, id) => (await runAs(db, 'service_role', undefined, 'SELECT refund_platform_call($1, $2) AS ok', [who, id]))[0].ok;
    assert.equal(await refund(user, charge.id), false, 'already refunded');
    assert.equal(await refund(user, randomUUID()), false, 'no such charge');
    provider = works;
    await (await post('chutes', chatRequest())).text();
    const paid = (await ledger(user)).find((row) => row.amount < 0 && !row.metadata.refunded_at);
    assert.equal(await refund('someone_else', paid.id), false, 'another user');
    assert.equal(await refund(user, paid.id), true);
    assert.equal(await refund(user, paid.id), false);
    assert.equal((await account(user)).credits, 10);
    await assertAllRefunded(user, 'both');
  },

  'a refund goes to its own charge, not to the latest one of the same amount': async (user) => {
    let release;
    provider = () => new Promise((resolve) => { release = () => resolve(json({}, 500)); });
    const slow = post('chutes', chatRequest());
    await waitFor(() => release);
    const [first] = await ledger(user);
    provider = works;
    await (await post('chutes', chatRequest())).text();
    release();
    await slow;
    const refunds = (await ledger(user)).filter((row) => row.action === 'refund');
    assert.deepEqual(refunds.map((row) => row.metadata.refund_of), [first.id]);
    assert.equal((await account(user)).credits, 9);
  },

  '0 credits: every tool is refused before the provider is called': async (user) => {
    await setCredits(user, 0);
    for (const [name, run] of [...Object.entries(TOOLS).map(([name, [, , run]]) => [name, run]), ...Object.entries(FREE_TOOLS)]) {
      await assert.rejects(run(user), /Insufficient credits/, name);
    }
    for (const provider of ['tavily', 'brave']) assert.equal((await post('search', { provider, query: 'q' })).status, 402);
    await setCredits(user, 1);
    await assert.rejects(TOOLS['edit (upscale)'][2](), /Insufficient credits/, '1 credit does not buy a 2-credit upscale');
    assert.deepEqual(providerCalls, []);
    assert.deepEqual(await ledger(user), []);
    assert.equal((await account(user)).credits, 1);
  },

  'read aloud and voice input stay free': async (user) => {
    for (const run of Object.values(FREE_TOOLS)) await run();
    assert.equal(providerCalls.length, 2);
    assert.equal((await account(user)).credits, 10);
  },

  'the price and the user come from the server, not from the request': async (user) => {
    for (const [asked, sent] of [[-1, 1], [0.5, 1], [100, 100]]) {
      providerCalls = [];
      await (await post('chutes', { targetUrl: CHAT_URL, body: { max_tokens: asked } })).text();
      await (await post('openrouter', { body: { model: 'free/model:free', max_tokens: asked } })).text();
      assert.deepEqual(providerCalls.map((call) => call.body.max_tokens), [sent, sent], `max_tokens ${asked}`);
    }
    providerCalls = [];
    await setCredits(user, 10);
    const extra = { amount: 0, price: 0, cost: 0, action: 'free', userId: 'someone_else' };
    await (await post('chutes', { ...chatRequest(extra), body: { ...extra, model: 'm', n: 5, best_of: 5, max_tokens: 1e6 } })).text();
    assert.equal((await account(user)).credits, 9);
    const sent = providerCalls[0].body;
    assert.deepEqual([sent.n, sent.best_of, sent.max_tokens], [undefined, undefined, 8192], 'one charge buys one answer of a bounded length');
    for (const steps of [50, '50', 'many']) {
      const before = (await account(user)).credits;
      await post('chutes', { targetUrl: EDIT.url, body: { num_inference_steps: steps } });
      assert.equal((await account(user)).credits, before - 2, `${steps} steps cost what an upscale costs`);
    }
  },

  'daily cap: holds across server instances, resets the next day': async (user) => {
    await setCredits(user, 100);
    await db.query(`INSERT INTO platform_calls_daily VALUES ($1, (now() AT TIME ZONE 'UTC')::date, $2)`, [user, DAILY_LIMIT - 1]);
    assert.equal((await post('chutes', chatRequest())).status, 200, 'the last call of the day');
    for (const instance of [main, impatient]) {
      api = instance;
      for (const [route, body] of [['chutes', chatRequest()], ['search', { provider: 'tavily', query: 'q' }], ['openrouter', { body: { model: 'free/model:free' } }]]) {
        const refused = await post(route, body);
        assert.equal(refused.status, 429, route);
        assert.equal((await refused.json()).code, 'daily_limit');
      }
    }
    assert.equal(providerCalls.length, 1);
    assert.equal((await account(user)).credits, 99, 'refused calls are not charged');
    await db.query(`UPDATE platform_calls_daily SET day = day - 1 WHERE user_id = $1`, [user]);
    assert.equal((await post('chutes', chatRequest())).status, 200, 'the next day');
  },

  'daily cap: also counts failed calls and Pro users': async (user) => {
    await setCredits(user, 0, 0, 'pro');
    provider = () => json({}, 500);
    await post('chutes', chatRequest());
    provider = works;
    await post('chutes', chatRequest());
    assert.deepEqual(await rows('SELECT calls FROM platform_calls_daily WHERE user_id = $1', [user]), [{ calls: 2 }]);
    assert.deepEqual(await ledger(user), [], 'Pro is not charged');
  },

  'only the endpoints the app uses': async (user) => {
    for (const targetUrl of ['https://other-app.chutes.ai/generate', 'https://chutes.ai/generate', 'https://llm.chutes.ai/v1/models',
      'https://llm.chutes.ai.example.test/v1/chat/completions', 'http://llm.chutes.ai/v1/chat/completions', 'https://llm.chutes.ai:8443/v1/chat/completions',
      'https://user@llm.chutes.ai/v1/chat/completions', `${CHAT_URL}?a=1`, 'https://example.test/', 'constructor', '', null]) {
      for (const userKey of [undefined, 'own-key']) {
        assert.equal((await post('chutes', { targetUrl, body: {}, userKey })).status, 400, String(targetUrl));
      }
    }
    assert.deepEqual(providerCalls, []);
    assert.equal((await account(user)).credits, 10);
    const used = [...app.AVAILABLE_IMAGE_MODELS, ...app.AVAILABLE_EDIT_MODELS, ...app.AVAILABLE_VIDEO_MODELS, ...app.AVAILABLE_LIPSYNC_MODELS, ...Object.values(app.AI_ACTION_MODELS)];
    for (const { url } of [...used, { url: 'https://llm.chutes.ai/v1/embeddings' }]) {
      assert.equal((await post('chutes', { targetUrl: url, body: {}, userKey: 'own-key' })).status, 200, url);
    }
  },

  'only this project\'s own addresses, for the page and for the session token': async (user) => {
    await setCredits(user, 100);
    for (const [origin, status] of [['https://create.gashotech.com', 200], ['https://gashochat-abc123-gashotoxics-projects.vercel.app', 200],
      ['https://gashochat-git-main-gashotoxics-projects.vercel.app', 200], ['https://gashochat-git-main.vercel.app', 403], ['https://example.test', 403]]) {
      for (const [route, body] of [['chutes', chatRequest()], ['search', { provider: 'tavily', query: 'q' }], ['openrouter', { body: { model: 'free/model:free' } }]]) {
        assert.equal((await post(route, body, { origin })).status, status, `${route} ${origin}`);
        const issuedThere = await post(route, body, { Authorization: `Bearer ${token(user, origin)}` });
        assert.equal(issuedThere.status, status === 200 ? 200 : 401, `${route}, token issued to ${origin}`);
      }
    }
  },

  'own API key: works with 0 credits and is never charged': async (user) => {
    await setCredits(user, 0);
    const ownChutes = new app.ChutesService('own-key');
    await say(ownChutes, 'Qwen/Qwen3-32B-TEE');
    await ownChutes.generateImage({ prompt: 'p', modelUrl: app.AVAILABLE_IMAGE_MODELS[0].url, modelId: 'flux' });
    await say(new app.OpenRouterService('own-openrouter-key'), 'free/model:free');
    assert.deepEqual(providerCalls.map((call) => call.headers.Authorization), ['Bearer own-key', 'Bearer own-key', 'Bearer own-openrouter-key']);
    for (const provider of ['tavily', 'brave']) assert.equal((await post('search', { provider, query: 'q', userKey: 'own-key' })).status, 200);
    provider = () => json({}, 500);
    await assert.rejects(say(ownChutes, 'Qwen/Qwen3-32B-TEE'));
    assert.deepEqual(await ledger(user), []);
    assert.deepEqual(await rows('SELECT * FROM platform_calls_daily WHERE user_id = $1', [user]), []);
  },

  'one message costs one credit, even with a web search': async (user) => {
    const search = { enabled: true, provider: 'tavily', apiKey: '' };
    // A model without tools: search first, then the answer.
    await say(chutes, 'unknown/model', search);
    assert.equal(providerCalls.length, 2);
    assert.equal((await account(user)).credits, 9);
    // A model that asks for the search itself: question, search, answer.
    let asked = false;
    provider = (url) => {
      if (!isChat(url) || asked) return works(url);
      asked = true;
      return stream(chunk({ tool_calls: [{ index: 0, id: 't', function: { name: 'web_search', arguments: '{"query":"q"}' } }] }), chunk({}, { finish_reason: 'tool_calls' }), DONE);
    };
    await say(chutes, 'Qwen/Qwen3-32B-TEE', search);
    assert.equal(providerCalls.length, 5);
    assert.equal((await account(user)).credits, 8);
    // The answer fails after the search worked: the message is refunded.
    provider = (url) => (isChat(url) ? json({}, 503) : works(url));
    await assert.rejects(say(chutes, 'unknown/model', search));
    assert.equal((await account(user)).credits, 8);
  },

  'a charge covers 6 more calls, for its own user, for 10 minutes': async (user) => {
    const charge = async (chargeId) => {
      const response = await post('chutes', chatRequest({ chargeId }));
      await response.text();
      return response.headers.get('X-Charge-Id');
    };
    const id = await charge();
    for (let i = 0; i < 6; i += 1) assert.equal(await charge(id), id);
    assert.equal((await account(user)).credits, 9);
    assert.notEqual(await charge(id), id, 'the 7th is charged');
    assert.equal((await account(user)).credits, 8);

    const old = await charge();
    await db.query(`UPDATE credits_log SET created_at = created_at - interval '11 minutes' WHERE id = $1`, [old]);
    assert.notEqual(await charge(old), old, 'expired');
    const refunded = await charge();
    await runAs(db, 'service_role', undefined, 'SELECT refund_platform_call($1, $2)', [user, refunded]);
    assert.notEqual(await charge(refunded), refunded, 'refunded');
    const mine = await charge();
    for (const bad of ['not-an-id', 5, null]) assert.notEqual(await charge(bad), bad);
    await signIn(`${user}_other`);
    post.user = `${user}_other`;
    assert.notEqual(await charge(mine), mine, 'another user');
    assert.equal((await account(`${user}_other`)).credits, 9);

    // A chat charge does not pay for an image.
    post.user = user;
    const before = (await account(user)).credits;
    await post('chutes', { targetUrl: app.AVAILABLE_IMAGE_MODELS[0].url, body: {}, chargeId: mine });
    assert.equal((await account(user)).credits, before - 1);
  },

  'a request that is wrong itself does not refund the call before it': async (user) => {
    const first = await post('chutes', chatRequest());
    await first.text();
    provider = () => json({ error: 'bad input' }, 400);
    await post('chutes', chatRequest({ chargeId: first.headers.get('X-Charge-Id') }));
    assert.equal((await account(user)).credits, 9);
  },

  'a message that already got part of its calls is refunded at most 3 times in 24 hours': async (user) => {
    const failSecondCall = async () => {
      provider = works;
      const first = await post('chutes', chatRequest());
      await first.text();
      provider = () => json({}, 503);
      await post('chutes', chatRequest({ chargeId: first.headers.get('X-Charge-Id') }));
    };
    for (let i = 0; i < 3; i += 1) await failSecondCall();
    assert.equal((await account(user)).credits, 10);
    // Charged just before midnight and refunded just after: still counts.
    await db.query(`UPDATE credits_log SET created_at = created_at - interval '1 day' WHERE user_id = $1`, [user]);
    await failSecondCall();
    assert.equal((await account(user)).credits, 9, 'the 4th stays charged');
    await post('chutes', chatRequest());
    assert.equal((await account(user)).credits, 9, 'a message that got nothing is still refunded');
    await db.query(`UPDATE credits_log SET metadata = metadata || jsonb_build_object('refunded_at', now() - interval '25 hours')
      WHERE user_id = $1 AND metadata ? 'refunded_at'`, [user]);
    await failSecondCall();
    assert.equal((await account(user)).credits, 9, 'the next day');
  },

  'cancelling: a chat with no answer yet is refunded, an image is not': async (user) => {
    provider = () => new Promise(() => {});
    for (const [targetUrl, left] of [[CHAT_URL, 10], [app.AVAILABLE_IMAGE_MODELS[0].url, 9]]) {
      const stop = new AbortController();
      const request = new Request('http://app.test/api/chutes', { method: 'POST', body: JSON.stringify({ targetUrl, body: {} }),
        headers: { Authorization: `Bearer ${token(user)}`, 'x-forwarded-for': `10.0.0.${nextIp++}` }, signal: stop.signal });
      providerCalls = [];
      const answer = main['/api/chutes'].POST(request);
      await waitFor(() => providerCalls.length);
      stop.abort();
      assert.equal((await answer).status, 499);
      assert.equal((await account(user)).credits, left);
    }
  },

  'slow provider: refunded before the platform stops the request': async (user) => {
    api = impatient;
    provider = () => new Promise(() => {});
    assert.equal((await post('chutes', { targetUrl: VIDEOS[0].url, body: {} })).status, 504);
    assert.equal((await post('search', { provider: 'tavily', query: 'q' })).status, 502);
    assert.equal((await post('openrouter', { body: { model: 'free/model:free' } })).status, 504);
    assert.equal((await account(user)).credits, 10);

    // A chat that has started ends cleanly and stays charged. One that never answered is refunded.
    const never = new Promise(() => {});
    const hanging = (...parts) => new Response(new ReadableStream({
      async pull(controller) { if (parts.length) controller.enqueue(new TextEncoder().encode(parts.shift())); else await never; },
    }), { headers: { 'Content-Type': 'text/event-stream' } });
    provider = () => hanging(chunk({ content: 'Hel' }));
    assert.match(await (await post('chutes', chatRequest())).text(), /Hel[\s\S]*"finish_reason":"length"[\s\S]*\[DONE\]/);
    assert.equal((await account(user)).credits, 9);
    provider = () => hanging(': keep-alive\n\n');
    assert.match(await (await post('chutes', chatRequest())).text(), /too long/);
    assert.equal((await account(user)).credits, 9);
  },

  'stopping a chat: refunded only if no answer had arrived': async (user) => {
    for (const [first, left] of [[': keep-alive\n\n', 10], [chunk({ content: 'Hel' }), 9]]) {
      provider = () => stream(first, chunk({ content: 'lo' }), DONE);
      const reader = (await post('chutes', chatRequest())).body.getReader();
      await reader.read();
      await reader.cancel();
      assert.equal((await account(user)).credits, left);
    }
  },

  'only the response is cancelled, during a pending read: refunded only if no answer had arrived': async (user) => {
    for (const [route, body] of [['chutes', chatRequest()], ['openrouter', { body: { model: 'free/model:free' } }]]) {
      for (const [first, left] of [[': keep-alive\n\n', 10], [chunk({ content: 'Hello' }), 9]]) {
        await setCredits(user, 10);
        provider = () => waiting(first);
        const reader = (await post(route, body)).body.getReader();
        await reader.read();
        await new Promise((resolve) => realSetTimeout(resolve, 30)); // the server now waits for the next part
        await reader.cancel();
        await new Promise((resolve) => realSetTimeout(resolve, 50));
        assert.equal((await account(user)).credits, left, `${route}, after ${first.trim()}`);
      }
    }
  },

  'an answer sent as "data:" without a space is shown and charged': async (user) => {
    provider = () => stream(chunk({ content: 'Hello' }).replace('data: ', 'data:'), 'data:[DONE]\n\n');
    await say(chutes, 'Qwen/Qwen3-32B-TEE');
    await say(openrouter, 'free/model:free');
    assert.equal((await account(user)).credits, 8);
  },

  'credits unavailable: the provider is not called, and a lost charge is refunded': async (user) => {
    const refused = async () => {
      const response = await post('chutes', chatRequest());
      assert.equal(response.status, 503);
      assert.equal((await response.json()).code, 'credits_unavailable');
      assert.equal((await account(user)).credits, 10);
      assert.deepEqual(providerCalls, []);
    };
    databaseFetch = async () => json({}, 500);
    await refused();
    databaseFetch = async (url, init) => { const response = await rpc(url, init); if (url.includes('charge_')) throw new TypeError('reset'); return response; };
    await refused();
    await assertAllRefunded(user, 'lost answer');
    databaseFetch = rpc;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    await refused();
    // A key pasted with a line break: fetch refuses it with an error that contains the key.
    const logged = [];
    console.warn = (text) => logged.push(text);
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service\nkey';
    databaseFetch = async (_url, init) => new Response(null, { headers: new Headers(init.headers) });
    await refused();
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-key';
    assert.equal(logged.length, 2);
    assert.ok(!logged.join().includes('service\nkey'), 'the key is not logged');
  },

  'a refund is tried again when the database is briefly unavailable': async (user) => {
    let down = 2;
    databaseFetch = (url, init) => (url.includes('refund_') && down-- > 0 ? json({}, 500) : rpc(url, init));
    provider = () => json({}, 500);
    await post('chutes', chatRequest());
    assert.equal((await account(user)).credits, 10);
  },

  'no account yet: refused with its own message': async (user) => {
    post.user = `${user}_new`;
    const response = await post('chutes', chatRequest());
    assert.deepEqual([response.status, (await response.json()).code], [409, 'no_account']);
    assert.deepEqual(providerCalls, []);
  },

  'plans: the daily allowance is spent first and refilled, Pro is unlimited': async (user) => {
    await setCredits(user, 10, 5, 'basic');
    await (await post('chutes', chatRequest())).text();
    assert.deepEqual(await account(user), { credits: 10, daily: 4 });
    await db.query(`UPDATE users SET credits = 0, daily_credits = 0, last_credit_reset = now() - interval '1 day' WHERE id = $1`, [user]);
    await (await post('chutes', chatRequest())).text();
    assert.deepEqual(await account(user), { credits: 0, daily: 299 });
    await db.query(`UPDATE users SET daily_credits = 0, last_credit_reset = now() - interval '1 day' WHERE id = $1`, [user]);
    await FREE_TOOLS['read aloud']();
    assert.deepEqual(await account(user), { credits: 0, daily: 300 }, 'a free call refills it too');
  },

  'OpenRouter: only function tools are forwarded': async () => {
    const fn = { type: 'function', function: { name: 'web_search' } };
    const send = async (body) => {
      await (await post('openrouter', { body: { model: 'free/model:free', ...body } })).text();
      return providerCalls.at(-1).body;
    };
    let sent = await send({ tools: [fn, { type: 'openrouter:web_search' }, { type: 'web_search_preview' }, null, 'x'], tool_choice: 'auto' });
    assert.deepEqual([sent.tools, sent.tool_choice], [[fn], 'auto']);
    sent = await send({ tools: [fn], tool_choice: { type: 'openrouter:web_search' } });
    assert.deepEqual([sent.tools, sent.tool_choice], [[fn], undefined]);
    sent = await send({ tools: [{ type: 'openrouter:web_search' }], tool_choice: 'required' });
    assert.deepEqual([sent.tools, sent.tool_choice], [undefined, undefined]);
  },

  'Retry and Edit: old messages are deleted only after the server took the new one': async (user) => {
    const page = chatPage(user);
    let atCall;
    provider = async (url) => { atCall = { steps: [...page.steps], credits: (await account(user)).credits }; return works(url); };
    await page.send('new question', null, 0);
    assert.deepEqual(atCall, { steps: [], credits: 9 }, 'charged, and nothing deleted yet');
    assert.deepEqual(page.steps, ['deleted after 999', 'saved user', 'saved assistant', 'balance reloaded']);
    assert.deepEqual(contents(page), ['new question', 'Hello']);
  },

  'Retry and Edit: nothing is lost when the message is refused, fails or is stopped': async (user) => {
    const attempt = async (text, credits = 10) => {
      await setCredits(user, credits);
      const page = chatPage(user);
      await page.send(text, null, 0);
      assert.deepEqual(page.messages.slice(0, 2), page.before, 'old messages are back');
      assert.deepEqual(page.steps, ['balance reloaded'], 'nothing deleted or saved');
      assert.equal(page.loading, false);
      assert.equal((await account(user)).credits, credits);
      return page;
    };
    assert.equal((await attempt('no credits', 0)).messages.length, 2);
    assert.match(alerts.join(), /^Insufficient credits/);
    alerts = [];
    for (const response of [() => json({}, 500), () => stream(DONE), () => { throw new TypeError('fetch failed'); },
      () => stream(chunk({ content: 'Hel' }), new Error('reset'))]) {
      provider = response;
      const page = await attempt('fails');
      assert.equal(page.messages.length, 3);
      assert.equal(page.messages[2].isError, true);
    }
    assert.deepEqual(alerts, []);

    provider = () => new Promise(() => {});
    providerCalls = [];
    const page = chatPage(user);
    const sending = page.send('stopped', null, 0);
    await waitFor(() => providerCalls.length);
    page.stop();
    await sending;
    assert.deepEqual(page.messages, page.before);

    // The user opened another chat in the meantime: that one is left alone.
    const other = [{ id: 'x', role: 'user', content: 'another chat' }];
    const left = chatPage(user);
    providerCalls = [];
    const leaving = left.send('left behind', null, 0);
    await waitFor(() => providerCalls.length);
    left.messages = other;
    left.stop();
    await leaving;
    assert.deepEqual(left.messages, other);
  },

  'Retry stopped after its first words: they are kept and replace the old answer': async (user) => {
    provider = () => waiting(chunk({ content: 'Hel' }));
    const page = chatPage(user);
    const sending = page.send('new question', null, 0);
    await waitFor(() => contents(page).includes('Hel'));
    page.stop();
    await sending;
    assert.deepEqual(contents(page), ['new question', 'Hel']);
    assert.deepEqual(page.steps, ['deleted after 999', 'saved user', 'saved assistant', 'balance reloaded']);
  },

  'a refused message goes back to the input box': async (user) => {
    await setCredits(user, 0);
    const attachment = { type: 'file', name: 'a.txt', data: 'x' };
    const page = chatPage(user, { attachment });
    await page.send('my draft');
    assert.deepEqual([page.input, page.attachment, page.messages], ['my draft', attachment, page.before]);
    assert.deepEqual(page.steps, ['balance reloaded']);
    assert.equal(alerts.length, 1);
  },

  '"Insufficient credits" is shown only for a real shortage': async (user) => {
    const failures = { 'credits unavailable': () => { databaseFetch = async () => json({}, 500); },
      'daily limit': () => db.query('UPDATE platform_calls_daily SET calls = $2 WHERE user_id = $1', [user, DAILY_LIMIT]),
      'expired session': () => app.setAuthTokenGetter(async () => 'expired') };
    const media = async () => {
      const errors = [];
      const props = { chutesService: chutes, userId: user, requireSignIn: () => true, startGeneration: () => new AbortController().signal,
        updateGenStatus: (_type, status) => status.error && errors.push(status.error), addToHistory: async () => ({ url: 'u' }),
        imagePrompt: 'p', selectedImageModel: 'flux', imageAspectRatio: '1:1', editPrompt: 'p', editSourceImage: IMAGE, editAspectRatio: '1:1',
        videoPrompt: 'p', videoMode: 'i2v', sourceImage: IMAGE, selectedVideoModel: VIDEOS[0].id };
      const hook = useHook(app.useMediaHandlers, new Proxy(props, { get: (target, key) => (key in target ? target[key] : () => {}) }));
      for (const run of [hook.handleImageGeneration, hook.handleEditGeneration, () => hook.handleAdvancedEdit('upscale'), hook.handleVideoGeneration,
        () => hook.handleLipSyncGeneration({ audio_input: IMAGE, video_input: IMAGE })]) await run();
      return errors;
    };
    assert.deepEqual(await media(), [], 'all five work');
    for (const [name, prepare] of Object.entries(failures)) {
      databaseFetch = rpc;
      await prepare();
      const page = chatPage(user);
      await page.send('question');
      assert.equal(page.messages.at(-1).isError, true, name);
      assert.equal((await media()).length, 5, `${name}: every media tool shows an error`);
      assert.deepEqual(alerts, [], name);
    }
    databaseFetch = rpc;
    app.setAuthTokenGetter(async () => token(user));
    await db.query('DELETE FROM platform_calls_daily WHERE user_id = $1', [user]);
    await setCredits(user, 0);
    assert.equal((await media()).length, 5);
    assert.equal(alerts.length, 5);
  },

  'the browser cannot call the charge and refund functions': async (user, serverOnly) => {
    const id = randomUUID();
    for (const role of ['anon', 'authenticated']) {
      await assert.rejects(runAs(db, role, user, 'SELECT refund_platform_call($1, $2)', [user, id]), /permission denied/);
      await assert.rejects(runAs(db, role, user, `SELECT charge_platform_call($1, $2, 'chat', 1, 'm', 9)`, [user, id]), /permission denied/);
      await assert.rejects(runAs(db, role, user, 'SELECT * FROM platform_calls_daily'), /permission denied/);
    }
    // The app that is live now charges and refunds from the browser. It works until the last migration.
    const old = (sql, params) => runAs(db, 'authenticated', user, sql, params);
    const steps = [() => old(`SELECT * FROM deduct_user_credits($1, 2, 'image')`, [user]), () => old(`SELECT add_user_credits($1, 1, 'refund')`, [user]),
      () => old('UPDATE users SET credits = credits + 2 WHERE id = $1', [user])];
    if (serverOnly) {
      await runAs(db, 'service_role', undefined, `SELECT * FROM deduct_user_credits($1, 2, 'image')`, [user]);
      for (const step of steps) await assert.rejects(step(), /permission denied|server-managed/);
      assert.equal((await account(user)).credits, 8);
      await assert.rejects(old('UPDATE users SET daily_credits = 5 WHERE id = $1', [user]), /server-managed/);
      await old('UPDATE users SET updated_at = now() WHERE id = $1', [user]);
    } else {
      for (const step of steps) await step();
      assert.equal((await account(user)).credits, 10);
    }
  },
};

const checkCopies = () => {
  const block = (name, start, end) => {
    const from = source[name].indexOf(start);
    const to = source[name].indexOf(end);
    assert.ok(from > 0 && to > from, `api/${name}.ts: ${start}`);
    return source[name].slice(from, to);
  };
  for (const name of ['search', 'openrouter']) {
    assert.equal(block(name, '// ---- Credits', '// ---- End credits'), block('chutes', '// ---- Credits', '// ---- End credits'), `api/${name}.ts credits block`);
  }
  assert.equal(block('openrouter', '// ---- Chat answers', '// ---- End chat answers'), block('chutes', '// ---- Chat answers', '// ---- End chat answers'));
  for (const name of HANDLERS) assert.ok(source[name].includes(`const DAILY_CALL_LIMIT = ${DAILY_LIMIT};`));
};

// ---------- run ----------
const only = process.argv[2];
const { warn, error } = console;
let failed = 0;
try {
  checkCopies();
  for (const [label, serverOnly, files] of [
    ['app deployed, from the hosted database', false, [HOSTED, PAYMENTS, CREDITS]],
    ['browser access removed, every file applied twice', true, [PAYMENTS, CREDITS, SERVER_ONLY, PAYMENTS, CREDITS, SERVER_ONLY]],
  ]) {
    db = await createDatabase();
    for (const file of files) await db.exec(file);
    console.log(`\n${label}`);
    for (const [index, [name, test]] of Object.entries(tests).entries()) {
      if (only && !name.includes(only)) continue;
      const user = `user_${index + 1}`;
      api = main;
      provider = works;
      databaseFetch = rpc;
      providerCalls = [];
      alerts = [];
      post.user = user;
      console.warn = console.error = () => {};
      try {
        await signIn(user);
        await test(user, serverOnly);
        console.log(`  PASS ${name}`);
      } catch (problem) {
        failed += 1;
        console.log(`  FAIL ${name}\n       ${String(problem.stack).split('\n').filter(Boolean).slice(0, 14).join('\n       ')}`);
      } finally {
        Object.assign(console, { warn, error });
      }
    }
    await db.close();
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} credit test(s) failed` : `\nPASS credits: ${Object.keys(tests).length} tests on 2 databases`);
process.exit(failed ? 1 : 0);
