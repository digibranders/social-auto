/**
 * The job that turns a person's saved setup into LinkedIn posts waiting for their approval: facts are chosen (pillars in turn, confirmed lines only), posts are written in the first person,
 * and the batch goes into the same plan file and topic list a website's posts use. Nothing is drawn or approved here, and nothing is approved automatically for a person.
 */
import { existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AiConfig } from './ai.ts';
import { parseWeekdays, type Weekday } from './cadence.ts';
import { composeCaption, parseWeekPlan, type PlannedPost } from './content.ts';
import { CopyStage } from './copy-stage.ts';
import { registerManualRelease } from './manual-release.ts';
import { composeVariant, type Network, type PostVariant } from './networks.ts';
import { scheduleDates } from './planner.ts';
import { ensurePersonBrand, personFacts, readPerson, PersonSetupError, storyFacts, unwrittenStories, viewFacts, writtenSoFar, type PersonRecord, linksOf, nextLink } from './person-store.ts';
import { assignPersonFacts, PILLARS, STORY_PILLAR, VIEW_PILLAR, writePersonPosts, type PersonAssignment, type PersonPost, type Pillar } from './person-writer.ts';

export const PERSON_NETWORKS: readonly Network[] = ['linkedin'];
export const DEFAULT_PERSON_COUNT = 3;
export const MAX_PERSON_COUNT = 5;
const UTC_OFFSET = '+05:30';
const PLAN_NUMBER = /^week-(\d{2,4})\.json$/;

const nextPlanFile = (brandDir: string): string => {
  const used = existsSync(brandDir) ? readdirSync(brandDir).flatMap((n) => { const m = PLAN_NUMBER.exec(n); return m ? [Number(m[1])] : []; }) : [];
  return `week-${String(Math.max(0, ...used) + 1).padStart(2, '0')}.json`;
};
/** A person posts three times a week, on working days. */
const PERSON_DAYS: readonly Weekday[] = ['mon', 'wed', 'fri'];
/** The Monday after a day: a batch owns its weeks (the review page shows one batch a week), so the next batch never starts inside the last one's week. */
const mondayAfter = (day: string): string => {
  const at = Date.parse(`${day}T00:00:00Z`);
  const daysOn = ((8 - new Date(at).getUTCDay()) % 7) || 7;
  return new Date(at + daysOn * 86_400_000).toISOString().slice(0, 10);
};
const tomorrowIst = (now: Date): string => new Date(now.getTime() + 5.5 * 3_600_000 + 86_400_000).toISOString().slice(0, 10);

export interface PersonJobInput {
  brandDir: string;
  brand: string;
  ai: AiConfig;
  count?: number;
  startDate?: string;
  time?: string;
  weekdays?: readonly Weekday[];
  /** The topic of the week the first post is about, written from the view the person gave on it; the other posts come from their story as always. */
  ideaId?: string;
  now?: () => Date;
  log?: (line: string) => void;
  fetchFn?: typeof fetch;
}

/** The post on a topic of the week: every sentence the person wrote about it, and nothing else. */
function viewOf(record: PersonRecord, ideaId: string, used: ReadonlySet<string>): PersonAssignment {
  const topic = record.views?.find((v) => v.ideaId === ideaId)?.topic;
  const facts = viewFacts(record, ideaId).filter((f) => f.status === 'usable');
  if (topic === undefined || facts.length === 0) throw new PersonSetupError('add your view on this topic first');
  if (facts.some((f) => used.has(f.id))) throw new PersonSetupError('you already have a post on this topic');
  return { id: 'p1', pillar: VIEW_PILLAR, facts, topic };
}

export async function runPersonJob(input: PersonJobInput): Promise<{ planFile: string; posts: number; left: Array<{ id: string; reason: string }> }> {
  const log = input.log ?? (() => undefined);
  const record = readPerson(input.brandDir);
  if (record === null) throw new PersonSetupError('there is no personal brand set up here: add your details first');
  const now = (input.now ?? (() => new Date()))();
  const count = Math.min(Math.max(1, Math.floor(input.count ?? DEFAULT_PERSON_COUNT)), MAX_PERSON_COUNT);

  log('1/4 Choosing what each post is about from your own lines…');
  const facts = personFacts(record);
  const before = writtenSoFar(input.brandDir);
  const view = input.ideaId === undefined ? null : viewOf(record, input.ideaId, before.factIds);
  // What the person answered comes before anything taken from the resume alone: when there are answers, the batch is made of them.
  const told: PersonAssignment[] = unwrittenStories(input.brandDir, record).slice(0, MAX_PERSON_COUNT).map((s) => ({ id: s.factId, pillar: STORY_PILLAR, facts: [...facts.filter((f) => f.id === s.factId), ...storyFacts(record, s)], story: { line: s.line, question: s.question, answer: s.text } }));
  const spent = new Set([...before.factIds, ...(view?.facts ?? []).map((f) => f.id)]);
  const story = told.length > 0 ? told : assignPersonFacts(facts.filter((f) => f.source.heading !== 'stories'), count - (view === null ? 0 : 1), spent, before.lastPillar);
  const assignments: PersonAssignment[] = [...(view === null ? [] : [view]), ...story].map((a, i) => ({ ...a, id: `p${i + 1}` }));
  if (assignments.length === 0) throw new PersonSetupError(before.factIds.size > 0 ? 'you have posts from every line already: add more about yourself to write new ones' : 'there are no confirmed lines to write from: confirm or add some');

  log(`2/4 Writing ${assignments.length} posts in your voice…`);
  const write = (wanted: typeof assignments): ReturnType<typeof writePersonPosts> => writePersonPosts({ ai: input.ai, profile: record.profile, assignments: wanted, ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}) });
  const written = await write(assignments);
  // A line whose post does not pass the checks is replaced by the next unused lines, once, so the person still gets the number they asked for when there is enough to write from.
  if (written.left.length > 0 && told.length === 0) {
    const tried = new Set([...before.factIds, ...assignments.flatMap((a) => a.facts.map((f) => f.id))]);
    const last = story.at(-1)?.pillar;
    const spare = assignPersonFacts(facts.filter((f) => f.source.heading !== 'stories'), written.left.length, tried, PILLARS.find((p): p is Pillar => p === last) ?? before.lastPillar).map((a, i) => ({ ...a, id: `s${i + 1}` }));
    if (spare.length > 0) {
      const more = await write(spare);
      written.posts.push(...more.posts);
      written.left.push(...more.left);
    }
  }
  if (written.posts.length === 0) throw new PersonSetupError(`no post passed the checks (${written.left.map((l) => l.reason).join('; ')})`);
  for (const l of written.left) log(`    ${l.id} was left out: ${l.reason}`);

  // One of the person's own links, in turn, goes at the end of one post of the batch: the one about a project when there is one, else the last. Never under a story or a view, which it has nothing to do with.
  const link = nextLink(input.brandDir, linksOf(record.profile));
  if (link !== undefined) {
    const bearer = written.posts.find((p) => p.pillar === 'a_project') ?? written.posts.filter((p) => p.pillar !== STORY_PILLAR && p.pillar !== VIEW_PILLAR).at(-1);
    if (bearer) bearer.caption = `${bearer.caption}\n\n${link}`;
  }

  log('3/4 Putting the posts in your review list…');
  ensurePersonBrand(input.brandDir, record.profile);
  const planFile = nextPlanFile(input.brandDir);
  const number = planFile.slice(5, -5);
  // New posts start the week after the ones already planned.
  const tomorrow = tomorrowIst(now);
  const following = before.lastDay === null ? tomorrow : mondayAfter(before.lastDay);
  const earliest = following > tomorrow ? following : tomorrow;
  const startDate = input.startDate !== undefined && input.startDate > earliest ? input.startDate : earliest;
  const dates = scheduleDates({ startDate, time: input.time ?? '10:00', utcOffset: UTC_OFFSET, count: written.posts.length, weekdays: input.weekdays && input.weekdays.length > 0 ? input.weekdays : PERSON_DAYS });
  const posts: PlannedPost[] = written.posts.map((p: PersonPost, i) => ({
    id: `person-${number}-${i + 1}`,
    date: dates[i] as string,
    painPoint: p.headline,
    mode: 'ai',
    headline: p.headline,
    subline: '',
    caption: p.caption,
    hashtags: p.hashtags,
    factIds: p.factIds,
    pillar: p.pillar,
    // The picture's own brief is written by the creative director; this is only the headline's meaning, with no person drawn.
    imagePrompt: `A calm picture about: ${p.headline}. No people, no faces.`,
    variants: { linkedin: { caption: p.caption, hashtags: p.hashtags } } as Partial<Record<Network, PostVariant>>,
  }));
  const plan = parseWeekPlan({ brand: input.brand, timezone: UTC_OFFSET, renderMode: 'ai_v1', posts }, planFile);
  mkdirSync(input.brandDir, { recursive: true });
  const temp = join(input.brandDir, `${planFile}.${process.pid}.tmp`);
  writeFileSync(temp, `${JSON.stringify(plan, null, 2)}\n`);
  renameSync(temp, join(input.brandDir, planFile));
  const stage = new CopyStage(input.brandDir, input.brand);
  stage.open(planFile, plan.posts.map((p, i) => ({ ...(written.posts[i]?.note === undefined ? {} : { advice: written.posts[i].note }), postId: p.id, date: p.date.slice(0, 10), headline: p.headline, caption: composeCaption(p), captions: { linkedin: { text: composeVariant(p.variants?.linkedin as PostVariant) } } })));
  registerManualRelease({ brandDir: input.brandDir, siteBrand: input.brand, client: input.brand, site: 'https://person.invalid', planFile });
  log(`4/4 ${posts.length} posts are waiting for you to keep or drop them (${planFile})`);
  return { planFile, posts: posts.length, left: written.left };
}

export { parseWeekdays };
