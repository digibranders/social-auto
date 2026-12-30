// The simple drawing under a personal post: it says only what the post says, needs no picture model, and never repeats itself when drawn again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aiConfigFromEnv } from './ai.ts';
import type { PlannedPost } from './content.ts';
import { problemWithSketch, sketchDeps, sketchHtml, type Sketch } from './person-sketch.ts';

const CAPTION = 'Our menu had 64 dishes. We threw away food every night.\n\nI cut it to 22. My mother asked, “where is the fish curry?”\n\nIt went back on the next day.';
const post = { id: 'person-01-1', date: '2027-01-04T10:00:00+05:30', headline: 'From 64 dishes to 22', subline: '', caption: CAPTION, hashtags: [], painPoint: '', mode: 'ai' } as unknown as PlannedPost;
const good: Sketch[] = [
  { kind: 'contrast', before: '64 dishes', after: '22 dishes' },
  { kind: 'figures', items: [{ figure: '64', label: 'dishes on our menu' }, { figure: '22', label: 'after I cut it' }] },
  { kind: 'said', words: 'where is the fish curry?', who: 'my mother' },
  { kind: 'crossed', out: '64 dishes', instead: '22 dishes' },
  { kind: 'scene', subject: 'fish curry', scene: 'A clay pot of fish curry on a steel counter after closing', label: '', line: 'Where is the fish curry?' },
];

test('a drawing may use only the words and figures of the post, and a quote exactly as it was said', () => {
  for (const sketch of good) assert.equal(problemWithSketch(sketch, CAPTION), null, JSON.stringify(sketch));
  assert.match(problemWithSketch({ kind: 'figures', items: [{ figure: '35%', label: 'less waste' }] }, CAPTION) ?? '', /35/);
  assert.match(problemWithSketch({ kind: 'contrast', before: '64 dishes', after: 'happy customers' }, CAPTION) ?? '', /happy/);
  assert.match(problemWithSketch({ kind: 'said', words: 'where is my fish curry?', who: 'my mother' }, CAPTION) ?? '', /exactly/);
  assert.match(problemWithSketch({ kind: 'scene', subject: 'fish curry', label: '', line: 'Where is the fish curry?', scene: 'My mother holding a fish curry, her face smiling' }, CAPTION) ?? '', /is a person/);
  for (const scene of ['Fish curry beside playing cards, face up on the table', 'Fish curry under a clock face, its hands at midnight, a hand towel beside it', 'A tray of fish left on the counter, with no people in sight']) assert.equal(problemWithSketch({ kind: 'scene', subject: 'fish', label: '', line: 'Where is the fish curry?', scene }, CAPTION), null, scene);
  assert.match(problemWithSketch({ kind: 'scene', subject: 'fish curry', label: '', line: 'Where is the fish curry?', scene: 'Fish curry held out by a hand' }, CAPTION) ?? '', /"hand"/);
  const pot = { kind: 'scene', subject: 'menu', label: '', line: 'Our menu had 64 dishes', scene: 'A clay pot of fish curry on a counter' };
  assert.match(problemWithSketch(pot, CAPTION) ?? '', /must show "menu"/, 'a side detail of the post is not its subject');
  assert.match(problemWithSketch({ ...pot, subject: 'bicycle' }, CAPTION) ?? '', /"bicycle" is not in the post/);
  assert.equal(problemWithSketch({ ...pot, scene: 'A menu card with most lines crossed out', label: '22 dishes' }, CAPTION), null);
  assert.match(problemWithSketch({ ...pot, scene: 'A menu card', label: 'Best menu' }, CAPTION) ?? '', /"best" is not in the post/, 'what is written on a thing comes from the post');
  assert.match(problemWithSketch({ ...pot, scene: 'A menu card', line: 'We saved 35% of our food' }, CAPTION) ?? '', /"saved" is not in the post/, 'the line on the picture says only what the post says');
  assert.match(problemWithSketch({ ...pot, scene: 'A menu card', line: '' }, CAPTION) ?? '', /"line" is missing/);
  assert.match(problemWithSketch({ ...pot, scene: 'A menu card', line: 'dishes' }, CAPTION) ?? '', /3 to 9 words/);
  const alerts = 'Everyone thinks a review is about blame. 3 people had seen the same alert and each thought the other one had it.';
  const alert = { kind: 'scene', subject: 'alert', scene: 'A laptop with one alert on it', label: '' };
  assert.match(problemWithSketch({ ...alert, line: 'Everyone thought the other one had the alert' }, alerts) ?? '', /"everyone" says more than the post/);
  assert.equal(problemWithSketch({ ...alert, line: '3 people had seen the same alert' }, alerts), null);
  assert.equal(problemWithSketch({ ...alert, line: 'Everyone thinks a review is about blame' }, alerts), null, 'said just so in the post');
  for (const line of ['It went back on the next day', 'So I cut the menu', 'I threw away that one']) assert.match(problemWithSketch({ ...pot, scene: 'A menu card', line }, CAPTION + ' So I threw away that one menu.') ?? '', /has not read the post/, line);
  assert.match(problemWithSketch({ kind: 'contrast', before: '64 dishes', after: '22' }, CAPTION) ?? '', /counts/);
  assert.match(problemWithSketch({ kind: 'photo' }, CAPTION) ?? '', /kind/);
});

test('the words are printed as text and can never become part of the page', () => {
  const html = sketchHtml({ kind: 'contrast', before: '<img src=x onerror=alert(1)>', after: 'a & b' }, 'x');
  assert.ok(!html.includes('<img') && html.includes('&lt;img') && html.includes('a &amp; b'));
  assert.ok(!/https?:\/\/(?!www\.w3\.org)/.test(html), 'nothing is loaded from the web');
});

test('drawing again gives a different kind of drawing, and one that keeps failing the check falls back to the post\'s own words', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'person-sketch-'));
  try {
    const asked: string[] = [];
    const answers: unknown[] = [good[0], good[1]];
    const fetchFn = (async (_url: unknown, init: RequestInit) => {
      asked.push(String(init.body));
      const next = answers.shift() ?? { kind: 'figures', items: [{ figure: '99', label: 'invented' }] };
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(next) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const pages: string[] = [];
    const deps = sketchDeps({ layoutsOnly: true, ai: aiConfigFromEnv({ OPENAI_API_KEY: 'sk-test-key-1234', AI_PROVIDER: 'openai' }), brandDir: dir, posts: [post], fetchFn, capture: async (html, png) => { pages.push(html); writeFileSync(png, 'png'); }, toJpeg: async (_png, jpg) => writeFileSync(jpg, 'jpg') });
    const draw = (n: number): Promise<void> => deps.scene!('prompt', join(dir, `person-01-1.attempt${n}.jpg`), { shape: 'square', width: 1080, height: 1080 });
    await draw(1);
    await draw(2);
    assert.match(asked[1] ?? '', /contrast/);
    assert.notEqual(pages[0], pages[1]);
    await draw(3);
    assert.ok(pages[2]?.includes('Our menu had 64 dishes'), 'the first sentence of the post stands in');
    assert.equal(readFileSync(join(dir, 'person-01-1.attempt3.jpg'), 'utf8'), 'jpg');
    assert.equal(deps.headlineGate?.enabled, false);
    await assert.rejects(deps.scene!('prompt', join(dir, 'other.attempt1.jpg'), { shape: 'square', width: 1080, height: 1080 }), /no post/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a painting is looked at before it is used: one that will not do is painted once more as another scene, and after three the words are shown instead', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'person-paint-'));
  const fine = { looksLike: 'a pot of food', texts: ['Where is the', 'fish curry?'], lineTrue: true, people: false, logo: false, photo: false, broken: false, fits: true };
  const scene = (n: number, label = '') => ({ kind: 'scene', subject: 'fish curry', scene: `A clay pot of fish curry on counter ${n}`, label, line: 'Where is the fish curry?' });
  const run = async (brand: string, answers: unknown[]): Promise<{ prompts: string[]; asked: string[]; page: string }> => {
    const prompts: string[] = [];
    const asked: string[] = [];
    let page = '';
    const fetchFn = (async (_url: unknown, init: RequestInit) => {
      asked.push(String(init.body));
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answers.shift()) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const deps = sketchDeps({
      layoutsOnly: false, ai: aiConfigFromEnv({ OPENAI_API_KEY: 'sk-test-key-1234', AI_PROVIDER: 'openai' }), brandDir: join(dir, brand), posts: [post], fetchFn,
      paint: async (prompt, out) => { prompts.push(prompt); writeFileSync(out, 'jpg'); }, capture: async (html, png) => { page = html; writeFileSync(png, 'png'); }, toJpeg: async (_png, jpg) => writeFileSync(jpg, 'jpg'),
    });
    await deps.scene!('prompt', join(dir, 'person-01-1.attempt1.jpg'), { shape: 'square', width: 1080, height: 1080 });
    return { prompts, asked, page };
  };
  try {
    const first = await run('asha', [scene(1), fine]);
    assert.equal(first.prompts.length, 1);
    assert.match(first.prompts[0] ?? '', /fish curry on counter 1\.\n/);
    assert.ok(first.page.includes('data:image/jpeg;base64,') && !first.page.includes('<p'), 'the line is painted, not set over it');
    assert.match(first.prompts[0] ?? '', /"Where is the fish curry\?"/);

    const slow = await run('asha', [{ kind: 'x' }, { kind: 'x' }, { kind: 'x' }, scene(1), fine]);
    assert.ok(slow.page.includes('data:image/jpeg'), 'one try without a usable scene does not end the painting');

    const cards = await run('asha', [scene(1), { ...fine, texts: [...fine.texts, 'A', '7', 'Our menu had 64 dishes'] }]);
    assert.equal(cards.prompts.length, 1, 'a letter on a playing card, or words that stand in the post, are no reason to refuse it');

    const wrong = await run('asha', [scene(1), { ...fine, texts: [] }, scene(2), { ...fine, lineTrue: false }, scene(3), fine]);
    assert.equal(wrong.prompts.length, 3, 'a line that is not there, or says something the post does not, is painted again');

    const again = await run('asha', [scene(1), { ...fine, photo: true }, scene(2), fine]);
    assert.equal(again.prompts.length, 2);
    assert.match(again.asked[2] ?? '', /counter 1 \(photo\)/, 'the next scene is told what was wrong with the first');
    assert.ok(again.page.includes('data:image/jpeg;base64,'));

    // The picture of a cake under a post about a pay button: well painted, and about something else.
    const aside = await run('asha', [scene(1), { ...fine, looksLike: 'a birthday cake', fits: false }, scene(2), fine]);
    assert.equal(aside.prompts.length, 2, 'a picture that is not about the post is never used');
    assert.match(aside.asked[1] ?? '', /Our menu had 64 dishes/, 'the look over reads the post itself');
    assert.match(aside.asked[2] ?? '', /a birthday cake/, 'the next scene is told what the first one looked like');

    const labelled = await run('asha', [scene(1, 'Fish curry'), { ...fine, texts: ['WHERE IS THE FISH CURRY?', 'FISH CURRY'] }]);
    assert.equal(labelled.prompts.length, 1, 'the one label asked for may be read');
    assert.match(labelled.prompts[0] ?? '', /"Fish curry"/);

    const words = await run('asha', [scene(1), { ...fine, texts: ['Where is the fish cury?'] }, scene(2), { ...fine, people: true }, scene(3), { ...fine, broken: true }, good[0]]);
    assert.equal(words.prompts.length, 3, 'no more than three are paid for');
    assert.ok(!words.page.includes('data:image') && words.page.includes('22 dishes'));

    const hand = (prompt = ''): string => prompt.split('\n')[0] ?? '';
    assert.equal(hand(again.prompts[1]), hand(first.prompts[0]), 'a person keeps one way of painting');
    const others = await Promise.all(['ben', 'chitra', 'dev', 'elif'].map((name) => run(name, [scene(1), fine])));
    assert.ok(new Set(others.map((o) => hand(o.prompts[0]))).size > 1, 'other people have others');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
