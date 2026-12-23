// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { callAs, openTestDatabase } from './testDatabase';

const TEACHER = '00000000-0000-0000-0000-00000000000a';
const OTHER_TEACHER = '00000000-0000-0000-0000-00000000000b';
const APPLE = '00000000-0000-0000-0000-0000000000a1';
const BANANA = '00000000-0000-0000-0000-0000000000b1';
const LESSON = 'lesson1';
const PASS = 'todayspass';
const SUBMISSION = `sub-${LESSON}-p1-kick`;
const ANALYSIS = { apple: { submittedAt: '2026-01-01T00:00:00Z', skillName: 'Kick' } };

let db: PGlite;
beforeAll(async () => { db = await openTestDatabase(); }, 60_000);
afterAll(() => db.close());

beforeEach(async () => {
  await db.exec(`
    truncate auth.users cascade;
    insert into auth.users values ('${TEACHER}'), ('${OTHER_TEACHER}');
    insert into public.lessons (id, teacher_id, lesson_date, pair_count, pupil_pass, class_name, skill_area, skill_name)
      values ('${LESSON}', '${TEACHER}', public.sg_today(), 5, '${PASS}', 'P4A', 'FMS', 'Kick');
    insert into public.students (id, teacher_id, name, class, index_number)
      values ('${APPLE}', '${TEACHER}', 'Amy', 'P4A', 1), ('${BANANA}', '${TEACHER}', 'Ben', 'P4A', 2);
    insert into public.lesson_pairs (lesson_id, pair_number, performer, student_id, teacher_id)
      values ('${LESSON}', 1, 'apple', '${APPLE}', '${TEACHER}'), ('${LESSON}', 1, 'banana', '${BANANA}', '${TEACHER}');
  `);
});

const checkIn = async (token: string | null, { uid = null as string | null, photo = null as string | null, help = false } = {}) =>
  (await callAs<{ r: string }>(db, uid,
    'select public.pupil_check_in($1, $2, 1, $3, $4, $5, $6) as r',
    [LESSON, PASS, 'Kick', photo, help, token]))[0].r;

const checkInByName = async (token: string | null) =>
  (await callAs<{ r: { result: string } }>(db, null,
    'select public.pupil_check_in_by_name($1, $2, $3, $4, $5, null, false, $6) as r',
    [LESSON, PASS, APPLE, BANANA, 'Kick', token]))[0].r.result;

const save = async (token: string | null | undefined, work: object = {}, uid: string | null = null) =>
  (await callAs<{ r: string }>(db, uid, 'select public.pupil_save_submission($1::jsonb) as r', [JSON.stringify({
    id: SUBMISSION, lesson_id: LESSON, pair_number: 1, pass: PASS, skill_name: 'Kick', claim_token: token, ...work,
  })]))[0].r;

const cues = (note: string) => ({ apple_cues: [{ note }] });
const checkInRow = async () => (await db.query('select * from public.pair_sessions')).rows[0];
const workRow = async () => (await db.query<Record<string, any>>('select * from public.pair_submissions')).rows[0];
const restart = (uid: string) =>
  callAs<{ r: string }>(db, uid, 'select public.teacher_restart_pair($1, 1) as r', [LESSON]);

const NO_TOKEN = [['null', null], ['empty', '']] as const;

describe('check-in', () => {
  it('belongs to the first device, which can carry on with its token', async () => {
    expect(await checkIn('ours', { photo: 'data:image/ours' })).toBe('ok');
    expect(await checkIn('ours', { help: true })).toBe('ok');
    expect(await checkInRow()).toMatchObject({ claim_token: 'ours', needs_help: true, pair_photo: 'data:image/ours' });
  });

  it.each([...NO_TOKEN, ['wrong', 'theirs']])('refuses a %s token on a checked-in pair and changes nothing', async (_, token) => {
    await checkIn('ours', { photo: 'data:image/ours' });
    const before = await checkInRow();
    expect(await checkIn(token, { photo: 'data:image/theirs', help: true })).toBe('claimed');
    expect(await checkInRow()).toEqual(before);
  });

  it.each(NO_TOKEN)('refuses a %s token on a free pair and leaves it free', async (_, token) => {
    expect(await checkIn(token)).toBe('claimed');
    expect(await checkInRow()).toBeUndefined();
    expect(await checkIn('ours')).toBe('ok');
  });

  it('holds for check-in by name too', async () => {
    expect(await checkInByName(null)).toBe('claimed');
    expect(await checkInByName('ours')).toBe('ok');
    expect(await checkInByName(null)).toBe('claimed');
    expect(await checkInByName('theirs')).toBe('claimed');
    expect(await checkInRow()).toMatchObject({ claim_token: 'ours', apple_student: APPLE, banana_student: BANANA });
  });

  it("lets the lesson's own teacher write without a token, but no other teacher", async () => {
    expect(await checkIn(null, { uid: OTHER_TEACHER })).toBe('claimed');
    expect(await checkIn(null, { uid: TEACHER })).toBe('ok');
  });
});

describe('saving work', () => {
  it('belongs to the first device, which can carry on with its token', async () => {
    expect(await save('ours', cues('first'))).toBe('ok');
    expect(await save('ours', cues('second'))).toBe('ok');
    expect(await workRow()).toMatchObject({ claim_token: 'ours', apple_cues: [{ note: 'second' }] });
  });

  it.each([...NO_TOKEN, ['missing', undefined], ['wrong', 'theirs']])(
    'refuses a %s token on a pair\'s work and changes nothing', async (_, token) => {
      await save('ours', cues('ours'));
      const before = await workRow();
      expect(await save(token, { ...cues('theirs'), status: 'approved' })).toBe('claimed');
      expect(await workRow()).toEqual(before);
    });

  it('refuses a first save without a token', async () => {
    expect(await save(null, cues('theirs'))).toBe('claimed');
    expect(await workRow()).toBeUndefined();
  });

  it('gives work stored without a token to the first device that sends one', async () => {
    await save(null, cues('teacher'), TEACHER);
    expect(await save(null, cues('theirs'))).toBe('claimed');
    expect(await save('ours', cues('ours'))).toBe('ok');
    expect(await save('theirs', cues('theirs'))).toBe('claimed');
  });

  it("lets the lesson's own teacher write without a token, but no other teacher", async () => {
    await save('ours', cues('ours'));
    expect(await save(null, cues('other'), OTHER_TEACHER)).toBe('claimed');
    expect(await save(null, cues('teacher'), TEACHER)).toBe('ok');
    expect(await workRow()).toMatchObject({ claim_token: 'ours', apple_cues: [{ note: 'teacher' }] });
  });
});

describe('what stays the same', () => {
  it('a new device can take over once the teacher restarts the pair', async () => {
    await checkIn('ours');
    await save('ours', cues('ours'));
    expect(await checkIn('new iPad')).toBe('claimed');
    expect((await restart(OTHER_TEACHER))[0].r).toBe('not_yours');
    expect((await restart(TEACHER))[0].r).toBe('ok');
    expect(await checkIn('new iPad')).toBe('ok');
    expect(await save('new iPad', cues('new'))).toBe('ok');
    expect(await save('ours', cues('ours'))).toBe('claimed');
  });

  it('sent work is locked until the teacher asks for a redo', async () => {
    await save('ours', { ...cues('sent'), ai_chat_analysis: ANALYSIS });
    expect(await save('ours', cues('changed'))).toBe('locked');
    await callAs(db, TEACHER,
      `update public.pair_submissions set status = 'needs_redo', redo_requested_at = clock_timestamp() where id = $1`, [SUBMISSION]);
    expect(await save(null, cues('theirs'))).toBe('claimed');
    expect(await save('ours', cues('redone'))).toBe('ok');
    expect(await workRow()).toMatchObject({ apple_cues: [{ note: 'redone' }] });
  });

  it('a wrong lesson pass is still refused, with or without a token', async () => {
    expect(await save('ours', { pass: 'wrong' })).toBe('invalid_lesson');
    expect(await save(null, { pass: 'wrong' })).toBe('invalid_lesson');
  });

  it('pupil devices still have no direct access to the tables', async () => {
    await checkIn('ours');
    await save('ours', cues('ours'));
    expect(await callAs(db, null, 'select * from public.pair_sessions')).toEqual([]);
    expect(await callAs(db, null, 'select * from public.pair_submissions')).toEqual([]);
  });
});
