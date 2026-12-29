import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CopyStage } from './copy-stage.ts';
import type { AddressInfo } from 'node:net';
import { ProductBrands } from './product-brands.ts';
import { createReviewServer } from './review-server.ts';
import { ReviewStore } from './review-store.ts';
import { nextSendTime, retimeIfPassed } from './same-day.ts';

const at = (ist: string): Date => new Date(`${ist}+05:30`);
const POST = '2026-12-28T10:00:00+05:30';

test('a post for today whose time has passed goes one hour after the approval', () => {
  assert.equal(nextSendTime(POST, at('2026-12-28T11:12:00')), '2026-12-28T12:12:00+05:30');
  assert.equal(nextSendTime(POST, at('2026-12-28T11:12:30')), '2026-12-28T12:13:00+05:30', 'rounded up to a whole minute');
});

test('a time still ahead, today or later, is not moved', () => {
  assert.equal(nextSendTime(POST, at('2026-12-28T09:00:00')), null);
  assert.equal(nextSendTime(POST, at('2026-12-28T09:55:00')), null);
  assert.equal(nextSendTime('2026-12-29T10:00:00+05:30', at('2026-12-28T11:12:00')), null);
});

test('when one hour later is already tomorrow, it goes tomorrow at its own time', () => {
  assert.equal(nextSendTime(POST, at('2026-12-28T23:30:00')), '2026-12-29T10:00:00+05:30');
});

test('an older day is treated the same way: one hour from now', () => {
  assert.equal(nextSendTime('2026-12-27T10:00:00+05:30', at('2026-12-28T11:12:00')), '2026-12-28T12:12:00+05:30');
});

test('a date that is not a full time with an offset is left alone', () => {
  assert.equal(nextSendTime('2026-12-28', at('2026-12-28T11:12:00')), null);
});

test('approving moves the time in the plan file, and the topic list follows when the day changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'same-day-'));
  try {
    const plan = { brand: 'acme', posts: [{ id: 'w01-d1', date: '2026-12-27T10:00:00+05:30', headline: 'H' }, { id: 'w01-d2', date: '2026-12-30T10:00:00+05:30', headline: 'I' }] };
    writeFileSync(join(dir, 'week-01.json'), JSON.stringify(plan));
    mkdirSync(join(dir, 'copy-first'), { recursive: true });
    const stage = new CopyStage(dir, 'acme');
    stage.open('week-01.json', [{ postId: 'w01-d1', date: '2026-12-27', headline: 'H', caption: 'c' }]);
    const now = at('2026-12-28T11:12:00');
    assert.equal(retimeIfPassed({ brandDir: dir, brand: 'acme', planFile: 'week-01.json', postId: 'w01-d1', now }), '2026-12-28T12:12:00+05:30');
    const saved = JSON.parse(readFileSync(join(dir, 'week-01.json'), 'utf8'));
    assert.deepEqual(saved.posts.map((p: { date: string }) => p.date), ['2026-12-28T12:12:00+05:30', '2026-12-30T10:00:00+05:30']);
    assert.equal(stage.get('week-01.json').posts[0]?.date, '2026-12-28');
    assert.equal(retimeIfPassed({ brandDir: dir, brand: 'acme', planFile: 'week-01.json', postId: 'w01-d1', now }), null, 'approving a second channel changes nothing');
    assert.equal(retimeIfPassed({ brandDir: dir, brand: 'acme', planFile: 'week-09.json', postId: 'w01-d1', now }), null, 'no plan file, nothing to do');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('approving a poster through the server after its time moves it an hour from the approval', async () => {
  const root = mkdtempSync(join(tmpdir(), 'same-day-http-'));
  const brandsRoot = join(root, 'brands');
  const dir = join(brandsRoot, 'bb-acme');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'brand.json'), JSON.stringify({ name: 'Acme', website: 'https://acme.example' }));
  writeFileSync(join(dir, 'week-01.json'), JSON.stringify({ brand: 'bb-acme', posts: [{ id: 'w01-d1', date: '2026-12-28T10:00:00+05:30', headline: 'H' }] }));
  new ProductBrands(brandsRoot).claim('bb-acme', 'brandbasket', () => false);
  const picture = join(root, 'p.jpg');
  writeFileSync(picture, 'a picture');
  const version = new ReviewStore(dir, 'bb-acme').addVersion({ postId: 'w01-d1', planFile: 'week-01.json', network: 'instagram', width: 1024, height: 1024, headline: 'H', caption: 'c', ctaUrl: 'https://acme.example', factIds: [], evidence: [], imagePath: picture, validation: { accepted: true, readings: 2, defects: [], reportFile: 'r.json' }, attempts: 1, costUsd: 0 });
  const secret = 'brandbasket-secret-0123456789abcdef';
  const server = createReviewServer({ brandsRoot, secret: 'staff-secret-0123456789', jobsRoot: join(root, 'jobs'), products: [{ id: 'brandbasket', secret }], ledgerFile: join(root, 'none.jsonl'), now: () => at('2026-12-28T11:12:00') });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/review/posts/${encodeURIComponent(version.versionId)}/approve`;
    const answer = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'X-Brand': 'bb-acme', 'X-Actor': 'brandbasket:user-1', 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(answer.status, 200, await answer.clone().text());
    assert.equal(JSON.parse(readFileSync(join(dir, 'week-01.json'), 'utf8')).posts[0].date, '2026-12-28T12:12:00+05:30');
  } finally {
    await new Promise((done) => server.close(done));
    rmSync(root, { recursive: true, force: true });
  }
});
