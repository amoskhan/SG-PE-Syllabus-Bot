# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
yarn install      # Install dependencies
yarn dev          # Start dev server at http://localhost:5173 (accessible on LAN via 0.0.0.0)
yarn build        # Production build → dist/
yarn preview      # Preview production build locally
yarn test         # Run unit tests once (Vitest, *.test.ts)
yarn vitest       # Re-run tests on every save
yarn typecheck:api  # Type-check api/ (strict)
```

No lint command is configured. Tests cover the pose-analysis maths (`src/services/vision/poseDetectionService.test.ts`); `tests/db/` runs the real `supabase/*.sql` files in a temporary in-memory Postgres (PGlite; add new files to the list in `testDatabase.ts`); CI (`.github/workflows/ci.yml`) runs them on every PR to `main`.

## Architecture Overview

**SG PE Syllabus Bot** is an AI assistant for Singapore PE teachers, combining syllabus Q&A with real-time computer vision motion analysis. It's a full-stack app hosted entirely on Vercel: React frontend + Vercel serverless/edge functions as API proxies.

### Request Flow

All LLM calls go through Vercel serverless functions (`/api/*.ts`) — these proxy requests to external services using server-side API keys. The frontend never calls LLM APIs directly.

```
React (src/) → POST /api/gemini | /api/claude → LLM response
```

### LLM Providers

| Endpoint | Model | Purpose |
|---|---|---|
| `/api/gemini.ts` | Gemini 2.5 Flash | Primary Q&A + motion analysis |
| `/api/claude.ts` | Claude Sonnet / Haiku (Anthropic) | Q&A, motion analysis, peer coaching |

**Who may call which model** (`api/claude.ts`, `api/gemini.ts`):
- `/api/claude` (paid) answers only a **signed-in teacher** (`Authorization: Bearer` Supabase token) or a **pupil with today's lesson pass** (`X-Lesson-*` headers built by `src/services/ai/aiAccess.ts`). Pupil calls are checked and counted by `pupil_ai_use()` (`supabase_ai_usage.sql`): automatic peer feedback 12 calls/pair (Haiku); Practice Station **1 analysis (Sonnet) + 5 questions (Haiku) per pupil per lesson** — a redo request adds none. The Practice Station shows what's left via `onPupilUsage` (`aiAccess.ts`). The server picks the model and caps `max_tokens` — never trust the body's `model`.
- `/api/gemini` is open to visitors, up to 30 requests a minute per internet connection (a Vercel dashboard rule: Firewall → "Gemini limit"); the server fixes the model, caps output tokens and allows only the Google Search tool.
- In the app, `effectiveModel` in `App.tsx`: not signed in → Gemini (Claude greyed out); pupil in the Practice Station → Claude.
- In local dev, Vite's `claude-dev-proxy` stands in for `api/claude.ts`, so these checks only apply on Vercel.

### Data Persistence

Dual-write pattern: localStorage (instant UX) + Supabase (cloud sync). On page load, localStorage is loaded first, then merged with Supabase data (Supabase is source of truth for authenticated users).

- **Supabase tables**: `teacher_profiles`, `chat_sessions`, `chat_logs`
- **Lessons**: `lessons` (`supabase_lessons.sql`) holds each planned lesson. Its `id` is what the class QR carries and keys `pair_sessions`, `pair_submissions` and Storage paths, so every lesson needs a fresh one. Which lesson is on the projector is per-device (localStorage).
- **Pupil data is locked down** (`supabase_protect_pupil_data.sql`): pupil devices are not signed in and have **no direct access** to `pair_submissions` / `pair_sessions`. They must go through the `pupil_*` SECURITY DEFINER functions (`savePupilSubmission`, `fetchPupilSubmission`, `upsertPairCheckIn`, `fetchPlannedStudents`, `checkInByName` in `cloudSyncService.ts`). Teachers read/update/delete only rows with their own `teacher_id`. The `student-videos` bucket is private — play clips via `getPlayableVideoUrl()` (signed URL), never a public URL. It accepts only videos up to 50 MB (`supabase_clip_limits.sql`), going by the clip's own type, so send every clip through `asVideo()` (`src/utils/clipType.ts`). Don't add `using (true)` policies back. Every pupil write also needs the **lesson pass** (`lessons.pupil_pass`, carried in the class QR, stored per lesson by `saveLessonPass`/`getLessonPass`) for a lesson dated **today in Singapore time** (`supabase_lesson_pass.sql`); the lesson's own `teacher_id` is used, never one sent by the device. Check-in and saving work also need the pair's **claim token** (`getOrCreatePairClaimToken`); only the lesson's own teacher may write without one (`supabase_pair_claim_required.sql`, run after `supabase_glow_grow.sql`; it replaces `pupil_check_in` and `pupil_save_submission`).
- **Students** are unique per teacher, **class and index number** (`supabase_class_lists.sql`; index numbers restart in every class), matched in the app with `studentKey()` in `src/utils/classList.ts`. A student's optional `short_name` is the only name a pupil device may show; read it through `shortNameOf()`, which falls back to `suggestShortName()` (first word, skipping Muhammad/Mohd/Mohamed/Md/Nur/Nurul). On the Student Dashboard each class is a table (`ClassStudentTable.tsx`) where students are typed or pasted from Excel (`readPaste()` works out the columns) and checked with `checkRows()` before **Save N students**.
- **Named pairs → student records** (`supabase_lesson_pairs.sql`): the teacher names the Apple/Banana pupil of each pair per lesson (`lesson_pairs`, edited in `PairAssignment.tsx` and the Review Tray). A teacher can file a grading only under their own student and submission (`supabase_own_student_records.sql`); the nightly summary job bypasses row rules, so it checks the same itself. A database trigger (`sync_practice_analysis`) copies each Practice Station AI analysis (`pair_submissions.ai_chat_analysis`) into that student's `skill_analyses` row (`source = 'practice_station'`), re-running when a pupil sends work or the teacher changes a pair. Pupils **check in by tapping their pair** ("Amos & Joseph", #183, `supabase_check_in_by_name.sql`): a pupil device sees only the Short Names of the lesson's planned students, at check-in, with today's lesson pass (ADR 0004). What the iPad shows is decided by `checkInScreen()` in `src/utils/checkIn.ts`; the pair number and Apple/Banana come from the plan. The device keeps only the two chosen students (`PairSessionData.students`), never the list, and never sends them to the AI. The Student Dashboard and the Review Tray then share one record and one teacher review (`TeacherReviewPanel`, `teacher_criteria`/`teacher_level` from `supabase_teacher_review.sql`).
- **Glow and Grow is saved with the ticks** (`supabase_glow_grow.sql`, run after `supabase_submission_lock.sql`; it replaces `pupil_save_submission` and `pupil_get_submission`): each performer's glow and grow goes in `pair_submissions.glow_grow` (`{"apple": {glow, grow}, "banana": {...}}`, keyed by the performer it was said TO; `PairSubmissionRecord.glowGrow`, `SavedGlowGrow` in `src/utils/glowGrow.ts`). The device sends it with the ticks ("Save our videos", a re-film, any re-send of the record), never with the early clip auto-save. Filming again moves the earlier one into the first-attempt snapshot (`withRefilm()` in `src/utils/pairWork.ts`). It is shown by `GlowGrowSaid.tsx` on the Review Tray and Our progress, as plain text. **It never goes to the AI** (ADR 0001): don't add it to `CompletedPeerSession`, `practiceSessionFrom()` or `ai_chat_analysis`. A database without the file ignores it, so the app reads an absent field as none.
- **Teacher Note** (#179, `supabase_teacher_note_seen.sql`): the Review Tray's note to a pair (`pair_submissions.teacher_feedback`). It counts as sent only once the cloud save succeeds (`updateCloudSubmissionFeedback` returns whether it did). The database stamps `teacher_feedback_sent_at` when the teacher changes it; the pair's iPad calls `pupil_teacher_note_seen` (`markTeacherNoteSeen`) when it shows it, on any lesson screen (`TeacherNoteBanner`). The tray's line comes from `noteStatus()` in `src/utils/teacherNote.ts`. "✓ Completed" (status `approved`) replaced "Approve & Award Star"; old stars still show.
- **Auth**: Supabase Auth with Google OAuth, handled in `src/hooks/useAuth.ts`

### Syllabus Q&A System

The **syllabus guide** (`src/data/syllabusGuide.ts`, `guideStep()`) asks up to 4 questions (Level → Area → Focus → Need), built by the app with no AI call, in one **question card** (`GuideCard.tsx`, #131): each option has a line from the syllabus map (`describeChoices()`), a pick works out the next question in the card with no message sent, and only the finished card asks the AI (Skip = "Just answer"). It then sends the AI one section plus the last 6 messages. Its state rides on bot messages (`Message.guide`), so a reply or follow-up carries on from it. It covers Primary, Secondary, Pre-U and Teaching & Assessment (pedagogy, assessment, glossary). Every syllabus answer also carries the **syllabus map** (`syllabusMap()`, ~5.6k tokens, one line per section, in `SYLLABUS_SYSTEM_INSTRUCTION`), so the AI knows where things sit. A message the guide doesn't place (e.g. "hello"), "Just answer" with nothing chosen, and where-questions ("which level / when do they learn ...", no chips) get the map alone. The AI names the section it used with `[[SECTION: P2 Games]]`; the app strips it and shows that section (`takeSectionTag`). Skill-checklist questions keep their own flow. The whole syllabus is never sent; an uncovered question gets the "Search the web" button.

The entire 2024 PE Syllabus is stored as text in `src/data/syllabusData.ts`; the syllabus guide cuts its sections out by their headings and page footers. The FMS database with 10 skills and proficiency rubrics is in `src/data/fundamentalMovementSkillsData.ts`.

**Special response tags** the frontend parses:
- `[[SKILL_CHOICES: Option1, Option2]]` → rendered as clickable chip buttons
- `[[DISPLAY_REFERENCE: Skill Name]]` → triggers reference image display

### Motion Analysis System

Browser-native computer vision via MediaPipe (`src/services/vision/poseDetectionService.ts`):
1. MediaPipe Pose Landmarker extracts 33 landmarks per frame from webcam/uploaded video
2. ObjectDetector tracks ball/projectile trajectory
3. Skeleton overlay rendered in `src/components/video/VideoAnalysisPlayer.tsx`
4. Pose data + video frames sent to the LLM for analysis against FMS checklist

Two-phase analysis flow:

**Phase 1 — Skill Identification** (`isVerified = false`)
- Biomechanics report auto-computed from pose landmarks and injected into the LLM prompt
- LLM must respond with `[[SKILL_CHOICES: ...]]` offering 4 skill guesses
- If user pre-filled the "Target Skill" field in `ChatInput`, it's passed as `skillName` and Phase 1 is skipped

**Phase 2 — Grading** (`isVerified = true`, triggered when user clicks a skill chip)
- LLM grades each checklist criterion as ✅/❌/⚠️ with frame evidence
- Applies the smoothness rule: all ✅ but robotic movement → downgrade to Developing
- Proficiency: Beginning (<50% criteria) / Developing (50–80%) / Competent (all criteria) / Accomplished (all + exceptional quality). Gradings saved before the rename say "Excellent"; `normaliseLevel()` in `src/utils/gradingReview.ts` reads them as Accomplished
- If the teacher has saved a custom rubric for the skill (`TeacherProfile.customRubrics[skillName]`), it replaces the standard checklist entirely

#### FMS Skills Reference

10 skills defined in `src/data/fundamentalMovementSkillsData.ts`. Reference images in `public/assets/reference_images/`.

| Skill | Key Biomechanical Distinguisher |
|---|---|
| Underhand Throw | Arm swings low, releases between knee and waist height |
| Underhand Roll | Same as throw but releases ball onto the ground |
| Overhand Throw | Arm swings overhead (above nose), body rotates, arm follows diagonally across body |
| Kick | Dominant leg swings through, non-dominant foot plants beside ball |
| Dribble with hands | One hand pushes down at waist level or below, finger pads |
| Dribble with feet | Short taps with inside of foot, ball stays below head |
| Chest Pass | Two-handed, thumbs on back of ball, extends arms to release |
| Catch above waist | Hands-only catch above waist, arms absorb force inward |
| Bounce pass | Two-handed, ball bounces closer to receiver than sender |
| Bounce | One-hand pushes downward, contacts ball at waist or below |

#### Biomechanics Report Fields

> For a plain-language explanation of how each field maps to physical movement and known limitations per skill, see [BIOMECHANICS.md](docs/BIOMECHANICS.md).

Computed independently in `geminiService.ts` and `claudeService.ts`, injected into the LLM prompt before Phase 1:

| Field | How it's computed | What it signals |
|---|---|---|
| Camera orientation | `resolveThrowOrientation()` — torso side-on test (shoulder span ÷ torso height, plus left/right landmark visibility asymmetry) | If side-on, MediaPipe's per-frame **Left/Right joint labels may be mirror-flipped**; the report tells the LLM to trust the frames + lead-foot-vs-target framing over any raw "Left"/"Right" |
| Throwing Arm | Whichever wrist (landmark 15 / 16) has higher total distance moved (visibility-gated). Reported as a side only when orientation is reliable, else "the more-active arm" | Which arm is throwing/passing — swap-invariant |
| Arm Trajectory | Highest point of throwing wrist vs nose Y (landmark 0) and hip Y (landmark 23/24) | **Primary skill classifier**: OVERHEAD → overhand family; LOW SWING → underhand family; MID-LEVEL → passes/dribble |
| Wind-up | Did throwing wrist drop below hip Y at any frame (not used for underhand skills — see Backswing Height) | Confirms underhand backswing (low) vs overhand backswing (high) |
| Backswing Height (Underhand Roll/Throw) | `measureBackswing()` on a **dense pass** (App.tsx: ~15 fps over the 2s before the step lands, never sent to the AI) — the rolling wrist at its furthest point behind the hips, before release, as 0 = hip line … 1 = shoulder line in that frame. Stored as `poseData[0].motion`. `backswingCheck.ts` turns it into the report line + shared item-5 rule for both AIs | Underhand Roll item 5: hand at **waist height**, not higher or lower (teacher's rule). The follow-through rising high is correct and is not the backswing |
| Stepping Foot (lead foot) | `findStep()` — the stepping foot is the first ankle to move > ½ torso length from its start; the way it moves is the throw direction. Falls back to ball-vs-body → ball travel → hand-swing → body facing when there's no step. Balls that never move (floor spots) are ignored. Reported as "Left/Right foot forward" only when orientation is reliable, else "lead foot points toward screen-\<dir\>" | Which foot steps toward the target |
| Coordination | Arm and foot judged **inside the same frame** around the step (rolling hand = the one well out from the body; lead foot = nearer the target), majority over those frames. MediaPipe can swap left/right on some frames only, so picking arm and foot from different frames is unreliable | Common beginner mistake (removes trunk rotation) |
| Stance | Ankle gap vs shoulder width (landmarks 11/12 = shoulders, 27/28 = ankles) | Checks "feet shoulder-width apart" criterion |
| Knee Bend | Minimum knee angle across all frames, cited with frame number | Checks "knees slightly bent" criterion |
| Step Detection | Stride expansion ratio = maxAnkleDist / initialAnkleDist > 1.2 | Checks "step toward target" criterion |

> **Why "lead foot" not "Left/Right":** MediaPipe Pose infers body facing to assign anatomical left/right landmark indices. Filmed close to side-on it often gets front-vs-back backwards and swaps *every* left/right landmark at once (11↔12, 15↔16, 23↔24, 25↔26, 27↔28), so any absolute "Stepping Foot: Left" comes out mirrored. `resolveThrowOrientation()` in `poseDetectionService.ts` works in screen space to stay correct regardless, and downgrades absolute-side claims to "confirm from the frames" when the shot is side-on.

#### MediaPipe Landmark Index Reference

Key indices used in pose analysis (0-based, from 33-point MediaPipe Pose model):

| Index | Landmark |
|---|---|
| 0 | Nose |
| 11 | Left Shoulder |
| 12 | Right Shoulder |
| 15 | Left Wrist |
| 16 | Right Wrist |
| 23 | Left Hip |
| 24 | Right Hip |
| 27 | Left Ankle |
| 28 | Right Ankle |

Y-axis convention: **0 = top of frame, 1 = bottom**. So a smaller Y value = higher on screen (important when reading arm trajectory logic).

#### Adding or Modifying FMS Skills

1. Add the skill text block to `FUNDAMENTAL_MOVEMENT_SKILLS_TEXT` in `src/data/fundamentalMovementSkillsData.ts` following the `SKILL: Name\n\nPerformance Criteria...` format
2. Add the skill name string to `ALL_FMS_SKILLS` array in the same file
3. Add a reference image path to `SKILL_REFERENCE_IMAGES` (image goes in `public/assets/reference_images/`)
4. Add few-shot grading examples to `src/data/skillExamples.ts` → `getFewShotExamples(skillName)`
5. The skill whitelist in the Phase 1 system prompt (in `geminiService.ts` and `claudeService.ts`) must also be updated manually

### Key Files

| File | Role |
|---|---|
| `src/App.tsx` | Core app: session management, message routing, video upload orchestration (~900 lines) |
| `src/types.ts` | All TypeScript interfaces: `Message`, `ChatSession`, `TeacherProfile`, `MediaAttachment`, etc. |
| `src/services/ai/aiServiceRegistry.ts` | Factory — selects which LLM service to call based on `selectedModel` |
| `src/services/ai/geminiService.ts` | Gemini 2.5 Flash integration — handles both text Q&A and motion analysis |
| `src/services/ai/claudeService.ts` | Claude integration — biomechanics report + Phase 1/2 prompt assembly + few-shot examples |
| `src/services/ai/peerCoachingAI.ts` | Peer coaching analysis (Claude Haiku via `/api/claude`) |
| `src/services/vision/poseDetectionService.ts` | MediaPipe wrapper — landmark extraction, pose geometry analysis, ball detection |
| `src/components/video/VideoAnalysisPlayer.tsx` | Video player with canvas overlay — draws skeleton + ball trajectory comet tail |
| `src/components/video/VideoFrameSelector.tsx` | Trim UI — lets user select start/end timestamps before submitting video |
| `src/components/video/CameraRecorder.tsx` | Webcam recording modal |
| `src/components/chat/ChatInput.tsx` | Message composer — file upload, camera, voice input, skill name field |
| `src/components/chat/ChatMessage.tsx` | Renders a single message — parses `[[SKILL_CHOICES]]` into chip buttons |
| `src/data/fundamentalMovementSkillsData.ts` | FMS skill checklists, proficiency rubric, reference image paths |
| `src/data/syllabusData.ts` | Full 2024 MOE PE Syllabus as plain text |
| `src/data/syllabusGuide.ts` | Places a typed syllabus question in ONE section (text, printed/PDF page) so only that section goes to the AI; the hosted PDF is `public/syllabus/pe-syllabus-2024.pdf` (PDF page = printed + 5) |
| `src/data/skillExamples.ts` | Few-shot grading examples injected into Phase 2 prompts |
| `src/hooks/useAuth.ts` | Supabase Auth with Google OAuth |
| `supabase/*.sql` | Database schema, RLS policies and `pupil_*` functions (run in the Supabase SQL editor) |

#### `videoDataCacheRef` — Video Re-hydration

`App.tsx` keeps a `useRef<Map<string, string>>` called `videoDataCacheRef`. When a video is uploaded, its base64 string is stored here keyed by a generated `videoId`. When Supabase syncs sessions (which strips binary data from `data` fields), the app re-attaches the base64 from this cache using the `id` on `MediaAttachment`. Without this, videos disappear after a Supabase sync. **The cache is in-memory only and is lost on page refresh.**

#### Auth Token Refresh Caveat

Supabase fires `TOKEN_REFRESHED` on `onAuthStateChange` creating a new `user` object reference each time. The session-fetch `useEffect` in `App.tsx` depends on `user?.id` (stable string), **not** `user` (new object reference on every refresh) — changing this back to `user` will cause sessions to re-fetch and wipe in-memory video data every ~60 seconds.

### Environment Variables

**Vite (browser-visible, `VITE_` prefix):**
- `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`
- `VITE_GEMINI_API_KEY`

**Serverless functions (Vercel dashboard, no prefix):**
- `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`
- `SUPABASE_URL`, `SUPABASE_ANON_KEY`
- `SUPABASE_SERVICE_ROLE_KEY` — nightly cron jobs only (bypasses RLS; never prefix with `VITE_`)
- `CRON_SECRET` — Vercel sends it to the cron jobs; they refuse to run without it
- `ALLOWED_ORIGIN` (CORS, e.g. `https://sg-pe-syllabus.vercel.app`) — the AI endpoints only allow browsers from this origin (plus localhost)

### Path Aliases

`@/*` resolves to `./src/*` (configured in both `tsconfig.json` and `vite.config.ts`).

## Agent skills

### Issue tracker

Issues and specs live in GitHub Issues on amoskhan/SG-PE-Syllabus-Bot (via `gh`). See `docs/agents/issue-tracker.md`.

### Triage labels

Default labels: needs-triage, needs-info, ready-for-agent, ready-for-human, wontfix. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
