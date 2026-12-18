import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { encrypt } from './crypto.ts';
import { buildManualPost } from './manual.ts';
import { loadManual, loadPosted, saveChannels, saveManual, savePosted } from './store.ts';
import { removePost, type Deleters } from './unpublish.ts';

const KEY_HEX = 'ab'.repeat(32);
const KEY = Buffer.from(KEY_HEX, 'hex');
const NOW = Date.parse('2026-11-02T08:00:00Z');
const AFTER = Date.parse('2026-11-06T08:00:00Z');
const PICTURE = 'c'.repeat(32);
const at = '2026-11-01T00:00:00.000Z';

let dir = '';
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'unpublish-'));
  process.env['LOCAL_STORE_DIR'] = dir;
});
afterEach(async () => {
  delete process.env['LOCAL_STORE_DIR'];
  await rm(dir, { recursive: true, force: true });
});

const channels = {
  channels: [
    { id: 'facebook:7', platform: 'facebook' as const, brand: 'shop', pageId: '7', pageName: 'Shop page', token: encrypt('page-token', KEY), connectedAt: at },
    { id: 'linkedin:9', platform: 'linkedin' as const, brand: 'shop', memberUrn: 'urn:li:person:9', memberName: 'Shop owner', token: encrypt('li-token', KEY), expiresAt: '2027-01-01T00:00:00.000Z', connectedAt: at },
    { id: 'google:3', platform: 'google' as const, brand: 'shop', account: 'accounts/1', location: 'locations/3', locationTitle: 'Shop', token: encrypt('refresh', KEY), connectedAt: at },
    { id: 'instagram:5', platform: 'instagram' as const, brand: 'shop', userId: '5', username: 'shop', token: encrypt('ig', KEY), connectedAt: at },
  ],
};

async function setup(wanted: string[], sent: Record<string, string>): Promise<string> {
  const post = buildManualPost({ brand: 'shop', day: '2026-11-05', caption: 'Hello', imageKey: PICTURE, channels: wanted }, channels.channels.map((c) => c.id), NOW);
  await saveChannels(channels, null);
  await saveManual({ posts: [post] }, null);
  const log = Object.fromEntries(Object.entries(sent).map(([channel, remoteId]) => [`${post.id}|${channel}`, { remoteId, permalink: null, postedAt: at }]));
  await savePosted(log, null);
  return post.id;
}

function stubs(fail: string[] = []): { deleters: Deleters; calls: string[] } {
  const calls: string[] = [];
  const make = (name: string) => async (remoteId: string, token: string): Promise<void> => {
    calls.push(`${name}:${remoteId}:${token}`);
    if (fail.includes(name)) throw new Error(`${name} said no`);
  };
  return { deleters: { facebook: make('facebook'), linkedin: make('linkedin'), google: make('google') }, calls };
}

test('a post that already went out is deleted on Facebook, LinkedIn and Google, then taken off the calendar', async () => {
  const id = await setup(['facebook:7', 'linkedin:9', 'google:3'], { 'facebook:7': 'fb-1', 'linkedin:9': 'urn:li:share:2', 'google:3': 'accounts/1/locations/3/localPosts/4' });
  const { deleters, calls } = stubs();
  const outcome = await removePost(id, AFTER, 'shop', deleters, KEY_HEX);
  assert.equal(outcome.gone, true);
  assert.deepEqual(outcome.results.map((r) => [r.platform, r.status]), [['facebook', 'removed'], ['linkedin', 'removed'], ['google', 'removed']]);
  assert.deepEqual(calls, ['facebook:fb-1:page-token', 'linkedin:urn:li:share:2:li-token', 'google:accounts/1/locations/3/localPosts/4:refresh']);
  assert.deepEqual((await loadManual()).file.posts, []);
  assert.deepEqual((await loadPosted()).log, {});
});

test('Instagram cannot be deleted from outside the app: it is reported, the rest still goes, and the post is removed', async () => {
  const id = await setup(['facebook:7', 'instagram:5'], { 'facebook:7': 'fb-1', 'instagram:5': 'ig-1' });
  const { deleters, calls } = stubs();
  const outcome = await removePost(id, AFTER, 'shop', deleters, KEY_HEX);
  assert.equal(outcome.gone, true);
  const instagram = outcome.results.find((r) => r.platform === 'instagram');
  assert.equal(instagram?.status, 'manual');
  assert.match(instagram?.note ?? '', /Instagram app/);
  assert.equal(calls.length, 1);
});

test('when a network refuses, the post is kept, the networks that worked are not asked again, and the answer names the one that failed', async () => {
  const id = await setup(['facebook:7', 'linkedin:9'], { 'facebook:7': 'fb-1', 'linkedin:9': 'urn:li:share:2' });
  const first = await removePost(id, AFTER, 'shop', stubs(['linkedin']).deleters, KEY_HEX);
  assert.equal(first.gone, false);
  assert.deepEqual(first.results.map((r) => [r.platform, r.status]), [['facebook', 'removed'], ['linkedin', 'failed']]);
  assert.equal((await loadManual()).file.posts.length, 1);
  assert.deepEqual(Object.keys((await loadPosted()).log), [`${id}|linkedin:9`]);

  const retry = stubs();
  const second = await removePost(id, AFTER, 'shop', retry.deleters, KEY_HEX);
  assert.equal(second.gone, true);
  assert.deepEqual(retry.calls, ['linkedin:urn:li:share:2:li-token']);
  assert.deepEqual((await loadManual()).file.posts, []);
});

test('a post that has not gone out is only taken off the calendar and nothing on a network is touched', async () => {
  const id = await setup(['facebook:7'], {});
  const { deleters, calls } = stubs();
  const outcome = await removePost(id, NOW, 'shop', deleters, KEY_HEX);
  assert.deepEqual(outcome, { gone: true, results: [] });
  assert.deepEqual(calls, []);
  assert.deepEqual((await loadManual()).file.posts, []);
});

test("another client's post, or one that does not exist, is not found", async () => {
  const id = await setup(['facebook:7'], { 'facebook:7': 'fb-1' });
  await assert.rejects(() => removePost(id, AFTER, 'someone-else', stubs().deleters, KEY_HEX), /no such post/);
  await assert.rejects(() => removePost('manual-000000000000', AFTER, 'shop', stubs().deleters, KEY_HEX), /no such post/);
  await assert.rejects(() => removePost('nope', AFTER, 'shop', stubs().deleters, KEY_HEX), /post is required/);
});
