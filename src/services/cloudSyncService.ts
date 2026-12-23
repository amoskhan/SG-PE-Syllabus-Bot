import { supabase } from "./db/supabaseClient";
import { PairSubmissionRecord, getSubmission, putSubmission, getLessonPass } from "./offline/offlineStorage";
import type { LessonStep } from "../utils/lessonFlow";
import type { PlannedStudent } from "../utils/checkIn";
import type { PairGlowGrowToSend } from "../utils/glowGrow";
import { firstAttemptsToSend, mapRowToSubmission, recordGlowGrowToSend } from "../utils/pairWork";
import { CLIP_TIME_LIMIT_MS, SAVE_TIME_LIMIT_MS, withinTimeLimit } from "../utils/timeLimit";
import { asVideo } from "../utils/clipType";

/**
 * Upload one pupil clip to the student-videos bucket, within its time limit
 * (#163). A stalled upload comes back as an error, like a failed one.
 */
export async function uploadClipWithinLimit(
  path: string,
  blob: Blob,
  options: { cacheControl?: string; upsert?: boolean; contentType?: string },
): Promise<{ error: { message: string } | null }> {
  try {
    const { error } = await withinTimeLimit("clip upload", CLIP_TIME_LIMIT_MS, supabase.storage.from("student-videos").upload(path, asVideo(blob), options));
    return { error };
  } catch (e) {
    return { error: { message: e instanceof Error ? e.message : String(e) } };
  }
}

export async function backupSubmissionToSupabase(
  submission: PairSubmissionRecord,
  teacherId?: string,
  claimToken?: string,
): Promise<{
  bananaVideoUrl?: string;
  appleVideoUrl?: string;
  blocked?: boolean;
  locked?: boolean;
  failed?: boolean; // the teacher hasn't got it: offline, stalled or refused
}> {
  let bananaVideoUrl: string | undefined = submission.appleRole.videoUrl;
  let appleVideoUrl: string | undefined = submission.bananaRole.videoUrl;

  // A clip is uploaded once; after that its stored link is re-sent. Uploading
  // again would make a new link, which the lock counts as changing that
  // performer's work (supabase_submission_lock.sql).
  const timestamp = Date.now();
  // If teacherId provided (from QR), nest under teacher folder so it appears in their dashboard
  const base = teacherId
    ? `${teacherId}/pair_submissions/lesson_${submission.lessonId}`
    : `pair_submissions/lesson_${submission.lessonId}`;
  const folder = `${base}/pair_${submission.pairNumber}_${timestamp}`;

  if (submission.appleRole.videoBlob && !submission.appleRole.videoUrl) {
    try {
      const path = `${folder}/banana_performer.mp4`;
      const { error } = await uploadClipWithinLimit(path, submission.appleRole.videoBlob, { cacheControl: "3600", upsert: false });

      if (!error) {
        const { data } = supabase.storage.from("student-videos").getPublicUrl(path);
        bananaVideoUrl = data.publicUrl;
      }
    } catch (e) {
      console.warn("[CloudBackup] Banana video upload failed:", e);
    }
  }

  if (submission.bananaRole.videoBlob && !submission.bananaRole.videoUrl) {
    try {
      const path = `${folder}/apple_performer.mp4`;
      const { error } = await uploadClipWithinLimit(path, submission.bananaRole.videoBlob, { cacheControl: "3600", upsert: false });

      if (!error) {
        const { data } = supabase.storage.from("student-videos").getPublicUrl(path);
        appleVideoUrl = data.publicUrl;
      }
    } catch (e) {
      console.warn("[CloudBackup] Apple video upload failed:", e);
    }
  }

  if (bananaVideoUrl || appleVideoUrl) {
    try {
      const record = await getSubmission(submission.id);
      if (record) {
        if (bananaVideoUrl) record.appleRole.videoUrl = bananaVideoUrl;
        if (appleVideoUrl) record.bananaRole.videoUrl = appleVideoUrl;
        record.syncedAt = new Date().toISOString();
        await putSubmission(record);
        console.log("[CloudBackup] Submission record updated with Supabase video URLs ✓");
      }
    } catch (e) {
      console.warn("[CloudBackup] IndexedDB URL update failed:", e);
    }
  }

  const result = await savePupilSubmission({
    id: submission.id,
    lesson_id: submission.lessonId,
    pair_number: submission.pairNumber,
    skill_name: submission.skillName,
    teacher_id: teacherId,
    status: submission.status, // trigger maps to 'resubmitted' if already reviewed
    claim_token: claimToken ?? submission.claimToken,
    pair_photo: submission.pairPhoto,
    banana_video_url: bananaVideoUrl,
    apple_video_url: appleVideoUrl,
    banana_cues: submission.appleRole.cues,
    apple_cues: submission.bananaRole.cues,
    ai_student_feedback: submission.aiStudentFeedback,
    ai_teacher_report: submission.aiTeacherReport,
    ai_chat_analysis: submission.aiChatAnalysis,
    first_attempts: firstAttemptsToSend(submission),
    peer_steps: submission.peerSteps,
    // With each performer's ticks: theirs, or a clear when the attempt has none
    glow_grow: recordGlowGrowToSend(submission),
    created_at: submission.createdAt,
  });
  if (result === "claimed") {
    console.warn(`[CloudBackup] submission ${submission.id} owned by another group — write blocked`);
    return { bananaVideoUrl, appleVideoUrl, blocked: true };
  }
  if (result === "invalid_lesson") {
    console.warn(`[CloudBackup] submission ${submission.id} refused — lesson not on today or pass missing`);
  }
  if (result === "locked") {
    console.warn(`[CloudBackup] submission ${submission.id} refused — already sent, no redo requested`);
    return { bananaVideoUrl, appleVideoUrl, locked: true };
  }
  if (result === "error") return { bananaVideoUrl, appleVideoUrl, failed: true };

  return { bananaVideoUrl, appleVideoUrl };
}

/**
 * Upload one pupil clip into today's lesson folder and return its stored link,
 * without touching the submission row. Used to keep a performer's first attempt
 * when they film again (#94).
 */
export async function uploadPupilClip(
  blob: Blob,
  teacherId: string,
  lessonId: string,
  pairNumber: number,
  label: string,
): Promise<string | undefined> {
  const path = `${teacherId}/pair_submissions/lesson_${lessonId}/pair_${pairNumber}_${Date.now()}/${label}.mp4`;
  const { error } = await uploadClipWithinLimit(path, blob, { cacheControl: "3600", upsert: false, contentType: "video/mp4" });
  if (error) {
    console.warn("[CloudSync] uploadPupilClip failed:", error.message);
    return undefined;
  }
  return supabase.storage.from("student-videos").getPublicUrl(path).data.publicUrl;
}

// A database row as a pair's record: utils/pairWork.ts
export { mapRowToSubmission };

// ─── Pupil-side access (no sign-in) ──────────────────────────────────────────
// Pupil devices can't read or write the pair tables directly (see
// supabase_protect_pupil_data.sql). Each of these calls one narrow database
// function instead, sending the lesson pass from the class QR
// (supabase_lesson_pass.sql). Writes for a lesson that isn't on today, or
// without its pass, come back as "invalid_lesson".

// "locked": that performer's work was already sent and the teacher hasn't
// asked for a redo (supabase_submission_lock.sql).
export type PupilWriteResult = "ok" | "claimed" | "invalid_lesson" | "locked" | "error";

export type LessonPassStatus = "ok" | "not_today" | "invalid" | "offline";

/** Checked right after a QR scan, so pupils hear straight away if it's the wrong code. */
export async function checkLessonPass(lessonId: string, pass: string): Promise<LessonPassStatus> {
  const { data, error } = await supabase.rpc("pupil_lesson_status", { p_lesson_id: lessonId, p_pass: pass });
  if (error) {
    console.warn("[CloudSync] pupil_lesson_status error:", error);
    return "offline";
  }
  return data === "ok" || data === "not_today" ? data : "invalid";
}

/**
 * Send a pair's work. Inserts the row, or updates only the student-owned
 * columns — empty / missing fields keep what is already stored, so this is
 * safe for partial updates such as one re-uploaded video.
 */
export async function savePupilSubmission(fields: {
  id: string;
  lesson_id: string;
  pair_number: number;
  skill_name: string;
  teacher_id?: string;
  status: string;
  claim_token?: string;
  pair_photo?: string;
  banana_video_url?: string;
  apple_video_url?: string;
  banana_cues?: unknown[];
  apple_cues?: unknown[];
  ai_student_feedback?: unknown;
  ai_teacher_report?: unknown;
  ai_chat_analysis?: unknown;
  first_attempts?: unknown;
  peer_steps?: unknown;
  // Each performer's glow and grow (#156), sent with their ticks: null clears
  // the stored one, a performer left out is left alone. A database without
  // supabase_glow_grow.sql ignores it.
  glow_grow?: PairGlowGrowToSend;
  created_at?: string;
}): Promise<PupilWriteResult> {
  let data: unknown;
  let error: unknown;
  try {
    ({ data, error } = await withinTimeLimit("save", SAVE_TIME_LIMIT_MS, supabase.rpc("pupil_save_submission", {
      p: { ...fields, pass: getLessonPass(fields.lesson_id) },
    })));
  } catch (e) {
    error = e; // stalled or offline (#163): the work is still on the device
  }
  if (error) {
    console.error("[CloudSync] pupil_save_submission error:", error);
    return "error";
  }
  return data === "claimed" || data === "invalid_lesson" || data === "locked" ? data : "ok";
}

/**
 * After a redo request: this performer keeps the work they already sent (#93).
 * Nothing changes except that it is marked as sent again, so it locks again.
 */
export async function keepPupilWork(fields: {
  id: string;
  lesson_id: string;
  claim_token: string;
  performer: "apple" | "banana";
}): Promise<PupilWriteResult> {
  const { data, error } = await supabase.rpc("pupil_keep_work", {
    p: { ...fields, pass: getLessonPass(fields.lesson_id) },
  });
  if (error) {
    console.error("[CloudSync] pupil_keep_work error:", error);
    return "error";
  }
  return data === "claimed" || data === "invalid_lesson" ? data : "ok";
}

/**
 * The steps of today's lesson (#87), with its pass. Null when refused (wrong
 * pass, not today) or offline; steps null = the legacy flow.
 */
export async function fetchPupilLessonSteps(
  lessonId: string,
): Promise<{ skillName: string; steps: LessonStep[] | null } | null> {
  const pass = getLessonPass(lessonId);
  if (!pass) return null;
  const { data, error } = await supabase.rpc("pupil_lesson_steps", { p_lesson_id: lessonId, p_pass: pass });
  if (error || !data) {
    if (error) console.warn("[CloudSync] pupil_lesson_steps error:", error);
    return null;
  }
  return { skillName: data.skill_name, steps: Array.isArray(data.steps) ? data.steps : null };
}

/** A pair's own submission, proven by its claim token. Null if none or not theirs. */
export async function fetchPupilSubmission(id: string, claimToken: string): Promise<PairSubmissionRecord | null> {
  let data: any;
  let error: unknown;
  try {
    ({ data, error } = await withinTimeLimit("read", SAVE_TIME_LIMIT_MS, supabase.rpc("pupil_get_submission", { p_id: id, p_claim_token: claimToken })));
  } catch (e) {
    error = e;
  }
  if (error) {
    console.warn("[CloudSync] pupil_get_submission error:", error);
    return null;
  }
  return data ? mapRowToSubmission(data) : null;
}

/**
 * Turn a stored video reference into something a <video> can play. The
 * student-videos bucket is private, so stored public-style URLs are converted
 * to a signed URL valid for an hour. Local blob/data URLs pass through.
 */
export async function getPlayableVideoUrl(stored: string): Promise<string | null> {
  if (stored.startsWith("blob:") || stored.startsWith("data:")) return stored;
  const path = extractStoragePath(stored) ?? (stored.startsWith("http") ? null : stored);
  if (!path) return stored;
  const { data, error } = await supabase.storage.from("student-videos").createSignedUrl(path, 3600);
  if (error) {
    console.warn("[CloudSync] createSignedUrl error:", error.message);
    return null;
  }
  return data.signedUrl;
}

/**
 * Fetch all student pair submissions for a given teacher from Supabase.
 * Allows the teacher to view all student videos from any phone, laptop, or tablet.
 */
export async function fetchTeacherSubmissions(
  teacherId?: string,
  lessonId?: string,
): Promise<PairSubmissionRecord[]> {
  try {
    const isValidUUID = teacherId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(teacherId);

    let query = supabase
      .from("pair_submissions")
      .select("*")
      .order("created_at", { ascending: false });

    if (isValidUUID) {
      query = query.or(`teacher_id.eq.${teacherId},teacher_id.is.null`);
    }

    if (lessonId) {
      query = query.eq("lesson_id", lessonId);
    }

    const { data, error } = await query;
    if (error) {
      console.warn("[CloudSync] fetchTeacherSubmissions filtered query error, trying unconditional fetch:", error);
      const { data: fallbackData, error: fallbackError } = await supabase
        .from("pair_submissions")
        .select("*")
        .order("created_at", { ascending: false });

      if (fallbackError) {
        console.error("[CloudSync] fetchTeacherSubmissions fallback error:", fallbackError);
        return [];
      }
      return (fallbackData || []).map(mapRowToSubmission);
    }

    return (data || []).map(mapRowToSubmission);
  } catch (e) {
    console.error("[CloudSync] fetchTeacherSubmissions unexpected error:", e);
    return [];
  }
}

/**
 * Update the review status, star, or feedback of a submission in Supabase cloud.
 */
export async function updateCloudSubmissionStatus(
  id: string,
  status: PairSubmissionRecord['status'],
  feedback?: string,
  star?: boolean,
): Promise<boolean> {
  try {
    const updatePayload: Record<string, any> = {
      status,
      updated_at: new Date().toISOString(),
    };
    // A redo request reopens a graded submission (supabase_submission_lock.sql)
    if (status === 'needs_redo') updatePayload.redo_requested_at = new Date().toISOString();
    if (feedback !== undefined) updatePayload.teacher_feedback = feedback;
    if (star !== undefined) updatePayload.teacher_star = star;

    const { error } = await supabase
      .from("pair_submissions")
      .update(updatePayload)
      .eq("id", id);

    if (error) {
      console.error("[CloudSync] updateCloudSubmissionStatus error:", error);
      return false;
    }
    return true;
  } catch (e) {
    console.error("[CloudSync] updateCloudSubmissionStatus unexpected error:", e);
    return false;
  }
}

/**
 * Write ONLY the teacher's comment (the Teacher Note) to a submission — no
 * status transition. Says whether it saved, so the Review Tray never shows
 * "Sent" for a note the pair won't get (#179). The database stamps when it
 * was sent (supabase_teacher_note_seen.sql).
 */
export async function updateCloudSubmissionFeedback(
  id: string,
  feedback: string,
): Promise<boolean> {
  try {
    const { error } = await supabase
      .from("pair_submissions")
      .update({ teacher_feedback: feedback, updated_at: new Date().toISOString() })
      .eq("id", id);

    if (error) {
      console.error("[CloudSync] updateCloudSubmissionFeedback error:", error);
      return false;
    }
    return true;
  } catch (e) {
    console.error("[CloudSync] updateCloudSubmissionFeedback unexpected error:", e);
    return false;
  }
}

/**
 * The pair's iPad has shown the Teacher Note: tell the teacher (#179). Only for
 * the note as it is now, with today's lesson pass. Best effort: before
 * supabase_teacher_note_seen.sql is run it does nothing.
 */
export async function markTeacherNoteSeen(id: string, claimToken: string, lessonId: string, note: string): Promise<void> {
  const { error } = await supabase.rpc("pupil_teacher_note_seen", {
    p_id: id, p_claim_token: claimToken, p_pass: getLessonPass(lessonId) ?? '', p_note: note,
  });
  if (error) console.warn("[CloudSync] pupil_teacher_note_seen:", error.message);
}

// ─── Pair Check-In Sessions (Live Pair Check-In Grid) ─────────────────────────

export interface PairCheckInRow {
  id: string;
  lesson_id: string;
  pair_number: number;
  skill_name?: string;
  teacher_id?: string | null;
  pair_photo?: string | null;
  needs_help: boolean;
  checked_in_at: string;
  claim_token?: string | null;
  // The step the pair is on (#91; supabase_pair_steps.sql)
  step_id?: string | null;
  step_index?: number | null;
  step_finished?: boolean | null;
  // Who checked in, by name (#183; supabase_check_in_by_name.sql)
  apple_student?: string | null;
  banana_student?: string | null;
}

/**
 * Tell the teacher's board which step this pair is on (#91). Best effort: the
 * board just shows the last step it heard about.
 */
export async function reportPairStep(
  lessonId: string,
  pairNumber: number,
  claimToken: string,
  progress: { stepId?: string; index: number },
): Promise<void> {
  const { error } = await supabase.rpc("pupil_set_step", {
    p_lesson_id: lessonId,
    p_pass: getLessonPass(lessonId),
    p_pair_number: pairNumber,
    p_claim_token: claimToken,
    p_step_id: progress.stepId ?? null,
    p_step_index: progress.index,
    p_finished: !progress.stepId, // past the last step (lessonFlow.progressFor)
  });
  if (error) console.warn("[CloudSync] pupil_set_step error:", error);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Upsert a pair's classroom check-in (pre-lineup selfie step) to Supabase so the
 * teacher's Command Board — running on a different device — can show it live.
 */
export async function upsertPairCheckIn(params: {
  lessonId: string;
  pairNumber: number;
  skillName?: string;
  teacherId?: string;
  pairPhoto?: string;
  needsHelp?: boolean;
  claimToken?: string;
}): Promise<{ blocked: boolean; invalidLesson?: boolean }> {
  // teacherId is no longer sent: the database uses the lesson's own teacher
  const { lessonId, pairNumber, skillName, pairPhoto, needsHelp, claimToken } = params;
  const { data, error } = await supabase.rpc("pupil_check_in", {
    p_lesson_id: lessonId,
    p_pass: getLessonPass(lessonId),
    p_pair_number: pairNumber,
    p_skill_name: skillName ?? null,
    p_pair_photo: pairPhoto ?? null,
    p_needs_help: needsHelp ?? false,
    p_claim_token: claimToken ?? null,
  });
  if (error) {
    console.error("[CloudSync] pupil_check_in error:", error);
    return { blocked: false };
  }
  if (data === "claimed") {
    console.warn(`[CloudSync] Pair ${pairNumber} already claimed by another group — check-in blocked`);
    return { blocked: true };
  }
  if (data === "invalid_lesson") return { blocked: false, invalidLesson: true };
  return { blocked: false };
}

/**
 * Clear a pair's classroom check-in (teacher control — "✕" on the check-in grid).
 * Removes only the pair_sessions row; any practice submission is deleted separately
 * from the Review Tray.
 */
/**
 * The teacher restarts a pair (#173, ADR 0003): their work so far is set aside
 * as earlier work, the pair number is freed and their check-in cleared.
 * 'unavailable' until supabase_restart_pair.sql is run (or offline): the
 * caller then clears only the check-in, as before.
 */
export async function restartPair(lessonId: string, pairNumber: number): Promise<"ok" | "not_yours" | "unavailable"> {
  try {
    const { data, error } = await supabase.rpc("teacher_restart_pair", { p_lesson_id: lessonId, p_pair_number: pairNumber });
    if (error) {
      console.warn("[CloudSync] teacher_restart_pair unavailable:", error);
      return "unavailable";
    }
    return data === "not_yours" ? "not_yours" : "ok";
  } catch (e) {
    console.warn("[CloudSync] teacher_restart_pair failed:", e);
    return "unavailable";
  }
}

/** The teacher removes one earlier go; its gradings stay on the students' records. */
export async function removeEarlierWork(submissionId: string, restartedAt: string): Promise<boolean> {
  const { data, error } = await supabase.rpc("teacher_remove_earlier_work", { p_id: submissionId, p_restarted_at: restartedAt });
  if (error) console.error("[CloudSync] teacher_remove_earlier_work error:", error);
  return !error && data === "ok";
}

/** When this pair last restarted (null if never, or before supabase_restart_pair.sql is run). */
export async function fetchPairRestartedAt(lessonId: string, pairNumber: number): Promise<string | null> {
  try {
    const { data, error } = await supabase.rpc("pupil_pair_restarted_at", {
      p_lesson_id: lessonId, p_pass: getLessonPass(lessonId), p_pair_number: pairNumber,
    });
    if (error) return null;
    return typeof data === "string" ? data : null;
  } catch {
    return null;
  }
}

export async function deletePairCheckIn(lessonId: string, pairNumber: number): Promise<void> {
  try {
    const { error } = await supabase
      .from("pair_sessions")
      .delete()
      .eq("id", `${lessonId}-p${pairNumber}`);
    if (error) console.error("[CloudSync] deletePairCheckIn error:", error);
  } catch (e) {
    console.error("[CloudSync] deletePairCheckIn unexpected error:", e);
  }
}

/**
 * Today's Pair Assignment for the name buttons at check-in (#183, ADR 0004):
 * Short Names, pair, Apple/Banana and whether each is taken. Kept in memory
 * while checking in, never stored. null when it couldn't be fetched.
 */
export async function fetchPlannedStudents(lessonId: string): Promise<PlannedStudent[] | null> {
  const { data, error } = await supabase.rpc("pupil_planned_students", {
    p_lesson_id: lessonId,
    p_pass: getLessonPass(lessonId),
  });
  if (error) {
    console.warn("[CloudSync] pupil_planned_students error:", error);
    return null;
  }
  return ((data as { student_id: string; short_name: string; pair_number: number; performer: string; taken: boolean }[] | null) ?? [])
    .filter(r => r.performer === "apple" || r.performer === "banana")
    .map(r => ({
      studentId: r.student_id,
      shortName: r.short_name ?? "",
      pairNumber: r.pair_number,
      performer: r.performer as "apple" | "banana",
      taken: !!r.taken,
    }));
}

/**
 * Check a pair in by the two names they tapped. The database checks them
 * against the plan and gives the pair number. 'unavailable' when it can't be
 * reached (offline, or supabase_check_in_by_name.sql not run).
 */
export async function checkInByName(params: {
  lessonId: string;
  appleId: string;
  bananaId: string;
  skillName?: string;
  pairPhoto?: string;
  needsHelp?: boolean;
  claimToken: string;
}): Promise<{ result: "ok" | "not_planned" | "taken" | "invalid_lesson" | "unavailable"; pairNumber?: number }> {
  const { data, error } = await supabase.rpc("pupil_check_in_by_name", {
    p_lesson_id: params.lessonId,
    p_pass: getLessonPass(params.lessonId),
    p_apple: params.appleId,
    p_banana: params.bananaId,
    p_skill_name: params.skillName ?? null,
    p_pair_photo: params.pairPhoto ?? null,
    p_needs_help: params.needsHelp ?? false,
    p_claim_token: params.claimToken,
  });
  if (error) {
    console.error("[CloudSync] pupil_check_in_by_name error:", error);
    return { result: "unavailable" };
  }
  const out = (data ?? {}) as { result?: string; pair_number?: number };
  // Another iPad holds the pair ('claimed'): for the pupils, their names are taken
  const result = out.result === "claimed" ? "taken" : out.result;
  if (result === "ok" || result === "not_planned" || result === "taken" || result === "invalid_lesson") {
    return { result, pairNumber: out.pair_number };
  }
  return { result: "unavailable" };
}

/**
 * Fetch pair check-ins for the teacher's board. Mirrors fetchTeacherSubmissions:
 * scoped to the teacher (plus null teacher_id) when a valid UUID is given, with an
 * unconditional-fetch fallback if the filtered query errors.
 */
export async function fetchPairCheckIns(
  teacherId?: string,
  lessonId?: string,
): Promise<PairCheckInRow[]> {
  try {
    const isValidUUID = teacherId && UUID_RE.test(teacherId);

    let query = supabase
      .from("pair_sessions")
      .select("*")
      .order("checked_in_at", { ascending: false });

    if (isValidUUID) query = query.or(`teacher_id.eq.${teacherId},teacher_id.is.null`);
    if (lessonId) query = query.eq("lesson_id", lessonId);

    const { data, error } = await query;
    if (error) {
      console.warn("[CloudSync] fetchPairCheckIns filtered query error, trying unconditional fetch:", error);
      const { data: fallbackData, error: fallbackError } = await supabase
        .from("pair_sessions")
        .select("*")
        .order("checked_in_at", { ascending: false });
      if (fallbackError) {
        console.error("[CloudSync] fetchPairCheckIns fallback error:", fallbackError);
        return [];
      }
      return (fallbackData || []) as PairCheckInRow[];
    }

    return (data || []) as PairCheckInRow[];
  } catch (e) {
    console.error("[CloudSync] fetchPairCheckIns unexpected error:", e);
    return [];
  }
}

/**
 * Extracts the storage object path from a Supabase public storage URL.
 * e.g. "https://xyz.supabase.co/storage/v1/object/public/student-videos/path/to/file.mp4"
 *   → "path/to/file.mp4"
 * Returns null if the URL doesn't match the expected Supabase storage pattern.
 */
function extractStoragePath(url: string): string | null {
  try {
    const marker = '/student-videos/';
    const idx = url.indexOf(marker);
    if (idx === -1) return null;
    // Decode URI components and strip any query string
    return decodeURIComponent(url.slice(idx + marker.length).split('?')[0]);
  } catch {
    return null;
  }
}

/**
 * Delete a submission from Supabase cloud — removes both the video files from
 * Storage AND the metadata row from the pair_submissions table.
 */
export async function deleteCloudSubmission(
  id: string,
  submission?: PairSubmissionRecord,
): Promise<void> {
  // 1. Delete video files from Storage (if we have the URLs)
  if (submission) {
    const videoUrls = [
      submission.appleRole.videoUrl,
      submission.bananaRole.videoUrl,
    ].filter(Boolean) as string[];

    const paths = videoUrls.map(extractStoragePath).filter(Boolean) as string[];

    if (paths.length > 0) {
      try {
        const { error: storageError } = await supabase.storage
          .from('student-videos')
          .remove(paths);
        if (storageError) {
          console.warn('[CloudSync] Storage file deletion partial error:', storageError.message);
        } else {
          console.log(`[CloudSync] Deleted ${paths.length} storage file(s) for submission ${id}`);
        }
      } catch (e) {
        console.warn('[CloudSync] Storage deletion unexpected error:', e);
      }
    }
  }

  // 2. Delete the metadata row from pair_submissions
  try {
    const { error } = await supabase
      .from('pair_submissions')
      .delete()
      .eq('id', id);

    if (error) {
      console.error('[CloudSync] deleteCloudSubmission DB error:', error);
    }
  } catch (e) {
    console.error('[CloudSync] deleteCloudSubmission unexpected error:', e);
  }
}
