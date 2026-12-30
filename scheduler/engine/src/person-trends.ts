/**
 * Topics people in a person's field are talking about this week, found with a web search, for the Personal brand option.
 *
 * A topic is only a prompt: it is shown to the person with a question, and nothing is written until they answer in their own words (saveView in person-store.ts). It is never a claim
 * about them and never an opinion put in their mouth. The search is told their field (role, what they want to be known for, who they reach) and nothing else: not their name, their
 * resume or their writing. An idea is kept only when its page is one the search really returned, is recent, and names nothing the person asked to avoid.
 */
import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { redact, type AiConfig } from './ai.ts';
import { instructionLike, UNTRUSTED_DATA_RULE } from './instruction-guard.ts';
import { PersonSetupError, readPerson } from './person-store.ts';
import type { PersonProfile } from './person-writer.ts';
import { costOf } from './usage.ts';

export const TRENDS_FILE = 'trends.json';
export const MAX_IDEAS = 4;
const MAX_AGE_DAYS = 30;
const DAY_MS = 86_400_000;
const REQUEST_TIMEOUT_MS = 150_000;
const MAX_SEARCHES = 3;
/** What one web search costs on top of the words, and the most one whole request may cost: counted before it is sent, so it is never lower than the bill. */
const SEARCH_USD = 0.01;
const RESERVE_USD = 0.12;

export interface TrendIdea {
  id: string;
  /** A few neutral words. */
  topic: string;
  /** One question asking the person for their own experience or view. */
  question: string;
  /** The page it was found on, for the person to read, and the site's name. */
  url: string;
  site: string;
}
export interface TrendFile { version: 1; at: string; ideas: TrendIdea[] }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const list = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter(isObject) : []);

export function readTrends(brandDir: string): TrendFile | null {
  try {
    const raw = JSON.parse(readFileSync(join(brandDir, TRENDS_FILE), 'utf8')) as TrendFile;
    return raw.version === 1 && typeof raw.at === 'string' && Array.isArray(raw.ideas) ? raw : null;
  } catch {
    return null;
  }
}

/** A secure public page without its tracking, so the same page is recognised however it was linked; null for anything else. */
function pageOf(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > 600) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '' || !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]+$/i.test(url.hostname)) return null;
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) if (/^utm_/i.test(key)) url.searchParams.delete(key);
    return url;
  } catch {
    return null;
  }
}

/** The ideas of an answer that may be shown: each from a page the search returned, recent, short and plain. */
export function trendIdeasOf(answer: unknown, profile: Pick<PersonProfile, 'avoid'>, now: Date): TrendIdea[] {
  const output = list(isObject(answer) ? answer['output'] : undefined);
  const found = new Set<string>();
  for (const item of output) {
    const action = item['type'] === 'web_search_call' && isObject(item['action']) ? item['action'] : null;
    if (action === null) continue;
    for (const page of [action['url'], ...list(action['sources']).map((s) => s['url'])]) {
      const url = pageOf(page);
      if (url !== null) found.add(url.href);
    }
  }
  const text = output.filter((o) => o['type'] === 'message').flatMap((o) => list(o['content'])).map((c) => (typeof c['text'] === 'string' ? c['text'] : '')).join('');
  let ideas: Record<string, unknown>[] = [];
  try {
    const parsed: unknown = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
    ideas = list(isObject(parsed) ? parsed['ideas'] : undefined);
  } catch {
    return [];
  }
  const kept: TrendIdea[] = [];
  for (const idea of ideas) {
    const topic = typeof idea['topic'] === 'string' ? idea['topic'].replace(/\s+/g, ' ').trim() : '';
    const question = typeof idea['question'] === 'string' ? idea['question'].replace(/\s+/g, ' ').trim() : '';
    const url = pageOf(idea['sourceUrl']);
    const age = typeof idea['publishedAt'] === 'string' ? (now.getTime() - Date.parse(idea['publishedAt'])) / DAY_MS : Number.NaN;
    if (url === null || !found.has(url.href) || kept.some((k) => k.url === url.href || k.topic.toLowerCase() === topic.toLowerCase())) continue;
    if (!(age >= -1 && age <= MAX_AGE_DAYS)) continue;
    // A figure would read as a claim, and the topic is printed on the page and given to the writer, so it is only ever plain words.
    if (topic.length < 4 || topic.length > 70 || !/^[\p{L}][\p{L}\s,'’&/-]*$/u.test(topic)) continue;
    if (question.length < 12 || question.length > 160 || !question.endsWith('?') || /https?:|www\./i.test(question)) continue;
    if (instructionLike(topic) || instructionLike(question)) continue;
    const words = `${topic} ${question}`.toLowerCase();
    if (profile.avoid.some((a) => a.trim() !== '' && words.includes(a.trim().toLowerCase()))) continue;
    kept.push({ id: `t-${createHash('sha256').update(`${topic.toLowerCase()}|${url.href}`).digest('hex').slice(0, 10)}`, topic, question, url: url.href, site: url.hostname.replace(/^www\./, '') });
    if (kept.length === MAX_IDEAS) break;
  }
  return kept;
}

function trendPrompt(profile: PersonProfile, now: Date): { instructions: string; input: string } {
  return {
    instructions: `You find topics that people in a field are discussing now, so that someone who works in it can share their own view. You search the web for the field, never for a person or an employer. You never write the view yourself.\n\n${UNTRUSTED_DATA_RULE}`,
    input: `Today is ${now.toISOString().slice(0, 10)}. Search the web for what people in this field are discussing in the last 14 days:
${JSON.stringify({ role: profile.role, knownFor: profile.knownFor, audience: profile.audience }, null, 2)}

Choose 6 different topics someone in this role could speak about from their own daily work. Leave out politics, religion, tragedies, court cases, gossip, a single company's product launch and anything about a named person.${profile.avoid.length > 0 ? ` Never choose anything about: ${profile.avoid.join('; ')}.` : ''}

Return JSON only: {"ideas":[{"topic":"...","question":"...","sourceUrl":"...","publishedAt":"YYYY-MM-DD"}]}
- topic: 2 to 7 plain, neutral words, with no figures;
- question: one short, simple question asking the reader what they do or have seen themselves, at most 20 words;
- sourceUrl: the exact address of the page you found it on, a different page for each topic;
- publishedAt: the day that page was published.`,
  };
}

export interface FindTrendsInput { brandDir: string; ai: AiConfig; now?: () => Date; fetchFn?: typeof fetch }

/** Searches once and keeps what it found. When the search fails or finds nothing, the ideas already there stay. */
export async function findTrends(input: FindTrendsInput): Promise<TrendFile> {
  const record = readPerson(input.brandDir);
  if (record === null) throw new PersonSetupError('there is no personal brand set up here');
  const { ai } = input;
  if (!ai.openaiKey) throw new Error('searching the web needs OpenAI, which is not configured');
  const now = (input.now ?? (() => new Date()))();
  const { instructions, input: question } = trendPrompt(record.profile, now);
  const body = JSON.stringify({ model: ai.textModel, instructions, input: question, tools: [{ type: 'web_search' }], tool_choice: 'required', max_tool_calls: MAX_SEARCHES, max_output_tokens: 6_000, include: ['web_search_call.action.sources'], store: false });
  const callId = ai.ledger?.reserve({ operation: 'text', model: ai.textModel, requestKey: body, maxCostUsd: RESERVE_USD });
  if (callId) ai.ledger?.markInFlight(callId);
  let response: Response;
  let text: string;
  try {
    response = await (input.fetchFn ?? fetch)(`${ai.openaiBase}/responses`, { method: 'POST', headers: { Authorization: `Bearer ${ai.openaiKey}`, 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    text = await response.text();
  } catch (error) {
    // Sent, but no answer was read: it may have been paid for, so it keeps its reservation.
    if (callId) ai.ledger?.markUnknown(callId, error instanceof Error ? error.message : String(error));
    throw error;
  }
  if (!response.ok) {
    if (callId) ai.ledger?.fail(callId, `status ${response.status}`);
    throw new Error(`the web search returned ${response.status}: ${redact(text).slice(0, 300)}`);
  }
  const answer: unknown = JSON.parse(text);
  const usage = isObject(answer) && isObject(answer['usage']) ? answer['usage'] : {};
  const inputTokens = Number(usage['input_tokens'] ?? 0);
  const outputTokens = Number(usage['output_tokens'] ?? 0);
  const words = costOf({ kind: 'text', model: ai.textModel, inputTokens, outputTokens });
  const searches = list(isObject(answer) ? answer['output'] : undefined).filter((o) => o['type'] === 'web_search_call').length;
  if (callId) ai.ledger?.complete(callId, { actualCostUsd: words === null ? null : words + searches * SEARCH_USD, inputTokens, outputTokens });
  ai.usage.add({ kind: 'text', model: ai.textModel, inputTokens, outputTokens });
  const ideas = trendIdeasOf(answer, record.profile, now);
  if (ideas.length === 0) throw new PersonSetupError('no topics were found this time: try again later');
  const file: TrendFile = { version: 1, at: now.toISOString(), ideas };
  const path = join(input.brandDir, TRENDS_FILE);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
  return file;
}

