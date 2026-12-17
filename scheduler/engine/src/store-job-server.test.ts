import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createReviewServer } from './review-server.ts';
import { ProductBrands } from './product-brands.ts';
import { ReviewStore } from './review-store.ts';

const PRODUCT = 'brandbasket-secret-0123456789';

async function start() {
  const root = mkdtempSync(join(tmpdir(), 'store-job-server-'));
  const brandsRoot = join(root, 'brands');
  const dir = join(brandsRoot, 'bb-shop');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'brand.json'), JSON.stringify({ name: 'Shop', website: 'https://shop.example' }));
  writeFileSync(join(dir, 'week-01.json'), JSON.stringify({ brand: 'bb-shop', timezone: '+05:30', renderMode: 'ai_v1', posts: [{ id: 'store-01-1', date: '2099-11-10T10:00:00+05:30', painPoint: 'p', mode: 'template', headline: 'Coffee', subline: '₹500', caption: 'Coffee.', hashtags: [], variants: { instagram: { caption: 'Coffee.', hashtags: [] } } }] }));
  new ProductBrands(brandsRoot).claim('bb-shop', 'brandbasket', () => false);
  const picture = join(root, 'p.jpg');
  writeFileSync(picture, 'jpeg');
  const version = new ReviewStore(dir, 'bb-shop').addVersion({ postId: 'store-01-1', planFile: 'week-01.json', network: 'instagram', width: 1080, height: 1080, headline: 'Coffee', caption: 'Coffee.', ctaUrl: 'https://shop.example/p', factIds: [], evidence: [], imagePath: picture, validation: { accepted: true, readings: 0, defects: [], reportFile: 'store-job' }, attempts: 1, costUsd: 0, createdBy: 'store' });
  const server = createReviewServer({ brandsRoot, secret: 'staff-secret-0123456789', jobsRoot: join(root, 'jobs'), products: [{ id: 'brandbasket', secret: PRODUCT }] });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, body?: unknown): Promise<Response> => fetch(`${base}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${PRODUCT}`, 'X-Brand': 'bb-shop', 'X-Actor': 'brandbasket:user-1', 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { call, version, done: async () => { await new Promise((resolve) => server.close(resolve)); rmSync(root, { recursive: true, force: true }); } };
}

test('a customer\'s store link starts a store job, and asking again while it runs is the same job', async () => {
  const s = await start();
  try {
    const body = { kind: 'store', brand: 'bb-shop', site: 'shop.example', networks: ['instagram'], days: 6 };
    const first = await s.call('/review/jobs', body);
    assert.equal(first.status, 202);
    const { job } = (await first.json()) as { job: { kind: string; site: string; days: number; networks: string[] } };
    assert.deepEqual([job.kind, job.days, job.networks], ['store', 6, ['instagram']]);
    assert.match(job.site, /shop\.example/);
    const again = await s.call('/review/jobs', body);
    assert.equal(again.status, 200);
    assert.equal(((await again.json()) as { created: boolean }).created, false);
    assert.equal((await s.call('/review/jobs', { ...body, networks: ['myspace'] })).status, 400);
  } finally {
    await s.done();
  }
});

test('a store post is never offered a new AI picture, and asking for one is refused', async () => {
  const s = await start();
  try {
    const list = (await (await s.call('/review/posts?status=all')).json()) as { posts: Array<{ versionId: string; canRedraw: boolean }> };
    assert.equal(list.posts[0]!.canRedraw, false);
    const refused = await s.call(`/review/posts/${s.version.versionId}/redraw`, {});
    assert.equal(refused.status, 409);
    assert.match(((await refused.json()) as { error: string }).error, /store/i);
    // Nor can another channel or a new topic be written for a batch of store posts: both would need the AI.
    assert.equal((await s.call('/review/copy/bb-shop/week-01.json/networks', { network: 'facebook' })).status >= 400, true);
  } finally {
    await s.done();
  }
});
