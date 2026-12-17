/**
 * The review service's store addresses (staff only):
 *   GET  /review/store/:brand              the client's latest batch of product posts
 *   POST /review/store/:brand  {"site"}    make a new batch from a store link
 *   GET  /review/store/:brand/:id/image    a post's picture, drawn now
 *   POST /review/store/:brand/:id/check    read the product again: may it still be posted?
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkPost, makeBatch, readBatch, renderPost, type Batch, type BatchDeps } from './store-batch.ts';
import { StoreError } from './store-products.ts';

const BRAND = /^[a-z0-9][a-z0-9-]{0,62}$/;
const POSTS_PER_BATCH = 4;

export type StoreAnswer = { status: number; body?: unknown; picture?: Buffer };

const view = (batch: Batch): unknown => ({
  origin: batch.origin,
  madeAt: batch.madeAt,
  posts: batch.posts.map((p) => ({ id: p.id, title: p.product.title, price: p.price, caption: p.caption })),
});

export async function handleStore(root: string, method: string, parts: string[], body: () => Promise<Record<string, unknown>>, deps: BatchDeps): Promise<StoreAnswer> {
  const [brand = '', id, verb] = parts;
  const notFound = { status: 404, body: { error: 'Not found' } };
  if (!BRAND.test(brand)) return notFound;
  const dir = join(root, brand);
  try {
    if (parts.length === 1 && method === 'GET') {
      const batch = await readBatch(dir);
      return { status: 200, body: { batch: batch ? view(batch) : null } };
    }
    if (parts.length === 1 && method === 'POST') {
      const site = (await body())['site'];
      if (typeof site !== 'string' || !site.trim() || site.length > 200) return { status: 422, body: { error: 'Enter the store link.' } };
      return { status: 200, body: { batch: view(await makeBatch(dir, site.trim(), POSTS_PER_BATCH, deps)) } };
    }
    if (parts.length === 3 && verb === 'image' && method === 'GET') return { status: 200, picture: await readFile(await renderPost(dir, id as string, deps)) };
    if (parts.length === 3 && verb === 'check' && method === 'POST') return { status: 200, body: await checkPost(dir, id as string, deps) };
    return notFound;
  } catch (error) {
    if (error instanceof StoreError) return { status: 422, body: { error: error.message } };
    throw error;
  }
}
