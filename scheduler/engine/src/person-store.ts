/**
 * A person's saved setup: the voice brief, the material they gave (as cleaned lines, never the file itself) and what they decided about each fact. Kept in the brand's folder as
 * `person.json`. A brand with this file is a Person: its posts are written in the first person, are never approved automatically, and carry no brand name or address.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EvidenceFact } from './evidence.ts';
import { cleanMaterial, factsOfMaterial, type DroppedLine, type PersonLine, type Section } from './person-material.ts';
import { PILLARS, type PersonProfile, type Pillar } from './person-writer.ts';

export const PERSON_FILE = 'person.json';

export interface PersonRecord {
  version: 1;
  id: string;
  profile: PersonProfile;
  consent: { by: string; at: string };
  lines: PersonLine[];
  /** What the person typed about themself besides the resume, cleaned the same way; kept apart so a new resume does not remove it. */
  aboutLines?: PersonLine[];
  /** Lines the person added to a section one by one; kept apart so neither a new resume nor a change to their details removes them. */
  addedLines?: PersonLine[];
  /** What the person said about a topic of the week, one per topic, in their own words. */
  views?: PersonTopicView[];
  /** What the person answered when asked about one of their own lines, one per line, in their own words. */
  stories?: PersonStory[];
  /** Lines left out (only the reasons are shown to the person; the text of private lines is not kept). */
  dropped: Array<{ reason: DroppedLine['reason'] }>;
  /** Fact ids the person confirmed (needed for an award, a result or a count) and ids they removed. */
  confirmed: string[];
  removed: string[];
  /** Lines edited after a post was written about them, so the corrected words are not offered as something new to write. */
  spent?: string[];
  /** What each edited line became (its id to the ids of the new words), so a post written from the first words is still found when the line changes again. */
  became?: Record<string, string[]>;
  at: string;
}

export interface PersonTopicView { ideaId: string; topic: string; text: string }
export interface PersonStory { factId: string; line: string; question: string; text: string }

const PRIVATE_REASONS: ReadonlySet<DroppedLine['reason']> = new Set(['contact', 'private_section', 'personal_detail', 'link']);

/** Every line the facts are made from: the resume's and the person's own typed ones. */
export const allLines = (record: Pick<PersonRecord, 'lines' | 'aboutLines' | 'addedLines' | 'views' | 'stories'>): PersonLine[] => {
  // The same words given twice are one line; the first one stands.
  const seen = new Set<string>();
  return [...record.lines, ...(record.aboutLines ?? []), ...(record.addedLines ?? []), ...(record.views ?? []).map((v): PersonLine => ({ section: 'views', text: v.text })), ...(record.stories ?? []).map((s): PersonLine => ({ section: 'stories', text: s.text }))].filter((l) => {
    const key = l.text.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};
const aboutOf = (text: string): { lines: PersonLine[]; dropped: DroppedLine[] } => {
  const { lines, dropped } = cleanMaterial(text);
  return { lines: lines.map((l) => ({ section: 'about' as const, text: l.text })), dropped };
};
const reasonsOf = (dropped: readonly DroppedLine[]): PersonRecord['dropped'] => dropped.filter((d) => PRIVATE_REASONS.has(d.reason) || d.reason === 'too_short').map((d) => ({ reason: d.reason }));

export const isPersonBrand = (brandDir: string): boolean => existsSync(join(brandDir, PERSON_FILE));

export function readPerson(brandDir: string): PersonRecord | null {
  try {
    const raw = JSON.parse(readFileSync(join(brandDir, PERSON_FILE), 'utf8')) as PersonRecord;
    return raw.version === 1 && typeof raw.id === 'string' && Array.isArray(raw.lines) ? raw : null;
  } catch {
    return null;
  }
}

function write(brandDir: string, record: PersonRecord): void {
  mkdirSync(brandDir, { recursive: true });
  const file = join(brandDir, PERSON_FILE);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}

export class PersonSetupError extends Error {}

export const MAX_LINK_CHARS = 200;
export const MAX_LINKS = 5;

/** The link as it will be posted: a public web address, with https:// added when it was left out. An empty box is no link. */
export function shareLink(value: string): string | undefined {
  const typed = value.trim();
  if (typed === '') return undefined;
  const wrong = new PersonSetupError('Write the link as a web address, for example github.com/yourname.');
  if (typed.length > MAX_LINK_CHARS || /\s/.test(typed)) throw wrong;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(typed) && !/^[^/:]+\.[^/:]+:\d/.test(typed) ? typed : `https://${typed}`);
  } catch {
    throw wrong;
  }
  // A real public site name: not a mail address, an IP number, a local name or an address with a password in it.
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '' || !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]+$/i.test(url.hostname) || /\.(?:local|localhost|internal|invalid|test)$/i.test(url.hostname)) throw wrong;
  return url.href.replace(/\/$/, '');
}

/** Every link as it will be posted, each once and in the person's order. One that is wrong is named. */
export function shareLinks(values: readonly string[]): string[] {
  const links = new Set<string>();
  for (const value of values) {
    try {
      const link = shareLink(value);
      if (link !== undefined) links.add(link);
    } catch (error) {
      if (!(error instanceof PersonSetupError)) throw error;
      throw new PersonSetupError(`"${value.trim().slice(0, 60)}" is not a web address. Write it like github.com/yourname.`);
    }
  }
  if (links.size > MAX_LINKS) throw new PersonSetupError(`Add up to ${MAX_LINKS} links.`);
  return [...links];
}

/** The links of a setup, also of one saved when there could be only one. */
export const linksOf = (profile: Pick<PersonProfile, 'link' | 'links'>): string[] => profile.links ?? (profile.link === undefined ? [] : [profile.link]);

/** The link whose turn it is: one that ends no post yet, else the one that did so longest ago. */
export function nextLink(brandDir: string, links: readonly string[]): string | undefined {
  const last = new Map<string, number>();
  let at = 0;
  for (const name of planFiles(brandDir)) {
    try {
      const plan = JSON.parse(readFileSync(join(brandDir, name), 'utf8')) as { posts?: Array<{ caption?: unknown }> };
      for (const { caption } of plan.posts ?? []) {
        at += 1;
        const end = typeof caption === 'string' ? (caption.trimEnd().split(/\s+/).at(-1) ?? '') : '';
        if (links.includes(end)) last.set(end, at);
      }
    } catch {
      // not a readable batch: nothing is known about it
    }
  }
  return [...links].sort((a, b) => (last.get(a) ?? 0) - (last.get(b) ?? 0))[0];
}

/**
 * Saves or edits a person's setup. Private lines are dropped here: only their reasons are kept. Consent is required. Editing keeps what is not sent again: an empty `material` leaves
 * the resume lines as they are, and `about` left out leaves the typed lines (an empty `about` clears them).
 */
export function savePerson(brandDir: string, input: { id: string; profile: PersonProfile; material: string; about?: string; consentBy: string; now: Date }): { record: PersonRecord; facts: EvidenceFact[] } {
  if (input.consentBy.trim() === '') throw new PersonSetupError('the person must confirm the material is theirs to use');
  if (input.profile.role.trim() === '') throw new PersonSetupError('say what you do, in one line');
  const at = input.now.toISOString();
  const previous = readPerson(brandDir);
  const resume = input.material.trim() === '' ? null : cleanMaterial(input.material);
  const about = input.about === undefined ? null : aboutOf(input.about);
  const record: PersonRecord = {
    version: 1,
    id: previous?.id ?? input.id,
    profile: input.profile,
    consent: { by: input.consentBy, at },
    lines: resume?.lines ?? previous?.lines ?? [],
    aboutLines: about?.lines ?? previous?.aboutLines ?? [],
    ...(previous?.addedLines ? { addedLines: previous.addedLines } : {}),
    ...(previous?.views ? { views: previous.views } : {}),
    ...(previous?.stories ? { stories: previous.stories } : {}),
    dropped: resume || about ? [...(resume ? reasonsOf(resume.dropped) : []), ...(about ? reasonsOf(about.dropped) : [])] : previous?.dropped ?? [],
    confirmed: previous?.confirmed ?? [],
    removed: previous?.removed ?? [],
    ...(previous?.spent ? { spent: previous.spent } : {}),
    ...(previous?.became ? { became: previous.became } : {}),
    at,
  };
  write(brandDir, record);
  return { record, facts: personFacts(record) };
}

/** The person's facts with their decisions applied: removed ones are gone, confirmed ones are usable. */
export function personFacts(record: PersonRecord): EvidenceFact[] {
  const all = factsOfMaterial(record.id, allLines(record), record.at);
  return all.filter((f) => !record.removed.includes(f.id)).map((f) => (f.status === 'needs_review' && record.confirmed.includes(f.id) ? { ...f, status: 'usable' as const } : f));
}

export const personFactsOf = (brandDir: string): EvidenceFact[] => {
  const record = readPerson(brandDir);
  return record === null ? [] : personFacts(record);
};

/** The person's decision about one fact: confirm a held one, or remove any. */
export function decideFact(brandDir: string, factId: string, decision: 'confirm' | 'remove'): PersonRecord {
  const record = readPerson(brandDir);
  if (record === null) throw new PersonSetupError('there is no personal brand set up here');
  const known = factsOfMaterial(record.id, allLines(record), record.at).some((f) => f.id === factId);
  if (!known) throw new PersonSetupError('that line is not in your material');
  const next: PersonRecord = decision === 'confirm'
    ? { ...record, confirmed: [...new Set([...record.confirmed, factId])], removed: record.removed.filter((r) => r !== factId) }
    : { ...record, removed: [...new Set([...record.removed, factId])], confirmed: record.confirmed.filter((c) => c !== factId) };
  write(brandDir, next);
  return next;
}

export const MAX_LINE_CHARS = 300;

/** A line the person typed themself, tidied; private details, links, and a line too short to write from are refused in plain words. */
function ownWords(text: string, max = MAX_LINE_CHARS): string {
  const words = text.replace(/\s+/g, ' ').trim();
  if (words.length > max) throw new PersonSetupError(`Keep the line under ${max} characters.`);
  const cleaned = cleanMaterial(words);
  if (cleaned.dropped.some((d) => PRIVATE_REASONS.has(d.reason))) throw new PersonSetupError('Leave out contact details, links and other personal details.');
  if (cleaned.lines.length === 0) throw new PersonSetupError('Write a few more words, so there is something to write from.');
  return cleaned.lines.map((l) => l.text).join(' ');
}

/** The sections a person can add a line to. */
export const ADD_SECTIONS: readonly Section[] = ['summary', 'experience', 'education', 'skills', 'projects', 'achievements', 'interests', 'about', 'other'];
export const MAX_ADDED_LINES = 60;

/** Adds one line of the person's own words to a section. They wrote it, so it needs no further OK. A line they had removed comes back when they add it again. */
export function addLine(brandDir: string, section: string, text: string): PersonRecord {
  const record = readPerson(brandDir);
  if (record === null) throw new PersonSetupError('there is no personal brand set up here');
  const into = ADD_SECTIONS.find((s) => s === section);
  if (into === undefined) throw new PersonSetupError('That section is not known.');
  const added = record.addedLines ?? [];
  if (added.length >= MAX_ADDED_LINES) throw new PersonSetupError(`You can add up to ${MAX_ADDED_LINES} lines. Change or remove one first.`);
  const line: PersonLine = { section: into, text: ownWords(text) };
  const same = (l: PersonLine): boolean => l.text.toLowerCase() === line.text.toLowerCase();
  const standing = allLines(record).find(same);
  const changed = standing ? {} : { addedLines: [...added, line] };
  const own = new Set(factsOfMaterial(record.id, [standing ?? line], record.at).map((f) => f.id));
  if (own.size === 0) throw new PersonSetupError('Write a few more words, so there is something to write from.');
  if (standing && ![...own].some((id) => record.removed.includes(id))) throw new PersonSetupError('You already have that line.');
  const next: PersonRecord = { ...record, ...changed, confirmed: [...new Set([...record.confirmed, ...own])], removed: record.removed.filter((id) => !own.has(id)) };
  write(brandDir, next);
  return next;
}

/**
 * Puts the person's own new words in place of one line. They wrote them, so the line needs no further OK; private details are refused as they are in a resume, and the line stays in
 * its section.
 */
export function editFact(brandDir: string, factId: string, text: string): PersonRecord {
  const record = readPerson(brandDir);
  if (record === null) throw new PersonSetupError('there is no personal brand set up here');
  const before = factsOfMaterial(record.id, allLines(record), record.at);
  const old = before.find((f) => f.id === factId);
  if (old === undefined) throw new PersonSetupError('that line is not in your material');
  const wanted = ownWords(text);
  if (wanted === old.text) return record;
  let done = false;
  // One line of a resume can hold several sentences, each a line of its own on the screen: only the edited one changes.
  const swap = (lines: readonly PersonLine[]): PersonLine[] => lines.map((l) => {
    if (done || l.section !== old.source.heading || !l.text.includes(old.text)) return l;
    done = true;
    return { ...l, text: l.text.replace(old.text, () => wanted) };
  });
  const swapViews = (views: readonly PersonTopicView[]): PersonTopicView[] => views.map((v) => ({ ...v, text: swap([{ section: 'views', text: v.text }])[0]?.text ?? v.text }));
  const swapStories = (stories: readonly PersonStory[]): PersonStory[] => stories.map((s) => ({ ...s, text: swap([{ section: 'stories', text: s.text }])[0]?.text ?? s.text }));
  const changed = { lines: swap(record.lines), aboutLines: swap(record.aboutLines ?? []), addedLines: swap(record.addedLines ?? []), views: swapViews(record.views ?? []), stories: swapStories(record.stories ?? []) };
  if (!done) throw new PersonSetupError('that line could not be changed: change it in your details instead');
  const known = new Set(before.map((f) => f.id));
  const fresh = factsOfMaterial(record.id, allLines(changed), record.at).map((f) => f.id).filter((id) => !known.has(id));
  const used = writtenSoFar(brandDir).factIds.has(factId);
  const next: PersonRecord = {
    ...record,
    ...changed,
    confirmed: [...new Set([...record.confirmed.filter((id) => id !== factId), ...fresh])],
    ...(used ? { spent: [...new Set([...(record.spent ?? []), ...fresh])] } : {}),
    ...(fresh.length > 0 ? { became: { ...record.became, [factId]: [...new Set([...(record.became?.[factId] ?? []), ...fresh])] } } : {}),
  };
  write(brandDir, next);
  return next;
}

export const MAX_VIEW_CHARS = 600;
const MIN_VIEW_WORDS = 8;
/** The most views kept; the oldest go first, and what was written from them stays in the batches. */
const MAX_VIEWS = 100;

/** The facts one topic's view is made of (a view of several sentences is several facts), as the person has decided about them. */
export function viewFacts(record: PersonRecord, ideaId: string): EvidenceFact[] {
  const view = record.views?.find((v) => v.ideaId === ideaId);
  if (view === undefined) return [];
  const own = new Set(factsOfMaterial(record.id, [{ section: 'views', text: view.text }], record.at).map((f) => f.id));
  return personFacts(record).filter((f) => own.has(f.id));
}

/** Whether a post was already written from the view of this topic. */
export const viewIsWritten = (brandDir: string, record: PersonRecord, ideaId: string): boolean => {
  const { factIds } = writtenSoFar(brandDir);
  return viewFacts(record, ideaId).some((f) => factIds.has(f.id));
};

/** Keeps what the person says about a topic, in their own words, ready to be written about. They can say it again in other words until a post was written from it. */
export function saveView(brandDir: string, idea: { id: string; topic: string }, text: string): PersonRecord {
  const record = readPerson(brandDir);
  if (record === null) throw new PersonSetupError('there is no personal brand set up here');
  if (viewIsWritten(brandDir, record, idea.id)) throw new PersonSetupError('You already have a post on this topic.');
  const words = ownWords(text, MAX_VIEW_CHARS);
  if (words.split(/\s+/).length < MIN_VIEW_WORDS) throw new PersonSetupError('Write a little more: what do you think, or what have you seen yourself?');
  const next: PersonRecord = { ...record, views: [...(record.views ?? []).filter((v) => v.ideaId !== idea.id), { ideaId: idea.id, topic: idea.topic, text: words }].slice(-MAX_VIEWS) };
  const own = new Set(factsOfMaterial(record.id, [{ section: 'views', text: words }], record.at).map((f) => f.id));
  if (own.size === 0) throw new PersonSetupError('Write a little more: what do you think, or what have you seen yourself?');
  const saved: PersonRecord = { ...next, confirmed: [...new Set([...next.confirmed, ...own])], removed: next.removed.filter((id) => !own.has(id)) };
  write(brandDir, saved);
  return saved;
}

export const MAX_STORY_CHARS = 1200;
const MIN_STORY_WORDS = 12;
const TELL_MORE = 'Write a little more: what happened, in two or three sentences?';
const MAX_STORIES = 100;

const storyIds = (record: PersonRecord, text: string): Set<string> => new Set(factsOfMaterial(record.id, [{ section: 'stories', text }], record.at).map((f) => f.id));

/** The facts one answer is made of, as the person has decided about them. */
export function storyFacts(record: PersonRecord, story: PersonStory): EvidenceFact[] {
  const own = storyIds(record, story.text);
  return personFacts(record).filter((f) => own.has(f.id));
}

/** The answers no post was written from yet. One whose words the person has since removed is not written about. */
export function unwrittenStories(brandDir: string, record: PersonRecord): PersonStory[] {
  const { factIds } = writtenSoFar(brandDir);
  return (record.stories ?? []).filter((story) => {
    const facts = storyFacts(record, story);
    return facts.length === storyIds(record, story.text).size && facts.length > 0 && !facts.some((f) => factIds.has(f.id));
  });
}

/** Keeps what the person answered, all of it or nothing. An answer can be given again in other words until a post was written from it. */
export function saveStories(brandDir: string, answers: readonly PersonStory[]): PersonRecord {
  const record = readPerson(brandDir);
  if (record === null) throw new PersonSetupError('there is no personal brand set up here');
  const { factIds } = writtenSoFar(brandDir);
  const said = answers.map((answer) => {
    if (factIds.has(answer.factId)) throw new PersonSetupError('You already have a post about one of these lines.');
    const raw = answer.text.trim();
    if (raw.split(/\s+/).length < MIN_STORY_WORDS) throw new PersonSetupError(TELL_MORE);
    if (raw.length > MAX_STORY_CHARS) throw new PersonSetupError(`Keep each answer under ${MAX_STORY_CHARS} characters.`);
    const text = ownWords(raw, MAX_STORY_CHARS);
    if (storyIds(record, text).size === 0) throw new PersonSetupError(TELL_MORE);
    return { ...answer, text };
  });
  const again = new Set(said.map((s) => s.factId));
  const own = new Set(said.flatMap((s) => [...storyIds(record, s.text)]));
  const next: PersonRecord = {
    ...record,
    stories: [...(record.stories ?? []).filter((s) => !again.has(s.factId)), ...said].slice(-MAX_STORIES),
    confirmed: [...new Set([...record.confirmed, ...own])],
    removed: record.removed.filter((id) => !own.has(id)),
  };
  write(brandDir, next);
  return next;
}

/** The address a person's brand carries, since they have no website; it is never opened. */
const PERSON_SITE = 'https://person.invalid';

/**
 * A brand look for a person: calm and neutral, no logo, named after the person. It follows their details when they edit them. A brand that already has a website's look keeps it.
 * The drawing step needs every one of these texts, so a box the person left empty gets a plain neutral one here (it is about the look only and never a claim in a post).
 */
export function ensurePersonBrand(brandDir: string, profile: PersonProfile): void {
  const file = join(brandDir, 'brand.json');
  if (existsSync(file)) {
    try {
      if ((JSON.parse(readFileSync(file, 'utf8')) as { website?: unknown }).website !== PERSON_SITE) return;
    } catch {
      return;
    }
  }
  const or = (text: string, plain: string): string => (text.trim() === '' ? plain : text);
  mkdirSync(brandDir, { recursive: true });
  const brand = {
    name: profile.name,
    website: PERSON_SITE,
    handleUrl: profile.name,
    offer: or(profile.role, 'Their own work'),
    audience: or(profile.audience, 'People in the same field'),
    tone: or(profile.tone, 'Calm and plain'),
    proofPoints: [],
    callToAction: 'Reply and tell me what you think',
    rules: ['Written in the first person as the person', 'No logo, no address', 'Never invent anything about the person'],
    colors: { background: '#F6F4EF', ink: '#1F2933', accent: '#2F6F5E', tile: '#E9E5DC' },
    font: 'Inter',
    features: [{ icon: 'person', title: 'Plain and honest', detail: 'Written by the person' }],
    logo: 'none',
    mark: 'none',
  };
  writeFileSync(file, `${JSON.stringify(brand, null, 2)}\n`);
  // A person has no website to read: an empty site file stands in, so the brand's facts are only the person's own.
  const facts = join(brandDir, 'facts.json');
  if (!existsSync(facts)) {
    writeFileSync(facts, `${JSON.stringify({ version: 1, builtAt: new Date().toISOString(), site: 'https://person.invalid', facts: [], conflicts: [], snapshots: [], coverage: { pages: 0, structured: 0, flatText: 0, usable: 0, needsReview: 0, excluded: 0, notes: [] } }, null, 2)}\n`);
  }
}

/** Replaces the material (a resume, an about-me text) of a saved setup; the person's earlier decisions about facts are kept where the same line is still there. */
export function setMaterial(brandDir: string, material: string, now: Date): { record: PersonRecord; facts: EvidenceFact[] } {
  const record = readPerson(brandDir);
  if (record === null) throw new PersonSetupError('there is no personal brand set up here: add your details first');
  const { lines, dropped } = cleanMaterial(material);
  if (lines.length === 0) throw new PersonSetupError('no usable lines were found: add a text version of the resume or write a few lines about yourself');
  const next: PersonRecord = { ...record, lines, dropped: reasonsOf(dropped), at: now.toISOString() };
  write(brandDir, next);
  return { record: next, facts: personFacts(next) };
}

/** What the person sees about their setup: no private text, only counts and reasons for what was left out. */
export function personView(record: PersonRecord): { profile: PersonProfile; about: string; hasMaterial: boolean; facts: Array<{ id: string; section: string; text: string; state: 'ready' | 'confirm' | 'removed' }>; leftOut: Record<string, number> } {
  const all = factsOfMaterial(record.id, allLines(record), record.at);
  const facts = all.map((f) => ({
    id: f.id,
    section: f.source.heading,
    text: f.text,
    state: record.removed.includes(f.id) ? ('removed' as const) : f.status === 'needs_review' && !record.confirmed.includes(f.id) ? ('confirm' as const) : ('ready' as const),
  }));
  const leftOut: Record<string, number> = {};
  for (const d of record.dropped) leftOut[d.reason] = (leftOut[d.reason] ?? 0) + 1;
  return { profile: record.profile, about: (record.aboutLines ?? []).map((l) => l.text).join('\n'), hasMaterial: allLines(record).length > 0, facts, leftOut };
}

/** The person's batches, the oldest first. */
const planFiles = (brandDir: string): string[] => (existsSync(brandDir) ? readdirSync(brandDir).filter((n) => /^week-\d{2,4}\.json$/.test(n)).sort((a, b) => Number(a.slice(5, -5)) - Number(b.slice(5, -5))) : []);

/** What this person's written batches already used: the facts their posts were about, the last day a post is planned for, and the kind of the last post in the turn of kinds. A batch that cannot be read is skipped. */
export function writtenSoFar(brandDir: string): { factIds: Set<string>; lastDay: string | null; lastPillar: Pillar | null } {
  const factIds = new Set<string>(readPerson(brandDir)?.spent ?? []);
  let lastDay: string | null = null;
  let lastPillar: Pillar | null = null;
  const batches = planFiles(brandDir);
  for (const name of batches) {
    try {
      const plan = JSON.parse(readFileSync(join(brandDir, name), 'utf8')) as { posts?: Array<{ date?: unknown; factIds?: unknown; pillar?: unknown }> };
      for (const [at, post] of (plan.posts ?? []).entries()) {
        // Batches written before posts kept their kind always began with the first one, so the place in the batch tells it.
        const kind = post.pillar === undefined ? PILLARS[at % PILLARS.length] : PILLARS.find((p) => p === post.pillar);
        if (kind !== undefined) lastPillar = kind;
        for (const id of Array.isArray(post.factIds) ? post.factIds : []) if (typeof id === 'string') factIds.add(id);
        const day = typeof post.date === 'string' ? post.date.slice(0, 10) : null;
        if (day !== null && (lastDay === null || day > lastDay)) lastDay = day;
      }
    } catch {
      // not a readable batch: nothing is known about it
    }
  }
  return { factIds, lastDay, lastPillar };
}

/** How many of the person's ready lines no post has been written about yet. */
export const linesLeft = (brandDir: string, record: PersonRecord): number => {
  const { factIds } = writtenSoFar(brandDir);
  // An answer is told as a story, never as one more line of a resume.
  return personFacts(record).filter((f) => f.status === 'usable' && f.source.heading !== 'stories' && !factIds.has(f.id)).length;
};
