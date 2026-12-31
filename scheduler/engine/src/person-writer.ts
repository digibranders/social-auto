/**
 * Posts written in the first person for a person's own LinkedIn, from the person's own facts (person-material.ts) and a short voice brief.
 *
 * What a post may say comes only from the facts given for it (the person's own lines, as confirmed). The model adds the person's way of saying it and a plain reflection, never a new
 * job, figure, result, name or opinion that is not in those lines; the claim gate (copy-gate.ts) turns back any sentence that states more, and the caption checks used for every other
 * post (no talk about the post itself, few questions, no dashes, a closing line that is not a link) apply here too.
 */
import { checkCopy } from './copy-gate.ts';
import { metaCommentary, questionCount } from './caption-text.ts';
import { BudgetError } from './paid-ledger.ts';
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
  /** The links the person chose to share, such as their GitHub, portfolio or blog (never taken from a resume). They take turns at the end of one post of a batch. The writer never sees them. */
  links?: string[];
  /** The first of them: the only one a setup saved before there could be several has. */
  link?: string;
}

/** Whether a text uses a word or phrase, as a word of its own: "AI" is not in "said". */
export function mentions(text: string, word: string): boolean {
  const wanted = word.trim();
  if (wanted === '') return false;
  const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'iu').test(text);
}

export const PILLARS = ['what_i_do', 'what_i_learned', 'a_project', 'how_i_work', 'outside_work'] as const;
export type Pillar = (typeof PILLARS)[number];
/** The person's own view of a topic of the week: asked for by them, so it is never part of the turn of the five kinds above. */
export const VIEW_PILLAR = 'my_view';
/** What happened, told from the person's answer to a question about one of their lines. */
export const STORY_PILLAR = 'my_story';
export type PostKind = Pillar | typeof VIEW_PILLAR | typeof STORY_PILLAR;

/** The sections of a person's material each pillar draws on, in the order tried. */
const PILLAR_SECTIONS: Record<Pillar, readonly Section[]> = {
  what_i_do: ['summary', 'experience', 'about', 'other'],
  what_i_learned: ['experience', 'education', 'projects', 'about', 'other', 'views'],
  a_project: ['projects', 'achievements', 'experience', 'about'],
  how_i_work: ['skills', 'experience', 'summary', 'about'],
  outside_work: ['interests', 'about', 'other'],
};
const PILLAR_BRIEF: Record<PostKind, string> = {
  what_i_do: 'what I do and who it helps',
  what_i_learned: 'one thing I learned, told from the line given',
  a_project: 'one piece of work I am proud of, told plainly',
  how_i_work: 'how I like to work, in practice',
  outside_work: 'something I enjoy outside work, and what it gives my work',
  my_view: 'what I think about the topic given, in the words of the facts',
  my_story: 'one thing that happened, told from my own answer',
};

export interface PersonPost { /** Something to check before keeping it. */ note?: string;
  id: string;
  pillar: PostKind;
  factIds: string[];
  /** A short title for the picture, 45 characters at most. */
  headline: string;
  caption: string;
  hashtags: string[];
}

export interface PersonAssignment { id: string; pillar: PostKind; facts: EvidenceFact[]; /** The topic of the week the person gave their view on; it says what the post is about and is never a claim. */ topic?: string; /** The line the person was asked about, the question, and their whole answer: what a story is written from. */ story?: { line: string; question: string; answer: string } }

const FACT_SECTION = (f: EvidenceFact): Section => (f.source.heading as Section) || 'other';

/** Which facts each post is about: pillars in turn, each from the sections it draws on, never the same fact twice, only facts the person has confirmed.
 * `after` is the kind of the last post written before, so a batch carries on where the last one stopped and every kind gets its turn. */
export function assignPersonFacts(facts: readonly EvidenceFact[], count: number, used: ReadonlySet<string> = new Set(), after: Pillar | null = null): PersonAssignment[] {
  const usable = facts.filter((f) => f.status === 'usable' && !used.has(f.id));
  const taken = new Set<string>();
  const out: PersonAssignment[] = [];
  const start = after === null ? 0 : PILLARS.indexOf(after) + 1;
  // Once every kind in a row has nothing left, there is nothing more to write from.
  for (let n = start, empty = 0; out.length < count && empty < PILLARS.length; n += 1) {
    const pillar = PILLARS[n % PILLARS.length] as Pillar;
    const pool = PILLAR_SECTIONS[pillar].flatMap((s) => usable.filter((f) => FACT_SECTION(f) === s && !taken.has(f.id)));
    // A one-line fact (a role and its years) is only a title; a post needs a sentence, so longer lines come first.
    const main = [...pool].sort((a, b) => b.text.split(/\s+/).length - a.text.split(/\s+/).length)[0];
    if (main === undefined) {
      empty += 1;
      continue;
    }
    empty = 0;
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
    ...(a.topic === undefined ? {} : { topic: a.topic }),
    facts: a.facts.map((f) => f.text),
  }));
  const user = `The person:
${JSON.stringify({ role: profile.role, wantsToBeKnownFor: profile.knownFor, reaches: profile.audience, tone: profile.tone, neverMention: profile.avoid }, null, 2)}

Their own earlier writing, to follow their voice (do not copy its content):
${profile.samples.length > 0 ? profile.samples.map((s, i) => `${i + 1}. ${s}`).join('\n') : '- none given'}

Write one post for each item below. Each post:
- is in the first person ("I"), 90 to 160 words;
- keeps "we" and "our" where a fact says so: what they did with others is never written as done alone;
- starts with a short, specific first line that makes a reader stop (not a question about the reader's feelings, not "Here's why");
- tells the fact in plain words, then one honest reflection in general terms;
- ends with one short closing line: a thought or a gentle invitation to reply, and at most one question in the whole post;
- when an item has a "topic", the post is about that topic and says only what the person says about it in the facts: no news, no figure, no example and no opinion of your own, and not that the topic is trending;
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

/** How a story is asked for. The answer is the person's own account, so the work is to keep it, not to add to it. */
export function storyPrompt(profile: PersonProfile, assignments: readonly PersonAssignment[]): { system: string; user: string } {
  const system = `You turn what a person said out loud into a short LinkedIn post in their own voice. You are an editor, not an author: you choose the order, cut, and tidy the sentences. You never add anything: no new event, name, number, time, place, reason, result, feeling or opinion. What the person did not say stays out, even when the post is short because of it.`;
  const user = `The person: ${JSON.stringify({ role: profile.role, tone: profile.tone, neverMention: profile.avoid })}

Their own earlier writing, to follow their voice (do not copy its content):
${profile.samples.length > 0 ? profile.samples.map((s, i) => `${i + 1}. ${s}`).join('\n') : '- none given'}

Write one post from each answer below. Each post:
- is in the first person and tells one moment in the order it happened;
- opens with the most surprising or concrete thing in the answer, in one short sentence a stranger can follow. Never a summary, never a question, never the resume line;
- says enough at the start for a stranger to know what this is about, using only the resume line and the answer;
- can be followed by someone from another line of work: what was going wrong, what showed the reason, and what was done about it, each only as far as the answer says it. Every sentence follows from the one before; keep the "because", "so", "until" and "but" of the answer, for they carry the story;
- a person or a detail comes in only with the reason they are there. "A colleague sat next to his mother while she bought a cake" is lost on a reader; "A colleague watched his mother use it. She pressed pay 3 times" is not;
- has short sentences, one or two to a paragraph, with an empty line between paragraphs;
- fixes spelling, missing apostrophes and capital letters, in quotes too (people type answers fast), and changes no other word of a quote. Quotation marks go only around words that someone in the answer said; what they found, saw or thought stays outside;
- does not tie the resume line and the answer together with a time or a cause the person did not give;
- names nobody else: a colleague, a client, a patient, a student or anyone else is called what they are to the person ("my sous chef", "our developer", "a clinic owner"), taken from the answer. When the answer gives only a name, write "a colleague" or "someone I work with";
- does not make anyone look careless or foolish. What others did is told plainly, without blame;
- leaves out what could show who a patient, a student or a client is: a bed or room number, a date, an address;
- keeps the numbers just as the answer has them; keeps "we" and "our" where the answer says so;
- is no longer than the answer needs: usually 40 to 110 words, and never padded;
- stops when the story stops. No moral, no lesson, no advice, no summary, no question to the reader, unless the person said it themself;
- sounds like a person talking: no hype, no business words, no dashes, no emoji, no hashtags in the text, no lists of three;
- has a "headline" that names the post in the person's own list: 3 to 7 words, 45 characters at most;
- has 1 to 3 hashtags in "hashtags", each starting with #.

Answers:
${JSON.stringify(assignments.map((a) => ({ id: a.id, resumeLine: a.story?.line, weAsked: a.story?.question, theyAnswered: a.story?.answer })), null, 2)}

Also say for each post:
- "names": every name of a person or a client that stands in the answer, as written there, or [];
- "care": "trust" when it touches a patient, a student, a client or anyone in the person's care; "work" only when it would embarrass or harm the employer or a customer if they read it (somebody was put at risk, a failure they caused, money that is not public); otherwise "none". An ordinary fix, improvement or change of plan is "none".

Return JSON only: {"posts":[{"id":"p1","headline":"...","caption":"...","hashtags":["#..."],"names":[],"care":"none"}]} with exactly one post per answer, using the given ids.`;
  return { system, user };
}

const LESSON = /\b(taught me|(i|i've|we) (learned|learnt|realised|realized)|(the|a|my) (lesson|takeaway|moral)|reminds? me|reminded me|it goes to show|the key is)\b/i;
const HYPE = /\b(game[- ]?changer|thrilled|excited to|proud to (share|announce)|humbled|passionate|journey|unlock(ed|s)?|leverag(e|ed|ing)|seamless(ly)?|next level|grateful for the opportunity)\b/i;
const plain = (text: string): string => text.normalize('NFKC').replace(/[’‘]/g, "'").toLowerCase();

/** The first figure or name in a text that its sources do not have, or null. A capital at the start of a sentence says nothing, so only one inside a sentence counts as a name. */
export function detailNotSaid(text: string, sources: readonly string[]): string | null {
  const said = plain(sources.join('\n'));
  const has = (word: string): boolean => new RegExp(`(?<![\\p{L}\\p{N}])${plain(word).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u').test(said);
  for (const number of text.match(/\d+(?:[.,:]\d+)*/g) ?? []) if (!has(number)) return number;
  for (const [, word] of text.matchAll(/[\p{Ll}\p{N},;][ \t]+(\p{Lu}[\p{L}\p{N}'’&-]*)/gu)) {
    const name = (word as string).replace(/['’](s|m|ve|d|ll|re)$/iu, '');
    if (name !== 'I' && !has(name)) return name;
  }
  return null;
}

/** What only a story is checked for: it stays inside the answer, and it does not preach. */
function problemWithStory(caption: string, headline: string, story: { line: string; answer: string }, words: number): string | null {
  if (words < 25) return `the post has ${words} words; tell the whole moment from the answer`;
  if (words > 190) return `the post has ${words} words; cut it to at most 110`;
  const added = detailNotSaid(`${headline}\n${caption}`, [story.line, story.answer]);
  if (added !== null) return `the person never said "${added}": use only what is in their answer`;
  const lesson = LESSON.exec(caption)?.[0];
  if (lesson !== undefined && !plain(story.answer).includes(plain(lesson))) return `"${lesson}" draws a lesson the person did not draw: end where the story ends`;
  const hype = HYPE.exec(caption)?.[0];
  if (hype !== undefined && !plain(story.answer).includes(plain(hype))) return `"${hype}" is hype: say it plainly`;
  return null;
}

interface RawDraft { id?: unknown; headline?: unknown; caption?: unknown; hashtags?: unknown; names?: unknown; care?: unknown }

/** The note a person reads beside a post before they keep it. Approving a post does not mean that others agreed to be in it. */
const CARE_NOTES: Readonly<Record<string, string>> = {
  trust: 'This is about someone you work for or look after. Check that nobody could tell who it is.',
  work: 'This tells something from inside your work. Check that your employer is fine with it.',
};
export const careNote = (care: unknown): string | undefined => (typeof care === 'string' && Object.hasOwn(CARE_NOTES, care) ? CARE_NOTES[care] : undefined);

/** A name from the answer that stands in the post, or null. */
function namedPerson(draft: RawDraft, answer: string): string | null {
  const names = (Array.isArray(draft.names) ? draft.names : []).filter((n): n is string => typeof n === 'string' && n.trim() !== '' && plain(answer).includes(plain(n)));
  return names.find((n) => mentions(`${String(draft.headline)}\n${String(draft.caption)}`, n)) ?? null;
}
/** Words that say it was done together. "US" in capitals is the country. */
const WITH_OTHERS = /\b([Ww]e|[Oo]urs?|us|[Oo]urselves)\b/;
const wordCount = (text: string): number => text.trim().split(/\s+/).filter(Boolean).length;
const EMAIL = /[^\s@]+@[^\s@]+\.[a-z]{2,}/i;
const LINK = /https?:\/\/|www\.[a-z0-9-]+\.[a-z]{2,}/i;

/** Why a draft cannot be used, in a sentence the writer can act on; null when it can. */
export function problemWithPersonDraft(draft: RawDraft, assignment: PersonAssignment, profile: PersonProfile): string | null {
  if (typeof draft.caption !== 'string' || draft.caption.trim() === '') return 'the caption is empty';
  if (typeof draft.headline !== 'string' || draft.headline.trim() === '' || draft.headline.length > 45) return 'the headline must be 3 to 7 words and 45 characters at most';
  const caption = withoutDashes(draft.caption.trim());
  const words = wordCount(caption);
  if (assignment.story) {
    const problem = problemWithStory(caption, String(draft.headline), assignment.story, words);
    if (problem !== null) return problem;
    const named = namedPerson(draft, assignment.story.answer);
    if (named !== null) return `do not name "${named}": say who they are to the person instead`;
  } else if (words < 70) return `the caption has ${words} words; write 90 to 160 words`;
  else if (words > 190) return `the caption has ${words} words; cut it to at most 160`;
  // A story keeps the "we" the person told it with; a post from a plain line is about the person.
  if (!/\b(I|my|I'm|I've|me)\b/.test(caption) && !(assignment.story && WITH_OTHERS.test(caption))) return 'write it in the first person, as the person';
  // "We test it" must not become "I test it": that would claim the work of others.
  if (assignment.facts.some((f) => WITH_OTHERS.test(f.text)) && !WITH_OTHERS.test(caption) && !/\bteam\b/i.test(caption)) return 'the fact says "we" or "our": keep it, do not say the person did it alone';
  if (EMAIL.test(caption) || LINK.test(caption)) return 'no links or email addresses in the post';
  if (questionCount(caption) > 1) return 'ask at most one question';
  // What the person typed in the setup form steers the post; its wording is not something they would say out loud.
  if (/\b(want|like|hope) to be known for\b|\bmy (target )?audience\b|\bpersonal brand\b/i.test(caption)) return 'do not say what you want to be known for, who your audience is or that this is a personal brand: show it through the fact instead';
  // The rules the writer works under must never be heard in the post ("without adding a story that the fact does not contain").
  if (/\b(the|this|that|a|these|those) (given |listed |plain )?facts? (does|do|did|is|are|states?|says?|contains?|alone)\b|\bwithout (adding|inventing|claiming|making up)\b|\b(not|never|won't|will not) (add|invent|claim|make up) (a|an|any|more|anything)\b|\b(the|this) (line|fact) (given|above|itself)\b/i.test(caption)) return 'the caption talks about its facts or about not adding to them: say only what the person would say to a colleague';
  const selfTalk = metaCommentary(caption);
  if (selfTalk) return `do not talk about the post or its wording ("${selfTalk.slice(0, 80)}")`;
  const banned = profile.avoid.find((a) => mentions(`${String(draft.headline)}\n${caption}`, a));
  if (banned !== undefined) return `the person asked never to mention "${banned}"`;
  // The whole answer stands as one piece too: a story joins its sentences.
  const evidence = [...(assignment.story ? [`${assignment.story.line}. ${assignment.story.answer}`, assignment.story.answer] : []), ...assignment.facts.map((f) => f.text), assignment.topic ?? '', profile.role, profile.knownFor].filter((t) => t.trim() !== '');
  const violations = checkCopy({ headline: String(draft.headline), subline: '', caption }, evidence);
  if (violations.length > 0) return violations.slice(0, 3).map((v) => `${v.field} "${v.sentence.slice(0, 70)}" ${v.reason}`).join('; ');
  return null;
}

/** What a stranger would not understand in a story, or null. It only advises the writer: when the look itself fails, the story stands as it is. */
async function unclearTo(ai: AiConfig, caption: string, answer: string, fetchFn?: typeof fetch): Promise<string | null> {
  try {
    return await chatJson<string | null>({
      ai,
      system: 'You read a post on your phone. You know nothing about the writer or their trade, and you are quick to lose the thread.',
      user: `The post:
"""
${caption}
"""

What the writer had told us (they can add nothing else):
"""
${answer}
"""

Is there a sentence in the post where you ask "why are you telling me this?", or a step where you cannot tell why it happened, although what they told us makes it clear? Do not ask for more detail, for a lesson or for anything that is not in what they told us.
Return JSON only: {"unclear":"the one thing to make clear, at most 25 words"} or {"unclear":""} when the post can be followed.`,
      attempts: 1,
      ...(fetchFn ? { fetchFn } : {}),
      parse: (value) => {
        const unclear = (value as { unclear?: unknown } | null)?.unclear;
        if (typeof unclear !== 'string') throw new Error('"unclear" must be a text');
        return unclear.trim() === '' ? null : unclear.trim().slice(0, 240);
      },
    });
  } catch (error) {
    if (error instanceof BudgetError) throw error;
    return null;
  }
}

export interface WritePersonResult { posts: PersonPost[]; left: Array<{ id: string; reason: string }> }

/** Writes the stories and the other posts, each kind in a request of its own, and gives them back in the order they were asked for. */
export async function writePersonPosts(input: WritePersonInput): Promise<WritePersonResult> {
  const kinds = [input.assignments.filter((a) => a.story), input.assignments.filter((a) => !a.story)].filter((list) => list.length > 0);
  const done = await Promise.all(kinds.map((assignments) => writeOneKind({ ...input, assignments })));
  const place = new Map(input.assignments.map((a, i) => [a.id, i]));
  const inOrder = (a: { id: string }, b: { id: string }): number => (place.get(a.id) ?? 0) - (place.get(b.id) ?? 0);
  return { posts: done.flatMap((d) => d.posts).sort(inOrder), left: done.flatMap((d) => d.left).sort(inOrder) };
}

interface WritePersonInput { ai: AiConfig; profile: PersonProfile; assignments: readonly PersonAssignment[]; fetchFn?: typeof fetch }

/** Writes posts for the given assignments, asking again (up to three times) for any draft the checks turn back. */
async function writeOneKind(input: WritePersonInput): Promise<WritePersonResult> {
  let todo = [...input.assignments];
  const done = new Map<string, PersonPost>();
  const reasons = new Map<string, string>();
  for (let attempt = 0; attempt < 3 && todo.length > 0; attempt += 1) {
    const { system, user } = todo.some((a) => a.story) ? storyPrompt(input.profile, todo) : personPrompt(input.profile, todo);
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
    const checked = new Map(await Promise.all(todo.map(async (a): Promise<[string, { problem: string | null; unclear: string | null }]> => {
      const draft = answer.posts.find((d) => d.id === a.id);
      const problem = draft ? problemWithPersonDraft(draft, a, input.profile) : 'no post was written for this item';
      return [a.id, { problem, unclear: draft && problem === null && a.story && attempt < 2 ? await unclearTo(input.ai, String(draft.caption), a.story.answer, input.fetchFn) : null }];
    })));
    for (const a of todo) {
      const draft = answer.posts.find((d) => d.id === a.id);
      const { problem, unclear } = checked.get(a.id) as { problem: string | null; unclear: string | null };
      if (draft && problem === null) {
        done.set(a.id, {
          id: a.id,
          pillar: a.pillar,
          factIds: a.facts.map((f) => f.id),
          ...(a.story && careNote(draft.care) !== undefined ? { note: careNote(draft.care) as string } : {}),
          headline: withoutDashes(String(draft.headline).trim()),
          caption: withoutDashes(String(draft.caption).trim()),
          hashtags: (Array.isArray(draft.hashtags) ? draft.hashtags : []).filter((h): h is string => typeof h === 'string' && h.startsWith('#')).slice(0, 3),
        });
        // A true post is kept in hand while a clearer one is asked for.
        if (unclear !== null) {
          reasons.set(a.id, `a reader could not follow it: ${unclear}. Use only what is in the answer`);
          next.push(a);
        }
      } else {
        reasons.set(a.id, problem ?? 'no post was written for this item');
        next.push(a);
      }
    }
    todo = next;
  }
  return { posts: input.assignments.flatMap((a) => (done.has(a.id) ? [done.get(a.id) as PersonPost] : [])), left: todo.filter((a) => !done.has(a.id)).map((a) => ({ id: a.id, reason: reasons.get(a.id) ?? 'not written' })) };
}
