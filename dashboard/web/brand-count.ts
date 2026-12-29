/** How the number of brands a customer may have is offered and said on the Clients page. */
import type { BrandsStatus } from '../shared/status.ts';

type Limits = Pick<BrandsStatus, 'ceiling' | 'unlimited'>;

/** Every number up to ten, then round ones: a list of a hundred numbers is no help. */
const STEPS: readonly number[] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 15, 20, 25, 30, 40, 50, 75, 100];

/** The numbers to choose from, up to the ceiling, with the one set now among them, and "no limit" last when the publisher knows it. */
export function brandCounts(limits: Limits, now: number): number[] {
  const numbers = new Set(STEPS.filter((n) => n <= limits.ceiling));
  if (now !== limits.unlimited) numbers.add(now);
  return [...[...numbers].sort((a, b) => a - b), ...(limits.unlimited === null ? [] : [limits.unlimited])];
}

/** "Unlimited" or the number. */
export const brandCountLabel = (value: number, limits: Limits): string => (value === limits.unlimited ? 'Unlimited' : String(value));

/** "3 brands", "1 brand" or "unlimited brands", for the line that says a change was saved. */
export const brandCountWords = (value: number, unlimited: number | null): string => (value === unlimited ? 'unlimited brands' : `${value} brand${value === 1 ? '' : 's'}`);
