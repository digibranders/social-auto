/**
 * Product posts from a store, run by hand for testing. Nothing is published and no AI is called.
 *   node src/store-cli.ts list <site>
 *   node src/store-cli.ts make <site> --out <dir> [--count 3] [--min-image 800]
 *   node src/store-cli.ts check <dir>        (run before posting: exits 1 when a post must be held)
 * --local allows a store on this computer (127.0.0.1 or localhost), for tests.
 */
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { checkPost, liveDeps, makeBatch, readBatch, renderPost } from './store-batch.ts';
import { DEFAULT_MIN_IMAGE, eligibility, priceLabel, readStore, StoreError } from './store-products.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: 'string' }, count: { type: 'string', default: '3' }, 'min-image': { type: 'string', default: String(DEFAULT_MIN_IMAGE) }, local: { type: 'boolean', default: false } } });
const [command, target] = positionals;
const minImage = Number(values['min-image']);

const deps = liveDeps({ local: values.local, minImage });
const { get } = deps;

async function list(site: string): Promise<void> {
  const store = await readStore(site, { get });
  const left = new Map<string, number>();
  for (const product of store.products) {
    const reason = eligibility(product, { minImage });
    if (reason) left.set(reason, (left.get(reason) ?? 0) + 1);
  }
  const usable = store.products.filter((p) => eligibility(p, { minImage }) === null);
  console.log(`${store.origin}: read by ${store.source}, ${store.products.length} products, ${usable.length} can be posted`);
  console.log(`left out: ${[...left].map(([reason, n]) => `${n} ${reason}`).join(', ') || 'none'}`);
  for (const p of usable.slice(0, 8)) console.log(`  ${priceLabel(p).text.padEnd(14)} ${p.title}`);
}

async function make(site: string, out: string): Promise<void> {
  const batch = await makeBatch(out, site, Number(values.count), deps);
  for (const post of batch.posts) {
    await renderPost(out, post.id, deps);
    console.log(`made post-${post.id}.png: ${post.product.title} · ${post.price}`);
  }
  console.log(`${batch.posts.length} posts saved in ${out} (read by ${batch.source})`);
}

async function check(dir: string): Promise<void> {
  const batch = await readBatch(dir);
  if (!batch) throw new StoreError(`no posts were made in ${dir}`);
  for (const post of batch.posts) {
    const result = await checkPost(dir, post.id, { get });
    console.log(result.ok ? `OK    post-${post.id}.png ${post.product.title} ${post.price}` : `HOLD  post-${post.id}.png ${post.product.title}: ${result.reason}`);
    if (!result.ok) process.exitCode = 1;
  }
}

try {
  if (command === 'list' && target) await list(target);
  else if (command === 'make' && target && values.out) await make(target, resolve(values.out));
  else if (command === 'check' && target) await check(target);
  else {
    console.error('usage: store-cli.ts list <site> | make <site> --out <dir> | check <dir>');
    process.exitCode = 2;
  }
} catch (error) {
  if (!(error instanceof StoreError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
