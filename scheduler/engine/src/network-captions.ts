/**
 * A caption for each network a post is written for. The main caption was written for Instagram; here one batched request writes the other networks' versions
 * from the same facts, and code checks every one with the checks the writer's own words go through (claim gate against the post's facts, the writing check, the
 * network's length and hashtag limits). The closing call to action line is added by code, never by the model, so a network never gets an invented link line.
 * A version that fails is asked for once more with the reasons; one that still fails is replaced by the main caption adapted to the network and marked `fallback`.
 */
import { NO_DASH_RULE, withoutDashes } from './no-dashes.ts';
import type { AiConfig } from './ai.ts';
import { checkCopy } from './copy-gate.ts';
import { checkCopyQuality } from './copy-quality.ts';
import { MAX_QUESTIONS, metaCommentary, questionCount, tidyPunctuation } from './caption-text.ts';
import { chatJson } from './llm.ts';
import { countWords, NETWORK_RULES, recommendedLengthText, type Network, type PostVariant, type PostVariants } from './networks.ts';

export interface CaptionPost {
  id: string;
  headline: string;
  /** The main caption as the writer made it, with its closing call to action line. */
  caption: string;
  hashtags: string[];
  /** The exact wording of the facts the post was written from. */
  facts: string[];
}

export interface CaptionReport {
  requested: number;
  written: number;
  retried: number;
  fallback: Array<{ postId: string; network: Network; reason: string }>;
}

const SYSTEM = `You write social media captions for a business from facts. For each post and each network listed you get the post's headline, the main caption and the exact facts it rests on. Write one caption per post and network.
Rules: use only what the facts state; do not add numbers, prices, guarantees, awards, statistics or comparisons the facts do not state; say the same thing the headline says, in the voice of the network; do not repeat the headline word for word; do not repeat yourself inside the caption; do not write a call to action, a web address or hashtags in the caption text (they are added separately); write plain sentences. For each caption also give hashtags (a list of #tags, each one word) within the network's limit, an empty list when the limit is 0.
${NO_DASH_RULE}
Return JSON only: {"captions":[{"postId":"...","network":"...","caption":"...","hashtags":["#..."]}]}`;

/** The closing line of a caption: the last paragraph that is not hashtags. For Instagram it ends "(link in bio)"; other networks can carry the address itself. */
function closingLine(caption: string): string {
  const lines = caption.split(/\n+/).map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'));
  return lines.at(-1) ?? '';
}
const bodyOf = (caption: string): string => caption.split(/\n+/).map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#')).slice(0, -1).join('\n\n');
const withCta = (network: Network, body: string, cta: string): string => {
  const line = NETWORK_RULES[network].linkInBio ? cta : cta.replace(/\s*\(link in bio\)\s*/i, '').trim();
  return [tidyPunctuation(body.trim()), line].filter((p) => p !== '').join('\n\n');
};

function tags(raw: unknown, max: number): string[] | undefined {
  if (!Array.isArray(raw) || !raw.every((h) => typeof h === 'string' && /^#\S+$/.test(h))) return undefined;
  return raw.length <= max ? (raw as string[]) : (raw as string[]).slice(0, max);
}

interface Draft { postId: string; network: Network; caption: string; hashtags: string[] }

function parseDrafts(value: unknown, posts: readonly CaptionPost[], networks: readonly Network[]): Draft[] {
  const list = (value as { captions?: unknown }).captions;
  if (!Array.isArray(list)) throw new Error('"captions" must be a list');
  return list.flatMap((entry): Draft[] => {
    const e = entry as { postId?: unknown; network?: unknown; caption?: unknown; hashtags?: unknown };
    if (typeof e.postId !== 'string' || !posts.some((p) => p.id === e.postId) || typeof e.network !== 'string' || !(networks as readonly string[]).includes(e.network) || typeof e.caption !== 'string') return [];
    const network = e.network as Network;
    const hashtags = tags(e.hashtags, NETWORK_RULES[network].maxHashtags);
    return hashtags ? [{ postId: e.postId, network, caption: e.caption.trim(), hashtags }] : [];
  });
}

/** Why a draft cannot be used, or undefined when it can. */
/** The fewest characters a caption should have for a network with no word range (Google): most of the way to the low end of its aim. */
export const minCaptionFor = (network: Network): number => Math.round(NETWORK_RULES[network].recommended.min * 0.6);

/** `minimum` is asked for only while another try is left; the last try takes what it gets, so a business with few facts still gets a caption. A caption over its network's word range is always sent back. */
function problemWith(draft: Draft, post: CaptionPost, minimum = false): string | undefined {
  const rules = NETWORK_RULES[draft.network];
  if (draft.caption === '') return 'the caption is empty';
  const words = rules.words;
  // A network with a word range is held to it first, in words, which is what the writer counts; the character limit below is the safety net.
  if (words) {
    const count = countWords(draft.caption);
    if (count > words.max) return `the caption is too long for ${draft.network}: ${count} words; it must be between ${words.min} and ${words.max} words, so cut it to at most ${words.max}`;
    if (minimum && count < words.min) return `the caption is too short for ${draft.network}: ${count} words; it must be between ${words.min} and ${words.max} words, so say more about what the facts state and use nothing the facts do not state`;
  }
  if (draft.caption.length > rules.maxCaption - 140) return `the caption is too long for ${draft.network}; keep it under ${rules.maxCaption - 140} characters`;
  const quality = checkCopyQuality({ headline: post.headline, caption: draft.caption });
  if (quality) return quality;
  if (!words && minimum && draft.caption.length < minCaptionFor(draft.network)) {
    return `the caption is too short for ${draft.network}: ${draft.caption.length} characters; write at least ${minCaptionFor(draft.network)} (aim for ${recommendedLengthText(draft.network)}), saying more about what the facts state and using nothing the facts do not state`;
  }
  const violations = checkCopy({ headline: post.headline, subline: '', caption: draft.caption }, post.facts);
  if (violations.length > 0) return `it says something the facts do not support: ${violations.map((v) => `"${v.sentence.slice(0, 80)}" ${v.reason}`).join('; ')}`;
  return undefined;
}

async function ask(ai: AiConfig, posts: readonly CaptionPost[], wanted: ReadonlyArray<{ postId: string; network: Network; note?: string }>, fetchFn?: typeof fetch): Promise<Draft[]> {
  const networks = [...new Set(wanted.map((w) => w.network))];
  const user = `Networks and what each takes:\n${networks.map((n) => `- ${n}: ${NETWORK_RULES[n].voice}. Aim for ${recommendedLengthText(n)}; most readers stop after the first line or two, so the hook comes first. At most ${NETWORK_RULES[n].maxHashtags} hashtags.`).join('\n')}\n\nWrite these captions:\n${JSON.stringify(wanted.map((w) => {
    const post = posts.find((p) => p.id === w.postId) as CaptionPost;
    return { postId: w.postId, network: w.network, headline: post.headline, mainCaption: bodyOf(post.caption), facts: post.facts, ...(w.note ? { fixThis: w.note } : {}) };
  }), null, 2)}`;
  return chatJson({ ai, ...(fetchFn ? { fetchFn } : {}), system: SYSTEM, user, parse: (value) => parseDrafts(value, posts, networks) });
}

export async function writeNetworkCaptions(input: { ai: AiConfig; posts: readonly CaptionPost[]; networks: readonly Network[]; fetchFn?: typeof fetch; /** Ask for the minimum length (minCaptionFor) on the first tries; the real runs do, tests with short stand-in captions do not. */ minCaptions?: boolean }): Promise<{ variants: Record<string, PostVariants>; report: CaptionReport }> {
  const { ai, posts, fetchFn } = input;
  const networks = input.networks.filter((n) => n !== 'instagram');
  const variants: Record<string, PostVariants> = {};
  const report: CaptionReport = { requested: posts.length * input.networks.length, written: 0, retried: 0, fallback: [] };
  const ctaOf = (post: CaptionPost): string => closingLine(post.caption);
  // Instagram is the main caption as it stands.
  if (input.networks.includes('instagram')) for (const post of posts) { (variants[post.id] ??= {}).instagram = { caption: post.caption.trim(), hashtags: post.hashtags.slice(0, NETWORK_RULES.instagram.maxHashtags) }; report.written += 1; }
  let wanted = posts.flatMap((p) => networks.map((network) => ({ postId: p.id, network } as { postId: string; network: Network; note?: string })));
  // The post writer accepts a short caption on its last try, so one far under Instagram's range is written out here from the same facts. It replaces the kept one only if it is longer.
  const range = NETWORK_RULES.instagram.words;
  if (input.minCaptions === true && range && input.networks.includes('instagram')) {
    for (const post of posts) {
      const count = countWords(bodyOf(post.caption));
      if (count < range.min) wanted.push({ postId: post.id, network: 'instagram', note: `the caption is only ${count} words; write it between ${range.min} and ${range.max} words, saying more about what the facts state, asking no more than ${MAX_QUESTIONS} questions, and using nothing the facts do not state` });
    }
  }
  const failed = new Map<string, string>();
  for (let attempt = 0; attempt < 3 && wanted.length > 0; attempt += 1) {
    const drafts = await ask(ai, posts, wanted, fetchFn);
    const next: typeof wanted = [];
    for (const w of wanted) {
      const post = posts.find((p) => p.id === w.postId) as CaptionPost;
      const draft = drafts.find((d) => d.postId === w.postId && d.network === w.network);
      let problem = draft ? problemWith(draft, post, input.minCaptions === true && attempt < 2) : 'no caption was written';
      if (draft && !problem && w.network === 'instagram') {
        if (questionCount(draft.caption) > MAX_QUESTIONS) problem = `ask at most ${MAX_QUESTIONS} questions`;
        else if (metaCommentary(draft.caption)) problem = 'speak to the reader, never about the post or its wording';
        else if (countWords(draft.caption) <= countWords(bodyOf(post.caption))) problem = 'it is no longer than the caption it replaces';
      }
      if (draft && !problem) {
        (variants[w.postId] ??= {})[w.network] = { caption: withoutDashes(withCta(w.network, draft.caption, ctaOf(post))), hashtags: draft.hashtags };
        if (w.network !== 'instagram') report.written += 1;
        failed.delete(`${w.postId}|${w.network}`);
      } else {
        failed.set(`${w.postId}|${w.network}`, problem ?? 'no caption was written');
        next.push({ ...w, note: problem ?? 'write this caption' });
      }
    }
    if (attempt === 0 && next.length > 0) report.retried = next.length;
    wanted = next;
  }
  // Whatever still fails is the main caption adapted to the network: marked, so the owner can see it and change it.
  for (const w of wanted) {
    // Instagram already has its caption; one that could not be lengthened stays as it was.
    if (w.network === 'instagram') continue;
    const post = posts.find((p) => p.id === w.postId) as CaptionPost;
    const rules = NETWORK_RULES[w.network];
    const variant: PostVariant = { caption: withoutDashes(withCta(w.network, bodyOf(post.caption), ctaOf(post))), hashtags: post.hashtags.slice(0, rules.maxHashtags), fallback: true };
    (variants[w.postId] ??= {})[w.network] = variant;
    report.fallback.push({ postId: w.postId, network: w.network, reason: failed.get(`${w.postId}|${w.network}`) ?? 'no caption was written' });
  }
  return { variants, report };
}
