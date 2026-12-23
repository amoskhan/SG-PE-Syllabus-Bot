// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { callAs, openTestDatabase } from './testDatabase';

const TEACHER = '00000000-0000-0000-0000-00000000000a';
const OTHER = '00000000-0000-0000-0000-00000000000b';
const AMY = '00000000-0000-0000-0000-0000000000a1'; // TEACHER's
const ZED = '00000000-0000-0000-0000-0000000000b1'; // OTHER's
const SUBMISSION = 'sub-lesson1-p1-kick';           // TEACHER's lesson, Amy is its Apple

let db: PGlite;
beforeAll(async () => { db = await openTestDatabase(); }, 60_000);
afterAll(() => db.close());

beforeEach(async () => {
  await db.exec(`
    truncate auth.users cascade;
    insert into auth.users values ('${TEACHER}'), ('${OTHER}');
    insert into public.students (id, teacher_id, name, class, index_number)
      values ('${AMY}', '${TEACHER}', 'Amy', 'P4A', '1'), ('${ZED}', '${OTHER}', 'Zed', 'P4A', '1');
    insert into public.lessons (id, teacher_id, lesson_date, pair_count, pupil_pass, class_name, skill_area, skill_name)
      values ('lesson1', '${TEACHER}', public.sg_today(), 5, 'pass', 'P4A', 'FMS', 'Kick');
    insert into public.lesson_pairs (lesson_id, pair_number, performer, student_id, teacher_id)
      values ('lesson1', 1, 'apple', '${AMY}', '${TEACHER}');
  `);
});

const file = (as: string | null, { student = AMY, teacher = as, submission = null as string | null, performer = null as string | null } = {}) =>
  callAs<{ id: string }>(db, as,
    `insert into public.skill_analyses (student_id, teacher_id, skill_name, analysis_text, submission_id, performer)
     values ($1, $2, 'Kick', 'Developing', $3, $4) returning id`, [student, teacher, submission, performer]);

const pupilSends = (text = 'Competent') =>
  callAs<{ r: string }>(db, null, 'select public.pupil_save_submission($1::jsonb) as r', [JSON.stringify({
    id: SUBMISSION, lesson_id: 'lesson1', pair_number: 1, pass: 'pass', skill_name: 'Kick', claim_token: 'ours',
    ai_chat_analysis: { apple: { analysisText: text, submittedAt: '2026-01-01T00:00:00Z' } },
  })]);

const records = async () => (await db.query<Record<string, any>>(
  'select student_id, teacher_id, submission_id, analysis_text, teacher_level from public.skill_analyses')).rows;

const REFUSED = /row-level security/;

describe("a teacher's own gradings", () => {
  it('can be saved, reviewed, read and deleted', async () => {
    const [{ id }] = await file(TEACHER);
    await callAs(db, TEACHER, `update public.skill_analyses set teacher_level = 'Competent' where id = $1`, [id]);
    expect(await callAs(db, TEACHER, 'select teacher_level from public.skill_analyses')).toEqual([{ teacher_level: 'Competent' }]);
    await callAs(db, TEACHER, 'delete from public.skill_analyses where id = $1', [id]);
    expect(await records()).toEqual([]);
  });

  it('can be linked to their own submission', async () => {
    await pupilSends();
    await file(TEACHER, { submission: SUBMISSION, performer: 'banana' });
    expect(await records()).toHaveLength(2);
  });

  it("can't be read or changed by another teacher", async () => {
    await file(TEACHER);
    expect(await callAs(db, OTHER, 'select * from public.skill_analyses')).toEqual([]);
    await callAs(db, OTHER, `update public.skill_analyses set teacher_level = 'Beginning'`);
    await callAs(db, OTHER, 'delete from public.skill_analyses');
    expect(await records()).toMatchObject([{ teacher_level: null }]);
  });
});

describe("another teacher's student", () => {
  it("can't be given a grading", async () => {
    await expect(file(OTHER, { student: AMY })).rejects.toThrow(REFUSED);
    await expect(file(OTHER, { student: AMY, teacher: TEACHER })).rejects.toThrow(REFUSED);
    await expect(file(null, { student: AMY, teacher: TEACHER })).rejects.toThrow(REFUSED);
    expect(await records()).toEqual([]);
  });

  it("can't have a grading moved to them", async () => {
    await file(OTHER, { student: ZED });
    await expect(callAs(db, OTHER, 'update public.skill_analyses set student_id = $1', [AMY])).rejects.toThrow(REFUSED);
    expect(await records()).toMatchObject([{ student_id: ZED }]);
  });

  it("can't be reached through their submission", async () => {
    await callAs(db, null, 'select public.pupil_save_submission($1::jsonb)', [JSON.stringify({
      id: SUBMISSION, lesson_id: 'lesson1', pair_number: 1, pass: 'pass', claim_token: 'ours',
    })]);
    await expect(file(OTHER, { student: ZED, submission: SUBMISSION, performer: 'apple' })).rejects.toThrow(REFUSED);
    await file(OTHER, { student: ZED });
    await expect(callAs(db, OTHER, `update public.skill_analyses set submission_id = $1, performer = 'apple'`, [SUBMISSION]))
      .rejects.toThrow(REFUSED);
    await pupilSends();
    expect(await records()).toEqual(expect.arrayContaining([
      expect.objectContaining({ student_id: ZED, teacher_id: OTHER, submission_id: null }),
      expect.objectContaining({ student_id: AMY, teacher_id: TEACHER, submission_id: SUBMISSION, analysis_text: 'Competent' }),
    ]));
  });
});

describe('Practice Station', () => {
  it("still files the pupil's analysis under the planned student, and moves it with the plan", async () => {
    expect((await pupilSends())[0].r).toBe('ok');
    expect(await records()).toMatchObject([{ student_id: AMY, teacher_id: TEACHER, submission_id: SUBMISSION }]);
    const [{ id: ben }] = await callAs<{ id: string }>(db, TEACHER,
      `insert into public.students (teacher_id, name, class, index_number) values ($1, 'Ben', 'P4A', '2') returning id`, [TEACHER]);
    await callAs(db, TEACHER, `update public.lesson_pairs set student_id = $1 where lesson_id = 'lesson1'`, [ben]);
    expect(await records()).toMatchObject([{ student_id: ben }]);
  });

  it('still lets the teacher restart a pair and keep the grading', async () => {
    await pupilSends();
    expect(await callAs(db, TEACHER, `select public.teacher_restart_pair('lesson1', 1) as r`)).toEqual([{ r: 'ok' }]);
    expect(await records()).toMatchObject([{ student_id: AMY, submission_id: null }]);
  });
});
