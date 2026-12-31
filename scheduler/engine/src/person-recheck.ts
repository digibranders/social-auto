/**
 * What a change to a person's own material means for posts already written from it. A line they corrected or removed, a word they no longer want used or a link they replaced may still
 * stand in a post that is waiting. Such a post goes back to undecided with a note, so it cannot be drawn by accident with the old words; a post already sent to be drawn is only named,
 * since its words were approved or are being looked at with its picture, and taking it down is the person's choice.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CopyStage, postLocked, type CopyPost } from './copy-stage.ts';
import { personFacts, type PersonRecord, linksOf } from './person-store.ts';
import { mentions } from './person-writer.ts';

export interface AffectedPosts {
  /** How many waiting posts were put back to undecided. */
  waiting: number;
  /** Posts to come that are already drawn and still carry the old words. */
  drawn: Array<{ headline: string; date: string }>;
}

const NOTE = {
  line: 'You changed or removed a line this post came from. Read it again before you keep it.',
  avoid: 'This post uses a word you asked us not to mention. Change it before you keep it.',
  link: 'This post has your old link. Change it before you keep it.',
} as const;

/** The facts each post of a batch was written from; none when the plan cannot be read. */
function factsByPost(brandDir: string, planFile: string): Map<string, string[]> {
  try {
    const plan = JSON.parse(readFileSync(join(brandDir, planFile), 'utf8')) as { posts?: Array<{ id?: unknown; factIds?: unknown }> };
    return new Map((plan.posts ?? []).flatMap((p) => (typeof p.id === 'string' && Array.isArray(p.factIds) ? [[p.id, p.factIds.filter((f): f is string => typeof f === 'string')] as const] : [])));
  } catch {
    return new Map();
  }
}

/** The ids a line has had since a post was written from it: its own, and those of every correction after it. A line put back as it was leads round in a circle, so each id is followed once. */
function everyIdOf(ids: readonly string[], became: Readonly<Record<string, string[]>>): Set<string> {
  const all = new Set(ids);
  for (const id of all) for (const next of became[id] ?? []) all.add(next);
  return all;
}

/** Follows a change from `before` to `after` into the posts that are not out yet. `today` is the day in India time (YYYY-MM-DD). */
export function recheckPosts(input: { brandDir: string; brand: string; before: PersonRecord; after: PersonRecord; today: string }): AffectedPosts {
  const usable = (record: PersonRecord): Set<string> => new Set(personFacts(record).filter((f) => f.status === 'usable').map((f) => f.id));
  const still = usable(input.after);
  const gone = new Set([...usable(input.before)].filter((id) => !still.has(id)));
  const had = new Set(input.before.profile.avoid.map((a) => a.toLowerCase()));
  const avoid = input.after.profile.avoid.filter((a) => !had.has(a.toLowerCase()));
  const kept = linksOf(input.after.profile);
  const links = linksOf(input.before.profile).filter((link) => !kept.includes(link));
  const affected: AffectedPosts = { waiting: 0, drawn: [] };
  if (gone.size === 0 && avoid.length === 0 && links.length === 0) return affected;

  const stage = new CopyStage(input.brandDir, input.brand);
  for (const batch of stage.list()) {
    if (batch.closedAt) continue;
    const facts = factsByPost(input.brandDir, batch.planFile);
    const noteFor = (post: CopyPost): string | null => {
      const text = [post.headline, post.caption, ...Object.values(post.captions ?? {}).map((c) => c.text)].join('\n');
      if (avoid.some((word) => mentions(text, word))) return NOTE.avoid;
      if ([...everyIdOf(facts.get(post.postId) ?? [], input.before.became ?? {})].some((id) => gone.has(id))) return NOTE.line;
      // Whole addresses only: github.com/asha is not in github.com/asha/orders.
      return text.split(/\s+/).some((word) => links.includes(word)) ? NOTE.link : null;
    };
    const notes: Record<string, string> = {};
    for (const post of batch.posts) {
      if (post.state === 'dropped' || (post.date !== undefined && post.date < input.today)) continue;
      const note = noteFor(post);
      if (note === null) continue;
      if (!postLocked(batch, post)) notes[post.postId] = note;
      else if (post.state === 'kept') affected.drawn.push({ headline: post.headline, date: post.date ?? '' });
    }
    if (Object.keys(notes).length > 0) affected.waiting += stage.askAgain(batch.planFile, notes);
  }
  return affected;
}
