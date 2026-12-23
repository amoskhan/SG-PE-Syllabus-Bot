-- ============================================================================
-- MIGRATION: Remove uploaded PDFs (issue #195)
-- Run this in your Supabase Dashboard -> SQL Editor. Safe to run multiple times.
-- ----------------------------------------------------------------------------
-- THIS DELETES EVERY PDF ADDED WITH "ADD PDF", FOR GOOD. Keep your own copies
-- of the original files first.
--
-- "Add PDF" and its search are gone from the app. The 2024 syllabus is built
-- into the app (src/data/syllabusData.ts) and never came from these tables.
-- ============================================================================
drop function if exists public.match_document_chunks(vector, double precision, integer);
drop table if exists public.document_chunks;
drop table if exists public.documents;
