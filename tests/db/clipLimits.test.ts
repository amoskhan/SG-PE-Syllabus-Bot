// @vitest-environment node
import { expect, it } from 'vitest';
import { openTestDatabase } from './testDatabase';

it('the clip bucket is private and takes only videos of up to 50 MB', async () => {
  const db = await openTestDatabase();
  const { rows } = await db.query(
    `select public, file_size_limit::int as max, allowed_mime_types as types from storage.buckets where id = 'student-videos'`);
  expect(rows).toEqual([{ public: false, max: 50 * 1024 * 1024, types: ['video/*'] }]);
  await db.close();
}, 60_000);
