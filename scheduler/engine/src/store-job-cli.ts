/**
 * Runs one store job: reads the online store, makes the posts and puts them in the customer's review list. Started by the job runner.
 *   node src/store-job-cli.ts --site <store> --brand <brand> --networks instagram,facebook [--days 8] [--weekdays mon,thu] [--start YYYY-MM-DD] [--time HH:MM]
 * Nothing is paid for and no AI is called. The brands folder is BRANDS_ROOT (brands by default). An error is printed as "CODE: message" on stderr.
 */
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { captureSettled } from './chrome-render.ts';
import { pngToJpeg } from './png-to-jpeg.ts';
import { liveDeps } from './store-batch.ts';
import { runStoreJob, type StoreJobDeps } from './store-job.ts';
import { StoreError } from './store-products.ts';
import { parseWeekdays } from './cadence.ts';

const { values } = parseArgs({ options: { site: { type: 'string' }, brand: { type: 'string' }, networks: { type: 'string', default: '' }, days: { type: 'string' }, weekdays: { type: 'string' }, start: { type: 'string' }, time: { type: 'string' } } });

const live = liveDeps();
const deps: StoreJobDeps = {
  get: live.get,
  bytes: live.bytes,
  capture: captureSettled,
  // Chrome makes the JPEG too, so a server needs nothing besides the Chrome it already has.
  toJpeg: (png, jpg) => pngToJpeg(png, jpg),
};

try {
  if (!values.site || !values.brand) throw new StoreError('--site and --brand are required');
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(values.brand)) throw new StoreError('the brand name is not valid');
  const brandsRoot = resolve(process.env['BRANDS_ROOT'] ?? 'brands');
  const made = await runStoreJob(
    {
      brandDir: join(brandsRoot, values.brand),
      brand: values.brand,
      site: values.site,
      networks: values.networks.split(',').filter(Boolean),
      ...(values.days ? { count: Number(values.days) } : {}),
      ...(values.weekdays ? { weekdays: parseWeekdays(values.weekdays.split(',')) } : {}),
      ...(values.start ? { startDate: values.start } : {}),
      ...(values.time ? { time: values.time } : {}),
      log: (line) => console.log(line),
    },
    deps,
  );
  console.log(`done: ${made.posts} posts in ${made.planFile}`);
} catch (error) {
  if (error instanceof StoreError) console.error(`STORE_UNREADABLE: ${error.message}`);
  else console.error(`STORE_FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
