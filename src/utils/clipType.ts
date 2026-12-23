/**
 * The same clip, carrying a plain video type. Storage accepts only videos
 * (supabase_clip_limits.sql) and goes by the type the clip itself carries, not
 * the `contentType` passed alongside it. A clip can arrive with none, and a
 * recorder's codec list ("video/webm;codecs=vp8,opus") is refused.
 */
export const asVideo = (clip: Blob): Blob => {
  const plain = clip.type.split(';')[0].trim();
  const type = plain.startsWith('video/') ? plain : 'video/mp4';
  return type === clip.type ? clip : clip.slice(0, clip.size, type);
};
