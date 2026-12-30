/**
 * Finds the topics of the week for one personal brand, with one web search: `node src/person-trends-cli.ts --brand <brand>`. Started by the job runner. Nothing is written about them here.
 * The search is counted on the same spending ledger as every other call. An error is printed as "CODE: message" on stderr.
 */
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { aiConfigFromEnv } from './ai.ts';
import { budgetLimitsFromEnv, PaidLedger } from './paid-ledger.ts';
import { PersonSetupError } from './person-store.ts';
import { findTrends } from './person-trends.ts';

const { values } = parseArgs({ options: { brand: { type: 'string' } } });
try {
  if (!values.brand || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(values.brand)) throw new PersonSetupError('the brand name is not valid');
  const brandsRoot = resolve(process.env['BRANDS_ROOT'] ?? 'brands');
  const ai = aiConfigFromEnv(process.env);
  ai.ledger = new PaidLedger(resolve(process.env['PAID_LEDGER_FILE'] || join(brandsRoot, '..', 'ledger', 'paid-calls.jsonl')), budgetLimitsFromEnv(process.env), { jobId: `${values.brand}-trends-${Date.now()}`, tenantId: 'owner', brandId: values.brand });
  const found = await findTrends({ brandDir: join(brandsRoot, values.brand), ai });
  console.log(`done: ${found.ideas.length} topics`);
} catch (error) {
  console.error(`${error instanceof PersonSetupError ? 'NO_TOPICS' : 'TRENDS_FAILED'}: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
