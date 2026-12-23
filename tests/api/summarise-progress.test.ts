// Lives outside api/: Vercel makes every file in api/ a public endpoint.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// The database and Claude are faked; the route is called as Vercel calls it.
const db: Record<string, any[]> = {};
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: (table: string) => {
      let rows = db[table];
      let changes: object | null = null;
      const query: any = {
        select: () => query,
        order: () => query,
        update: (c: object) => { changes = c; return query; },
        eq: (col: string, v: unknown) => { rows = rows.filter(r => r[col] === v); return query; },
        in: (col: string, vs: unknown[]) => { rows = rows.filter(r => vs.includes(r[col])); return query; },
        single: async () => ({ data: rows[0] ?? null }),
        then: (done: (r: object) => unknown) => {
          if (changes) rows.forEach(r => Object.assign(r, changes));
          return Promise.resolve({ data: rows, error: null }).then(done);
        },
      };
      return query;
    },
  }),
}));

const prompts: string[] = [];
const grading = (id: string, teacher_id: string, analysis_text: string) => ({
  id, teacher_id, student_id: 'amy', skill_name: 'Kick', proficiency_level: 'Developing', analysis_text,
  created_at: '2026-01-01T00:00:00Z', summarised: false, teacher_criteria: null, teacher_level: null, teacher_reviewed_at: null,
});

beforeEach(() => {
  vi.stubEnv('CRON_SECRET', 'secret');
  vi.stubEnv('SUPABASE_URL', 'http://db.test');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'key');
  vi.stubEnv('ANTHROPIC_API_KEY', 'key');
  prompts.length = 0;
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    prompts.push(JSON.parse(init.body).messages[0].content);
    return { json: async () => ({ content: [{ text: 'New summary' }] }) };
  });
  db.students = [{ id: 'amy', teacher_id: 'teacher', name: 'Amy', progress_summary: {} }];
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const run = async (authorization = 'Bearer secret') => {
  const { default: handler } = await import('../../api/summarise-progress');
  const out: { status?: number; body?: any } = {};
  const res: any = {
    status: (s: number) => { out.status = s; return res; },
    json: (b: any) => { out.body = b; return res; },
    send: (b: any) => { out.body = b; return res; },
  };
  await handler({ headers: { authorization } }, res);
  return out;
};

it("summarises only the student's own teacher's gradings", async () => {
  db.skill_analyses = [grading('own', 'teacher', 'Good follow-through'), grading('stray', 'someone else', 'Stray text')];
  expect(await run()).toMatchObject({ status: 200, body: { processed: 1, skipped: 1 } });
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('Good follow-through');
  expect(prompts[0]).not.toContain('Stray text');
  expect(db.students[0].progress_summary).toEqual({ Kick: 'New summary' });
  expect(db.skill_analyses.map(a => a.summarised)).toEqual([true, false]);
});

it("leaves a student alone when none of the gradings are their teacher's", async () => {
  db.skill_analyses = [grading('stray', 'someone else', 'Stray text')];
  expect(await run()).toMatchObject({ status: 200, body: { processed: 0, skipped: 1 } });
  expect(prompts).toEqual([]);
  expect(db.students[0].progress_summary).toEqual({});
});

it('refuses a call without the cron secret', async () => {
  db.skill_analyses = [grading('own', 'teacher', 'Good')];
  expect(await run('Bearer wrong')).toMatchObject({ status: 401 });
  expect(prompts).toEqual([]);
});
