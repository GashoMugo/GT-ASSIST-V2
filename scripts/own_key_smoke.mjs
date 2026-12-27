#!/usr/bin/env node
/* global process, console, Request, Response, Buffer, DOMException, setTimeout, AbortController */
/**
 * Own-key and fallback smoke tests. No network: every provider and database
 * call is answered by a fake in this file, and the keys are made-up strings.
 *
 * Proves: the Ollama route; a key never reaches the database, a log, a URL or
 * a response; a failing first model still gives an answer; the no-key default
 * still works.
 *
 * Usage: node scripts/own_key_smoke.mjs
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, sign as nodeSign } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = process.cwd();
const work = mkdtempSync(join(tmpdir(), 'own-key-smoke-'));
const bundle = (source, out) =>
  execFileSync(join(root, 'node_modules', '.bin', 'esbuild'),
    ['--bundle', '--format=esm', '--platform=node', '--loader=ts', '--define:import.meta.env={}', '--outfile=' + join(work, out)],
    { cwd: root, input: source, stdio: ['pipe', 'pipe', 'pipe'] });
const load = (out) => import('file://' + join(work, out));

const OR_KEY = 'sk-or-v1-' + 'own-test-key-1111';
const OL_KEY = 'ollama-' + 'own-test-key-2222';
const SERVER_KEY = 'sk-or-v1-' + 'server-test-key-0000';
const SUPER = 'nvidia/nemotron-3.5-super-vl:free';
const LIGHT = 'nvidia/nemotron-3.5-lightning:free';
const FIRST = 'first/model:free';

// Everything any console method prints is kept, so the keys can be searched for.
const printed = [];
const realConsole = { ...console };
for (const method of ['log', 'info', 'warn', 'error', 'debug']) {
  console[method] = (...args) => {
    const line = args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    if (/^(PASS|ALL|\[own_key)/.test(line)) realConsole[method](line);
    else printed.push(line);
  };
}

try {
  bundle("export * from './api/ollama';", 'ollamaRoute.mjs');
  bundle("export * from './api/openrouter';", 'orRoute.mjs');
  bundle(`
    export * from './services/openrouter';
    export * from './services/openrouterKey';
    export * from './services/ollama';
    export * from './services/ollamaKey';
    export * from './services/chatFallback';
    export * from './services/userContext';
    export * from './services/authToken';
    export * from './services/keyOwner';
    export * from './services/platformUse';
    export { chatCharge } from './services/creditCosts';
  `, 'client.mjs');

  // The inlined Clerk block must stay identical to the other proxies.
  const authBlock = (file) => {
    const src = readFileSync(join(root, file), 'utf8');
    return src.slice(src.indexOf('// ---- Client session auth'), src.indexOf('// ---- End client session auth'));
  };
  assert.ok(authBlock('api/ollama.ts').length > 200);
  assert.equal(authBlock('api/ollama.ts'), authBlock('api/chutes.ts'));

  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  delete process.env.CLERK_SECRET_KEY;
  process.env.CLERK_JWT_KEY = publicKey.export({ type: 'spki', format: 'pem' });
  process.env.OPENROUTER_API_KEY = SERVER_KEY;
  // A server that records charges gets a fake database for them.
  process.env.SUPABASE_URL = 'http://db.test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-test-key';
  const enc = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const head = `${enc({ alg: 'RS256', kid: 'test-kid', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })}.${enc({ sub: 'user_test', iss: 'https://test.clerk.accounts.dev', iat: now - 10, nbf: now - 10, exp: now + 3600 })}`;
  const token = `${head}.${nodeSign('RSA-SHA256', Buffer.from(head), privateKey).toString('base64url')}`;
  const auth = { authorization: 'Bearer ' + token };

  const storage = new Map();
  globalThis.localStorage = {
    getItem: (k) => storage.get(k) ?? null,
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };

  const ollama = await load('ollamaRoute.mjs');
  const openrouter = await load('orRoute.mjs');
  const client = await load('client.mjs');

  // ---- Fakes
  const upstream = []; // calls to the AI providers
  const database = []; // calls to the database
  const appCalls = []; // browser -> our own routes
  let behave = () => 'ok';
  const reply = (body, status = 200, type = 'application/json') => new Response(body, { status, headers: { 'content-type': type } });
  const sse = (...events) => reply(events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join(''), 200, 'text/event-stream');
  const delta = (d) => ({ choices: [{ delta: d }] });
  const zero = { prompt: '0', completion: '0' };
  const listed = [FIRST, SUPER, LIGHT].map((id) => ({ id, pricing: zero, architecture: { input_modalities: id === LIGHT ? ['text'] : ['text', 'image'], output_modalities: ['text'] } }));

  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    const headers = init.headers || {};
    if (url.startsWith('/api/')) {
      appCalls.push({ url, headers, body: init.body || '' });
      if (url.startsWith('/api/search')) return reply('{}', 500);
      if (url.startsWith('/api/chutes')) return reply('{}', 500);
      const route = url.startsWith('/api/ollama') ? ollama : openrouter;
      const request = new Request('http://localhost' + url, { method: init.method || 'GET', headers, body: init.body, signal: init.signal });
      return init.method === 'POST' ? route.POST(request) : route.GET(request);
    }
    if (url.startsWith('http://db.test')) {
      database.push({ url, headers, body: String(init.body || '') });
      if (url.includes('/rpc/charge_platform_call')) return reply('"charged"');
      return reply(init.method === 'POST' ? '{}' : '[]', init.method === 'POST' ? 201 : 200);
    }
    if (url === 'https://openrouter.ai/api/v1/models') return reply(JSON.stringify({ data: listed }));
    const body = init.body ? JSON.parse(init.body) : {};
    upstream.push({ url, headers, body, redirect: init.redirect });
    if (url === 'https://ollama.com/v1/models') return reply(JSON.stringify({ data: [{ id: 'gemma4:31b' }] }));
    if (url === 'https://ollama.com/api/balance') {
      return headers.Authorization === 'Bearer ' + OL_KEY
        ? reply(JSON.stringify({ included: { balance_usd: 0 }, purchased: { balance_usd: 2.5 } }))
        : reply('{"error":"no"}', 401);
    }
    const what = behave(body.model);
    if (typeof what === 'number') return reply(JSON.stringify({ error: `upstream detail ${headers.Authorization}` }), what);
    if (what === 'empty') return sse(delta({ content: '' }), '[DONE]');
    if (what === 'errorChunk') return sse({ error: { message: 'boom' } });
    if (what === 'thoughtOnly') return sse(delta({ reasoning: 'hmm' }), '[DONE]');
    if (what === 'partial') return sse(delta({ content: 'half' }), { error: { message: 'boom' } });
    if (what === 'hang') {
      return new Promise((_, rejectIt) => init.signal.addEventListener('abort', () => rejectIt(new DOMException('Aborted', 'AbortError'))));
    }
    if (what === 'asksSearch' && !body.messages.some((m) => m.role === 'tool')) {
      return sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'web_search', arguments: '{"query":"news"}' } }] }, finish_reason: 'tool_calls' }] });
    }
    return sse(delta({ content: `answer from ${body.model}` }), '[DONE]');
  };

  // ---- Ollama route
  const post = (body, headers = {}) => new Request('http://localhost/api/ollama', { method: 'POST', headers: { ...auth, ...headers }, body: JSON.stringify(body) });
  const chat = { body: { model: 'gemma4:31b', messages: [{ role: 'user', content: 'hi' }] } };
  const own = { 'x-ollama-key': OL_KEY };

  let res = await ollama.POST(new Request('http://localhost/api/ollama', { method: 'POST', body: JSON.stringify(chat), headers: own }));
  assert.equal(res.status, 401, 'signed out is refused');
  res = await ollama.POST(post(chat));
  assert.equal(res.status, 400, 'no own key is refused');
  res = await ollama.POST(post(chat, { ...own, origin: 'https://elsewhere.example' }));
  assert.equal(res.status, 403, 'another site is refused');
  res = await ollama.POST(post({ body: { model: 'gemma4:31b', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x.example/a.png' } }] }] } }, own));
  assert.equal(res.status, 400, 'text only');
  assert.equal(upstream.length, 0, 'none of the refusals reached a provider');

  res = await ollama.POST(post({
    targetUrl: 'https://elsewhere.example/v1',
    body: { ...chat.body, baseUrl: 'https://elsewhere.example', max_tokens: 999999, tools: [{}] },
  }, own));
  assert.equal(res.status, 200);
  assert.ok((await res.text()).includes('answer from gemma4:31b'));
  assert.equal(upstream.at(-1).url, 'https://ollama.com/v1/chat/completions', 'fixed provider address');
  assert.equal(upstream.at(-1).redirect, 'manual');
  assert.equal(upstream.at(-1).headers.Authorization, 'Bearer ' + OL_KEY);
  assert.deepEqual(Object.keys(upstream.at(-1).body).sort(), ['max_tokens', 'messages', 'model', 'stream']);
  assert.equal(upstream.at(-1).body.max_tokens, 8192);

  for (const [status, expected] of [[401, 403], [403, 403], [402, 402], [404, 404], [429, 429], [500, 500], [302, 502]]) {
    behave = () => status === 302 ? 302 : status;
    res = await ollama.POST(post(chat, own));
    assert.equal(res.status, expected, `upstream ${status}`);
    const text = await res.text();
    assert.ok(!text.includes(OL_KEY) && !text.includes('upstream detail'), 'upstream body is not relayed');
  }
  behave = () => 'ok';

  res = await ollama.GET(new Request('http://localhost/api/ollama?action=models', { headers: { ...auth, ...own } }));
  assert.deepEqual(await res.json(), { models: [{ id: 'gemma4:31b' }] });
  assert.ok(!upstream.at(-1).headers.Authorization, 'the public list is asked for without a key');
  res = await ollama.GET(new Request('http://localhost/api/ollama?action=test-key', { headers: { ...auth, ...own } }));
  assert.deepEqual(await res.json(), { valid: true, credit_usd: 2.5 });
  res = await ollama.GET(new Request('http://localhost/api/ollama?action=test-key', { headers: { ...auth, 'x-ollama-key': 'wrong-' + 'key-000000' } }));
  assert.deepEqual(await res.json(), { valid: false, error: 'Key rejected' });
  console.log('PASS ollama route: own key only, fixed address, plain errors, key test');

  // ---- Preview hosts for this route, and a refused key
  res = await ollama.POST(post(chat, { ...own, origin: 'https://gashochat-git-branch-gashotoxics-projects.vercel.app' }));
  assert.equal(res.status, 200, 'own preview host is accepted');
  res = await ollama.POST(post(chat, { ...own, origin: 'https://gashochat-git-branch.vercel.app' }));
  assert.equal(res.status, 403, 'a host without the account name is not');
  console.log('PASS ollama route: preview hosts carry the account name');

  // ---- Client: fallback, keys and the database
  client.setAuthTokenGetter(async () => token);
  client.setKeyOwner('user_test');
  client.setAppUserContext({ userId: 'user_test', accessToken: 'db-session', supabaseUrl: 'http://db.test', supabaseKey: 'db-anon' });

  let turn = 0;
  const settings = (provider) => ({ provider, openrouterModel: FIRST, searchProvider: 'tavily' });
  const ask = async (provider, extra = {}) => {
    const service = provider === 'ollama-byok'
      ? new client.OllamaService()
      : client.getAppOpenRouterService(settings(provider));
    const models = provider === 'ollama-byok' ? ['gemma4:31b'] : await client.freeModelChain(settings(provider), FIRST, extra.media);
    const controller = extra.controller || new AbortController();
    const out = { text: '', thinking: '', switched: null, models: [], error: null };
    const before = upstream.length;
    turn += 1;
    const question = `question ${turn}`;
    try {
      const stream = client.streamWithFallback(
        models,
        (model, signal, onStatus) => service.streamChat([{ role: 'user', content: question }], 'system', model, undefined, null, undefined, onStatus, signal, { cacheEligible: true }),
        { signal: controller.signal, onSwitch: (m) => { out.switched = m; }, timeoutMs: extra.timeoutMs },
      );
      for await (const chunk of stream) {
        if (chunk.type === 'content') out.text += chunk.text;
        if (chunk.type === 'thinking') out.thinking += chunk.text;
      }
    } catch (error) {
      out.error = error;
    }
    out.models = upstream.slice(before).map((c) => c.body.model);
    out.auth = upstream.slice(before).map((c) => c.headers.Authorization);
    return out;
  };

  // No key at all: the default provider answers on the server key.
  let out = await ask('openrouter-free');
  assert.equal(out.text, `answer from ${FIRST}`);
  assert.deepEqual(out.auth, ['Bearer ' + SERVER_KEY]);
  assert.ok(!('X-OpenRouter-Key' in appCalls.at(-1).headers));
  console.log('PASS no key: chat works on the default provider');

  for (const failure of [402, 404, 429, 500, 503, 'empty', 'errorChunk', 'hang']) {
    behave = (model) => (model === FIRST ? failure : 'ok');
    out = await ask('openrouter-free', { timeoutMs: 200 });
    assert.equal(out.error, null, `${failure}: ${out.error?.message}`);
    assert.equal(out.text, `answer from ${SUPER}`, String(failure));
    assert.deepEqual(out.models, [FIRST, SUPER], String(failure));
    assert.equal(out.switched, SUPER);
  }
  behave = (model) => (model === LIGHT ? 'ok' : 429);
  out = await ask('openrouter-free');
  assert.deepEqual(out.models, [FIRST, SUPER, LIGHT]);
  assert.equal(out.text, `answer from ${LIGHT}`);
  out = await ask('openrouter-free', { media: 'vision' });
  assert.deepEqual(out.models, [FIRST, SUPER], 'a text-only fallback is skipped when there is a picture');
  assert.ok(out.error);
  assert.match(client.describeOpenRouterError(out.error), /add your own OpenRouter key/);
  console.log('PASS fallback: 402, 404, 429, 5xx, timeout, error and empty all move to the next model');

  behave = (model) => (model === FIRST ? 'partial' : 'ok');
  out = await ask('openrouter-free');
  assert.equal(out.text, 'half');
  assert.deepEqual(out.models, [FIRST], 'a reply that has begun is not restarted');
  assert.ok(out.error);
  behave = (model) => (model === FIRST ? 'thoughtOnly' : 'ok');
  out = await ask('openrouter-free');
  assert.deepEqual(out.models, [FIRST], 'shown thinking counts as begun');
  assert.ok(out.error, 'and an answer that never came is reported, so it is refunded');
  behave = () => 'hang';
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  out = await ask('openrouter-free', { controller });
  assert.deepEqual(out.models, [FIRST], 'Stop does not start another model');
  console.log('PASS no restart after text shows, and none after Stop');

  client.setOpenRouterKey(OR_KEY);
  client.setOllamaKey(OL_KEY);
  behave = (model) => (model === FIRST ? 429 : 'ok');
  out = await ask('openrouter-byok');
  assert.equal(out.text, `answer from ${SUPER}`);
  assert.deepEqual(out.auth, ['Bearer ' + OR_KEY, 'Bearer ' + OR_KEY], 'fallback stays on the person\'s key');
  behave = () => 401;
  out = await ask('openrouter-byok');
  assert.deepEqual(out.auth, ['Bearer ' + OR_KEY], 'a refused key is not swapped for ours');
  assert.equal(client.describeOpenRouterError(out.error, true), 'Your key was refused. Please check your OpenRouter key in Settings.');
  behave = () => 429;
  out = await ask('openrouter-byok');
  assert.ok(out.auth.every((a) => a === 'Bearer ' + OR_KEY));
  assert.ok(out.error);
  behave = () => 'ok';
  out = await ask('ollama-byok');
  assert.equal(out.text, 'answer from gemma4:31b');
  assert.deepEqual(out.auth, ['Bearer ' + OL_KEY]);
  behave = () => 402;
  out = await ask('ollama-byok');
  assert.deepEqual(out.auth, ['Bearer ' + OL_KEY]);
  assert.match(client.describeOllamaError(out.error), /no credit left/);
  assert.equal(client.chatCharge('ollama-byok', 'gemma4:31b').amount, 0, 'own Ollama key uses no app credits');
  assert.equal((await client.testOllamaKey(OL_KEY)).message, 'The key works. Credit left: $2.50.');
  console.log('PASS own keys: used as given, never swapped for ours');

  // ---- Refused key and expired sign-in read differently
  behave = () => 401;
  out = await ask('ollama-byok');
  assert.equal(client.describeOllamaError(out.error), 'Your Ollama key was refused. Please check it in Settings.');
  behave = () => 'ok';
  client.setAuthTokenGetter(async () => 'expired');
  out = await ask('ollama-byok');
  assert.equal(client.describeOllamaError(out.error), 'Please sign in again to keep chatting.');
  assert.equal((await client.testOllamaKey(OL_KEY)).message, 'Please sign in again to test your key.');
  client.setAuthTokenGetter(async () => token);
  console.log('PASS a refused key is 403; the sign-in message is for 401 only');

  // ---- On the person's own key, nothing of ours is spent
  client.setOllamaKey('junk-' + 'ollama-key-000');
  client.setOpenRouterKey('sk-or-v1-' + 'junk-key-000000');
  const ours = () => appCalls.filter((c) => c.url.startsWith('/api/search') || c.url.startsWith('/api/chutes'));
  const searching = async (service, model, apiKey = '') => {
    try {
      for await (const chunk of service.streamChat([{ role: 'user', content: 'latest news today' }], 'system', model, { enabled: true, apiKey, provider: 'tavily' })) void chunk;
    } catch {
      // a refused key ends the reply; only the calls matter here
    }
  };
  const junkServices = () => [
    [new client.OllamaService(), 'gemma4:31b'],
    [client.getAppOpenRouterService(settings('openrouter-byok')), FIRST],
  ];
  const mine = ours().length;
  for (const what of [401, 'ok', 'asksSearch']) {
    behave = () => what;
    for (const [service, model] of junkServices()) await searching(service, model);
  }
  assert.equal(ours().length, mine, 'no /api/search and no /api/chutes on a junk key');
  behave = () => 'ok';
  for (const [service, model] of junkServices()) await searching(service, model, 'own-search-key');
  const sent = ours().slice(mine);
  assert.ok(sent.length === 2 && sent.every((c) => c.url === '/api/search' && JSON.parse(c.body).userKey === 'own-search-key'),
    'with their own search key, only that key is used and there is no second provider on ours');
  const shared = ours().length;
  await searching(client.getAppOpenRouterService(settings('openrouter-free')), FIRST);
  assert.ok(ours().length > shared, 'the shared mode still searches');

  const both = { tavily: true, brave: true };
  for (const provider of ['ollama-byok', 'openrouter-byok']) {
    let use = client.platformUse({ ...settings(provider), apiKey: 'internal' }, 'chat', both);
    assert.deepEqual([use.canSearch, use.canUseHelpers], [false, false]);
    assert.equal(use.notice, 'On your own AI key, web search, voice and saved documents are off.');
    use = client.platformUse({ ...settings(provider), tavilyApiKey: 'own-search-key' }, 'chat', both);
    assert.deepEqual([use.canSearch, use.canUseHelpers], [true, false]);
    assert.equal(use.notice, 'On your own AI key, voice and saved documents are off.');
  }
  const free = client.platformUse(settings('openrouter-free'), 'chat', both);
  assert.deepEqual([free.canSearch, free.canUseHelpers, free.notice], [true, true, null]);
  console.log('PASS own key chats: zero calls to our search and Chutes routes');

  // ---- Each signed-in person sees only their own keys
  storage.clear();
  storage.set('openrouter_api_key', OR_KEY);
  client.setKeyOwner(null);
  assert.equal(client.getOpenRouterKey(), '', 'signed out reads nothing');
  assert.equal(storage.get('openrouter_api_key'), OR_KEY, 'and moves nothing');
  client.setKeyOwner('user_a');
  assert.equal(client.getOpenRouterKey(), OR_KEY, 'the older key moves to the signed-in person');
  assert.ok(!storage.has('openrouter_api_key'));
  client.setOllamaKey(OL_KEY);
  client.setKeyOwner('user_b');
  assert.deepEqual([client.getOpenRouterKey(), client.getOllamaKey()], ['', ''], 'another account sees none');
  client.setOpenRouterKey('');
  client.setKeyOwner('user_a');
  assert.deepEqual([client.getOpenRouterKey(), client.getOllamaKey()], [OR_KEY, OL_KEY], 'and cannot remove them');
  client.setKeyOwner('user_test');
  console.log('PASS keys are kept per signed-in person');

  await new Promise((r) => setTimeout(r, 100));
  assert.ok(database.some((c) => c.url.includes('model_call_log') && c.body), 'model calls were logged');
  assert.ok(database.some((c) => c.url.includes('query_cache') && c.body), 'replies were cached');
  const kept = JSON.stringify(database) + printed.join('\n');
  for (const key of [OR_KEY, OL_KEY, SERVER_KEY]) {
    assert.ok(!kept.includes(key), 'a key reached the database or a log');
    for (const call of [...upstream, ...appCalls, ...database]) assert.ok(!call.url.includes(key), 'a key is in a URL');
    for (const call of appCalls) assert.ok(!call.body.includes(key), 'a key is in a request body');
  }
  console.log('PASS keys never reach the database, logs, URLs or request bodies');

  console.log('ALL own-key smoke tests passed');
} catch (error) {
  realConsole.error('[own_key_smoke] FAIL', error);
  process.exitCode = 1;
} finally {
  Object.assign(console, realConsole);
  rmSync(work, { recursive: true, force: true });
}
