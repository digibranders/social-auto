/**
 * Posts written in the first person for a person's own LinkedIn, from the person's own facts (person-material.ts) and a short voice brief.
 *
 * What a post may say comes only from the facts given for it (the person's own lines, as confirmed). The model adds the person's way of saying it and a plain reflection, never a new
 * job, figure, result, name or opinion that is not in those lines; the claim gate (copy-gate.ts) turns back any sentence that states more, and the caption checks used for every other
 * post (no talk about the post itself, few questions, no dashes, a closing line that is not a link) apply here too.
 */
import { checkCopy } from './copy-gate.ts';
import { metaCommentary, questionCount } from './caption-text.ts';
import type { AiConfig } from './ai.ts';
import type { EvidenceFact } from './evidence.ts';
import { chatJson } from './llm.ts';
import { withoutDashes } from './no-dashes.ts';
import type { Section } from './person-material.ts';

export interface PersonProfile {
  /** How the person is named in the posts' sign-off, if at all. */
  name: string;
  /** Their current role in their own words. */
  role: string;
  /** What they want to be known for. */
  knownFor: string;
  /** Who they want to reach. */
  audience: string;
  tone: string;
  /** Their own earlier posts or writing: the voice to follow. */
  samples: string[];
  /** Things never to mention. */
  avoid: string[];
  /** A link the person chose to share (never taken from a resume); it goes at the end of one post of a batch. The writer never sees it. */
  link?: string;
}

export const PILLARS = ['what_i_do', 'what_i_learned', 'a_project', 'how_i_work', 'outside_work'] as const;
export type Pillar = (typeof PILLARS)[number];

/** The sections of a person's material each pillar draws on, in the order tried. */
const PILLAR_SECTIONS: Record<Pillar, readonly Section[]> = {
  what_i_do: ['summary', 'experience', 'about', 'other'],
  what_i_learned: ['experience', 'education', 'projects', 'about', 'other'],
  a_project: ['projects', 'achievements', 'experience', 'about'],
  how_i_work: ['skills', 'experience', 'summary', 'about'],
  outside_work: ['interests', 'about', 'other'],
};
const PILLAR_BRIEF: Record<Pillar, string> = {
  what_i_do: 'what I do and who it helps',
  what_i_learned: 'one thing I learned, told from the line given',
  a_project: 'one piece of work I am proud of, told plainly',
  how_i_work: 'how I like to work, in practice',
  outside_work: 'something I enjoy outside work, and what it gives my work',
};

export interface PersonPost {
  id: string;
  pillar: Pillar;
  factIds: string[];
  /** A short title for the picture, 45 characters at most. */
  headline: string;
  caption: string;
  hashtags: string[];
}

export interface PersonAssignment { id: string; pillar: Pillar; facts: EvidenceFact[] }

const FACT_SECTION = (f: EvidenceFact): Section => (f.source.heading as Section) || 'other';

/** Which facts each post is about: pillars in turn, each from the sections it draws on, never the same fact twice, only facts the person has confirmed. */
export function assignPersonFacts(facts: readonly EvidenceFact[], count: number, used: ReadonlySet<string> = new Set()): PersonAssignment[] {
  const usable = facts.filter((f) => f.status === 'usable' && !used.has(f.id));
  const taken = new Set<string>();
  const out: PersonAssignment[] = [];
  for (let n = 0; out.length < count && n < count * 4; n += 1) {
    const pillar = PILLARS[n % PILLARS.length] as Pillar;
    const pool = PILLAR_SECTIONS[pillar].flatMap((s) => usable.filter((f) => FACT_SECTION(f) === s && !taken.has(f.id)));
    // A one-line fact (a role and its years) is only a title; a post needs a sentence, so longer lines come first.
    const main = [...pool].sort((a, b) => b.text.split(/\s+/).length - a.text.split(/\s+/).length)[0];
    if (main === undefined) continue;
    taken.add(main.id);
    out.push({ id: `p${out.length + 1}`, pillar, facts: [main] });
  }
  return out;
}

export function personPrompt(profile: PersonProfile, assignments: readonly PersonAssignment[]): { system: string; user: string } {
  const system = `You write LinkedIn posts for a real person, in the first person, as that person. You never invent anything about them. The only things a post may state about the person are the facts listed for that post: do not add a job, employer, year, number, result, award, client, opinion or event that the fact does not state. You may give the person's plain reflection on a fact in their own voice, such as why it mattered or what it taught, in general terms. You write calm, specific, human posts: no hype, no buzzwords, no dashes, no emoji, no hashtags in the text, never "I'm thrilled" or "excited to share".`;
  const posts = assignments.map((a) => ({
    id: a.id,
    about: PILLAR_BRIEF[a.pillar],
    facts: a.facts.map((f) => f.text),
  }));
  const user = `The person:
${JSON.stringify({ role: profile.role, wantsToBeKnownFor: profile.knownFor, reaches: profile.audience, tone: profile.tone, neverMention: profile.avoid }, null, 2)}

Their own earlier writing, to follow their voice (do not copy its content):
${profile.samples.length > 0 ? profile.samples.map((s, i) => `${i + 1}. ${s}`).join('\n') : '- none given'}

Write one post for each item below. Each post:
- is in the first person ("I"), 90 to 160 words;
- starts with a short, specific first line that makes a reader stop (not a question about the reader's feelings, not "Here's why");
- tells the fact in plain words, then one honest reflection in general terms;
- ends with one short closing line: a thought or a gentle invitation to reply, and at most one question in the whole post;
- never mentions facts, claims, what is or is not added, or how carefully it is worded: these rules are for you, not for the reader;
- never says what the person wants to be known for or who they want to reach: that only guides which side of the fact to show;
- uses only what its facts state about the person; the reflection must stay general ("this taught me to keep it simple"), never a new fact;
- has a headline for its picture: 3 to 7 words, 45 characters at most, plain words, no figures that the facts do not state;
- has 2 or 3 hashtags in "hashtags", each starting with #.

Items:
${JSON.stringify(posts, null, 2)}

Return JSON only: {"posts":[{"id":"p1","headline":"...","caption":"...","hashtags":["#..."]}]} with exactly one post per item, using the given ids.`;
  return { system, user };
}

interface RawDraft { id?: unknown; headline?: unknown; caption?: unknown; hashtags?: unknown }
const wordCount = (text: string): number => text.trim().split(/\s+/).filter(Boolean).length;
const EMAIL = /[^\s@]+@[^\s@]+\.[a-z]{2,}/i;
const LINK = /https?:\/\/|www\.[a-z0-9-]+\.[a-z]{2,}/i;

/** Why a draft cannot be used, in a sentence the writer can act on; null when it can. */
export function problemWithPersonDraft(draft: RawDraft, assignment: PersonAssignment, profile: PersonProfile): string | null {
  if (typeof draft.caption !== 'string' || draft.caption.trim() === '') return 'the caption is empty';
  if (typeof draft.headline !== 'string' || draft.headline.trim() === '' || draft.headline.length > 45) return 'the headline must be 3 to 7 words and 45 characters at most';
  const caption = withoutDashes(draft.caption.trim());
  const words = wordCount(caption);
  if (words < 70) return `the caption has ${words} words; write 90 to 160 words`;
  if (words > 190) return `the caption has ${words} words; cut it to at most 160`;
  if (!/\b(I|my|I'm|I've|me)\b/.test(caption)) return 'write it in the first person, as the person';
  if (EMAIL.test(caption) || LINK.test(caption)) return 'no links or email addresses in the post';
  if (questionCount(caption) > 1) return 'ask at most one question';
  // What the person typed in the setup form steers the post; its wording is not something they would say out loud.
  if (/\b(want|like|hope) to be known for\b|\bmy (target )?audience\b|\bpersonal brand\b/i.test(caption)) return 'do not say what you want to be known for, who your audience is or that this is a personal brand: show it through the fact instead';
  // The rules the writer works under must never be heard in the post ("without adding a story that the fact does not contain").
  if (/\b(the|this|that|a|these|those) (given |listed |plain )?facts? (does|do|did|is|are|states?|says?|contains?|alone)\b|\bwithout (adding|inventing|claiming|making up)\b|\b(not|never|won't|will not) (add|invent|claim|make up) (a|an|any|more|anything)\b|\b(the|this) (line|fact) (given|above|itself)\b/i.test(caption)) return 'the caption talks about its facts or about not adding to them: say only what the person would say to a colleague';
  const selfTalk = metaCommentary(caption);
  if (selfTalk) return `do not talk about the post or its wording ("${selfTalk.slice(0, 80)}")`;
  const banned = profile.avoid.find((a) => a.trim() !== '' && caption.toLowerCase().includes(a.toLowerCase()));
  if (banned !== undefined) return `the person asked never to mention "${banned}"`;
  const evidence = [...assignment.facts.map((f) => f.text), profile.role, profile.knownFor].filter((t) => t.trim() !== '');
  const violations = checkCopy({ headline: String(draft.headline), subline: '', caption }, evidence);
  if (violations.length > 0) return violations.slice(0, 3).map((v) => `${v.field} "${v.sentence.slice(0, 70)}" ${v.reason}`).join('; ');
  return null;
}

export interface WritePersonResult { posts: PersonPost[]; left: Array<{ id: string; reason: string }> }

/** Writes posts for the given assignments, asking again (up to three times) for any draft the checks turn back. */
export async function writePersonPosts(input: { ai: AiConfig; profile: PersonProfile; assignments: readonly PersonAssignment[]; fetchFn?: typeof fetch }): Promise<WritePersonResult> {
  let todo = [...input.assignments];
  const done = new Map<string, PersonPost>();
  const reasons = new Map<string, string>();
  for (let attempt = 0; attempt < 3 && todo.length > 0; attempt += 1) {
    const { system, user } = personPrompt(input.profile, todo);
    const note = todo.flatMap((a) => (reasons.has(a.id) ? [`${a.id}: ${reasons.get(a.id)}`] : []));
    const answer = await chatJson<{ posts: RawDraft[] }>({
      ai: input.ai,
      system,
      user: note.length > 0 ? `${user}\n\nThese were turned back last time; fix exactly this:\n${note.join('\n')}` : user,
      ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}),
      parse: (value) => {
        const posts = (value as { posts?: unknown }).posts;
        if (!Array.isArray(posts)) throw new Error('"posts" must be a list');
        return { posts: posts as RawDraft[] };
      },
    });
    const next: PersonAssignment[] = [];
    for (const a of todo) {
      const draft = answer.posts.find((d) => d.id === a.id);
      const problem = draft ? problemWithPersonDraft(draft, a, input.profile) : 'no post was written for this item';
      if (draft && problem === null) {
        done.set(a.id, {
          id: a.id,
          pillar: a.pillar,
          factIds: a.facts.map((f) => f.id),
          headline: withoutDashes(String(draft.headline).trim()),
          caption: withoutDashes(String(draft.caption).trim()),
          hashtags: (Array.isArray(draft.hashtags) ? draft.hashtags : []).filter((h): h is string => typeof h === 'string' && h.startsWith('#')).slice(0, 3),
        });
      } else {
        reasons.set(a.id, problem ?? 'no post was written for this item');
        next.push(a);
      }
    }
    todo = next;
  }
  return { posts: input.assignments.flatMap((a) => (done.has(a.id) ? [done.get(a.id) as PersonPost] : [])), left: todo.map((a) => ({ id: a.id, reason: reasons.get(a.id) ?? 'not written' })) };
}
