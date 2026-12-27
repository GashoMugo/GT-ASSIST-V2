/* global process */
/** The repo's SQL in an in-process Postgres (PGlite), for the payment and credit tests. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';

export const readSql = (file) => readFileSync(join(process.cwd(), file), 'utf8');
export const PAYMENTS = readSql('supabase/migrations/server_side_payment_validation.sql');

/** Sections 1 and 2 of the payment migration describe what the hosted database already has. */
export const HOSTED = `${PAYMENTS.slice(0, PAYMENTS.indexOf('-- 3. Columns'))}
  COMMIT;
  ALTER TABLE subscriptions ADD COLUMN paystack_email_token TEXT, ADD COLUMN last_payment_date TIMESTAMPTZ;`;

/** The database as it was before the payment migration. */
export async function createDatabase() {
  const db = new PGlite();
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
  await db.exec(readSql('database/migrations/week3_new_database_schema.sql'));
  await db.exec(`ALTER TABLE users ADD COLUMN paystack_customer_code TEXT;
    ALTER TABLE subscriptions RENAME COLUMN stripe_subscription_id TO paystack_subscription_code;
    CREATE TABLE knowledge_documents (user_id TEXT); CREATE TABLE knowledge_chunks (user_id TEXT);`);
  await db.exec(readSql('database/migrations/unified_credit_system.sql'));
  await db.exec(readSql('database/migrations/storage_policies.sql'));
  await db.exec(readSql('supabase/migrations/paystack_event_ledger.sql'));
  // PGlite has no pgvector here, so leave out the search function.
  await db.exec(readSql('supabase/migrations/enable_rls_and_secure_functions.sql')
    .replace(/CREATE OR REPLACE FUNCTION search_knowledge[\s\S]*?\$\$;\n/, '')
    .replace(/^.*FUNCTION search_knowledge.*$/gm, ''));
  return db;
}

/** Runs one statement the way the API does for a browser (or server) request. */
export const runAs = (db, role, sub, sql, params) => db.transaction(async (tx) => {
  await tx.exec(`SET LOCAL ROLE ${role}`);
  await tx.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ role, sub })]);
  return (await tx.query(sql, params)).rows;
});
