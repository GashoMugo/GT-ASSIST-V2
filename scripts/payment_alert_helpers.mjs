/* global process */
/** Helpers for payment_webhook_smoke.mjs: the payment alert and the SQL in docs/DATABASE.md. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (file) => readFileSync(join(process.cwd(), file), 'utf8');

/** The alert migration, without the extensions PGlite does not have. */
export const ALERTS = read('supabase/migrations/payment_alerts.sql').replace(/^CREATE EXTENSION.*$/gm, '');

/** Stand-ins for the parts of Vault, pg_net and pg_cron that the alert uses. Messages land in net.sent. */
export const ALERT_EXTENSIONS = `
  CREATE SCHEMA vault; CREATE TABLE vault.decrypted_secrets (name TEXT, decrypted_secret TEXT);
  CREATE SCHEMA net; CREATE TABLE net.sent (id BIGSERIAL, url TEXT, body JSONB);
  CREATE FUNCTION net.http_post(url TEXT, body JSONB DEFAULT '{}', params JSONB DEFAULT '{}', headers JSONB DEFAULT '{}', timeout_milliseconds INT DEFAULT 2000)
    RETURNS BIGINT LANGUAGE sql AS 'INSERT INTO net.sent (url, body) VALUES ($1, $2) RETURNING id';
  CREATE SCHEMA cron; CREATE TABLE cron.job (jobname TEXT PRIMARY KEY, schedule TEXT, command TEXT);
  CREATE FUNCTION cron.schedule(TEXT, TEXT, TEXT) RETURNS BIGINT LANGUAGE sql AS
    'INSERT INTO cron.job VALUES ($1, $2, $3) ON CONFLICT (jobname) DO UPDATE SET schedule = $2, command = $3 RETURNING 1::bigint';`;

/** A SQL statement as written in docs/DATABASE.md, with its placeholders filled in. */
export function documented(start, values = {}) {
  const block = read('docs/DATABASE.md').split('```sql').slice(1).map((text) => text.split('```')[0].trim()).find((text) => text.startsWith(start));
  assert.ok(block, `docs/DATABASE.md has: ${start}`);
  return Object.entries(values).reduce((sql, [name, value]) => sql.replaceAll(name, value), block);
}
