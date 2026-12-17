/**
 * The job that turns a customer's online store into posts waiting for her approval: the store is read, the products that may be advertised are picked, each gets a
 * finished picture drawn from the store's own photo (no AI, nothing paid), and the posts go into the same plan file, topic list and review queue that a website's posts use.
 * Every step that can fail (reading, downloading, drawing) runs before anything is written, so a failed job leaves nothing half made.
 */
import { existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseWeekdays, type Weekday } from './cadence.ts';
import { CopyStage } from './copy-stage.ts';
import { parseWeekPlan, type PlannedPost } from './content.ts';
import { registerManualRelease } from './manual-release.ts';
import { composeVariant, isNetwork, type Network, type PostVariant } from './networks.ts';
import { scheduleDates } from './planner.ts';
import { caption, displayName, imageSize, largerPhoto, pickProducts, posterHtml, posterStyleFor } from './product-post.ts';
import { ReviewStore } from './review-store.ts';
import { DEFAULT_MIN_IMAGE, priceLabel, readStore, StoreError, type Get, type Product } from './store-products.ts';

export interface StoreJobDeps {
  get: Get;
  bytes: (url: string) => Promise<{ bytes: Buffer; type: string }>;
  /** Draws the poster page to a 1080 x 1080 PNG at the path. */
  capture: (html: string, pngPath: string) => Promise<unknown>;
  /** Makes the JPEG the review queue keeps from that PNG. */
  toJpeg: (pngPath: string, jpgPath: string) => Promise<void>;
}

export interface StoreJobInput {
  brandDir: string;
  brand: string;
  site: string;
  /** The channels the posts are for; at least one. */
  networks: readonly string[];
  /** YYYY-MM-DD of the first post; tomorrow (India time) when left out. */
  startDate?: string;
  /** HH:MM India time; 10:00 when left out. */
  time?: string;
  /** How many posts; 8 when left out. Fewer are made when the store has fewer products that can be advertised. */
  count?: number;
  weekdays?: readonly Weekday[];
  by?: string;
  now?: () => Date;
  log?: (line: string) => void;
}

export const DEFAULT_COUNT = 8;
export const MAX_COUNT = 12;
const UTC_OFFSET = '+05:30';
const PLAN_NUMBER = /^week-(\d{2,4})\.json$/;

const nextPlanFile = (brandDir: string): string => {
  const used = existsSync(brandDir) ? readdirSync(brandDir).flatMap((n) => { const m = PLAN_NUMBER.exec(n); return m ? [Number(m[1])] : []; }) : [];
  return `week-${String(Math.max(0, ...used) + 1).padStart(2, '0')}.json`;
};

const tomorrowIst = (now: Date): string => new Date(now.getTime() + 5.5 * 3_600_000 + 86_400_000).toISOString().slice(0, 10);

interface Made {
  product: Product;
  name: string;
  price: string;
  text: string;
  jpg: string;
}

export async function runStoreJob(input: StoreJobInput, deps: StoreJobDeps): Promise<{ planFile: string; posts: number }> {
  const log = input.log ?? (() => undefined);
  const networks = [...new Set(input.networks)].filter(isNetwork) as Network[];
  if (networks.length === 0) throw new StoreError('choose at least one channel to make the posts for');
  const wanted = Math.min(Math.max(1, Math.floor(input.count ?? DEFAULT_COUNT)), MAX_COUNT);
  const now = (input.now ?? (() => new Date()))();

  log('1/4 Reading the store…');
  const store = await readStore(input.site, { get: deps.get });
  const work = await mkdtemp(join(tmpdir(), 'store-job-'));
  try {
    log(`2/4 Making the pictures (${store.products.length} products read from ${store.origin})…`);
    const made: Made[] = [];
    // More are picked than asked for, because some photos only turn out to be too small once downloaded.
    for (const product of pickProducts(store.products, wanted * 4, { minImage: DEFAULT_MIN_IMAGE })) {
      if (made.length === wanted) break;
      const photo = await deps.bytes(largerPhoto(product.image)).catch(() => deps.bytes(product.image)).catch(() => null);
      const size = photo ? imageSize(photo.bytes) : null;
      if (!photo || !size || Math.min(size.width, size.height) < DEFAULT_MIN_IMAGE) continue;
      const png = join(work, `post-${made.length + 1}.png`);
      const jpg = join(work, `post-${made.length + 1}.jpg`);
      await deps.capture(posterHtml(product, `data:${photo.type.split(';')[0]!.trim()};base64,${photo.bytes.toString('base64')}`, posterStyleFor(made.length, size)), png);
      await deps.toJpeg(png, jpg);
      made.push({ product, name: displayName(product).name, price: priceLabel(product).text, text: caption(product), jpg });
    }
    if (made.length === 0) throw new StoreError('none of the products can be posted: each needs a price, stock and a large enough photo');

    log('3/4 Putting the posts in your review list…');
    const planFile = nextPlanFile(input.brandDir);
    const dates = scheduleDates({ startDate: input.startDate ?? tomorrowIst(now), time: input.time ?? '10:00', utcOffset: UTC_OFFSET, count: made.length, ...(input.weekdays && input.weekdays.length > 0 ? { weekdays: parseWeekdays([...input.weekdays]) } : {}) });
    const number = planFile.slice(5, -5);
    const posts: PlannedPost[] = made.map((m, i) => ({
      id: `store-${number}-${i + 1}`,
      date: dates[i] as string,
      painPoint: m.product.title,
      mode: 'template',
      headline: m.name,
      subline: m.price,
      caption: m.text,
      hashtags: [],
      variants: Object.fromEntries(networks.map((n) => [n, { caption: m.text, hashtags: [] }])) as Partial<Record<Network, PostVariant>>,
    }));
    const plan = parseWeekPlan({ brand: input.brand, timezone: UTC_OFFSET, renderMode: 'ai_v1', posts }, planFile);
    mkdirSync(input.brandDir, { recursive: true });
    const temp = join(input.brandDir, `${planFile}.${process.pid}.tmp`);
    writeFileSync(temp, `${JSON.stringify(plan, null, 2)}\n`);
    renameSync(temp, join(input.brandDir, planFile));

    // The posts are already chosen and already drawn: the topic list shows them kept and drawn, so the customer goes straight to approving the pictures.
    const by = input.by ?? 'store';
    const stage = new CopyStage(input.brandDir, input.brand);
    stage.open(planFile, posts.map((p) => ({ postId: p.id, date: p.date.slice(0, 10), headline: p.headline, caption: p.caption, captions: Object.fromEntries(networks.map((n) => [n, { text: p.caption }])) })));
    for (const p of posts) stage.decide(planFile, p.id, 'kept', by);
    stage.markPostsDrawn(planFile, posts.map((p) => p.id));

    const review = new ReviewStore(input.brandDir, input.brand);
    for (const [i, m] of made.entries()) {
      const post = posts[i] as PlannedPost;
      for (const network of networks) {
        review.addVersion({
          postId: post.id, planFile, network, width: 1080, height: 1080, headline: post.headline, caption: composeVariant(post.variants?.[network] as PostVariant),
          ctaUrl: m.product.url, factIds: [], evidence: [], imagePath: m.jpg,
          // The picture is the store's own photo and the price is the store's own, set by code: there is no AI picture to check, so none of the AI checks apply.
          validation: { accepted: true, readings: 0, defects: [], reportFile: 'store-job' }, attempts: 1, costUsd: 0, createdBy: 'store',
        });
      }
    }
    registerManualRelease({ brandDir: input.brandDir, siteBrand: input.brand, client: input.brand, site: input.site, planFile });
    log(`4/4 ${posts.length} posts are ready for your approval (${planFile})`);
    return { planFile, posts: posts.length };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
