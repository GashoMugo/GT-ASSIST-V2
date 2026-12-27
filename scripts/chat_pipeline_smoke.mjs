#!/usr/bin/env node
/* global process, console, Request, Response, Buffer */
/**
 * Chat pipeline smoke tests (2026-11-28 round 4): images + model switching.
 *
 * Covers, with no network and no real keys:
 *  - I5: vision -> text switch sends NO image parts (placeholders), text -> vision
 *    re-sends them, and the stored conversation is never mutated (Chutes + OpenRouter)
 *  - H7: UI-only error messages and empty assistant placeholders are stripped
 *  - H4: media is kept only on the last 2 user turns
 *  - H3: unknown / no-tools models lose `tools` (and the payload builder gates on it)
 *  - I1: image parts for a non-vision model -> 400, >4 images -> 400, oversize -> 413,
 *    bad URL schemes -> 400, and a non-free vision model -> 400 in both modes
 *  - I3: the downscale helper caps the longest side at 1568
 *
 * Usage: node scripts/chat_pipeline_smoke.mjs
 */
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, sign as nodeSign } from 'node:crypto';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = process.cwd();
const work = mkdtempSync(join(tmpdir(), 'chat-pipeline-smoke-'));
const esbuildBin = join(root, 'node_modules', '.bin', 'esbuild');

if (!existsSync(esbuildBin)) {
  console.error('[chat_pipeline_smoke] FAIL: esbuild not found — run npm ci first.');
  process.exit(1);
}

const bundle = (entry, out, defines = []) =>
  execFileSync(
    esbuildBin,
    [entry, '--bundle', '--format=esm', '--platform=node', '--outfile=' + join(work, out), ...defines],
    { cwd: root, stdio: 'pipe' }
  );

const IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';

try {
  bundle('services/modelCaps.ts', 'modelCaps.mjs');
  bundle('services/imageDownscale.ts', 'imageDownscale.mjs');

  const capsMod = await import('file://' + join(work, 'modelCaps.mjs'));
  const imgMod = await import('file://' + join(work, 'imageDownscale.mjs'));

  // ---- I5: caps tables for both providers
  const chutesVision = capsMod.getModelCaps('chutes', 'Qwen/Qwen3.6-27B-TEE');
  const chutesText = capsMod.getModelCaps('chutes', 'deepseek-ai/DeepSeek-V3.2-TEE');
  assert.equal(chutesVision.vision, true, 'Chutes vision model must report vision:true');
  assert.equal(chutesText.vision, false, 'Chutes text model must report vision:false');
  assert.equal(chutesText.tools, true, 'Chutes chat models keep tools');
  assert.equal(capsMod.getModelCaps('chutes', 'nope/unknown').vision, false, 'unknown id -> vision:false');
  assert.equal(capsMod.getModelCaps('chutes', 'nope/unknown').tools, false, 'unknown id -> tools:false');
  assert.equal(capsMod.getModelCaps('openrouter-free', 'unknown/model').vision, false, 'unknown OpenRouter id -> vision:false');

  capsMod.registerModelCaps('openrouter-free', 'free/vision:free', {
    vision: true, tools: true, audio: false, video: false, contextLength: 32000,
  });
  capsMod.registerModelCaps('openrouter-byok', 'free/vision:free', {
    vision: true, tools: true, audio: false, video: false, contextLength: 32000,
  });
  const orVision = capsMod.getModelCaps('openrouter-free', 'free/vision:free');
  assert.equal(orVision.vision, true, 'OpenRouter vision caps come from input_modalities');
  assert.equal(orVision.contextLength, 32000, 'context length carried through');
  console.log('PASS I5 caps: Chutes + OpenRouter capability tables, unknown ids fail closed');

  // ---- I5/H7/H4: the sanitiser
  const history = [
    { role: 'user', content: 'hi', id: '1', model: 'x', timestamp: 1 },
    { role: 'assistant', content: 'hello', id: '2', sources: [], media: [] },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'what is this?' },
        { type: 'image_url', image_url: { url: IMAGE } },
      ],
      id: '3',
    },
    { role: 'system', content: 'Error: boom', isError: true },
    { role: 'assistant', content: '', id: '5' },
    { role: 'assistant', content: 'It is a chart.', id: '6' },
  ];
  const snapshot = JSON.stringify(history);

  const forText = capsMod.toProviderMessages(history, chutesText);
  const forVision = capsMod.toProviderMessages(history, chutesVision);

  assert.equal(JSON.stringify(history), snapshot, 'the stored conversation must never be mutated');
  assert.ok(
    !JSON.stringify(forText).includes('image_url'),
    'vision -> text: no image parts may be sent'
  );
  assert.ok(
    JSON.stringify(forText).includes('[Image shared earlier: not visible to this model]'),
    'vision -> text: the image becomes a text placeholder'
  );
  assert.ok(JSON.stringify(forVision).includes('image_url'), 'text -> vision: the image is re-sent');
  assert.ok(JSON.stringify(forText).includes('what is this?'), 'all text is kept');
  assert.equal(
    forText.some((m) => m.role === 'system' && String(m.content).startsWith('Error:')),
    false,
    'H7: UI-only error messages are stripped'
  );
  assert.equal(
    forText.some((m) => m.role === 'assistant' && m.content === ''),
    false,
    'H7: an empty assistant placeholder is dropped'
  );
  assert.deepEqual(
    Object.keys(forVision[0]).sort(),
    ['content', 'role'],
    'only whitelisted fields ship (no id/model/timestamp/sources)'
  );

  // H4: media is kept on the last 2 user turns only.
  const manyTurns = [1, 2, 3].map((n) => ({
    role: 'user',
    content: [
      { type: 'text', text: `turn ${n}` },
      { type: 'image_url', image_url: { url: IMAGE } },
    ],
  }));
  const trimmed = capsMod.toProviderMessages(manyTurns, chutesVision);
  assert.ok(JSON.stringify(trimmed[0]).includes('omitted to keep the request small'), 'H4: oldest media is dropped');
  assert.ok(JSON.stringify(trimmed[1]).includes('image_url'), 'H4: second-oldest media kept');
  assert.ok(JSON.stringify(trimmed[2]).includes('image_url'), 'H4: newest media kept');

  // H3: a model without function calling gets no tool messages or tool_calls.
  const toolTurn = [
    { role: 'user', content: 'search please' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'web_search', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', name: 'web_search', content: 'results' },
    { role: 'assistant', content: 'Here is the answer.' },
  ];
  const noTools = capsMod.toProviderMessages(toolTurn, { vision: false, tools: false, audio: false, video: false, contextLength: 0 });
  assert.equal(noTools.some((m) => m.role === 'tool'), false, 'no-tools model: tool messages dropped');
  assert.equal(noTools.some((m) => m.tool_calls), false, 'no-tools model: tool_calls dropped');
  assert.ok(JSON.stringify(noTools).includes('Here is the answer.'), 'the answer text survives');
  const withTools = capsMod.toProviderMessages(toolTurn, { vision: false, tools: true, audio: false, video: false, contextLength: 0 });
  assert.ok(withTools.some((m) => m.role === 'tool'), 'tools-capable model keeps the tool turn');

  // H8: the trimmer drops whole turns, never the system prompt.
  const long = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'a'.repeat(4000) },
    { role: 'assistant', content: 'b'.repeat(4000) },
    { role: 'user', content: 'latest' },
  ];
  const fitted = capsMod.trimToContext(long, 3000, 512);
  assert.equal(fitted[0].role, 'system', 'the system prompt survives trimming');
  assert.equal(fitted.at(-1).content, 'latest', 'the newest turn survives trimming');

  // ---- H3 wiring: the shared payload builder gates tools on caps.
  const chutesSrc = readFileSync(join(root, 'services/chutes.ts'), 'utf8');
  assert.match(chutesSrc, /caps\.tools/, 'chutes.ts must gate tools on caps.tools');
  assert.match(chutesSrc, /toProviderMessages\(messages, caps\)/, 'chutes.ts must sanitise at the one choke point');
  assert.match(chutesSrc, /X-Proxy-Error/, 'fetchWithRetry must not retry proxy errors');
  assert.match(chutesSrc, /friendlyHttpError/, 'provider errors must go through the formatter');
  console.log('PASS I5/H7/H4/H8/H3: sanitiser, placeholders, error stripping, media budget, tool gate');

  // ---- I3: downscale helper
  assert.deepEqual(imgMod.fitWithin(4000, 3000), { width: 1568, height: 1176 }, 'longest side capped, ratio kept');
  assert.deepEqual(imgMod.fitWithin(800, 600), { width: 800, height: 600 }, 'small images untouched');
  assert.deepEqual(imgMod.fitWithin(300, 2000), { width: 235, height: 1568 }, 'portrait capped');
  console.log('PASS I3: fitWithin caps the longest side at 1568');

  // ---- I1: server image validation
  bundle('api/openrouter.ts', 'openrouter.mjs');
  const mod = await import('file://' + join(work, 'openrouter.mjs'));

  const { publicKey: testPub, privateKey: testPriv } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  delete process.env.CLERK_SECRET_KEY;
  process.env.CLERK_JWT_KEY = testPub.export({ type: 'spki', format: 'pem' });
  process.env.OPENROUTER_API_KEY = 'sk-or-v1-' + 'server-test-key-0000';
  const now = Math.floor(Date.now() / 1000);
  const b64url = (input) => Buffer.from(input).toString('base64url');
  const header = b64url(JSON.stringify({ alg: 'RS256', kid: 'test-kid', typ: 'JWT', cat: 'cl_B7d4PD111AAA' }));
  const payload = b64url(JSON.stringify({ sub: 'user_test', iss: 'https://test-instance.clerk.accounts.dev', iat: now - 10, nbf: now - 10, exp: now + 3600 }));
  const sig = nodeSign('RSA-SHA256', Buffer.from(`${header}.${payload}`), testPriv);
  const auth = { authorization: 'Bearer ' + `${header}.${payload}.${sig.toString('base64url')}` };

  const zero = { prompt: '0', completion: '0' };
  const MODELS = [
    { id: 'free/text:free', name: 'Free Text', pricing: zero, architecture: { output_modalities: ['text'], input_modalities: ['text'] } },
    { id: 'free/vision:free', name: 'Free Vision', pricing: zero, architecture: { output_modalities: ['text'], input_modalities: ['text', 'image'] } },
    { id: 'paid/vision', name: 'Paid Vision', pricing: { prompt: '0.0001', completion: '0.0002' }, architecture: { output_modalities: ['text'], input_modalities: ['text', 'image'] } },
  ];
  // Credits have their own tests (credits_smoke.mjs). Here every charge succeeds.
  process.env.SUPABASE_URL = 'http://database.test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-test-key';
  globalThis.fetch = async (url) => {
    if (String(url).startsWith(process.env.SUPABASE_URL)) return new Response('"charged"');
    if (String(url).includes('/api/v1/models')) {
      return new Response(JSON.stringify({ data: MODELS }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const post = (body, headers = {}) =>
    new Request('http://localhost/api/openrouter', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { ...auth, ...headers },
    });
  const imageMessage = (url) => [{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url } }] }];

  let res = await mod.POST(post({ body: { model: 'free/text:free', messages: imageMessage(IMAGE) } }));
  assert.equal(res.status, 400, 'image -> non-vision model: 400');
  assert.match((await res.json()).error, /can't read images/, 'the 400 names the Vision requirement');

  res = await mod.POST(post({ body: { model: 'free/vision:free', messages: imageMessage(IMAGE) } }));
  assert.equal(res.status, 200, 'image -> free vision model: allowed');

  res = await mod.POST(post({ body: { model: 'free/vision:free', messages: [{ role: 'user', content: [1, 2, 3, 4, 5].map(() => ({ type: 'image_url', image_url: { url: IMAGE } })) }] } }));
  assert.equal(res.status, 400, 'more than 4 images: 400');
  assert.match((await res.json()).error, /Too many images/);

  const huge = 'data:image/png;base64,' + 'A'.repeat(3_600_000);
  res = await mod.POST(post({ body: { model: 'free/vision:free', messages: imageMessage(huge) } }));
  assert.equal(res.status, 413, 'oversize image: 413');
  assert.match((await res.json()).error, /Image too large/);

  for (const bad of ['http://example.com/a.png', 'file:///etc/passwd', 'javascript:alert(1)', 'https://127.0.0.1/a.png', 'https://localhost/a.png', 'https://foo.internal/a.png']) {
    res = await mod.POST(post({ body: { model: 'free/vision:free', messages: imageMessage(bad) } }));
    assert.equal(res.status, 400, `${bad} -> 400`);
  }

  res = await mod.POST(post({ body: { model: 'free/vision:free', messages: [{ role: 'user', content: [{ type: 'audio_url', audio_url: { url: IMAGE } }] }] } }));
  assert.equal(res.status, 400, 'unsupported part type -> 400');

  for (const headers of [{}, { 'x-openrouter-key': 'sk-or-v1-' + 'user-byo-test-key-9999' }]) {
    res = await mod.POST(post({ body: { model: 'paid/vision', messages: imageMessage(IMAGE) } }, headers));
    assert.equal(res.status, 400, `a non-free vision model -> 400 (${headers['x-openrouter-key'] ? 'BYO' : 'server'} mode)`);
  }
  console.log('PASS I1: image parts validated (modality, count, size, scheme, paid model)');

  // ---- I2: the model list carries the fields the picker badge needs
  res = await mod.GET(new Request('http://localhost/api/openrouter?action=models', { headers: auth }));
  const list = (await res.json()).models;
  const visionRow = list.find((m) => m.id === 'free/vision:free');
  assert.deepEqual(visionRow.inputModalities, ['text', 'image'], 'GET models exposes input_modalities');
  assert.ok(Array.isArray(visionRow.supportedParameters), 'GET models exposes supported_parameters');
  assert.equal(typeof visionRow.contextLength, 'number', 'GET models exposes context_length');
  console.log('PASS I2: /models exposes inputModalities + supportedParameters + contextLength');

  console.log('ALL chat pipeline smoke tests passed');
} finally {
  rmSync(work, { recursive: true, force: true });
}
