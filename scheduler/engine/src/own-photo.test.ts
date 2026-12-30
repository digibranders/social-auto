// The person's own photo: only the picture itself is kept. Where and when it was taken, and by which phone, is taken out before it is saved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanPhoto, PhotoError } from './own-photo.ts';
import { jpeg, segment } from './own-photo-fixture.ts';

test('the place, the phone and any comment are taken out, and what follows the picture is dropped', () => {
  const dirty = jpeg(1200, 900, [segment(0xe1, Buffer.from('Exif\0\0GPS 18.52N 73.85E')), segment(0xfe, Buffer.from('a private comment')), segment(0xe2, Buffer.from('ICC_PROFILE\0colours')), segment(0xe2, Buffer.from('MPF\0another picture'))], Buffer.from('hidden after the end'));
  const clean = cleanPhoto(dirty);
  const all = clean.bytes.toString('latin1');
  for (const gone of ['GPS', 'comment', 'MPF', 'hidden']) assert.ok(!all.includes(gone), gone);
  assert.ok(all.includes('ICC_PROFILE') && all.includes('JFIF'), 'the colours stay right');
  assert.deepEqual([clean.width, clean.height], [1200, 900]);
  assert.deepEqual(cleanPhoto(clean.bytes).bytes, clean.bytes);
  assert.deepEqual(clean.bytes, jpeg(1200, 900, [segment(0xe2, Buffer.from('ICC_PROFILE\0colours'))]), 'the picture itself is untouched');
});

test('something that is not a whole photo, or is too small or too long and thin, is refused in plain words', () => {
  for (const bad of [Buffer.from('<svg onload=x>'), Buffer.from('%PDF-1.4'), jpeg(1200, 900).subarray(0, 40), Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(0)]) assert.throws(() => cleanPhoto(bad), PhotoError);
  assert.throws(() => cleanPhoto(jpeg(300, 300)), /too small/);
  assert.throws(() => cleanPhoto(jpeg(4000, 700)), /too long/);
  assert.throws(() => cleanPhoto(jpeg(9000, 9000)), /too large/);
});
