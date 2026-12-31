// The simple drawing under a personal post: it says only what the post says, needs no picture model, and never repeats itself when drawn again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aiConfigFromEnv } from './ai.ts';
import type { PlannedPost } from './content.ts';
import type { Tile } from './logo-tiles.ts';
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

test('a painting is looked at before it is used: one that will not do is painted once more as another scene, and after four the words are shown instead', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'person-paint-'));
  const fine = { looksLike: 'a pot of food', texts: ['Where is the', 'fish curry?'], lineTrue: true, people: false, logo: false, photo: false, broken: false, astray: '', told: true, fits: true };
  const scene = (n: number, label = '') => ({ kind: 'scene', subject: 'fish curry', scene: `A clay pot of fish curry on counter ${n}`, label, line: 'Where is the fish curry?' });
  const run = async (brand: string, answers: unknown[], caption = CAPTION, named: unknown[] = [], found: number[] = []): Promise<{ prompts: string[]; asked: string[]; page: string }> => {
    const prompts: string[] = [];
    const asked: string[] = [];
    let page = '';
    const fetchFn = (async (_url: unknown, init: RequestInit) => {
      const reading = String(init.body).includes('know by their logo');
      if (!reading) asked.push(String(init.body));
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reading ? { tools: named } : answers.shift()) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const deps = sketchDeps({
      layoutsOnly: false, ai: aiConfigFromEnv({ OPENAI_API_KEY: 'sk-test-key-1234', AI_PROVIDER: 'openai' }), brandDir: join(dir, brand), posts: [{ ...post, caption }], fetchFn,
      paint: async (prompt, out) => { prompts.push(prompt); writeFileSync(out, 'jpg'); }, capture: async (html, png) => { page = html; writeFileSync(png, 'png'); }, toJpeg: async (_png, jpg) => writeFileSync(jpg, 'jpg'),
      findTiles: async (picture) => ({ picture, tiles: Array.from({ length: found.shift() ?? named.length }, (_, i): Tile => [[100 + i * 200, 100], [220 + i * 200, 100], [220 + i * 200, 220], [100 + i * 200, 220]]) }),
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

    // The picture and its line have to tell what happened, not only show a thing the post names.
    const vague = await run('asha', [scene(1), { ...fine, told: false }, scene(2), { ...fine, astray: 'a leaf drawn on the menu' }, scene(3), fine]);
    assert.equal(vague.prompts.length, 3);
    assert.match(vague.asked[2] ?? '', /does not tell what happened/);
    assert.match(vague.asked[4] ?? '', /a leaf drawn on the menu/, 'the next scene is told what had nothing to do with the post');

    const spare = await run('asha', [scene(1), { ...fine, people: true }, scene(2), { ...fine, told: false }, scene(3), { ...fine, broken: true }, scene(4), { ...fine, logo: true }]);
    assert.ok(spare.prompts.length === 4 && readFileSync(join(dir, 'person-01-1.attempt1.jpg'), 'utf8') === 'jpg' && spare.asked.length === 8, 'a painting that is only not clear enough goes before a card, which is not asked for');

    const ideas = await run('asha', [{ point: 'the fish curry was missed', ideas: [{ ...scene(1), told: 2 }, { ...scene(2), told: 9 }, { ...scene(3), line: 'We saved 35% of our food', told: 10 }] }, fine]);
    assert.match(ideas.prompts[0] ?? '', /counter 2\.\n/, 'of several ideas the clearest one that keeps to the post is painted');

    const labelled = await run('asha', [scene(1, 'Fish curry'), { ...fine, texts: ['WHERE IS THE FISH CURRY?', 'FISH CURRY'] }]);
    assert.equal(labelled.prompts.length, 1, 'the one label asked for may be read');
    assert.match(labelled.prompts[0] ?? '', /"Fish curry"/);

    const words = await run('asha', [scene(1), { ...fine, texts: ['Where is the fish cury?'] }, scene(2), { ...fine, people: true }, scene(3), { ...fine, broken: true }, scene(4), { ...fine, fits: false }, good[0]]);
    assert.equal(words.prompts.length, 4, 'no more than four are paid for');
    assert.ok(!words.page.includes('data:image') && words.page.includes('22 dishes'));

    // A post that names tools has their real logos on the painted thing itself: the painter leaves blank tiles there, and code sets each logo on its tile.
    assert.ok(!first.page.includes('<svg') && !/magenta/.test(first.prompts[0] ?? ''), 'no tool in the post, no tile and no logo');
    const scan = { ...scene(1), subject: 'medical imaging', scene: 'A scan of medical imaging on a laptop', line: 'I work on medical imaging', place: 'as app icons in a row at the foot of the laptop screen' };
    const useful = { ...fine, texts: ['I work on medical imaging', 'Python', 'Postgres'] };
    const says = 'I work on medical imaging with Python and Postgres.';
    const both = [{ written: 'Python', brand: 'Python' }, { written: 'Postgres', brand: 'PostgreSQL' }];
    const tools = await run('asha', [scan, useful], says, both);
    assert.equal(tools.prompts.length, 1, 'the names of the logos are not strange writing');
    assert.equal(tools.page.match(/<svg /g)?.length, 2);
    assert.equal(tools.page.match(/matrix3d\(/g)?.length, 2, 'each logo lies on its own tile');
    assert.match(tools.asked[0] ?? '', /Python, Postgres are set on small blank tiles/, 'the scene is chosen with a place for them');
    assert.match(tools.asked[1] ?? '', /small white tiles with the logos of Python, Postgres/);
    assert.match(tools.prompts[0] ?? '', /Exactly two small blank square tiles.*as app icons in a row at the foot of the laptop screen\..*magenta/);
    const missed = await run('asha', [scan, useful], says, both, [1, 2]);
    assert.equal(missed.prompts.length, 2, 'a painting without a tile for each logo is painted again');
    assert.equal(missed.asked.length, 2, 'the same scene, not another one');
    const twice = await run('asha', [scan, scan, useful], says, both, [1, 0, 2]);
    assert.match(twice.asked[1] ?? '', /0 blank tiles large enough to use instead of 2/, 'a scene that fails twice is given up');

    // A post that is only about the tools has their logos as its picture; one that names fewer, or tells a story, does not.
    const three = ['Python', 'PyTorch', 'LangChain'].map((brand) => ({ written: brand, brand }));
    const mine = 'I build with Python, PyTorch and LangChain.';
    const stack = await run('asha', [{ ...scene(1), line: 'I build with Python', stack: true }, { ...fine, texts: ['I build with Python'] }], mine, three);
    assert.match(stack.prompts[0] ?? '', /closed lid of a laptop/);
    assert.ok(!/fish curry|magenta/.test(stack.prompts[0] ?? ''));
    assert.equal(stack.page.match(/<svg /g)?.length, 3);
    const few = await run('asha', [{ ...scene(1), stack: true }, fine], `${CAPTION} We use Python.`, three);
    assert.ok(!/laptop/.test(few.prompts[0] ?? ''), 'one logo is no picture of its own');
    const card = await run('asha', [{ kind: 'x' }, { kind: 'x' }, { kind: 'x' }, { kind: 'x' }, { kind: 'x' }, { kind: 'x' }, { kind: 'x' }, { kind: 'x' }, { kind: 'x' }], mine, three);
    assert.ok(!card.page.includes('data:image') && card.page.match(/<svg viewBox="0 0 24 24"/g)?.length === 3, 'the card that stands in carries the logos too');
    assert.ok(card.page.indexOf('role="img"') < card.page.indexOf('I build with'), 'above its words');
    assert.ok(!/(?:^|[}\s,])svg path\{/m.test(card.page), 'the pen that draws the arrow never goes over a logo');

    const hand = (prompt = ''): string => prompt.split('\n')[0] ?? '';
    assert.equal(hand(again.prompts[1]), hand(first.prompts[0]), 'a person keeps one way of painting');
    const others = await Promise.all(['ben', 'chitra', 'dev', 'elif'].map((name) => run(name, [scene(1), fine])));
    assert.ok(new Set(others.map((o) => hand(o.prompts[0]))).size > 1, 'other people have others');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
