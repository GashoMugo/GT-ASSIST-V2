#!/usr/bin/env node
/* global process, console, Request */
/**
 * Payment tests: the real paystack-webhook handler, fed signed events, against the
 * repo's own SQL in an in-process Postgres (PGlite). No network, no keys.
 *
 * The whole list runs from three starting points: the repo's earlier SQL, the hosted
 * database, and a database where the migration was already applied.
 *
 * Usage: node scripts/payment_webhook_smoke.mjs
 */
import assert from 'node:assert/strict';
import { ALERT_EXTENSIONS, ALERTS, documented } from './payment_alert_helpers.mjs';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { build } from 'esbuild';

const SECRET = 'local-test-secret';
const read = (file) => readFileSync(join(process.cwd(), file), 'utf8');
const MIGRATION = read('supabase/migrations/server_side_payment_validation.sql');
const work = mkdtempSync(join(tmpdir(), 'payments-'));
let db;

// ---------- database ----------
const rows = async (sql, params) => (await db.query(sql, params)).rows;

async function createDatabase() {
  db = new PGlite();
  // Supabase's stock roles and default grants.
  await db.exec(`
    SET TimeZone = 'UTC';
    CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
    GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
    CREATE SCHEMA storage;
    CREATE TABLE storage.objects (bucket_id TEXT, name TEXT);
    CREATE FUNCTION storage.foldername(name TEXT) RETURNS TEXT[] LANGUAGE sql AS
      $$ SELECT (string_to_array(name, '/'))[1:cardinality(string_to_array(name, '/')) - 1] $$;
    ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
    GRANT USAGE ON SCHEMA storage TO anon, authenticated;
    GRANT ALL ON storage.objects TO anon, authenticated;`);
  await db.exec(read('database/migrations/week3_new_database_schema.sql'));
  await db.exec(`ALTER TABLE users ADD COLUMN paystack_customer_code TEXT;
    ALTER TABLE subscriptions RENAME COLUMN stripe_subscription_id TO paystack_subscription_code;
    CREATE TABLE knowledge_documents (user_id TEXT); CREATE TABLE knowledge_chunks (user_id TEXT);`);
  await db.exec(read('database/migrations/unified_credit_system.sql'));
  await db.exec(read('database/migrations/storage_policies.sql'));
  await db.exec(read('supabase/migrations/paystack_event_ledger.sql'));
  // PGlite has no pgvector here, so leave out the search function.
  await db.exec(read('supabase/migrations/enable_rls_and_secure_functions.sql')
    .replace(/CREATE OR REPLACE FUNCTION search_knowledge[\s\S]*?\$\$;\n/, '')
    .replace(/^.*FUNCTION search_knowledge.*$/gm, ''));
}

/** Sections 1 and 2 of the migration describe what the hosted database already has. */
const HOSTED = `${MIGRATION.slice(0, MIGRATION.indexOf('-- 3. Columns'))}
  COMMIT;
  ALTER TABLE subscriptions ADD COLUMN paystack_email_token TEXT, ADD COLUMN last_payment_date TIMESTAMPTZ;`;

/** Runs one statement the way the API does for a browser (or server) request. */
async function as(role, sub, sql, params) {
  await db.exec(`BEGIN; SET LOCAL ROLE ${role};`);
  try {
    await db.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ role, sub })]);
    const result = (await db.query(sql, params)).rows;
    await db.exec('COMMIT');
    return result;
  } catch (error) {
    await db.exec('ROLLBACK');
    throw error;
  }
}

const client = {
  rpc: async (name, args) => {
    const sent = JSON.parse(JSON.stringify(args)); // what supabase-js puts on the wire
    const keys = Object.keys(sent);
    try {
      const [row] = await as('service_role', undefined,
        `SELECT ${name}(${keys.map((key, i) => `${key} => $${i + 1}`)}) AS result`, Object.values(sent));
      return { data: row.result, error: null };
    } catch (error) {
      return { data: null, error };
    }
  },
};

// ---------- webhook ----------
let loaded = 0;
async function loadHandler(edit = (code) => code) {
  let handler;
  globalThis.__test = { serve: (fn) => { handler = fn; }, client };
  globalThis.Deno = { env: { get: (key) => ({ PAYSTACK_SECRET_KEY: SECRET, SUPABASE_URL: 'http://local', SUPABASE_SERVICE_ROLE_KEY: 'local' })[key] } };
  const bundle = await build({
    entryPoints: ['supabase/functions/paystack-webhook/index.ts'], bundle: true, format: 'esm', platform: 'node', write: false,
    plugins: [{ name: 'deno-imports', setup(b) {
      b.onResolve({ filter: /^https:/ }, ({ path }) => ({ path, namespace: 'deno' }));
      b.onLoad({ filter: /.*/, namespace: 'deno' }, () => ({ contents:
        'export const serve = globalThis.__test.serve; export const createClient = () => globalThis.__test.client; export const crypto = globalThis.crypto;' }));
    } }],
  });
  const file = join(work, `webhook-${loaded++}.mjs`);
  writeFileSync(file, edit(bundle.outputFiles[0].text));
  await import(pathToFileURL(file));
  return handler;
}

async function loadPriceList() {
  const bundle = await build({ entryPoints: ['lib/paystack.ts'], bundle: true, format: 'esm', write: false, define: { 'import.meta.env': '{}' } });
  const file = join(work, 'prices.mjs');
  writeFileSync(file, bundle.outputFiles[0].text);
  return import(pathToFileURL(file));
}

const handler = await loadHandler();
// The same webhook after the documented fix: an older plan and its price are on the list too.
const OLD_BASIC = { id: 'PLN_old_basic', tier: 'basic', price: 800 };
const handlerWithOldPlan = await loadHandler((code) => code.replace(/PLANS = .*new Map\(\[/, '$&["PLN_old_basic", { tier: "basic", price: 800 }],'));
const { PRICING_PLANS, CREDIT_PACKAGES } = await loadPriceList();
const STARTER = CREDIT_PACKAGES[0];
const NO_USER = { type: 'payment', packageId: STARTER.id };
const [BASIC, PLUS, PRO] = ['basic', 'plus', 'pro'].map((tier) => PRICING_PLANS.find((plan) => plan.tier === tier));

let logged = [];
async function send(event, signature, webhook = handler) {
  const body = JSON.stringify(event);
  const { log, error } = console;
  logged = [];
  console.log = () => {};
  console.error = (line) => logged.push(line);
  try {
    const response = await webhook(new Request('http://local/', { method: 'POST', body, headers: {
      'x-paystack-signature': signature ?? createHmac('sha512', SECRET).update(body).digest('hex') } }));
    return response.status;
  } finally {
    Object.assign(console, { log, error });
  }
}

// ---------- event builders ----------
let nextId = 1;
const charge = (user, kes, extra = {}) => {
  const id = nextId++;
  return { event: 'charge.success', data: { id, reference: `T${id}`, status: 'success', amount: kes * 100, currency: 'KES',
    customer: { customer_code: `CUS_${user}` }, plan: {}, ...extra } };
};
const packCharge = (user, pack, kes = pack.price, extra) =>
  charge(user, kes, { metadata: { userId: user, type: 'payment', packageId: pack.id }, ...extra });
const planCharge = (user, plan, kes = plan.price, extra) =>
  charge(user, kes, { metadata: { userId: user, type: 'subscription', planId: plan.id }, plan: { plan_code: plan.id }, ...extra });
const subscription = (type, user, plan, code, extra = {}) => ({ event: `subscription.${type}`, data: {
  subscription_code: code, plan: { plan_code: plan.id }, customer: { customer_code: `CUS_${user}` }, ...extra } });

// ---------- state helpers ----------
const signUp = (user) => as('authenticated', user, 'SELECT sync_user_profile($1, $2)', [user, `${user}@example.test`]);
const spend = async (user, amount = 1) => (await as('authenticated', user, `SELECT * FROM deduct_user_credits($1, $2, 'chat')`, [user, amount]))[0];
const account = async (user) => (await rows('SELECT credits, daily_credits AS daily, subscription_tier AS tier FROM users WHERE id = $1', [user]))[0];
const subs = (user) => rows(`SELECT tier, status, paystack_subscription_code AS code, cancel_at_period_end AS cancelled,
  round(extract(epoch FROM current_period_end - (now() AT TIME ZONE 'UTC')) / 86400)::int AS days_left
  FROM subscriptions WHERE user_id = $1 ORDER BY created_at, id`, [user]);
const endPaidPeriod = (user, plan) => db.query(`UPDATE subscriptions SET current_period_end = (now() AT TIME ZONE 'UTC') - interval '1 minute'
  WHERE user_id = $1 AND tier = $2`, [user, plan.tier]);
const eventId = (event) => `${event.event}:${event.data.id ?? event.data.subscription_code}`;
const ledgerRow = async (event) => (await rows('SELECT status, note FROM paystack_event_ledger WHERE paystack_event_id = $1', [eventId(event)]))[0];
const reopen = async (event) => (await db.query(documented(`UPDATE paystack_event_ledger SET status = 'unmatched'`, { EVENT_ID: eventId(event) }))).affectedRows;
const close = async (event) => (await db.query(documented(`UPDATE paystack_event_ledger SET status = 'ignored'`, { EVENT_ID: eventId(event) }))).affectedRows;
const NEW_ACCOUNT = { credits: 10, daily: 0, tier: 'free' };

// ---------- tests ----------
const tests = {
  'normal purchase: every credit pack adds its credits': async (user) => {
    let credits = 10;
    for (const pack of CREDIT_PACKAGES) {
      assert.equal(await send(packCharge(user, pack)), 200);
      credits += pack.credits;
      assert.deepEqual(await account(user), { ...NEW_ACCOUNT, credits });
    }
    const log = await rows(`SELECT amount FROM credits_log WHERE user_id = $1 AND action = 'purchase' ORDER BY amount`, [user]);
    assert.deepEqual(log.map((row) => row.amount), CREDIT_PACKAGES.map((pack) => pack.credits).sort((a, b) => a - b));
  },

  'normal purchase: every plan sets its tier and daily credits': async (user) => {
    for (const [plan, daily] of [[BASIC, 300], [PLUS, 500], [PRO, 0]]) {
      const buyer = `${user}_${plan.tier}`;
      await signUp(buyer);
      assert.equal(await send(planCharge(buyer, plan)), 200);
      assert.deepEqual(await account(buyer), { credits: 10, daily, tier: plan.tier });
      assert.equal((await subs(buyer)).length, 1);
    }
  },

  'underpaid: a charge below the list price grants nothing': async (user) => {
    for (const pack of CREDIT_PACKAGES) assert.equal(await send(packCharge(user, pack, pack.price - 0.01)), 200);
    for (const plan of PRICING_PLANS) assert.equal(await send(planCharge(user, plan, plan.price - 0.01)), 200);
    assert.deepEqual(await account(user), NEW_ACCOUNT);
    assert.deepEqual(await subs(user), []);
    const recorded = await rows(`SELECT DISTINCT status FROM paystack_event_ledger WHERE user_id = $1`, [user]);
    assert.deepEqual(recorded, [{ status: 'rejected' }], 'kept on record for support');
  },

  'wrong currency: only KES is accepted': async (user) => {
    for (const currency of ['USD', 'NGN', 'kes', undefined]) {
      assert.equal(await send(packCharge(user, CREDIT_PACKAGES[2], 500, { currency })), 200);
      assert.equal(await send(planCharge(user, PRO, 3000, { currency })), 200);
    }
    assert.deepEqual(await account(user), NEW_ACCOUNT);
  },

  'plan: read from Paystack\'s plan object, not from metadata': async (user) => {
    const metadata = { userId: user, type: 'subscription', planId: PRO.id };
    await send(charge(user, PRO.price, { metadata }));
    assert.deepEqual(await account(user), NEW_ACCOUNT, 'no plan object, no plan');
    await send(charge(user, BASIC.price, { metadata, plan: { plan_code: BASIC.id } }));
    assert.deepEqual(await account(user), { credits: 10, daily: 300, tier: 'basic' }, 'the plan object wins');
  },

  'one payment buys one thing': async (user) => {
    const metadata = { userId: user, type: 'payment', packageId: 'credits_500' };
    await send(charge(user, BASIC.price, { metadata, plan: { plan_code: BASIC.id } }));
    assert.deepEqual(await account(user), { credits: 10, daily: 300, tier: 'basic' });
  },

  'unknown pack or plan grants nothing': async (user) => {
    for (const packageId of ['credits_9999', 'constructor', undefined]) {
      await send(charge(user, 1000, { metadata: { userId: user, type: 'payment', packageId } }));
    }
    await send(charge(user, 3000, { metadata: { userId: user, type: 'subscription' }, plan: { plan_code: 'PLN_other_pro' } }));
    assert.deepEqual(await account(user), NEW_ACCOUNT);
  },

  'replay: the same event counts once': async (user) => {
    const pack = packCharge(user, CREDIT_PACKAGES[0]);
    const plan = planCharge(user, BASIC);
    for (const event of [pack, pack, plan, plan, pack]) assert.equal(await send(event), 200);
    assert.deepEqual(await account(user), { credits: 60, daily: 300, tier: 'basic' });
    assert.equal((await subs(user)).length, 1);
  },

  'database failure, then retry: nothing half-done, then granted once': async (user) => {
    // Each table fails in turn, so the failure lands before, during and after the grant.
    const cases = [
      ['paystack_event_ledger', packCharge(user, CREDIT_PACKAGES[2]), { credits: 510, daily: 0, tier: 'free' }],
      ['credits_log', packCharge(user, CREDIT_PACKAGES[2]), { credits: 1010, daily: 0, tier: 'free' }],
      ['subscriptions', planCharge(user, PLUS), { credits: 1010, daily: 500, tier: 'plus' }],
    ];
    for (const [table, event, expected] of cases) {
      const before = await account(user);
      await db.exec(`ALTER TABLE ${table} RENAME TO offline`);
      const status = await send(event);
      await db.exec(`ALTER TABLE offline RENAME TO ${table}`);
      assert.equal(status, 500, `${table}: Paystack is asked to retry`);
      assert.deepEqual(await account(user), before, `${table}: nothing granted yet`);
      assert.deepEqual(await rows('SELECT 1 FROM paystack_event_ledger WHERE reference = $1', [event.data.reference]), []);

      assert.equal(await send(event), 200, `${table}: retry`);
      assert.deepEqual(await account(user), expected, `${table}: granted`);
      assert.equal(await send(event), 200, `${table}: repeat`);
      assert.deepEqual(await account(user), expected, `${table}: granted once`);
    }
  },

  'cancellation: the plan runs to the end of the paid period, packs are kept': async (user) => {
    await send(packCharge(user, CREDIT_PACKAGES[1]));
    await send(planCharge(user, BASIC));
    const nextPayment = new Date(Date.now() + 28 * 864e5).toISOString();
    assert.equal(await send(subscription('create', user, BASIC, `SUB_${user}`, { next_payment_date: nextPayment })), 200);
    assert.deepEqual(await subs(user), [{ tier: 'basic', status: 'active', code: `SUB_${user}`, cancelled: false, days_left: 28 }]);

    for (const type of ['not_renew', 'disable']) {
      assert.equal(await send(subscription(type, user, BASIC, `SUB_${user}`)), 200);
      assert.deepEqual(await account(user), { credits: 160, daily: 300, tier: 'basic' }, `${type}: still paid for`);
      assert.equal((await subs(user))[0].cancelled, true);
    }

    await endPaidPeriod(user, BASIC);
    assert.equal((await spend(user)).success, true);
    assert.deepEqual(await account(user), { credits: 159, daily: 0, tier: 'free' });
    assert.equal((await subs(user))[0].status, 'canceled');
  },

  'cancellation: a disable event after the paid period ends the plan at once': async (user) => {
    await send(packCharge(user, CREDIT_PACKAGES[0]));
    await send(planCharge(user, PRO));
    await send(subscription('create', user, PRO, `SUB_${user}`));
    await endPaidPeriod(user, PRO);
    assert.equal(await send(subscription('disable', user, PRO, `SUB_${user}`)), 200);
    assert.deepEqual(await account(user), { credits: 60, daily: 0, tier: 'free' });
  },

  'cancellation: signing in after the paid period shows the free plan': async (user) => {
    await send(planCharge(user, PRO));
    await send(subscription('not_renew', user, PRO, `SUB_${user}`));
    await endPaidPeriod(user, PRO);
    await signUp(user);
    assert.deepEqual(await account(user), NEW_ACCOUNT);
  },

  'cancellation: another paid plan keeps running': async (user) => {
    await send(planCharge(user, BASIC));
    await send(subscription('create', user, BASIC, `SUB_${user}_1`));
    await send(planCharge(user, PLUS));
    await send(subscription('create', user, PLUS, `SUB_${user}_2`));
    assert.equal((await account(user)).tier, 'plus');
    await endPaidPeriod(user, BASIC);
    await send(subscription('disable', user, BASIC, `SUB_${user}_1`));
    assert.equal((await account(user)).tier, 'plus');
    await endPaidPeriod(user, PLUS);
    await send(subscription('disable', user, PLUS, `SUB_${user}_2`));
    assert.equal((await account(user)).tier, 'free');
  },

  'renewal: extends the same subscription, with or without our metadata': async (user) => {
    await send(planCharge(user, BASIC));
    await send(subscription('create', user, BASIC, `SUB_${user}`));
    for (const metadata of [{ userId: user, type: 'subscription', planId: BASIC.id }, '', null]) {
      await endPaidPeriod(user, BASIC);
      assert.equal(await send(planCharge(user, BASIC, BASIC.price, { metadata })), 200);
      const [sub, ...others] = await subs(user);
      assert.ok(sub.days_left >= 28 && sub.days_left <= 31, `extended by a month (${sub.days_left} days)`);
      assert.deepEqual(others, []);
    }
  },

  'renewal: a plan with no renewal payment ends 3 days after the paid period': async (user) => {
    const paidUntil = (days) => db.query(`UPDATE subscriptions SET current_period_end = (now() AT TIME ZONE 'UTC') - $2 * interval '1 day'
      WHERE user_id = $1`, [user, days]);
    await send(planCharge(user, BASIC));
    await paidUntil(2.9);
    await signUp(user);
    assert.equal((await account(user)).tier, 'basic');
    await paidUntil(3.1);
    await signUp(user);
    assert.deepEqual(await account(user), NEW_ACCOUNT);

    // A late payment starts the plan again.
    assert.equal(await send(planCharge(user, BASIC, BASIC.price, { metadata: null })), 200);
    assert.deepEqual(await account(user), { credits: 10, daily: 300, tier: 'basic' });
  },

  'event order: subscription.create before the charge is retried and then linked': async (user) => {
    const create = subscription('create', user, PLUS, `SUB_${user}`);
    assert.equal(await send(create), 500);
    assert.equal(await send(planCharge(user, PLUS)), 200);
    assert.equal(await send(create), 200);
    assert.equal((await subs(user))[0].code, `SUB_${user}`);
  },

  'payment before the account exists is granted on retry': async (user) => {
    const event = packCharge(`${user}_late`, CREDIT_PACKAGES[0]);
    assert.equal(await send(event), 500);
    await signUp(`${user}_late`);
    assert.equal(await send(event), 200);
    assert.equal(await send(event), 200);
    assert.equal((await account(`${user}_late`)).credits, 60);
  },

  'sign-up: creates the account, and balances stay server-managed': async (user) => {
    assert.deepEqual(await account(user), NEW_ACCOUNT);
    assert.equal((await spend(user, 3)).success, true);
    assert.equal((await account(user)).credits, 7);
    for (const amount of [0, -1, null]) assert.equal((await spend(user, amount)).success, false);
    assert.equal((await account(user)).credits, 7);

    for (const change of [`credits = 8`, `daily_credits = 1`, `subscription_tier = 'basic'`]) {
      await assert.rejects(as('authenticated', user, `UPDATE users SET ${change} WHERE id = $1`, [user]), /server-managed/);
    }
    assert.deepEqual(await account(user), { ...NEW_ACCOUNT, credits: 7 });

    const [{ ledger }] = await rows(`SELECT bool_or(has_table_privilege(r, 'paystack_event_ledger', 'SELECT, INSERT, UPDATE, DELETE')) AS ledger
      FROM unnest(ARRAY['anon', 'authenticated']) r`);
    assert.equal(ledger, false);
    const callable = async (role) => (await rows(`SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace
      AND prosecdef AND has_function_privilege($1, oid, 'EXECUTE') ORDER BY 1`, [role])).map((row) => row.proname);
    assert.deepEqual(await callable('anon'), ['sync_user_profile']);
    assert.deepEqual(await callable('authenticated'), ['add_user_credits', 'claim_refund', 'deduct_user_credits', 'sync_user_profile']);
  },

  'refund: a failed generation gives its credits back once': async (user) => {
    const addCredits = async (amount, action) => (await as('authenticated', user, 'SELECT add_user_credits($1, $2, $3) AS ok', [user, amount, action]))[0].ok;
    await spend(user, 4);
    assert.equal(await addCredits(4, 'refund'), true);
    assert.equal(await addCredits(4, 'refund'), false);
    assert.equal(await addCredits(4, 'purchase'), false);
    assert.deepEqual(await account(user), NEW_ACCOUNT);

    // Media refunds write the balance directly. Credits return to the pool they came from.
    await send(planCharge(user, BASIC));
    await spend(user, 5);
    await as('authenticated', user, 'UPDATE users SET credits = credits + 5 WHERE id = $1', [user]);
    assert.deepEqual(await account(user), { credits: 10, daily: 300, tier: 'basic' });
  },

  'storage: files belong to the user who uploaded them': async (user) => {
    const [{ id }] = await rows('INSERT INTO chat_sessions (user_id) VALUES ($1) RETURNING id', [user]);
    const add = (who, bucket, name) => as('authenticated', who, 'INSERT INTO storage.objects VALUES ($1, $2) RETURNING name', [bucket, name]);
    const remove = (role, who, name) => as(role, who, 'DELETE FROM storage.objects WHERE name = $1 RETURNING name', [name]);
    for (const [bucket, name] of [['media-assets', `${user}/s/1.png`], ['chat-audio', `${id}/1.wav`]]) {
      await add(user, bucket, name);
      assert.deepEqual(await remove('authenticated', 'someone_else', name), []);
      assert.deepEqual(await remove('anon', undefined, name), []);
      assert.deepEqual(await remove('authenticated', user, name), [{ name }]);
    }
    await assert.rejects(add('someone_else', 'media-assets', `${user}/s/2.png`), /row-level security/);
  },

  'Basic plan: the first charge of a new day refills the allowance': async (user) => {
    await send(planCharge(user, BASIC));
    await db.query(`UPDATE users SET credits = 0, daily_credits = 0, last_credit_reset = now() - interval '1 day' WHERE id = $1`, [user]);
    assert.equal((await spend(user)).success, true);
    assert.deepEqual(await account(user), { credits: 0, daily: 299, tier: 'basic' });
  },

  'refused: a plan missing from the price list is kept for a person': async (user) => {
    // Renewals may arrive without our metadata.
    for (const metadata of [{ userId: user, type: 'subscription', planId: OLD_BASIC.id }, '', null]) {
      const event = planCharge(user, OLD_BASIC, 800, { metadata });
      assert.equal(await send(event), 200);
      assert.deepEqual(await ledgerRow(event), { status: 'rejected', note: 'plan is not on the price list' });
      assert.match(logged.join(), /Payment not granted/);
    }
    assert.deepEqual(await account(user), NEW_ACCOUNT);
  },

  'refused: a pack payment without a user id is kept for a person': async (user) => {
    for (const userId of [undefined, null, '', 7]) {
      const event = packCharge(user, STARTER, 100, { metadata: { ...NO_USER, userId } });
      assert.equal(await send(event), 200);
      assert.deepEqual(await ledgerRow(event), { status: 'rejected', note: 'no user id on the payment' });
      assert.match(logged.join(), /Payment not granted/);
    }
    const unclear = charge(user, 100, { metadata: { userId: user } });
    assert.equal(await send(unclear), 200);
    assert.equal((await ledgerRow(unclear)).status, 'rejected', 'has our user id but no purchase');
  },

  'refused: the "needs a person" query finds both, payments from elsewhere stay ignored': async (user) => {
    const refused = [planCharge(user, OLD_BASIC), packCharge(user, STARTER, 100, { metadata: NO_USER })];
    const elsewhere = [undefined, null, '', {}, { referrer: 'https://example.test' }].map((metadata) => charge(user, 100, { metadata }));
    for (const event of [...refused, ...elsewhere]) assert.equal(await send(event), 200);
    const listed = (await rows(documented('SELECT paystack_event_id, created_at'))).map((row) => row.reference);
    const found = (events) => events.filter((event) => listed.includes(event.data.reference)).length;
    assert.equal(`${found(refused)} of 2`, '2 of 2');
    assert.equal(found(elsewhere), 0);
    for (const event of elsewhere) assert.equal((await ledgerRow(event)).status, 'ignored');
  },

  'recovery: with the price list fixed, reopening the row and resending grants once': async (user) => {
    const event = planCharge(user, OLD_BASIC);
    const create = subscription('create', user, BASIC, `SUB_${user}`);
    await send(event);
    assert.equal(await send(create), 500, 'nothing to link yet');
    assert.equal(await send(event, undefined, handlerWithOldPlan), 200);
    assert.deepEqual(await account(user), NEW_ACCOUNT, 'resending alone changes nothing');

    assert.equal(await reopen(event), 1, 'the documented UPDATE finds the row');
    assert.equal(await send(event, undefined, handlerWithOldPlan), 200);
    assert.deepEqual(await account(user), { credits: 10, daily: 300, tier: 'basic' });
    assert.deepEqual(await ledgerRow(event), { status: 'processed', note: null });

    assert.equal(await reopen(event), 0, 'a granted payment cannot be reopened');
    await send(event, undefined, handlerWithOldPlan);
    const [sub, ...others] = await subs(user);
    assert.ok(sub.days_left <= 31, 'granted once');
    assert.deepEqual(others, []);

    // Its subscription event can be closed. A later cancellation still finds the plan.
    assert.equal(await close(create), 1);
    assert.equal(await close(event), 0, 'a granted payment cannot be closed');
    assert.equal(await send(subscription('disable', user, BASIC, `SUB_${user}`)), 200);
    assert.equal((await subs(user))[0].cancelled, true);
  },

  'recovery: a pack payment without a user id is granted by hand, once': async (user) => {
    const event = packCharge(user, STARTER, 100, { metadata: NO_USER });
    await send(event);
    const grant = async (id, pack = STARTER) => (await rows(documented(`SELECT record_paystack_event(paystack_event_id, event_type, payload, 'credits'`,
      { EVENT_ID: eventId(event), USER_ID: id, PACK_CREDITS: pack.credits, PACK_PRICE: pack.price })))[0]?.record_paystack_event;
    const [details] = await rows(documented('SELECT note, amount_kes', { EVENT_ID: eventId(event) }));
    assert.equal(details.bought.packageId, STARTER.id);
    assert.equal(await reopen(event), 1, 'the documented UPDATE finds the row');
    assert.equal(await grant(user, CREDIT_PACKAGES[2]), undefined, 'a KES 100 payment does not buy the KES 500 pack');
    assert.equal(await grant('mistyped'), 'unmatched');
    assert.equal(await grant(user), 'processed');
    assert.equal(await grant(user), 'duplicate');
    assert.deepEqual(await account(user), { ...NEW_ACCOUNT, credits: 60 });
  },

  'recovery: a renewal at an older price is granted by hand and extends the plan': async (user) => {
    await send(planCharge(user, BASIC));
    await endPaidPeriod(user, BASIC);
    const renewal = planCharge(user, BASIC, 800, { metadata: null });
    assert.equal(await send(renewal), 200);
    assert.equal((await ledgerRow(renewal)).status, 'rejected');
    assert.equal(await reopen(renewal), 1);
    const [current] = await rows(documented('SELECT user_id, tier, price_amount', { EVENT_ID: eventId(renewal) }));
    assert.deepEqual([current.user_id, current.tier, Number(current.price_amount)], [user, 'basic', BASIC.price]);
    const [{ record_paystack_event: result }] = await rows(documented(`SELECT record_paystack_event(paystack_event_id, event_type, payload, 'plan'`,
      { EVENT_ID: eventId(renewal), USER_ID: user, PLAN_TIER: 'basic', OLD_PRICE: 800 }));
    assert.equal(result, 'processed');
    const [sub, ...others] = await subs(user);
    assert.ok(sub.days_left >= 28, `extended by a month (${sub.days_left} days)`);
    assert.deepEqual(others, []);
  },

  'alert: a message goes out until every payment is dealt with': async (user) => {
    const alert = async (always = false) => {
      await db.exec('TRUNCATE net.sent');
      const [{ n }] = await rows('SELECT alert_refused_payments($1) AS n', [always]);
      const sent = await rows('SELECT url, body FROM net.sent');
      assert.equal(sent.length, n > 0 || always ? 1 : 0);
      return { n, ...sent[0] };
    };
    await db.exec('TRUNCATE paystack_event_ledger');
    await assert.rejects(alert(), /missing from Vault/, 'a missing secret is an error, not silence');
    await db.exec(`INSERT INTO vault.decrypted_secrets VALUES ('telegram_bot_token', E'1:test\\n'), ('telegram_chat_id', ' 42')`);

    assert.match((await alert(true)).body.text, /Last payment: none yet$/);

    // Granted, unrelated, or still being resent: nothing to report.
    const waiting = packCharge(`${user}_new`, STARTER);
    for (const event of [packCharge(user, STARTER), charge(user, 5), waiting]) await send(event);
    assert.equal((await alert()).n, 0);
    assert.match((await alert(true)).body.text, /no payments need a person\. Last payment: \d\d \w{3} \d{4}$/);

    // An unmatched payment counts after a day, a refused one at once.
    await db.query(`UPDATE paystack_event_ledger SET created_at = (now() AT TIME ZONE 'UTC') - interval '25 hours' WHERE reference = $1`, [waiting.data.reference]);
    assert.equal((await alert()).n, 1);
    const refused = [planCharge(user, OLD_BASIC), packCharge(user, STARTER, 100, { metadata: NO_USER }), packCharge(user, STARTER, 5), packCharge(user, STARTER, 100, { currency: 'USD' })];
    for (const event of refused) await send(event);
    const { n, url, body } = await alert();
    assert.equal(n, 5);
    assert.equal(url, 'https://api.telegram.org/bot1:test/sendMessage');
    assert.equal(body.chat_id, '42');
    for (const event of [waiting, ...refused]) assert.ok(body.text.includes(`, ${eventId(event)}: `), eventId(event));
    assert.match(body.text, /need a person: 5\n- .*KES 800, .*KES 5, .*\n- .*no KES amount, .*\n\nWhat to do/s, 'largest first');

    // A long list still fits in one Telegram message (4096 characters), and small payments cannot push out large ones.
    for (let i = 0; i < 20; i++) await send(packCharge(user, STARTER, 5));
    const long = await alert();
    assert.ok(long.body.text.includes(eventId(refused[0])));
    assert.equal(long.n, 25);
    assert.equal(long.body.text.match(/^- /gm).length, 10);
    assert.ok(long.body.text.length < 4096);
    assert.match(long.body.text, /\.\.\.and 15 more/);

    // Closing the rows ends the alert.
    for (const row of await rows(documented('SELECT paystack_event_id, created_at'))) {
      await db.query(documented(`UPDATE paystack_event_ledger SET status = 'ignored'`, { EVENT_ID: row.paystack_event_id }));
    }
    assert.equal((await alert()).n, 0);

    // One daily job, and the function cannot be called through the API.
    const [job, ...others] = await rows('SELECT schedule, command FROM cron.job');
    assert.deepEqual(others, []);
    assert.equal(job.schedule, '0 5 * * *');
    await db.exec(job.command);
    const [{ callable }] = await rows(`SELECT bool_or(has_function_privilege(r, 'alert_refused_payments(boolean)', 'EXECUTE')) AS callable
      FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r`);
    assert.equal(callable, false);
  },

  'signature and unrelated events': async (user) => {
    assert.equal(await send(packCharge(user, CREDIT_PACKAGES[0]), 'ab'), 401);
    assert.equal(await send({ event: 'ping' }), 200);
    assert.equal(await send({ event: 'transfer.success', data: { id: nextId++, amount: 100 } }), 200);
    assert.equal(await send(subscription('create', user, { id: 'PLN_other_product' }, 'SUB_other')), 200);
    assert.deepEqual(await account(user), NEW_ACCOUNT);
  },
};

// ---------- run ----------
let failed = 0;
try {
  for (const [label, before] of [
    ['from the earlier repo SQL', ''],
    ['from the hosted database', HOSTED],
    ['migration applied twice', MIGRATION],
  ]) {
    await createDatabase();
    await db.exec(before);
    await db.exec(MIGRATION);
    await db.exec(ALERT_EXTENSIONS);
    for (let run = 0; run < 2; run++) await db.exec(ALERTS); // safe to run twice
    console.log(`\n${label}`);
    for (const [index, [name, test]] of Object.entries(tests).entries()) {
      const user = `user_${index + 1}`;
      try {
        await signUp(user);
        await test(user);
        console.log(`  PASS ${name}`);
      } catch (error) {
        failed += 1;
        console.log(`  FAIL ${name}\n       ${String(error.message).split('\n').filter(Boolean).slice(0, 8).join('\n       ')}`);
      }
    }
    await db.close();
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} payment test(s) failed` : `\nPASS payments: ${Object.keys(tests).length} tests on 3 databases`);
process.exit(failed ? 1 : 0);
