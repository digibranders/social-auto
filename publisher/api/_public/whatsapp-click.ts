/**
 * GET /api/click?c=<code>: the public address behind a template's website button that counts clicks. It records the click and sends the
 * person on to the address the business saved. Nothing in the request but the code is read, so it can lead nowhere else. Link previews,
 * crawlers and HEAD are sent on without being counted. Neither the code nor the caller's address is logged.
 */
import { describeError } from '../../lib/http.js';
import { followClick } from '../../lib/whatsapp-click-store.js';
import { CLICK_CODE, EXAMPLE_CODE } from '../../lib/whatsapp-clicks.js';

const WINDOW_MS = 60_000;
/** Generous: many phones of one mobile network share an address. */
const CALLS_PER_ADDRESS = 300;
const WRONG_CODES_PER_ADDRESS = 30;
const MAX_TRACKED = 10_000;
/** In memory: the publisher is one process. A restart only forgets the last minute. */
const calls = new Map<string, number[]>();
const wrong = new Map<string, number[]>();

export function resetClickLimits(): void {
  calls.clear();
  wrong.clear();
}

const recent = (map: Map<string, number[]>, key: string, now: number): number[] => (map.get(key) ?? []).filter((t) => now - t < WINDOW_MS);

function note(map: Map<string, number[]>, key: string, now: number): void {
  if (map.size >= MAX_TRACKED && !map.has(key)) map.clear();
  map.set(key, [...recent(map, key, now), now]);
}

/** Programs that open a link without a person: previews (WhatsApp, Meta, chat apps), search engines and scripts. */
const NOT_A_PERSON = /^whatsapp\/|facebookexternalhit|facebot|meta-external|(?<!cu)bot\b|(?<!cu)bot\/|crawl|spider|slurp|preview|scanner|monitor|curl\/|wget\/|python|headless|go-http|okhttp|java\//i;

function isPerson(request: Request): boolean {
  const agent = request.headers.get('user-agent')?.trim() ?? '';
  const prefetch = /prefetch|preview|prerender/i.test(`${request.headers.get('sec-purpose') ?? ''} ${request.headers.get('purpose') ?? ''}`);
  return request.method === 'GET' && agent !== '' && !NOT_A_PERSON.test(agent) && !prefetch;
}

const HEADERS = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' };
const page = (status: number, words: string): Response => new Response(words, { status, headers: { ...HEADERS, 'content-type': 'text/plain; charset=utf-8' } });

async function answer(request: Request): Promise<Response> {
  const now = Date.now();
  // Set by nginx; the publisher itself listens on this machine only.
  const address = request.headers.get('x-real-ip') ?? 'direct';
  if (recent(wrong, address, now).length >= WRONG_CODES_PER_ADDRESS || recent(calls, address, now).length >= CALLS_PER_ADDRESS) return page(429, 'Too many requests. Please try again in a minute.');
  note(calls, address, now);
  const code = new URL(request.url).searchParams.get('c') ?? '';
  if (code === EXAMPLE_CODE) return page(200, 'This is a sample link.');
  try {
    const target = CLICK_CODE.test(code) ? await followClick(code, isPerson(request), now) : null;
    if (target === null) {
      note(wrong, address, now);
      return page(404, 'This link does not work.');
    }
    return new Response(null, { status: 302, headers: { ...HEADERS, location: target } });
  } catch (error) {
    console.error(`whatsapp: a tracked link could not be opened: ${describeError(error)}`);
    return page(503, 'This link cannot be opened right now. Please try again.');
  }
}

export const GET = answer;
export const HEAD = answer;
