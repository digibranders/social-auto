import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { artPrompt, checkPost, makeBatch, readBatch, renderPost, type BatchDeps } from './store-batch.ts';

/** A PNG header that says 900x900: enough for the size rule. */
const photo = Buffer.alloc(32);
photo.writeUInt32BE(0x89504e47, 0);
photo.writeUInt32BE(900, 16);
photo.writeUInt32BE(900, 20);

const feed = (price: number): string => JSON.stringify({ version: 1, currency: 'INR', products: [{ id: 'a', title: 'Filter Coffee', category: 'Coffee', description: 'Dark roast from Coorg.', url: 'https://shop.example/a', image: 'https://shop.example/a.png', variants: [{ id: 'v', name: '250 g', price, available: true }] }] });

function deps(price: number, pages: string[] = []): BatchDeps {
  return {
    get: async (url) => {
      if (url.endsWith('/products-feed.json')) return feed(price);
      throw new Error('404');
    },
    bytes: async () => ({ bytes: photo, type: 'image/png' }),
    capture: async (html, path) => {
      pages.push(html);
      await writeFile(path, 'png');
    },
  };
}

async function folder(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'store-batch-'));
}

test('a batch keeps the store price and gives each post a prompt for its artwork', async () => {
  const dir = await folder();
  try {
    const batch = await makeBatch(dir, 'https://shop.example', 3, deps(250));
    assert.equal(batch.posts.length, 1);
    assert.equal(batch.posts[0]!.price, '₹250');
    assert.match(batch.posts[0]!.prompt, /Filter Coffee/);
    assert.doesNotMatch(batch.posts[0]!.prompt, /250/);
    assert.deepEqual(await readBatch(dir), batch);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a post is held when the store price has changed', async () => {
  const dir = await folder();
  try {
    await makeBatch(dir, 'https://shop.example', 1, deps(250));
    assert.deepEqual(await checkPost(dir, '1', deps(250)), { ok: true });
    const held = await checkPost(dir, '1', deps(300));
    assert.equal(held.ok, false);
    await assert.rejects(checkPost(dir, '9', deps(250)), /no such post/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the prompt names the product and forbids words and prices in the artwork', () => {
  const text = artPrompt({ title: 'Plum Cake', category: 'Bakery', description: 'Rich and moist.' });
  assert.match(text, /Plum Cake/);
  assert.match(text, /no text/i);
});
