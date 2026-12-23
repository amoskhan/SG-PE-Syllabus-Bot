-- ============================================================================
-- MIGRATION: Gradings are filed only under the teacher's own students (#196)
-- Run this in your Supabase Dashboard -> SQL Editor. Safe to run multiple times.
-- Prereq: supabase_teacher_profiles.sql, supabase_lesson_pairs.sql.
-- If you re-run supabase_teacher_profiles.sql, re-run this file afterwards.
-- ----------------------------------------------------------------------------
-- A teacher can add or change a grading only if:
--   * the grading is theirs,
--   * the student is theirs, and
--   * the submission it came from, if any, is theirs. Without this, the copy
--     from the Practice Station (sync_practice_analysis) would treat it as its
--     own record of that submission.
-- Reading and deleting stay as they were: a teacher's own gradings.
-- The Practice Station copy runs as the database itself, so it isn't affected.
-- Tested by tests/db/studentRecords.test.ts.
-- ============================================================================
drop policy if exists "Teachers manage own analyses" on public.skill_analyses;
create policy "Teachers manage own analyses" on public.skill_analyses
  for all
  using (auth.uid() = teacher_id)
  with check (
    auth.uid() = teacher_id
    and exists (select 1 from public.students s
                 where s.id = skill_analyses.student_id and s.teacher_id = auth.uid())
    and (submission_id is null
         or exists (select 1 from public.pair_submissions p
                     where p.id = skill_analyses.submission_id and p.teacher_id = auth.uid()))
  );
