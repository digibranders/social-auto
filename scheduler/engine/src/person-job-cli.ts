/**
 * Runs one personal-brand job: writes first-person LinkedIn posts from the person's saved setup and puts them in their review list. Started by the job runner.
 *   node src/person-job-cli.ts --brand <brand> [--count 3] [--start YYYY-MM-DD] [--time HH:MM] [--idea t-0123456789]
 * Text only; no picture is drawn and nothing is approved. The brands folder is BRANDS_ROOT (brands by default). An error is printed as "CODE: message" on stderr.
 */
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { aiConfigFromEnv } from './ai.ts';
import { PersonSetupError } from './person-store.ts';
import { runPersonJob } from './person-job.ts';

const { values } = parseArgs({ options: { brand: { type: 'string' }, count: { type: 'string' }, start: { type: 'string' }, time: { type: 'string' }, idea: { type: 'string' } } });
try {
  if (!values.brand || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(values.brand)) throw new PersonSetupError('the brand name is not valid');
  const brandsRoot = resolve(process.env['BRANDS_ROOT'] ?? 'brands');
  const made = await runPersonJob({
    brandDir: join(brandsRoot, values.brand),
    brand: values.brand,
    ai: aiConfigFromEnv(process.env),
    ...(values.count ? { count: Number(values.count) } : {}),
    ...(values.start ? { startDate: values.start } : {}),
    ...(values.time ? { time: values.time } : {}),
    ...(values.idea ? { ideaId: values.idea } : {}),
    log: (line) => console.log(line),
  });
  console.log(`done: ${made.posts} posts in ${made.planFile}`);
} catch (error) {
  console.error(`${error instanceof PersonSetupError ? 'PERSON_SETUP' : 'PERSON_FAILED'}: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
