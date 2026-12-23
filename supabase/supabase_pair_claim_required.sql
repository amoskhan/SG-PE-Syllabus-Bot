-- ============================================================================
-- MIGRATION: A pair's work always needs its claim token (issue #194)
-- Run this in your Supabase Dashboard -> SQL Editor. Safe to run multiple times.
-- Prereq: supabase_lesson_pass.sql, supabase_pair_control.sql,
--         supabase_submission_lock.sql, supabase_glow_grow.sql.
-- Run it AFTER all four: it replaces pupil_check_in (supabase_lesson_pass.sql)
-- and pupil_save_submission (supabase_glow_grow.sql). If you re-run any of
-- them, or supabase_protect_pupil_data.sql, re-run this file afterwards.
-- ----------------------------------------------------------------------------
-- A pair's device proves the pair is its own with the claim token it made for
-- the lesson. Both functions now refuse a write that carries no token, with the
-- same 'claimed' answer as a wrong token, and change nothing. The lesson's own
-- teacher can still write without one (e.g. "Test iPad Flow").
--
-- A pair with no stored token (new, or restarted by the teacher) belongs to the
-- first device that sends one. The app already sends a token every time.
-- pupil_check_in_by_name goes through pupil_check_in, so it is covered too.
-- Tested by tests/db/pairClaims.test.ts.
-- ============================================================================

-- ── 0. Stop here, changing nothing, if an earlier file hasn't been run ──────
do $$
begin
  if to_regprocedure('public.clean_glow_grow(jsonb)') is null
     or to_regprocedure('public.performer_locked(public.pair_submissions, text)') is null
     or to_regprocedure('public.pupil_check_in(text, text, integer, text, text, boolean, text)') is null then
    raise exception 'Run supabase_lesson_pass.sql, supabase_submission_lock.sql and supabase_glow_grow.sql first';
  end if;
end;
$$;

-- ── 1. Check-in ─────────────────────────────────────────────────────────────
-- Same as supabase_lesson_pass.sql, plus the token rule.
-- Returns 'ok' | 'claimed' | 'invalid_lesson'
create or replace function public.pupil_check_in(
  p_lesson_id   text,
  p_pass        text,
  p_pair_number integer,
  p_skill_name  text,
  p_pair_photo  text,
  p_needs_help  boolean,
  p_claim_token text
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_teacher uuid;
  v_pairs   integer;
  v_id      text := p_lesson_id || '-p' || p_pair_number;
  v_token   text;
begin
  select teacher_id, pair_count into v_teacher, v_pairs
  from public.lessons
  where id = p_lesson_id
    and ((auth.uid() is not null and teacher_id = auth.uid())
         or (pupil_pass = p_pass and lesson_date = public.sg_today()));

  if v_teacher is null or p_pair_number is null or p_pair_number not between 1 and v_pairs then
    return 'invalid_lesson';
  end if;
  if p_pair_photo is not null and left(p_pair_photo, 11) <> 'data:image/' then
    p_pair_photo := null;
  end if;

  -- Only the lesson's own teacher may write without a claim token
  p_claim_token := nullif(p_claim_token, '');
  if p_claim_token is null and auth.uid() is distinct from v_teacher then
    return 'claimed';
  end if;

  select claim_token into v_token from public.pair_sessions where id = v_id;
  if v_token is not null and p_claim_token is not null and v_token <> p_claim_token then
    return 'claimed';
  end if;

  insert into public.pair_sessions
    (id, lesson_id, pair_number, skill_name, teacher_id, pair_photo, needs_help, claim_token, updated_at)
  values
    (v_id, p_lesson_id, p_pair_number, p_skill_name, v_teacher,
     p_pair_photo, coalesce(p_needs_help, false), p_claim_token, now())
  on conflict (id) do update set
    skill_name  = excluded.skill_name,
    teacher_id  = excluded.teacher_id,
    pair_photo  = coalesce(excluded.pair_photo, pair_sessions.pair_photo),
    needs_help  = excluded.needs_help,
    claim_token = coalesce(excluded.claim_token, pair_sessions.claim_token),
    updated_at  = now();

  return 'ok';
exception
  when check_violation then -- PAIR_CLAIMED from trg_enforce_pair_claim
    return 'claimed';
end;
$$;

revoke all on function public.pupil_check_in(text, text, integer, text, text, boolean, text) from public;
grant execute on function public.pupil_check_in(text, text, integer, text, text, boolean, text) to anon, authenticated;

-- ── 2. Saving a pair's work ─────────────────────────────────────────────────
-- Same as supabase_glow_grow.sql, plus the token rule. Returns
-- 'ok' | 'claimed' | 'invalid_lesson' | 'locked'.
create or replace function public.pupil_save_submission(p jsonb)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id      text := p->>'id';
  v_lesson  text := p->>'lesson_id';
  v_token   text := nullif(p->>'claim_token', '');
  v_pair    integer := (p->>'pair_number')::integer;
  v_teacher uuid;
  v_pairs   integer;
  v_prefix  text;
  v_photo   text := nullif(p->>'pair_photo', '');
  v_banana  text := nullif(p->>'banana_video_url', '');
  v_apple   text := nullif(p->>'apple_video_url', '');
  v_row     public.pair_submissions%rowtype;
  v_banana_cues jsonb := case when jsonb_typeof(p->'banana_cues') = 'array' and jsonb_array_length(p->'banana_cues') > 0
                              then p->'banana_cues' end;
  v_apple_cues  jsonb := case when jsonb_typeof(p->'apple_cues') = 'array' and jsonb_array_length(p->'apple_cues') > 0
                              then p->'apple_cues' end;
  v_ai_student jsonb := case when jsonb_typeof(p->'ai_student_feedback') = 'object' then p->'ai_student_feedback' end;
  v_ai_teacher jsonb := case when jsonb_typeof(p->'ai_teacher_report')   = 'object' then p->'ai_teacher_report' end;
  v_ai_chat    jsonb := case when jsonb_typeof(p->'ai_chat_analysis')    = 'object' then p->'ai_chat_analysis' end;
  -- Ignored unless an object; a snapshot's glowGrow is cleaned like an entry below (#156)
  v_first      jsonb := public.clean_first_attempts(p->'first_attempts');
  v_peer_steps jsonb := case when jsonb_typeof(p->'peer_steps')          = 'object' then p->'peer_steps' end;
  -- Ignored unless an object. Per performer: a whole entry, or JSON null to
  -- remove the stored one; an absent key leaves that performer alone (#156)
  v_glow_grow  jsonb := public.clean_glow_grow(p->'glow_grow');
  v_pupil      boolean;
  v_apple_new  boolean;  -- this write changes Apple's work
  v_banana_new boolean;  -- this write changes Banana's work
  v_any_locked boolean;
begin
  select teacher_id, pair_count into v_teacher, v_pairs
  from public.lessons
  where id = v_lesson
    and ((auth.uid() is not null and teacher_id = auth.uid())
         or (pupil_pass = p->>'pass' and lesson_date = public.sg_today()));

  if v_teacher is null
     or v_pair is null or v_pair not between 1 and v_pairs
     or v_id is null or v_id not like 'sub-' || v_lesson || '-p' || v_pair || '-%' then
    return 'invalid_lesson';
  end if;

  -- Only the lesson's own teacher may write without a claim token
  v_pupil := auth.uid() is distinct from v_teacher;
  if v_pupil and v_token is null then
    return 'claimed';
  end if;

  -- Only accept videos stored in this teacher's area and pair photos as images
  v_prefix := '/student-videos/' || v_teacher::text || '/pair_submissions/';
  if v_banana is not null and position(v_prefix in v_banana) = 0 then v_banana := null; end if;
  if v_apple  is not null and position(v_prefix in v_apple)  = 0 then v_apple  := null; end if;
  if v_photo  is not null and left(v_photo, 11) <> 'data:image/' then v_photo := null; end if;

  select * into v_row from public.pair_submissions where id = v_id;

  if found then
    if v_row.lesson_id <> v_lesson then
      return 'invalid_lesson';
    end if;
    if v_row.claim_token is not null and v_token is not null and v_row.claim_token <> v_token then
      return 'claimed';
    end if;

    -- Each performer's work is locked once sent, until the teacher asks for a
    -- redo. Unchanged values (a device re-sending what is already stored)
    -- don't count as changing it. The lesson's own teacher can always write.
    v_apple_new :=
         (v_apple is not null and v_apple is distinct from v_row.apple_video_url)
      or (v_apple_cues is not null and v_apple_cues is distinct from v_row.apple_cues)
      or (v_ai_chat ? 'apple' and v_ai_chat->'apple' is distinct from v_row.ai_chat_analysis->'apple')
      or (v_first ? 'apple' and v_first->'apple' is distinct from v_row.first_attempts->'apple');
    v_banana_new :=
         (v_banana is not null and v_banana is distinct from v_row.banana_video_url)
      or (v_banana_cues is not null and v_banana_cues is distinct from v_row.banana_cues)
      or (v_ai_chat ? 'banana' and v_ai_chat->'banana' is distinct from v_row.ai_chat_analysis->'banana')
      or (v_first ? 'banana' and v_first->'banana' is distinct from v_row.first_attempts->'banana');
    if v_pupil and ((v_apple_new and public.performer_locked(v_row, 'apple'))
                 or (v_banana_new and public.performer_locked(v_row, 'banana'))) then
      return 'locked';
    end if;
    v_any_locked := public.performer_locked(v_row, 'apple') or public.performer_locked(v_row, 'banana');
    -- Step labels (#92) only change with the work: a locked performer's stays
    if v_pupil and v_peer_steps is not null then
      if public.performer_locked(v_row, 'apple')  then v_peer_steps := v_peer_steps - 'apple';  end if;
      if public.performer_locked(v_row, 'banana') then v_peer_steps := v_peer_steps - 'banana'; end if;
    end if;
    -- A glow and grow (#156) is locked with the performer's work. A locked
    -- performer's is dropped, not refused, whether it is an entry or a null
    -- asking to remove one: a device re-sends the whole record, and one whose
    -- entry was never stored (this file run mid-lesson) must still be able to
    -- save the other performer's work.
    if v_pupil and v_glow_grow is not null then
      if public.performer_locked(v_row, 'apple')  then v_glow_grow := v_glow_grow - 'apple';  end if;
      if public.performer_locked(v_row, 'banana') then v_glow_grow := v_glow_grow - 'banana'; end if;
      v_glow_grow := nullif(v_glow_grow, '{}'::jsonb);
    end if;

    update public.pair_submissions set
      skill_name          = coalesce(p->>'skill_name', skill_name),
      status              = coalesce(p->>'status', status),
      pair_photo          = coalesce(v_photo, pair_photo),
      banana_video_url    = coalesce(v_banana, banana_video_url),
      apple_video_url     = coalesce(v_apple, apple_video_url),
      banana_cues         = coalesce(v_banana_cues, banana_cues),
      apple_cues          = coalesce(v_apple_cues, apple_cues),
      -- The automatic peer feedback covers both performers, so a pupil can't
      -- replace it once either one's work is locked
      ai_student_feedback = case when v_pupil and v_any_locked then ai_student_feedback
                                 else coalesce(v_ai_student, ai_student_feedback) end,
      ai_teacher_report   = case when v_pupil and v_any_locked then ai_teacher_report
                                 else coalesce(v_ai_teacher, ai_teacher_report) end,
      -- Merged per performer, so sending one never drops the other's
      ai_chat_analysis    = case when v_ai_chat is null then ai_chat_analysis
                                 else coalesce(ai_chat_analysis, '{}'::jsonb) || v_ai_chat end,
      first_attempts      = case when v_first is null then first_attempts
                                 else coalesce(first_attempts, '{}'::jsonb) || v_first end,
      peer_steps          = case when v_peer_steps is null then peer_steps
                                 else coalesce(peer_steps, '{}'::jsonb) || v_peer_steps end,
      -- Merged per performer too; a null in what was sent removes that
      -- performer's entry (an entry itself never holds a null)
      glow_grow           = case when v_glow_grow is null then glow_grow
                                 else nullif(jsonb_strip_nulls(coalesce(glow_grow, '{}'::jsonb) || v_glow_grow), '{}'::jsonb) end,
      -- Sending a performer's analysis is what "sent" means (stamped here, not by the device)
      apple_sent_at       = case when v_ai_chat ? 'apple' and v_ai_chat->'apple' is distinct from ai_chat_analysis->'apple'
                                 then now() else apple_sent_at end,
      banana_sent_at      = case when v_ai_chat ? 'banana' and v_ai_chat->'banana' is distinct from ai_chat_analysis->'banana'
                                 then now() else banana_sent_at end,
      claim_token         = coalesce(v_token, claim_token),
      updated_at          = now()
    where id = v_id;
  else
    insert into public.pair_submissions
      (id, lesson_id, pair_number, skill_name, teacher_id, status, claim_token,
       pair_photo, banana_video_url, apple_video_url, banana_cues, apple_cues,
       ai_student_feedback, ai_teacher_report, ai_chat_analysis, first_attempts, peer_steps, glow_grow, apple_sent_at, banana_sent_at,
       created_at, updated_at)
    values
      (v_id, v_lesson, v_pair,
       coalesce(p->>'skill_name', 'Overhand Throw'),
       v_teacher,
       coalesce(p->>'status', 'pending_sync'),
       v_token, v_photo, v_banana, v_apple,
       coalesce(v_banana_cues, '[]'::jsonb),
       coalesce(v_apple_cues, '[]'::jsonb),
       v_ai_student, v_ai_teacher, v_ai_chat, v_first, v_peer_steps,
       nullif(jsonb_strip_nulls(v_glow_grow), '{}'::jsonb),  -- a null has nothing to remove on a new row
       case when v_ai_chat ? 'apple'  then now() end,
       case when v_ai_chat ? 'banana' then now() end,
       coalesce((p->>'created_at')::timestamptz, now()),
       now());
  end if;

  return 'ok';
exception
  when check_violation then -- PAIR_CLAIMED from trg_enforce_submission_claim
    return 'claimed';
end;
$$;

revoke all on function public.pupil_save_submission(jsonb) from public;
grant execute on function public.pupil_save_submission(jsonb) to anon, authenticated;
