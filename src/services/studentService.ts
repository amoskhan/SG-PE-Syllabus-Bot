import { supabase } from './db/supabaseClient';
import { Student, SkillAnalysis } from '../types';
import { savePupilSubmission, uploadClipWithinLimit } from './cloudSyncService';
import { asVideo } from '../utils/clipType';
import type { PairGlowGrowToSend } from '../utils/glowGrow';
import { studentKey, type ClassListResult } from '../utils/classList';

// ─── Helpers ──────────────────────────────────────────────────────────────────

const mapStudent = (row: any): Student => ({
    id: row.id,
    teacherId: row.teacher_id,
    indexNumber: row.index_number,
    name: row.name,
    shortName: row.short_name ?? undefined,
    class: row.class ?? undefined,
    progressSummary: row.progress_summary ?? {},
    createdAt: new Date(row.created_at),
});

export const mapAnalysis = (row: any): SkillAnalysis => ({
    id: row.id,
    studentId: row.student_id,
    skillName: row.skill_name,
    videoHash: row.video_hash ?? undefined,
    videoUrl: row.video_url ?? undefined,
    proficiencyLevel: row.proficiency_level ?? undefined,
    analysisText: row.analysis_text,
    sessionId: row.session_id ?? undefined,
    modelId: row.model_id ?? undefined,
    tokenUsage: row.token_usage ?? undefined,
    summarised: row.summarised ?? false,
    createdAt: new Date(row.created_at),
    teacherCriteria: row.teacher_criteria ?? undefined,
    teacherLevel: row.teacher_level ?? undefined,
    teacherReviewedAt: row.teacher_reviewed_at ? new Date(row.teacher_reviewed_at) : undefined,
    source: row.source === 'practice_station' ? 'practice_station' : 'chat',
    lessonId: row.lesson_id ?? undefined,
    submissionId: row.submission_id ?? undefined,
    performer: row.performer ?? undefined,
});

// ─── Students ─────────────────────────────────────────────────────────────────

export const getStudents = async (teacherId: string): Promise<Student[]> => {
    const { data, error } = await supabase
        .from('students')
        .select('*')
        .eq('teacher_id', teacherId)
        .order('class', { ascending: true })
        .order('name', { ascending: true });

    if (error) { console.error('getStudents error:', error); return []; }
    return (data ?? []).map(mapStudent);
};

/**
 * The student with this index number in this class ("4b" and "4B" are the
 * same class), or a new one. Index numbers restart in every class (#181).
 * Without a class, an index number used by exactly one student finds them.
 */
export const getOrCreateStudent = async (
    teacherId: string,
    { indexNumber, name, studentClass, shortName }: { indexNumber: string; name: string; studentClass?: string; shortName?: string }
): Promise<Student | null> => {
    const students = await getStudents(teacherId);
    const want = studentKey(studentClass, indexNumber);
    const existing = studentClass
        ? students.find(s => studentKey(s.class, s.indexNumber) === want)
        : (() => {
            const sameIndex = students.filter(s => studentKey('', s.indexNumber) === studentKey('', indexNumber));
            return sameIndex.length === 1 ? sameIndex[0] : sameIndex.find(s => !s.class);
        })();
    if (existing) return existing;

    const { data: created, error } = await supabase
        .from('students')
        .insert({ teacher_id: teacherId, index_number: indexNumber, name, class: studentClass ?? null, short_name: shortName?.trim() || null })
        .select()
        .single();

    if (error) { console.error('createStudent error:', error); return null; }
    return mapStudent(created);
};

/**
 * Rename a student, or change their index number, class or Short Name. Returns
 * 'duplicate' when another of this teacher's students in that class already
 * has that index number.
 */
export const updateStudent = async (
    studentId: string,
    { indexNumber, name, studentClass, shortName }: { indexNumber: string; name: string; studentClass?: string; shortName?: string }
): Promise<Student | 'duplicate' | null> => {
    const { data, error } = await supabase
        .from('students')
        .update({
            index_number: indexNumber, name, class: studentClass || null,
            // Left out, a Short Name is kept as it is
            ...(shortName !== undefined && { short_name: shortName.trim() || null }),
        })
        .eq('id', studentId)
        .select()
        .single();
    if (error) {
        if (error.code === '23505') return 'duplicate';
        console.error('updateStudent error:', error);
        return null;
    }
    return mapStudent(data);
};

/**
 * Save a class list the teacher has checked (readClassList): add the new
 * students in one go, then update the changed ones. Returns how many of each
 * were saved, so the teacher can be told if any didn't.
 */
export const saveClassList = async (
    teacherId: string,
    { toAdd, toUpdate }: Pick<ClassListResult, 'toAdd' | 'toUpdate'>
): Promise<{ added: number; updated: number; failed: number }> => {
    const rowOf = (r: ClassListResult['toAdd'][number]) => ({
        teacher_id: teacherId,
        index_number: r.indexNumber,
        name: r.name,
        short_name: r.shortName ?? null,
        class: r.studentClass,
    });
    let added = 0;
    if (toAdd.length) {
        const { data, error } = await supabase.from('students').insert(toAdd.map(rowOf)).select('id');
        if (!error) added = data?.length ?? 0;
        else {
            // One clashing row (added in another tab since the preview, say) fails the whole
            // batch: save the rest one at a time so only that one is left out
            console.warn('saveClassList: batch insert failed, saving one at a time:', error);
            const one = await Promise.all(toAdd.map(r => supabase.from('students').insert(rowOf(r))));
            added = one.filter(r => !r.error).length;
        }
    }
    const results = await Promise.all(toUpdate.map(r =>
        updateStudent(r.id, { indexNumber: r.indexNumber, name: r.name, studentClass: r.studentClass, shortName: r.shortName ?? '' })));
    const updated = results.filter(r => r && r !== 'duplicate').length;
    return { added, updated, failed: toAdd.length - added + toUpdate.length - updated };
};

/**
 * Give saved students new index numbers, all at once so a swap (3 ↔ 4)
 * doesn't clash halfway (renumber_students in supabase_class_lists.sql).
 */
export const renumberStudents = async (moves: { id: string; indexNumber: string }[]): Promise<boolean> => {
    if (!moves.length) return true;
    const { error } = await supabase.rpc('renumber_students', {
        p_moves: moves.map(m => ({ id: m.id, index_number: m.indexNumber })),
    });
    if (error) { console.error('renumberStudents error:', error); return false; }
    return true;
};

/**
 * Delete a student with all their gradings and graded videos. The gradings go
 * with the row (on delete cascade); the video files have to be removed from
 * Storage separately, and that's done first while their paths are still known.
 */
export const deleteStudent = async (studentId: string): Promise<boolean> => {
    // Only videos from chat gradings: a Practice Station grading points at the
    // pair's clip, which still belongs to the lesson in the Review Tray.
    const { data: rows } = await supabase
        .from('skill_analyses')
        .select('video_url')
        .eq('student_id', studentId)
        .neq('source', 'practice_station');
    const paths = (rows ?? []).map(r => r.video_url).filter((p): p is string => !!p);
    if (paths.length) {
        // Best effort: a video that fails to delete shouldn't keep the student.
        const { error } = await supabase.storage.from('student-videos').remove(paths);
        if (error) console.warn('deleteStudent: some videos were not removed:', error);
    }

    const { error } = await supabase.from('students').delete().eq('id', studentId);
    if (error) { console.error('deleteStudent error:', error); return false; }
    return true;
};

// ─── Analyses ─────────────────────────────────────────────────────────────────

export const uploadVideoToStorage = async (
    file: File,
    teacherId: string,
    studentId: string,
    skillName: string,
): Promise<string | null> => {
    const ext = file.name.split('.').pop() || 'mp4';
    const safeName = skillName.replace(/[^a-z0-9]/gi, '_').toLowerCase();
    const path = `${teacherId}/${studentId}/${safeName}_${Date.now()}.${ext}`;
    const { error } = await supabase.storage
        .from('student-videos')
        .upload(path, asVideo(file), { cacheControl: '3600', upsert: false });
    if (error) { console.error('uploadVideo error:', error); return null; }
    return path;
};

/**
 * Upload a video blob from a student device using the teacher's ID from the QR code.
 * No authenticated user required — the teacherId comes from the scanned QR payload.
 * Path: student-videos/{teacherId}/pair_submissions/{lessonId}/pair_{pairNumber}/{performer}_{timestamp}.mp4
 */
export const uploadGuestVideo = async (
    blob: Blob,
    teacherId: string,
    lessonId: string,
    pairNumber: number,
    performer: 'apple' | 'banana',
    skillName: string,
    pairPhoto?: string,
    claimToken?: string,
): Promise<string | null> => {
    const safeName = skillName.replace(/[^a-z0-9]/gi, '_').toLowerCase();
    const path = `${teacherId}/pair_submissions/${lessonId}/pair_${pairNumber}/${performer}_${safeName}_${Date.now()}.mp4`;
    const { error } = await uploadClipWithinLimit(path, blob, { cacheControl: '3600', upsert: false, contentType: 'video/mp4' });
    if (error) { console.error('[GuestUpload] error:', error); return null; }
    // The bucket is private: this URL just records where the file is. The teacher's
    // board turns it into a short-lived signed link to play it.
    const { data } = supabase.storage.from('student-videos').getPublicUrl(path);
    const publicUrl = data.publicUrl ?? null;

    if (publicUrl) {
      // Sync to pair_submissions so the teacher Review Tray shows the clip live.
      // Only this performer's video column is sent; everything else is kept.
      // No ticks yet, so no glow and grow either: those go at "Save our videos".
      const safeSkill = skillName.replace(/[^a-z0-9]/gi, '_').toLowerCase();
      const result = await savePupilSubmission({
        id: `sub-${lessonId}-p${pairNumber}-${safeSkill}`,
        lesson_id: lessonId,
        pair_number: pairNumber,
        skill_name: skillName,
        teacher_id: teacherId,
        status: 'pending_sync',
        claim_token: claimToken,
        pair_photo: pairPhoto,
        [performer === 'banana' ? 'banana_video_url' : 'apple_video_url']: publicUrl,
      });
      if (result === 'claimed') console.warn('[GuestUpload] row owned by another group — DB sync skipped');
      if (result === 'locked') console.warn('[GuestUpload] work already sent — DB sync skipped');
    }

    return publicUrl;
};


/**
 * Unified peer session upload — uploads both Apple and Banana performer videos
 * to Supabase Storage with the correct contentType (critical for iOS Safari),
 * then does ONE upsert to pair_submissions with full data including cues.
 *
 * This is the SINGLE source of truth for the student "Send to Teacher" action.
 * Called by PeerCoachingSession.handleSubmitSession when teacherId is available (QR scanned).
 */
export const uploadPeerSessionToTeacher = async (params: {
  teacherId: string;
  lessonId: string;
  pairNumber: number;
  skillName: string;
  pairPhoto?: string;
  bananaBlob?: Blob;   // Video of Banana PERFORMING (recorded by Apple)
  appleBlob?: Blob;    // Video of Apple PERFORMING (recorded by Banana)
  bananaCues?: any[];
  appleCues?: any[];
  glowGrow?: PairGlowGrowToSend; // with each performer's ticks (#156): their glow and grow, or null to clear it (glowGrowToSend)
  claimToken?: string; // identifies the group that owns this pair
}): Promise<{ bananaVideoUrl?: string; appleVideoUrl?: string; success: boolean; blocked?: boolean; invalidLesson?: boolean; locked?: boolean }> => {
  const { teacherId, lessonId, pairNumber, skillName, pairPhoto, bananaBlob, appleBlob, bananaCues, appleCues, glowGrow, claimToken } = params;
  const safeName = skillName.replace(/[^a-z0-9]/gi, '_').toLowerCase();
  const subId = `sub-${lessonId}-p${pairNumber}-${safeName}`;
  const ts = Date.now();

  let bananaVideoUrl: string | undefined;
  let appleVideoUrl: string | undefined;

  // ── Upload Banana performer video ──────────────────────────────────────────
  if (bananaBlob && bananaBlob.size > 0) {
    const path = `${teacherId}/pair_submissions/${lessonId}/pair_${pairNumber}/banana_${safeName}_${ts}.mp4`;
    console.log('[Upload] Uploading banana video to:', path, 'size:', bananaBlob.size);
    const { error } = await uploadClipWithinLimit(path, bananaBlob, { cacheControl: '3600', upsert: false, contentType: 'video/mp4' });
    if (error) {
      console.error('[Upload] Banana video upload FAILED:', error.message, error);
    } else {
      const { data } = supabase.storage.from('student-videos').getPublicUrl(path);
      bananaVideoUrl = data.publicUrl;
      console.log('[Upload] Banana video uploaded ✓', bananaVideoUrl);
    }
  }

  // ── Upload Apple performer video ───────────────────────────────────────────
  if (appleBlob && appleBlob.size > 0) {
    const path = `${teacherId}/pair_submissions/${lessonId}/pair_${pairNumber}/apple_${safeName}_${ts}.mp4`;
    console.log('[Upload] Uploading apple video to:', path, 'size:', appleBlob.size);
    const { error } = await uploadClipWithinLimit(path, appleBlob, { cacheControl: '3600', upsert: false, contentType: 'video/mp4' });
    if (error) {
      console.error('[Upload] Apple video upload FAILED:', error.message, error);
    } else {
      const { data } = supabase.storage.from('student-videos').getPublicUrl(path);
      appleVideoUrl = data.publicUrl;
      console.log('[Upload] Apple video uploaded ✓', appleVideoUrl);
    }
  }

  // ── Insert if new, else update ONLY student-owned columns ──────────────────
  // pupil_save_submission keeps anything not sent (teacher feedback, star, AI
  // analysis), and trg_protect_teacher_columns is the server-side backstop.
  const result = await savePupilSubmission({
    id: subId,
    lesson_id: lessonId,
    pair_number: pairNumber,
    skill_name: skillName,
    teacher_id: teacherId,
    status: 'pending_sync', // trigger maps to 'resubmitted' if already reviewed
    claim_token: claimToken,
    pair_photo: pairPhoto,
    banana_video_url: bananaVideoUrl,
    apple_video_url: appleVideoUrl,
    banana_cues: bananaCues,
    apple_cues: appleCues,
    glow_grow: glowGrow,
  });
  if (result === 'claimed') {
    console.warn('[Upload] pair_submissions row owned by another group — blocked');
    return { bananaVideoUrl, appleVideoUrl, success: false, blocked: true };
  }
  if (result === 'invalid_lesson') return { bananaVideoUrl, appleVideoUrl, success: false, invalidLesson: true };
  if (result === 'locked') return { bananaVideoUrl, appleVideoUrl, success: false, locked: true };
  if (result === 'error') return { bananaVideoUrl, appleVideoUrl, success: false };

  console.log('[Upload] pair_submissions written successfully ✓');
  return { bananaVideoUrl, appleVideoUrl, success: true };
};



export const getSignedVideoUrl = async (storagePath: string): Promise<string | null> => {
    const { data, error } = await supabase.storage
        .from('student-videos')
        .createSignedUrl(storagePath, 3600); // 1-hour expiry
    if (error) { console.error('getSignedUrl error:', error); return null; }
    return data.signedUrl;
};

export const saveAnalysis = async (entry: {
    studentId: string;
    teacherId: string;
    skillName: string;
    videoHash?: string;
    videoUrl?: string;
    proficiencyLevel?: string;
    analysisText: string;
    poseData?: any[];
    sessionId?: string;
    modelId?: string;
    tokenUsage?: number;
}): Promise<void> => {
    const { error } = await supabase.from('skill_analyses').insert({
        student_id: entry.studentId,
        teacher_id: entry.teacherId,
        skill_name: entry.skillName,
        video_hash: entry.videoHash ?? null,
        video_url: entry.videoUrl ?? null,
        proficiency_level: entry.proficiencyLevel ?? null,
        analysis_text: entry.analysisText,
        pose_data: entry.poseData ? entry.poseData : null,
        session_id: entry.sessionId ?? null,
        model_id: entry.modelId ?? null,
        token_usage: entry.tokenUsage ?? null,
        summarised: false,
    });
    if (error) console.error('saveAnalysis error:', error);
};

/**
 * Save (or clear, with `null`) a teacher's corrections to one grading.
 * Also marks the grading unsummarised so tonight's summary job rewrites the
 * pupil's AI note from the corrected result.
 */
export const saveTeacherReview = async (
    analysisId: string,
    review: { criteria: Record<string, 'met' | 'missed'>; level: string } | null,
): Promise<SkillAnalysis | null> => {
    const { data, error } = await supabase
        .from('skill_analyses')
        .update({
            teacher_criteria: review?.criteria ?? null,
            teacher_level: review?.level ?? null,
            teacher_reviewed_at: review ? new Date().toISOString() : null,
            summarised: false,
        })
        .eq('id', analysisId)
        .select()
        .single();
    if (error) { console.error('saveTeacherReview error:', error); return null; }
    return mapAnalysis(data);
};

export const getAnalysisHistory = async (studentId: string): Promise<SkillAnalysis[]> => {
    const { data, error } = await supabase
        .from('skill_analyses')
        .select('*')
        .eq('student_id', studentId)
        .order('created_at', { ascending: false });

    if (error) { console.error('getAnalysisHistory error:', error); return []; }
    return (data ?? []).map(mapAnalysis);
};

