import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

/**
 * A temporary Postgres, in memory, built from the repo's own supabase/*.sql
 * files. Supabase's sign-in, roles and storage are stood in for below, so this
 * tests our SQL and not Supabase's own settings.
 */

// The order the files are run in on the real project
const FILES = [
  'supabase_teacher_profiles',
  'supabase_pair_submissions',
  'supabase_pair_sessions',
  'supabase_add_ai_chat_analysis',
  'supabase_pair_control',
  'supabase_protect_pupil_data',
  'supabase_lessons', // first part only: its functions need the lesson pass
  'supabase_lesson_pass',
  'supabase_lessons',
  'supabase_class_lists',
  'supabase_teacher_review',
  'supabase_lesson_pairs',
  'supabase_submission_lock',
  'supabase_pair_steps',
  'supabase_glow_grow',
  'supabase_restart_pair',
  'supabase_check_in_by_name',
  'supabase_teacher_note_seen',
  'supabase_pair_claim_required',
  'supabase_own_student_records',
  'supabase_clip_limits',
];

const SUPABASE_STAND_IN = `
  create role anon; create role authenticated; create role service_role bypassrls;
  create schema auth; create schema storage;
  grant usage on schema auth, storage, public to anon, authenticated, service_role;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  create table auth.users (id uuid primary key);
  create function auth.uid() returns uuid language sql stable
    as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
  create table storage.buckets (id text primary key, name text, public boolean,
    file_size_limit bigint, allowed_mime_types text[]);
  create table storage.objects (id uuid primary key default gen_random_uuid(),
    bucket_id text, name text, owner uuid);
  alter table storage.objects enable row level security;
  create function storage.foldername(name text) returns text[] language sql immutable
    as $$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
`;

/** Leave files out with `without`, e.g. to see how things were before one. */
export async function openTestDatabase({ without = [] as string[] } = {}): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(SUPABASE_STAND_IN);
  const files = FILES.filter(f => !without.includes(f));
  for (const [i, file] of files.entries()) {
    let sql = readFileSync(new URL(`../../supabase/${file}.sql`, import.meta.url), 'utf8');
    if (files.indexOf(file, i + 1) > 0) sql = sql.split('create or replace function')[0];
    try {
      await db.exec(sql);
    } catch (e) {
      throw new Error(`${file}.sql: ${(e as Error).message}`);
    }
  }
  return db;
}

/**
 * One call as a device makes it: signed in as `uid`, or a visitor or pupil
 * device when null. Without this the session is a superuser, which skips every
 * row rule and permission.
 */
export async function callAs<T = Record<string, unknown>>(
  db: PGlite, uid: string | null, sql: string, params: unknown[] = [],
): Promise<T[]> {
  await db.query(`select set_config('test.uid', $1, false)`, [uid ?? '']);
  await db.exec(`set role ${uid ? 'authenticated' : 'anon'}`);
  try {
    return (await db.query<T>(sql, params)).rows;
  } finally {
    await db.exec(`reset role; select set_config('test.uid', '', false)`);
  }
}
