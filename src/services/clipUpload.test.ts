import { beforeEach, expect, it, vi } from 'vitest';

const sent: Blob[] = [];
vi.mock('./db/supabaseClient', () => ({
  supabase: { storage: { from: () => ({ upload: async (_path: string, clip: Blob) => { sent.push(clip); return { error: null }; } }) } },
}));
const { uploadClipWithinLimit } = await import('./cloudSyncService');
const { uploadVideoToStorage } = await import('./studentService');

beforeEach(() => { sent.length = 0; });

// Storage refuses a clip whose own type isn't a plain video type
it.each([
  ['video/mp4', 'video/mp4'],
  ['video/webm', 'video/webm'],
  ['video/quicktime', 'video/quicktime'],
  ['video/mp4;codecs=avc1', 'video/mp4'],
  ['video/webm;codecs=vp8,opus', 'video/webm'],
  ['', 'video/mp4'],
  ['application/octet-stream', 'video/mp4'],
])('a clip marked "%s" is sent as %s, unchanged inside', async (type, expected) => {
  await uploadClipWithinLimit('clip.mp4', new Blob(['the clip'], { type }), {});
  await uploadVideoToStorage(new File(['the clip'], 'clip.mp4', { type }), 'teacher', 'student', 'Kick');
  expect(sent.map(c => c.type)).toEqual([expected, expected]);
  expect(await Promise.all(sent.map(c => c.text()))).toEqual(['the clip', 'the clip']);
});
