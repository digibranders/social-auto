import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createReviewServer } from './review-server.ts';
import type { BatchDeps } from './store-batch.ts';

const photo = Buffer.alloc(32);
photo.writeUInt32BE(0x89504e47, 0);
photo.writeUInt32BE(900, 16);
photo.writeUInt32BE(900, 20);
let price = 250;
const storeDeps: BatchDeps = {
  get: async (url) => {
    if (!url.endsWith('/products-feed.json')) throw new Error('404');
    return JSON.stringify({ version: 1, currency: 'INR', products: [{ id: 'a', title: 'Filter Coffee', category: 'Coffee', url: 'https://shop.example/a', image: 'https://shop.example/a.png', variants: [{ id: 'v', name: '250 g', price, available: true }] }] });
  },
  bytes: async () => ({ bytes: photo, type: 'image/png' }),
  capture: async (_html, path) => writeFile(path, 'picture'),
};

test('the dashboard makes posts from a store link, sees their pictures and checks them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'store-server-'));
  const server = createReviewServer({ brandsRoot: root, secret: 'staff-secret-staff-secret', storeDeps });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/review/store`;
  const headers = { Authorization: 'Bearer staff-secret-staff-secret' };
  try {
    assert.equal((await fetch(`${base}/coffee`)).status, 401);
    assert.deepEqual(await (await fetch(`${base}/coffee`, { headers })).json(), { batch: null });

    const made = await fetch(`${base}/coffee`, { method: 'POST', headers, body: JSON.stringify({ site: 'https://shop.example' }) });
    assert.equal(made.status, 200);
    const { batch } = (await made.json()) as { batch: { posts: Array<{ id: string; price: string }> } };
    assert.deepEqual(batch.posts.map((p) => [p.id, p.price]), [['1', '₹250']]);

    const picture = await fetch(`${base}/coffee/1/image`, { headers });
    assert.equal(picture.headers.get('content-type'), 'image/png');
    assert.equal(await picture.text(), 'picture');

    assert.deepEqual(await (await fetch(`${base}/coffee/1/check`, { method: 'POST', headers })).json(), { ok: true });
    price = 300;
    assert.equal(((await (await fetch(`${base}/coffee/1/check`, { method: 'POST', headers })).json()) as { ok: boolean }).ok, false);

    const unknown = await fetch(`${base}/coffee/7/image`, { headers });
    assert.equal(unknown.status, 422);
    assert.equal((await fetch(`${base}/..%2Fx`, { headers })).status, 404);
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});
