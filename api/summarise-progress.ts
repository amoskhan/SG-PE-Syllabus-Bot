import { createClient } from '@supabase/supabase-js';

export const config = { runtime: 'nodejs' };

export default async function handler(req: any, res: any) {
    // Verify Vercel cron secret
    const authHeader = req.headers.authorization || req.headers['authorization'];
    // An unset secret would make the expected header "Bearer undefined", which
    // anyone could send — so a missing secret must also refuse.
    if (!process.env.CRON_SECRET || authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
        return res.status(401).send('Unauthorized');
    }

    const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '';
    // Service role, not anon: this job runs with no teacher signed in, so under
    // RLS (auth.uid() = user_id) the anon key sees zero rows and can write none.
    // Server-only — never give this variable a VITE_ prefix.
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
    const anthropicKey = process.env.ANTHROPIC_API_KEY || '';

    if (!supabaseUrl || !supabaseKey || !anthropicKey) {
        return res.status(500).json({ error: 'Missing environment variables' });
    }

    const supabase = createClient(supabaseUrl, supabaseKey);

    // 1. Fetch all unsummarised analyses
    const { data: unsummarised, error: fetchError } = await supabase
        .from('skill_analyses')
        .select('id, student_id, teacher_id, skill_name, proficiency_level, analysis_text, created_at, teacher_criteria, teacher_level, teacher_reviewed_at')
        .eq('summarised', false)
        .order('created_at', { ascending: true });

    if (fetchError || !unsummarised || unsummarised.length === 0) {
        return res.status(200).json({ message: 'Nothing to summarise', error: fetchError?.message });
    }

    // 2. Group by (student_id, skill_name)
    const groups = new Map<string, typeof unsummarised>();
    for (const row of unsummarised) {
        const key = `${row.student_id}::${row.skill_name}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key)!.push(row);
    }

    const processedIds: string[] = [];
    const errors: string[] = [];
    let skipped = 0;

    for (const [key, group] of groups.entries()) {
        const [studentId, skillName] = key.split('::');

        // 3. Get student's current progress_summary for this skill
        const { data: studentRow } = await supabase
            .from('students')
            .select('id, teacher_id, name, progress_summary')
            .eq('id', studentId)
            .single();

        if (!studentRow) continue;

        // This job bypasses the row rules, so it checks for itself: only the
        // student's own teacher's gradings count towards their summary.
        const analyses = group.filter(a => a.teacher_id === studentRow.teacher_id);
        skipped += group.length - analyses.length;
        if (analyses.length === 0) continue;

        const existingSummary = studentRow.progress_summary?.[skillName] ?? null;

        const sessionLines = analyses.map(a => {
            const date = new Date(a.created_at).toLocaleDateString('en-SG', { day: 'numeric', month: 'short', year: 'numeric' });
            // A teacher's review is the final word: give their level and cue
            // marks instead of the AI's text, which they may have overruled.
            if (a.teacher_reviewed_at) {
                const cues = Object.entries((a.teacher_criteria ?? {}) as Record<string, string>);
                const hit = cues.filter(([, r]) => r === 'met').map(([c]) => c);
                const missed = cues.filter(([, r]) => r === 'missed').map(([c]) => c);
                return `- ${date}: ${a.teacher_level ?? a.proficiency_level ?? 'Unknown'} (CHECKED BY TEACHER — overrides any earlier AI grading of this session)`
                    + (cues.length ? ` — hit ${hit.length}/${cues.length}. Hit: ${hit.join(', ') || 'none'}. Missed: ${missed.join(', ') || 'none'}.` : '');
            }
            const snippet = a.analysis_text.slice(0, 200).replace(/\n/g, ' ');
            return `- ${date}: ${a.proficiency_level ?? 'Unknown'} — ${snippet}`;
        }).join('\n');

        const prompt = `You track a Singapore PE student's FMS progress. Update their summary for "${skillName}".

Current summary: ${existingSummary ?? 'No prior summary — this is the first session.'}

New grading sessions:
${sessionLines}

Write 2–3 sentences covering:
1. Current proficiency level
2. Criteria consistently met or missed
3. Trajectory (improving / plateauing / regressing)

A session marked CHECKED BY TEACHER may be one already in the current summary, now corrected by the teacher. Where the teacher's result disagrees with the current summary, the teacher is right: rewrite that part.

Be concise. This is injected into an AI grader's context, not shown to the teacher directly.`;

        try {
            const response = await fetch('https://api.anthropic.com/v1/messages', {
                method: 'POST',
                headers: {
                    'x-api-key': anthropicKey,
                    'anthropic-version': '2023-06-01',
                    'content-type': 'application/json',
                },
                body: JSON.stringify({
                    model: 'claude-haiku-4-5-20251001',
                    max_tokens: 256,
                    messages: [{ role: 'user', content: prompt }],
                }),
            });

            const result = await response.json() as any;
            const newSummary = result.content?.[0]?.text?.trim();
            if (!newSummary) continue;

            // 4. Upsert progress_summary for this skill
            const updatedSummary = { ...(studentRow.progress_summary ?? {}), [skillName]: newSummary };
            await supabase.from('students').update({ progress_summary: updatedSummary }).eq('id', studentId);

            // 5. Mark analyses as summarised
            const ids = analyses.map(a => a.id);
            await supabase.from('skill_analyses').update({ summarised: true }).in('id', ids);
            processedIds.push(...ids);

        } catch (e: any) {
            errors.push(`${key}: ${e.message}`);
        }
    }

    return res.status(200).json({
        processed: processedIds.length,
        groups: groups.size,
        skipped,
        errors,
    });
}
