import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseWeekPlan } from './content.ts';
import { CopyStage } from './copy-stage.ts';
import { ReviewStore } from './review-store.ts';
import { autoApprove } from './campaign-runner.ts';
import { runStoreJob, type StoreJobDeps } from './store-job.ts';

const png = Buffer.alloc(32);
png.writeUInt32BE(0x89504e47, 0);
png.writeUInt32BE(900, 16);
png.writeUInt32BE(900, 20);

const product = (n: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: `p${n}`, title: `Coffee ${n}`, category: `Cat ${n}`, description: `Roasted fresh ${n}. Second sentence.`, url: `https://shop.example/p${n}`, image: `https://shop.example/p${n}.png`,
  variants: [{ id: 'v', name: '250g', price: 50000 + n * 1000, available: true }], ...extra,
});

function deps(products: Array<Record<string, unknown>>): StoreJobDeps {
  return {
    get: async (url) => {
      if (url.endsWith('/products-feed.json')) return JSON.stringify({ version: 1, currency: 'INR', products });
      throw new Error('404');
    },
    bytes: async () => ({ bytes: png, type: 'image/png' }),
    capture: async (_html, path) => writeFile(path, `png ${Math.random()}`),
    toJpeg: async (from, to) => copyFile(from, to),
  };
}

async function brandFolder(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'store-job-'));
}

test('a store link becomes posts waiting for approval: a plan, kept and drawn topics, one pending picture per network, and a release record', async () => {
  const dir = await brandFolder();
  const lines: string[] = [];
  try {
    const made = await runStoreJob({ brandDir: dir, brand: 'acme', site: 'https://shop.example', networks: ['instagram', 'facebook'], startDate: '2099-01-05', count: 3, weekdays: ['mon', 'wed', 'fri'], log: (l) => lines.push(l) }, deps([product(1), product(2, { category: 'Cat 2' }), product(3, { category: 'Cat 3' })]));
    assert.equal(made.planFile, 'week-01.json');
    assert.equal(made.posts, 3);

    const plan = parseWeekPlan(JSON.parse(readFileSync(join(dir, 'week-01.json'), 'utf8')) as unknown, 'week-01.json');
    assert.deepEqual(plan.posts.map((p) => p.date.slice(0, 10)), ['2099-01-05', '2099-01-07', '2099-01-09']);
    assert.ok(plan.posts.every((p) => p.date.endsWith('T10:00:00+05:30')));
    assert.ok(plan.posts.every((p) => p.variants?.instagram && p.variants.facebook));
    assert.match(plan.posts[0]!.variants!.instagram!.caption, /₹51,000 · https:\/\/shop\.example\/p1/);

    const items = new ReviewStore(dir, 'acme').list();
    assert.equal(items.length, 6);
    assert.ok(items.every((i) => i.status === 'pending' && i.version.createdBy === 'store' && i.version.costUsd === 0));
    assert.deepEqual([...new Set(items.map((i) => i.version.network))].sort(), ['facebook', 'instagram']);

    const batch = new CopyStage(dir, 'acme').get('week-01.json');
    assert.ok(batch.posts.every((p) => p.state === 'kept' && p.drawnAt !== undefined));

    assert.ok(existsSync(join(dir, 'campaigns', 'manual-week-01.json')));
    assert.ok(lines.some((l) => /^1\/4 /.test(l)) && lines.some((l) => /^4\/4 .*\(week-01\.json\)/.test(l)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a second run makes the next plan file and leaves the first alone', async () => {
  const dir = await brandFolder();
  try {
    const first = await runStoreJob({ brandDir: dir, brand: 'acme', site: 'https://shop.example', networks: ['instagram'], startDate: '2099-01-05', count: 1 }, deps([product(1)]));
    const second = await runStoreJob({ brandDir: dir, brand: 'acme', site: 'https://shop.example', networks: ['instagram'], startDate: '2099-02-02', count: 1 }, deps([product(2)]));
    assert.deepEqual([first.planFile, second.planFile], ['week-01.json', 'week-02.json']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a store with nothing that can be advertised is an error that says so, and writes nothing', async () => {
  const dir = await brandFolder();
  try {
    await assert.rejects(runStoreJob({ brandDir: dir, brand: 'acme', site: 'https://shop.example', networks: ['instagram'], count: 2 }, deps([product(1, { variants: [{ id: 'v', name: 'x', price: 100, available: false }] })])), /can be posted/);
    assert.equal(existsSync(join(dir, 'week-01.json')), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the system\'s automatic approval never approves a store post: it always waits for the customer', async () => {
  const dir = await brandFolder();
  try {
    await runStoreJob({ brandDir: dir, brand: 'acme', site: 'https://shop.example', networks: ['instagram'], startDate: '2099-01-05', count: 2 }, deps([product(1), product(2, { category: 'Cat 2' })]));
    const result = autoApprove(dir, 'acme', ['week-01.json'], new Date('2098-12-01T00:00:00Z'));
    assert.deepEqual(result, { approved: 0, left: 2 });
    assert.ok(new ReviewStore(dir, 'acme').list().every((i) => i.status === 'pending'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
