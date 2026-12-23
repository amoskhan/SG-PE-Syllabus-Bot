-- ============================================================================
-- MIGRATION: Clips must be videos of up to 50 MB (issue #197)
-- Run this in your Supabase Dashboard -> SQL Editor. Safe to run multiple times.
-- Prereq: supabase_pair_submissions.sql (it creates the bucket).
-- ----------------------------------------------------------------------------
-- The bucket holds pupils' clips and the teacher's own graded videos.
-- * 50 MB is also the free plan's limit for any file.
-- * Any kind of video: iPads record MP4 or MOV, some devices WebM.
-- * Storage goes by the type a clip carries, so the app gives every clip a video
--   type before sending it (asVideo in src/utils/clipType.ts).
-- Clips already stored are not affected.
-- ============================================================================
update storage.buckets
   set file_size_limit = 52428800,            -- 50 MB, in bytes
       allowed_mime_types = array['video/*']
 where id = 'student-videos';
