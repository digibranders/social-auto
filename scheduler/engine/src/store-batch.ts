/**
 * A batch of product posts made from a store, kept in one folder per client: batch.json, the product photos, and the finished pictures. The photo and the price
 * are the store's own and are never drawn; no AI is used. Each post also carries a prompt for a backdrop, for a later optional AI step.
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { captureSettled } from './chrome-render.ts';
import { caption, imageSize, largerPhoto, pickProducts, posterHtml, posterStyleFor } from './product-post.ts';
import { safeFetchBytes, type SafeFetchOptions } from './safe-fetch.ts';
import { checkProduct, DEFAULT_MIN_IMAGE, priceLabel, readProduct, readStore, StoreError, type Get, type Product, type Source } from './store-products.ts';

export interface BatchPost {
  id: string;
  price: string;
  caption: string;
  prompt: string;
  /** File name of the product photo in the folder, and its type. */
  photo: string;
  photoType: string;
  product: Product;
}

export interface Batch {
  origin: string;
  source: Source;
  madeAt: string;
  posts: BatchPost[];
}

export interface BatchDeps {
  get: Get;
  bytes: (url: string) => Promise<{ bytes: Buffer; type: string }>;
  capture: (html: string, pngPath: string) => Promise<unknown>;
  minImage?: number;
}

const POST_ID = /^[1-9][0-9]?$/;

/** The real fetching and drawing. `local` lets a store on this computer through, for tests; every other address must be public. */
export function liveDeps(options: { local?: boolean; minImage?: number } = {}): BatchDeps {
  const fetchOptions = (url: string): SafeFetchOptions =>
    options.local && ['127.0.0.1', 'localhost'].includes(new URL(url).hostname) ? { fetchFn: fetch, resolve: async () => ['93.184.216.34'] } : {};
  const bytes: BatchDeps['bytes'] = (url) => safeFetchBytes(url, { ...fetchOptions(url), maxBytes: 15_000_000, accept: '*/*' });
  return { bytes, get: async (url) => (await bytes(url)).bytes.toString('utf8'), capture: captureSettled, ...(options.minImage === undefined ? {} : { minImage: options.minImage }) };
}

export function artPrompt(product: Pick<Product, 'title' | 'category' | 'description'>): string {
  return [
    `Backdrop artwork for a square social post about "${product.title}"${product.category ? ` (${product.category})` : ''}.`,
    product.description ? `What the store says about it: ${product.description.slice(0, 240)}` : '',
    'Show a setting and colours that suit it. Keep the middle calm, because the real product photo is placed there.',
    'No text, no numbers, no prices, no logos, and do not draw the product itself.',
  ].filter(Boolean).join('\n');
}

export async function makeBatch(dir: string, site: string, count: number, deps: BatchDeps): Promise<Batch> {
  const store = await readStore(site, { get: deps.get });
  const minImage = deps.minImage ?? DEFAULT_MIN_IMAGE;
  await mkdir(dir, { recursive: true });
  // Pictures of an earlier batch belong to other products.
  await Promise.all(Array.from({ length: 99 }, (_, i) => i + 1).map((n) => rm(join(dir, `post-${n}.png`), { force: true })));
  const posts: BatchPost[] = [];
  // More than asked for are picked, because some photos only turn out to be too small once downloaded.
  for (const product of pickProducts(store.products, count * 4, { minImage })) {
    if (posts.length === count) break;
    const photo = await deps.bytes(largerPhoto(product.image)).catch(() => deps.bytes(product.image).catch(() => null));
    const size = photo ? imageSize(photo.bytes) : null;
    if (!photo || !size || Math.min(size.width, size.height) < minImage) continue;
    const id = String(posts.length + 1);
    const post: BatchPost = { id, price: priceLabel(product).text, caption: caption(product), prompt: artPrompt(product), photo: `photo-${id}`, photoType: photo.type.split(';')[0]!.trim(), product };
    await writeFile(join(dir, post.photo), photo.bytes);
    posts.push(post);
  }
  if (!posts.length) throw new StoreError('none of the products can be posted: each needs a price, stock and a large enough photo');
  const batch: Batch = { origin: store.origin, source: store.source, madeAt: new Date().toISOString(), posts };
  await writeFile(join(dir, 'batch.json'), JSON.stringify(batch, null, 2));
  return batch;
}

export async function readBatch(dir: string): Promise<Batch | null> {
  try {
    return JSON.parse(await readFile(join(dir, 'batch.json'), 'utf8')) as Batch;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function postOf(dir: string, id: string): Promise<{ batch: Batch; post: BatchPost }> {
  const batch = await readBatch(dir);
  const post = POST_ID.test(id) ? batch?.posts.find((p) => p.id === id) : undefined;
  if (!batch || !post) throw new StoreError('no such post');
  return { batch, post };
}

const dataUrl = (bytes: Buffer, type: string): string => `data:${type};base64,${bytes.toString('base64')}`;

/** Draws the finished picture of a post (the product photo and price over its artwork) and answers its path. */
export async function renderPost(dir: string, id: string, deps: Pick<BatchDeps, 'capture'>): Promise<string> {
  const { post } = await postOf(dir, id);
  const file = join(dir, `post-${id}.png`);
  const bytes = await readFile(join(dir, post.photo));
  await deps.capture(posterHtml(post.product, dataUrl(bytes, post.photoType), posterStyleFor(Number(id) - 1, imageSize(bytes))), file);
  return file;
}

/** Reads the product again: a post is held when it can no longer be posted as it was made. */
export async function checkPost(dir: string, id: string, deps: Pick<BatchDeps, 'get'>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { batch, post } = await postOf(dir, id);
  return checkProduct(post.product, () => readProduct(post.product, batch.source, batch.origin, deps.get));
}
