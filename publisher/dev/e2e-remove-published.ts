/**
 * Local end-to-end check that a post which went out is deleted again on every network that allows it. Needs the pretend
 * networks and the dev server running (see the header of each) and LOCAL_STORE_DIR, CHANNEL_KEY, PUBLIC_ORIGIN, FACEBOOK_GRAPH_URL,
 * LINKEDIN_API_URL, GOOGLE_API_URL, GOOGLE_TOKEN_URL, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET set to them.
 *
 *   node --import ./dev/resolver.ts dev/e2e-remove-published.ts
 */
import assert from 'node:assert/strict';
import { encrypt, parseKey } from '../lib/crypto.ts';
import { buildManualPost, toScheduled } from '../lib/manual.ts';
import { sendPost } from '../lib/send-post.ts';
import { loadManual, loadPosted, saveChannels, saveImage, saveManual } from '../lib/store.ts';
import { removePost } from '../lib/unpublish.ts';

const key = parseKey(process.env['CHANNEL_KEY']);
const origin = process.env['PUBLIC_ORIGIN'] ?? 'http://127.0.0.1:4020';
const at = '2026-01-01T00:00:00.000Z';
const state = async (url: string): Promise<{ posts: unknown[] }> => (await fetch(`${url}/__state`)).json() as Promise<{ posts: unknown[] }>;
const FB = 'http://127.0.0.1:4041';
const LI = 'http://127.0.0.1:4040';
const GO = process.env['GOOGLE_API_URL'] ?? 'http://127.0.0.1:4050';

await saveChannels({
  channels: [
    { id: 'facebook:111222333', platform: 'facebook', brand: 'shop', pageId: '111222333', pageName: 'Test Page', token: encrypt('fake-page-token', key), connectedAt: at },
    { id: 'linkedin:fake123', platform: 'linkedin', brand: 'shop', memberUrn: 'urn:li:person:fake123', memberName: 'Owner', token: encrypt('fake-access-token', key), expiresAt: '2030-01-01T00:00:00.000Z', connectedAt: at },
    { id: 'google:locations/100', platform: 'google', brand: 'shop', account: 'accounts/1', location: 'locations/100', locationTitle: 'Test Cafe', token: encrypt('fake-refresh-token', key), connectedAt: at },
  ],
}, null);

// A small real JPEG so every pretend network accepts the picture.
const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAB//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==', 'base64');
const imageKey = 'd'.repeat(32);
await saveImage(imageKey, jpeg);
const now = Date.now();
const day = new Date(now + 24 * 3600_000).toISOString().slice(0, 10);
const post = buildManualPost({ brand: 'shop', day, caption: 'Fresh laddoos today', imageKey, channels: ['facebook:111222333', 'linkedin:fake123', 'google:locations/100'] }, ['facebook:111222333', 'linkedin:fake123', 'google:locations/100'], now);
await saveManual({ posts: [post] }, null);

const sent = await sendPost({ ...toScheduled(post), date: new Date(now - 60_000).toISOString() }, origin, false);
assert.equal(sent.failed, false, JSON.stringify(sent));
const before = { facebook: (await state(FB)).posts.length, linkedin: (await state(LI)).posts.length, google: (await state(GO)).posts.length };
console.log('went out:', before, 'logged:', Object.keys((await loadPosted()).log).length);
assert.deepEqual(before, { facebook: 1, linkedin: 1, google: 1 });

const outcome = await removePost(post.id, now + 3 * 24 * 3600_000, 'shop');
console.log(JSON.stringify(outcome.results));
assert.equal(outcome.gone, true);
assert.deepEqual(outcome.results.map((r) => r.status), ['removed', 'removed', 'removed']);
const after = { facebook: (await state(FB)).posts.length, linkedin: (await state(LI)).posts.length, google: (await state(GO)).posts.length };
console.log('left on the networks:', after);
assert.deepEqual(after, { facebook: 0, linkedin: 0, google: 0 });
assert.deepEqual((await loadManual()).file.posts, []);
assert.deepEqual((await loadPosted()).log, {});
console.log('OK: deleted on Facebook, LinkedIn and Google, and off the calendar');
