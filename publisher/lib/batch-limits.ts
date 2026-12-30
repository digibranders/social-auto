/** How many batches one customer may start, so a product cannot spend without limit: whatever starts one (a website, a store, a person's story or their view on a topic) counts the same. */
import { apiError } from './api-error.js';
import type { JobView } from './engine-client.js';
import { productLimitsOff } from './limits-switch.js';

export const MAX_JOBS_PER_DAY = 3;
export const MAX_JOBS_PER_MONTH = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The refusal of one batch too many, or null when another may start. A job still waiting or running is only shown again, so it is never refused here. */
export function batchLimitReached(jobs: readonly JobView[]): Response | null {
  const runs = jobs.filter((j) => j.kind === 'write');
  if (runs.some((j) => j.state === 'queued' || j.state === 'running') || productLimitsOff()) return null;
  const since = (ms: number): number => runs.filter((j) => Date.now() - Date.parse(j.createdAt) < ms).length;
  if (since(DAY_MS) >= MAX_JOBS_PER_DAY) return apiError(429, 'JOB_LIMIT_REACHED', `a customer can start ${MAX_JOBS_PER_DAY} batches a day; try again tomorrow`);
  if (since(30 * DAY_MS) >= MAX_JOBS_PER_MONTH) return apiError(429, 'JOB_LIMIT_REACHED', `a customer can start ${MAX_JOBS_PER_MONTH} batches a month; try again later`);
  return null;
}
