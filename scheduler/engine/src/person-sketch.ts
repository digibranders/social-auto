/**
 * The picture of a personal post: a painting of the thing the post is about, in the state that tells its point, filling the whole picture. A short line of the post is lettered into it, read back and compared word by word; the thing itself may carry a word of the post too, such as a button. It is always plainly an illustration, never made to
 * look like a photograph, because a reader would take that for the person's own workplace. Every person has one way of painting that stays theirs, so their posts belong together and two people do
 * not look alike; the view and the light change from post to post. When the paintings do not pass the look over them, a plain layout of the post's own words stands in, set by code and checked.
 * It stands in for the picture call of the normal pipeline, as the local placeholder does.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { generateScene, type AiConfig } from './ai.ts';
import type { CreativeDeps } from './ai-creative-pipeline.ts';
import { captureSettled } from './chrome-render.ts';
import { escapeHtml, type PlannedPost } from './content.ts';
import { defaultHeadlineGate } from './headline-gate.ts';
import { chatJson } from './llm.ts';
import type { PictureShape } from './networks.ts';
import { placeholderEnabled, placeholderReview, textsOfPrompt } from './placeholder-pictures.ts';
import { BudgetError } from './paid-ledger.ts';
import { pngToJpeg } from './png-to-jpeg.ts';

export const SKETCH_SHAPE: PictureShape = { shape: 'square', width: 1080, height: 1080 };
const USED_FILE = 'sketches.json';

export type Sketch =
  | { kind: 'contrast'; before: string; after: string }
  | { kind: 'figures'; items: Array<{ figure: string; label: string }> }
  | { kind: 'crossed'; out: string; instead: string }
  | { kind: 'said'; words: string; who: string }
  | { kind: 'scene'; subject: string; scene: string; label: string; /** The few words lettered large on the painting. */ line: string };
const KINDS = ['scene', 'contrast', 'figures', 'crossed', 'said'] as const;
type Kind = (typeof KINDS)[number];
/** What stands in when there is no painting. A quote card looks like an advertisement, so it is never chosen, only left when nothing else can be made. */
const LAYOUTS: readonly Kind[] = ['contrast', 'figures', 'crossed'];
/** How many paintings are bought for one picture at most. */
const PAINTINGS = 3;

/** Words that join others and claim nothing. */
const JOINING = new Set('a after an and are as at be been before but by did do for from had has have he her his i in into is it its my no not now of off on one or our out she so than that the their them then there they this to too up us was we were what when who with you your'.split(' '));
const flat = (text: string): string => text.normalize('NFKC').replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim().toLowerCase();
const wordsOf = (text: string): string[] => flat(text).match(/[\p{L}\p{N}]+(?:[.,:'-][\p{L}\p{N}]+)*/gu) ?? [];

/** The longest text of each place. A label of a layout and the label painted on a thing share a name, so the painted one is held to its own length below. */
const LIMIT: Record<string, number> = { before: 60, after: 60, figure: 12, label: 42, out: 130, instead: 70, words: 120, who: 30, subject: 40, scene: 420, line: 48 };
const PAINTED_LABEL = 24;

/** Every text of a drawing with the name of its place, or null when the answer has not the shape of one. */
function textsOf(value: unknown): Array<[string, string]> | null {
  if (typeof value !== 'object' || value === null) return null;
  const s = value as Record<string, unknown>;
  const pick = (...names: string[]): Array<[string, string]> => names.map((n) => [n, typeof s[n] === 'string' ? (s[n] as string) : '']);
  const items = Array.isArray(s['items']) ? (s['items'] as unknown[]) : [];
  switch (s['kind']) {
    case 'contrast': return pick('before', 'after');
    case 'crossed': return pick('out', 'instead');
    case 'said': return pick('words', 'who');
    case 'scene': return pick('subject', 'scene', 'label', 'line');
    case 'figures': return items.flatMap((i): Array<[string, string]> => { const o = (i ?? {}) as Record<string, unknown>; return [['figure', typeof o['figure'] === 'string' ? o['figure'] : ''], ['label', typeof o['label'] === 'string' ? o['label'] : '']]; });
    default: return null;
  }
}

const PEOPLE = /\b(person|people|man|men|woman|women|girl|boy|child|children|kids?|baby|face|faces|hands?|fingers?|crowd|portrait|selfie)\b/i;

/** Things named after a part of a person, and a scene that says nobody is there. */
const NOBODY = /\bface[- ](up|down|upwards?|downwards?)\b|\b(clock|watch)('s)? (faces?|hands?)\b|\b(?:its|the) hands (?:at|on|near|past)\b|\bhand[- ](towels?|written|made|tools?|bells?|carts?|trucks?|soap|bags?)\b|\bby hand\b|\b(no|without)( \w+)? (people|person|hands?|faces?)\b/gi;

/** Words that point back at something said before, which a line standing alone does not have. */
const LEANS = /^(so|and|but|then|after that|because)\b|\b(it|he|she|him|they|them|this|those|these|that (one|night|day|time|week|afternoon|morning))\b/i;

/** Words that take in everybody or every time. */
const SWEEPING = /\b(everyone|everybody|everything|nobody|no one|nothing|always|never|all|every|none)\b/i;

/** Why a drawing cannot be used, in a sentence the model can act on; null when it can. */
export function problemWithSketch(value: unknown, caption: string): string | null {
  const texts = textsOf(value);
  if (texts === null) return `"kind" must be one of: ${KINDS.join(', ')}`;
  const { kind } = value as Sketch;
  if (kind === 'figures' && (texts.length < 2 || texts.length > 6)) return 'give one to three figures';
  const said = new Set(wordsOf(caption));
  for (const [place, text] of texts) {
    if (kind === 'scene' && place === 'label') {
      if (text.trim() === '') continue;
      if (text.length > PAINTED_LABEL) return `"${text.slice(0, 40)}" is too long to be painted: at most ${PAINTED_LABEL} characters`;
    }
    if (text.trim() === '') return `"${place}" is missing`;
    if (text.length > (LIMIT[place] ?? 60)) return `"${text.slice(0, 40)}" is too long: at most ${LIMIT[place]} characters`;
    if (place === 'figure' && !/\d/.test(text)) return `"${text}" is not a figure`;
    if (place === 'line' && (wordsOf(text).length < 3 || wordsOf(text).length > 9)) return 'write the line in 3 to 9 words';
    if (place === 'line' && LEANS.test(text.trim())) return `"${text}" says nothing to someone who has not read the post: name the thing itself instead of "${LEANS.exec(text.trim())?.[0]}"`;
    if (place === 'line') {
      // "Each of the 3 people" must not become "everyone": such a word stands only where the post says the same thing in the same words.
      const all = SWEEPING.exec(text)?.[0];
      if (all !== undefined && !` ${wordsOf(caption).join(' ')} `.includes(` ${wordsOf(text).join(' ')} `)) return `"${all.toLowerCase()}" says more than the post does: say who or how many, or use the post's own sentence`;
    }
    if (place === 'scene') {
      // The scene is told to the picture model and never printed; it has to show what the post is about, with nobody in it.
      const someone = PEOPLE.exec(text.replace(NOBODY, ''))?.[0];
      if (someone !== undefined) return `"${someone}" is a person or a part of one: describe only the place and the things, without that word`;
      const { subject } = value as { subject: string };
      const shown = new Set(wordsOf(text));
      if (!wordsOf(subject).some((w) => !JOINING.has(w) && shown.has(w))) return `the scene must show "${subject}", in that word`;
      continue;
    }
    const strange = wordsOf(text).find((w) => !said.has(w) && !JOINING.has(w));
    if (strange !== undefined) return `"${strange}" is not in the post: use only its own words and figures`;
  }
  // A bare "5" says nothing beside "12 days".
  if ((kind === 'contrast' || kind === 'crossed') && texts.some(([, text]) => !/\p{L}{2}/u.test(text))) return 'say what each figure counts: "5 days", not "5"';
  if (kind === 'said' && !flat(caption).includes(flat((value as { words: string }).words))) return 'the words someone said must stand in the post exactly like that';
  return null;
}

/** Quiet grounds with dark ink, and one colour for the mark a pen would make. */
const LOOKS = [
  { ground: '#ffffff', ink: '#1d2733', soft: '#75808c', pen: '#c2412d' },
  { ground: '#e9eff6', ink: '#16283f', soft: '#637790', pen: '#b5421f' },
  { ground: '#eaf2ea', ink: '#1a2f22', soft: '#66806f', pen: '#a93a2a' },
  { ground: '#23344d', ink: '#ffffff', soft: '#a9bad1', pen: '#ffc865' },
  { ground: '#f7e9c8', ink: '#33270f', soft: '#86733f', pen: '#b03a22' },
  { ground: '#f3e6ea', ink: '#3a1b28', soft: '#8b6473', pen: '#b02a4f' },
] as const;

/** Text sized to its length, so a short line is large and a long one still fits. */
const sized = (text: string, big: number, small: number): number => Math.round(Math.max(small, big - Math.max(0, text.length - 10) * ((big - small) / 60)));
const line = (text: string, big: number, small: number, cls = ''): string => `<p class="${cls}" style="font-size:${sized(text, big, small)}px">${escapeHtml(text)}</p>`;
const ARROW = '<svg class="arrow" viewBox="0 0 90 170"><path d="M44 8C52 52 34 92 45 154M18 122c10 8 20 20 27 33 6-14 14-25 27-35"/></svg>';

function bodyOf(sketch: Sketch): string {
  switch (sketch.kind) {
    case 'contrast': return `${line(sketch.before, 92, 54, 'soft')}${ARROW}${line(sketch.after, 128, 66)}`;
    case 'figures': return sketch.items.map((i, n) => `<div class="fig${n === sketch.items.length - 1 ? ' last' : ''}"><b>${escapeHtml(i.figure)}</b><span>${escapeHtml(i.label)}</span></div>`).join('');
    case 'crossed': return `<p class="out" style="font-size:${sized(sketch.out, 76, 44)}px"><s>${escapeHtml(sketch.out)}</s></p>${line(sketch.instead, 124, 66)}`;
    case 'said': return `${line(sketch.who === '' ? sketch.words : `“${sketch.words.replace(/^["“]|["”]$/g, '')}”`, 124, 62)}<p class="who">${escapeHtml(sketch.who)}</p>`;
    case 'scene': return '';
  }
}

/** A painting fills the whole picture; its line is painted in it, so nothing is set over it. */
const paintedHtml = (painting: string): string => `<!doctype html><html><head><meta charset="utf-8"><style>
*{margin:0;padding:0}html,body{width:1080px;height:1080px;overflow:hidden}img{display:block;width:1080px;height:1080px;object-fit:cover}
</style></head><body><img src="${escapeHtml(painting)}" alt=""></body></html>`;

/** The page of a layout. `seed` picks its colours. Everything that does not fit is made smaller together by the page itself. */
export function sketchHtml(sketch: Sketch, seed: string): string {
  const look = LOOKS[(createHash('sha256').update(seed).digest()[0] ?? 0) % LOOKS.length] ?? LOOKS[0];
  return `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0;padding:0}html,body{width:1080px;height:1080px;overflow:hidden;background:${look.ground};color:${look.ink};font-family:Inter,"Helvetica Neue",Arial,"Noto Sans","Noto Sans Devanagari",sans-serif}
main{width:1080px;height:1080px;padding:110px;display:flex;align-items:center}#fit{width:100%;transform-origin:left center}
p,li,b,span{line-height:1.16;letter-spacing:-.015em;font-weight:600;overflow-wrap:break-word;text-wrap:balance}.soft{color:${look.soft}}.pen,.who{color:${look.pen}}.who{font-size:46px;margin-top:44px}
svg path{fill:none;stroke:${look.pen};stroke-width:7;stroke-linecap:round;stroke-linejoin:round}.arrow{display:block;width:78px;height:148px;margin:34px 0 34px 14px}
.fig{display:flex;align-items:baseline;gap:34px;margin:26px 0;color:${look.soft}}.fig b{font-size:170px;line-height:1;font-weight:700;letter-spacing:-.04em;flex:none}.fig span{font-size:50px}.fig.last b{color:${look.pen}}.fig.last span{color:${look.ink}}
.out{color:${look.soft};line-height:1.35;margin-bottom:64px}.out s{text-decoration-color:${look.pen};text-decoration-thickness:6px}
</style></head><body><main><div id="fit">${bodyOf(sketch)}</div></main><script>
var f=document.getElementById('fit'),r=Math.min(1,860/f.scrollHeight,860/f.scrollWidth);if(r<1)f.style.transform='scale('+r+')';
</script></body></html>`;
}

const firstSentence = (caption: string): string => (caption.trim().split(/\n|(?<=[.!?])\s/)[0] ?? '').trim();
const captionOf = (post: PlannedPost): string => post.variants?.linkedin?.caption ?? post.caption;

function readUsed(brandDir: string): Record<string, string[]> {
  try {
    const raw = JSON.parse(readFileSync(join(brandDir, USED_FILE), 'utf8')) as Record<string, string[]>;
    return typeof raw === 'object' && raw !== null ? raw : {};
  } catch {
    return {};
  }
}
function remember(brandDir: string, postId: string, kind: string): void {
  if (!existsSync(brandDir)) return;
  const used = readUsed(brandDir);
  const file = join(brandDir, USED_FILE);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ ...used, [postId]: [...(used[postId] ?? []), kind] }, null, 2)}\n`);
  renameSync(temp, file);
}

async function chooseLayout(ai: AiConfig, caption: string, tried: readonly string[], fetchFn?: typeof fetch): Promise<Sketch> {
  const shown = new Set(tried);
  const forms: Record<Exclude<Kind, 'scene'>, string> = {
    crossed: '{"kind":"crossed","out":"...","instead":"..."}: only for a story about words: something written one way, crossed out, and what replaced it',
    contrast: '{"kind":"contrast","before":"...","after":"..."}: how it was and how it became, only when the two sides make sense to someone who knows nothing else',
    figures: '{"kind":"figures","items":[{"figure":"64","label":"dishes"}]}: two or three figures of the post that tell the story together, each with 1 to 5 words saying what it counts',
    said: '{"kind":"said","words":"...","who":"..."}: a line someone says in the post, exactly as it stands there, and who said it, when that line is the whole story',
  };
  try {
    return await chatJson<Sketch>({
      ai,
      system: 'You choose the picture that goes under a person\'s own post, as a friend with a notebook would. The words on it are taken from the post; you never write new ones.',
      user: `The post:
"""
${caption}
"""

Choose one:
${LAYOUTS.map((k) => `- ${forms[k as Exclude<Kind, 'scene'>]}`).join('\n')}

Every text uses only words and figures that stand in the post, in the same form, starts with a capital letter unless it is a figure, and is clear to someone who has not read the post. The picture should make them want to read it, not give the end away.${shown.size > 0 ? `\nThe person asked for a different picture than these: ${[...shown].join('; ')}. Choose another kind.` : ''}

Return only the JSON of your choice.`,
      attempts: 3,
      ...(fetchFn ? { fetchFn } : {}),
      parse: (value) => {
        const problem = problemWithSketch(value, caption);
        if (problem !== null) throw new Error(problem);
        const sketch = value as Sketch;
        if (!LAYOUTS.includes(sketch.kind)) throw new Error(`choose one of: ${LAYOUTS.join(', ')}`);
        if (shown.has(nameOf(sketch))) throw new Error('that is the picture the person did not want: choose another');
        return sketch;
      },
    });
  } catch (error) {
    if (error instanceof BudgetError) throw error;
    // The post's own first sentence is always true to it.
    return { kind: 'said', words: firstSentence(caption), who: '' };
  }
}
/** How a picture is remembered, so the next one is another: a layout by its kind, a painting by its scene. */
const nameOf = (sketch: Sketch): string => (sketch.kind === 'scene' ? `a painting of ${sketch.scene}` : sketch.kind);

const pickBy = <T>(seed: string, list: readonly T[]): T => list[(createHash('sha256').update(seed).digest()[0] ?? 0) % list.length] as T;

type Scene = Extract<Sketch, { kind: 'scene' }>;

/** Ways of painting. A person keeps one, as an illustrator keeps a hand. */
const HANDS = [
  'Gouache on rough paper: opaque matte paint, broad visible brushstrokes, simplified shapes, slightly uneven edges.',
  'Cut paper collage: flat pieces of matte coloured paper with scissor-cut edges, thin real shadows between the layers, few pieces and no small detail.',
  'Loose ink line with watercolour washes: a quick confident line that does not close every shape, transparent pools of colour, some paper left bare inside the scene.',
  'Soft pastel on toned paper: chalky strokes side by side, dense colour in the light, the grain of the paper showing in the shadows.',
  'A linocut print in three inks: carved marks, large flat shapes, a slightly uneven layer of ink.',
  'Oil sketch on board: thick quick strokes, few colours mixed on the board, edges lost in the shadows.',
] as const;
/** Ways of lettering. This too stays with the person. */
const LETTERS = ['in plain heavy brush capitals', 'in a warm upright serif, as on an old book cover', 'in rounded, slightly uneven lower and upper case', 'in narrow tall letters, as on a theatre poster'] as const;
const VIEWS = ['Seen close, from just above, the thing large and cut by the edge of the picture.', 'Seen low, at the height of the table, the thing large in front.', 'Seen straight from above, the thing in the middle.', 'Seen from a few steps away, the thing in full light against a quiet background.'] as const;

const paintPrompt = ({ scene, label, line }: Scene, person: string, post: string): string => `An illustration for a magazine story, painted to the very edges of the picture. ${pickBy(`hand:${person}`, HANDS)}
Scene: ${scene.trim().replace(/[.\s]+$/, '')}.
${pickBy(`view:${post}`, VIEWS)} One clear thing to look at, filling about half of the picture and understood in a second on a small phone, and calm around it. Clear daylight colours with real contrast, never murky or brown all over. Four or five colours that belong to this subject and this hour of the day; not the usual blue and orange. It must be plain that a person made it by hand: never like a photograph or a 3D render, no cinematic light, no shine, no glow.
Hand-lettered large into the same painting, ${pickBy(`letters:${person}`, LETTERS)}: "${line.trim()}". Exactly these words, once, spelled just so, on two or three lines, taking up about a third of the picture in its calmest part, with strong contrast to what is behind them and well inside the edges. They belong to the picture; no box, no banner and no frame around them.
Nobody in it: no people, no faces, no hands. ${label.trim() === '' ? 'No other words, letters or numbers anywhere' : `Besides that, only "${label.trim()}" is written, once, on the thing it belongs to`}; everything else that could carry writing has plain strokes or flat blocks of colour instead. No signs and no logos.`;

/** The scene to paint, or null when none could be thought of that keeps to the post. */
async function chooseScene(ai: AiConfig, caption: string, tried: readonly string[], fetchFn?: typeof fetch): Promise<Scene | null> {
  try {
    return await chatJson<Scene>({
      ai,
      system: 'You tell an illustrator what to paint for a person\'s own short story. You paint what the story is about, with real things, never a symbol and never a side detail.',
      user: `The story:
"""
${caption}
"""

First find the main point: what went wrong, was found out or was changed. "subject" is the one thing that point is about, in the post's own words. Someone or something that only appears along the way is not the subject: when a pay button failed while a customer was buying a cake, the subject is the pay button and never the cake.

Then say what to paint: the subject, large, in the very state that tells the main point. A person who reads the post and then looks must see at once why this picture is there. Say how it looks, one other thing that helps to understand it, and the place and light around it. 25 to 55 words, only what an eye can see.
- Show the problem or the change itself, not the room it happened in: the thing stuck, greyed out, blocked, crossed out, left over, the only one missing.
- When the subject is on a screen, paint the phone or the laptop from the front with that one thing on it, very large and simple, as flat painted shapes: a button, a page, a list. Never a whole screen full of small things, never code.
- When the point is an idea with no thing of its own, take the real thing the people in the story used or changed because of it.
- "line" is lettered large on the picture and stops someone who is scrolling: 3 to 9 words, 48 characters at most, made only of words and figures of the post, saying the main point in a way that is true to it and makes them want to read on, such as "The button did nothing for 4 seconds". It is read before the post, by someone who knows nothing: it names the thing ("Everyone filled in the checklist", never "After that night, everyone filled it"). It is a whole thought with its own capital letter, not a title, not a lesson, not a question to the reader.
- "label" is what is written on the subject itself, one to three words of the post, only when the subject cannot be understood without it, such as the word on a button, and only when it is not in the line already; otherwise "".
- Nothing may go against the story. The country and the place are those of the story; when it does not say, leave them open. Never charts, icons, gears, light bulbs, puzzle pieces, arrows, ladders or handshakes.
- Do not paint anything that was wrong with a patient, a student or a client.
- A list, a form, a book or a binder only when the story is about that paper.
- No filler: no mug, pencil, plant, laptop or empty chair unless the story names it.
- Nobody is in it, and nothing else is written in it. Do not mention the line in the scene.${tried.length > 0 ? `\nIt must be a different scene than: ${tried.join('; ')}.` : ''}

Return only JSON: {"kind":"scene","subject":"...","scene":"...","label":"","line":"..."}`,
      attempts: 3,
      ...(fetchFn ? { fetchFn } : {}),
      parse: (value) => {
        if ((value as { kind?: unknown } | null)?.kind !== 'scene') throw new Error('"kind" must be "scene"');
        const problem = problemWithSketch(value, caption);
        if (problem !== null) throw new Error(problem);
        return value as Scene;
      },
    });
  } catch (error) {
    if (error instanceof BudgetError) throw error;
    console.log(`    no scene to paint: ${error instanceof Error ? error.message.slice(0, 200) : 'unknown'}`);
    return null;
  }
}

/**
 * One look at a painting before it is used. It is judged against the post and not against the scene that was asked for: a well painted cake is still wrong under a post about a pay button.
 * Null when it can be used.
 */
export async function paintingProblem(ai: AiConfig, caption: string, { line, label }: Pick<Scene, 'line' | 'label'>, picture: string, fetchFn?: typeof fetch): Promise<string | null> {
  const keys = ['people', 'logo', 'photo', 'broken', 'lineTrue', 'fits'] as const;
  const seen = await chatJson({
    ai, images: [picture],
    system: 'You are the picture editor of a magazine. You are strict, and you say only what you see.',
    user: `First look at the picture alone. Then read the post it is meant for:
"""
${caption}
"""

Return JSON only: {"looksLike":"what someone who has not read the post would say this picture is about, at most 12 words","mainPoint":"what went wrong, was found out or was changed in the post, at most 12 words","texts":["every word or number that can be read in the picture, as it is spelled"],"people":true or false (a person, a face or a hand),"logo":true or false,"photo":true or false (someone could take it for a photograph),"broken":true or false (an object that could not exist or is badly wrong, or words that are cut off or hard to read),"lineTrue":true or false (the large words say something the post says, and someone who has not read the post understands what they are about, with the help of the picture),"fits":true or false}
"fits" is true only when the picture shows the thing the main point is about, so a reader sees at once why it is there. It is false when it shows only something mentioned along the way, only the place, or something that would suit many other posts just as well.`,
    ...(fetchFn ? { fetchFn } : {}),
    parse: (value) => {
      const v = value as Record<string, unknown>;
      for (const key of keys) if (typeof v[key] !== 'boolean') throw new Error(`"${key}" must be true or false`);
      if (typeof v['looksLike'] !== 'string') throw new Error('"looksLike" must be a text');
      if (!Array.isArray(v['texts']) || v['texts'].some((x) => typeof x !== 'string')) throw new Error('"texts" must be a list of texts');
      return v as Record<(typeof keys)[number], boolean> & { looksLike: string; texts: string[] };
    },
  });
  const read = seen.texts.flatMap(wordsOf);
  const post = wordsOf(caption).join(' ');
  // A lone letter or figure, as on a playing card, claims nothing, and neither does a phrase that stands in the post.
  const allowed = new Set([...wordsOf(line), ...wordsOf(label)]);
  if (seen.texts.some((text) => wordsOf(text).some((w) => w.length > 1 && !allowed.has(w)) && !` ${post} `.includes(` ${wordsOf(text).join(' ')} `)) || wordsOf(line).some((w) => !read.includes(w))) return `writing: ${seen.texts.join(', ').slice(0, 60)}`;
  const bad = (['people', 'logo', 'photo', 'broken'] as const).find((key) => seen[key]);
  if (bad !== undefined) return bad;
  if (!seen.lineTrue) return `the line "${line}" does not say what the post says`;
  return seen.fits ? null : `not about the post, it looks like: ${seen.looksLike.slice(0, 90)}`;
}

export interface SketchOptions {
  ai: AiConfig;
  brandDir: string;
  posts: readonly PlannedPost[];
  fetchFn?: typeof fetch;
  capture?: (html: string, pngPath: string) => Promise<unknown>;
  /** For tests: replaces the picture model. */
  paint?: (prompt: string, outPath: string) => Promise<unknown>;
  /** For tests and local runs without the picture model: only the plain layouts are used. */
  layoutsOnly?: boolean;
  toJpeg?: (pngPath: string, jpgPath: string) => Promise<void>;
}

/**
 * The picture call and the vision check of one run of a person's posts, replaced. The words are set by code from the kept post and were checked against it, and
 * a painting had its own look over (paintingProblem) and has no words, so the poster check is answered with the texts it was going to look for.
 */
export function sketchDeps(options: SketchOptions): Pick<CreativeDeps, 'scene' | 'review' | 'headlineGate'> {
  const { ai, brandDir, posts } = options;
  const capture = options.capture ?? captureSettled;
  const toJpeg = options.toJpeg ?? pngToJpeg;
  const layoutsOnly = options.layoutsOnly ?? placeholderEnabled(process.env);
  const paint = options.paint ?? ((prompt: string, outPath: string): Promise<unknown> => generateScene(ai, { prompt, outPath, width: 1024, height: 1024, seed: 1 }, { openaiImages: 0 }));
  const textsOf = new Map<string, string[]>();
  return {
    headlineGate: { enabled: false, config: defaultHeadlineGate },
    review: (imagePath) => Promise.resolve({ ...placeholderReview(textsOf.get(imagePath) ?? []), notes: 'an illustration of the post, looked over when it was made' }),
    scene: async (prompt, outPath) => {
      const postId = basename(outPath).replace(/\.attempt\d+\.jpg$/, '');
      const post = posts.find((p) => p.id === postId);
      if (post === undefined) throw new Error(`there is no post called ${postId} to draw`);
      const tried = readUsed(brandDir)[postId] ?? [];
      let call: string | undefined;
      const dir = await mkdtemp(join(tmpdir(), 'person-sketch-'));
      try {
        const caption = captionOf(post);
        const refused: string[] = [];
        let sketch: Sketch | undefined;
        let painting = '';
        for (let n = 0; n < PAINTINGS && !layoutsOnly && sketch === undefined; n += 1) {
          const scene = await chooseScene(ai, caption, [...tried, ...refused], options.fetchFn);
          if (scene === null) continue;
          const file = join(dir, `painting-${n}.jpg`);
          await paint(paintPrompt(scene, basename(brandDir), `${postId}:${tried.length + n}`), file);
          painting = `data:image/jpeg;base64,${(await readFile(file)).toString('base64')}`;
          const problem = await paintingProblem(ai, caption, scene, painting, options.fetchFn);
          if (problem === null) sketch = scene;
          else {
            console.log(`    a painting was not used (${problem})`);
            refused.push(`${scene.scene} (${problem})`);
          }
        }
        sketch ??= await chooseLayout(ai, caption, tried, options.fetchFn);
        // A layout costs nothing, but it is a picture to the ledger, so the weekly limit of a channel counts it. A painting was counted when it was bought.
        if (sketch.kind !== 'scene') call = ai.ledger?.reserve({ operation: 'image', model: 'layout', ...(ai.usage.post !== null ? { postId: ai.usage.post } : {}), ...(ai.usage.network !== null ? { network: ai.usage.network } : {}), requestKey: `layout:${outPath}`, maxCostUsd: 0 });
        const png = join(dir, 'p.png');
        await capture(sketch.kind === 'scene' ? paintedHtml(painting) : sketchHtml(sketch, `${basename(brandDir)}:${postId}:${tried.length}`), png);
        await toJpeg(png, outPath);
        if (call !== undefined) ai.ledger?.complete(call, { actualCostUsd: 0 });
        textsOf.set(outPath, textsOfPrompt(prompt));
        remember(brandDir, postId, nameOf(sketch));
      } catch (error) {
        if (call !== undefined) ai.ledger?.fail(call, 'the drawing could not be made');
        throw error;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}
