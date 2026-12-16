import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openaiSizeFor } from './ai.ts';
import { groundFor } from './grounds.ts';
import { posterColors } from './ai-creative-pipeline.ts';
import { parseIconMatch } from './logo-assets.ts';
import { buildCreativePrompt } from './ai-creative.ts';
import { DIRECTOR_SYSTEM, directBatch, type CreativeConcept, type DirectorInput } from './creative-director.ts';
import { NETWORK_RULES, pictureGroups } from './networks.ts';
import { userPrompt } from './planner.ts';
import { TRAITS, typeDirectionLine } from './type-direction.ts';

// ---- Typography

test('the director may use condensed and italic type and make one word the hero', () => {
  assert.doesNotMatch(DIRECTOR_SYSTEM, /very condensed or overlapping/);
  assert.match(DIRECTOR_SYSTEM, /condensed/);
  assert.match(DIRECTOR_SYSTEM, /italic/);
  assert.match(DIRECTOR_SYSTEM, /key word/);
});

test('a picture drawn without the director is asked to play with the typography too', () => {
  const line = typeDirectionLine({ network: 'instagram', lean: { weight: 'heavy', character: 'geometric', attitude: 'urgent', colour: 'dark' } });
  assert.match(line, /key words? .*much larger/);
  assert.match(line, /italic/);
  assert.ok((TRAITS.character as readonly string[]).includes('high-contrast serif'));
});

// ---- Headlines

test('a fact-based headline is written from the reader\'s side', () => {
  const brand = { name: 'Acme', handleUrl: 'https://acme.test', tone: 'plain', callToAction: 'Start today' } as Parameters<typeof userPrompt>[0];
  assert.match(userPrompt(brand, 1, [], [], [], [[]]), /reader's side/);
});

// ---- No repeated visual device or prop

const input = (over: Partial<DirectorInput> = {}): DirectorInput => ({
  ai: {} as DirectorInput['ai'],
  brandName: 'Acme',
  posts: [
    { id: 'p1', headline: 'Orders piling up?', fact: 'Orders are managed in one place.' },
    { id: 'p2', headline: 'Site down again?', fact: 'Uptime is monitored.' },
  ],
  history: [],
  peopleCap: 1,
  ...over,
});

const STORIES: Record<string, string> = {
  'A tower of cardboard parcels': 'Leaning dangerously inside a cramped storeroom, tape curling, one corner crushed beneath the weight above',
  'A dark shop window at night': 'Rain streaking down glass while neon reflections shiver across wet pavement outside the locked entrance',
  'A single brass key on slate': 'Polished metal resting upon rough grey stone, macro lens, shallow focus, warm glint along its teeth',
  'A desk covered in paper order slips': 'Seen overhead at dawn, curled receipts overlapping like fallen leaves around an empty ceramic mug',
};

const concept = (postId: string, text: string, device: string, props: string[]): CreativeConcept => ({
  postId,
  concept: `${text}. ${STORIES[text]}`,
  people: false,
  factToPicture: 'It shows the thing the fact is about.',
  typography: `${text} type set ${postId === 'p1' ? 'enormous down the left edge in crimson capitals' : 'small and calm at the foot in a pale italic serif'}`,
  device: device as NonNullable<CreativeConcept['device']>,
  props,
});

/** A director that answers the first call with `first` and every later call with `later`, and records what it was told. */
function scripted(first: CreativeConcept[], later: CreativeConcept[]): { invent: (posts: ReadonlyArray<{ id: string }>, keep: readonly CreativeConcept[], problems: readonly string[]) => Promise<CreativeConcept[]>; said: string[][] } {
  const said: string[][] = [];
  let calls = 0;
  return {
    said,
    invent: async (posts, _keep, problems) => {
      said.push([...problems]);
      const answers = calls++ === 0 ? first : later;
      return answers.filter((c) => posts.some((p) => p.id === c.postId));
    },
  };
}

test('two posts of a batch may not share a prop: the later one is asked for again', async () => {
  const s = scripted(
    [concept('p1', 'A tower of cardboard parcels', 'object', ['hands', 'parcel']), concept('p2', 'A dark shop window at night', 'place', ['Hand', 'shutter'])],
    [concept('p2', 'A dark shop window at night', 'place', ['shutter'])],
  );
  const result = await directBatch(input(), { invent: s.invent });
  assert.equal(s.said.length, 2);
  assert.match(s.said[1]!.join(' '), /"hand"/);
  assert.deepEqual(result.concepts.find((c) => c.postId === 'p2')?.props, ['shutter']);
});

test('two posts of a batch may not use the same kind of picture', async () => {
  const s = scripted(
    [concept('p1', 'A tower of cardboard parcels', 'object', ['parcel']), concept('p2', 'A single brass key on slate', 'object', ['key'])],
    [concept('p2', 'A dark shop window at night', 'place', ['shutter'])],
  );
  await directBatch(input(), { invent: s.invent });
  assert.match(s.said[1]!.join(' '), /same kind of picture/);
});

test('a prop from the brand\'s recent posters is not used again', async () => {
  const s = scripted(
    [concept('p1', 'A tower of cardboard parcels', 'object', ['parcel']), concept('p2', 'A dark shop window at night', 'place', ['shutter'])],
    [concept('p1', 'A desk covered in paper order slips', 'metaphor', ['paper slip'])],
  );
  await directBatch(input({ recentProps: [['parcels']] }), { invent: s.invent });
  assert.match(s.said[1]!.join(' '), /recent poster/);
});

test('a repeat that the director will not change is kept, never dropped, and no more than two more calls are made', async () => {
  const same = [concept('p1', 'A tower of cardboard parcels', 'object', ['parcel']), concept('p2', 'A single brass key on slate', 'object', ['key'])];
  const s = scripted(same, same);
  const result = await directBatch(input(), { invent: s.invent });
  assert.equal(result.concepts.length, 2);
  assert.equal(result.dropped.length, 0);
  assert.equal(s.said.length, 3);
});

test('the director is asked for the kind of picture and its props, and no longer suggests hands', () => {
  assert.match(DIRECTOR_SYSTEM, /"device"/);
  assert.match(DIRECTOR_SYSTEM, /"props"/);
  assert.doesNotMatch(DIRECTOR_SYSTEM, /an object, hands,/);
});

// ---- Instagram 4:5

test('Instagram gets a 4:5 picture drawn large enough not to look soft', () => {
  const { shape, width, height } = NETWORK_RULES.instagram.picture;
  assert.deepEqual({ shape, width, height }, { shape: 'portrait', width: 1280, height: 1600 });
  assert.equal(openaiSizeFor(1280, 1600), '1280x1600');
  assert.equal(openaiSizeFor(1080, 1920), '1024x1536');
});

test('the portrait picture is drawn before the wide one and is described as 4:5', () => {
  const v = { caption: 'x', hashtags: [] };
  const groups = pictureGroups([{ id: 'a', variants: { instagram: v, facebook: v, linkedin: v } }]);
  assert.deepEqual(groups.map((g) => g.networks[0]), ['instagram', 'facebook', 'linkedin']);
  const prompt = buildCreativePrompt(
    { headline: 'Orders piling up?', brandName: 'Acme', domain: 'acme.test' },
    { fact: 'Orders are managed in one place.', colors: { background: '#fff', ink: '#111', accent: '#c00' }, shape: NETWORK_RULES.instagram.picture },
  );
  assert.match(prompt, /portrait \(4:5/);
  assert.doesNotMatch(prompt, /square \(1:1\)/);
});

// ---- Colours follow the brand's logo

const brandWith = (logoIcon?: Record<string, unknown>): Parameters<typeof posterColors>[0] =>
  ({ colors: { background: '#FFFFFF', ink: '#161618', accent: '#FFC15A', tile: '#2C2C31' }, ...(logoIcon ? { logoIcon } : {}) }) as Parameters<typeof posterColors>[0];

test('the accent comes from the logo symbol when the check named its colour', () => {
  assert.equal(posterColors(brandWith({ matchesLogo: true, color: '#7C4DFF' })).accent, '#7C4DFF');
});

test('without a confirmed symbol colour the site\'s accent stays', () => {
  assert.equal(posterColors(brandWith()).accent, '#FFC15A');
  assert.equal(posterColors(brandWith({ matchesLogo: false, color: '#7C4DFF' })).accent, '#FFC15A');
});

test('the icon check keeps a real brand colour and drops black, white, grey and nonsense', () => {
  assert.equal(parseIconMatch({ matches: true, reason: 'same', color: '#7c4dff' }).color, '#7C4DFF');
  for (const color of ['#000000', '#FFFFFF', '#808285', 'purple', undefined]) assert.equal(parseIconMatch({ matches: true, reason: 'same', color }).color, undefined, String(color));
  assert.equal(parseIconMatch({ matches: false, reason: 'other', color: '#7C4DFF' }).color, undefined);
});

test('the picture is told to build its palette on the brand colours', () => {
  const prompt = buildCreativePrompt(
    { headline: 'Orders piling up?', brandName: '', domain: '' },
    { fact: 'Orders are managed in one place.', colors: { background: '#FFFFFF', ink: '#161618', accent: '#7C4DFF' } },
  );
  assert.match(prompt, /PALETTE\..*#7C4DFF/);
  assert.match(prompt, /shades/);
  assert.doesNotMatch(prompt, /need not fill the scene/);
  assert.doesNotMatch(DIRECTOR_SYSTEM, /an input, not a rule/);
  assert.match(DIRECTOR_SYSTEM, /brand's colours lead the palette/);
});

// ---- Every post has its own background, in the brand's family

const PURPLE = '#8B2AF2';
const channels = (hex: string): number[] => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
const lightness = (hex: string): number => (Math.max(...channels(hex)) + Math.min(...channels(hex))) / 2;

test('the seven days of a week get seven different backgrounds, the same one every time', () => {
  const week = [1, 2, 3, 4, 5, 6, 7].map((day) => groundFor(`w01-d${day}`, PURPLE));
  assert.equal(new Set(week.map((g) => g.name)).size, 7);
  assert.equal(new Set(week.map((g) => g.background)).size, 7);
  assert.deepEqual(groundFor('w01-d3', PURPLE), week[2]);
});

test('the backgrounds run from very light to very dark, and the lettering stands out on each', () => {
  const week = [1, 2, 3, 4, 5, 6, 7].map((day) => groundFor(`w01-d${day}`, PURPLE));
  assert.ok(week.some((g) => lightness(g.colour) > 230));
  assert.ok(week.some((g) => lightness(g.colour) < 30));
  assert.ok(week.some((g) => g.colour === PURPLE));
  for (const g of week) assert.ok(Math.abs(lightness(g.colour) - lightness(g.text)) > 90, `${g.name}: ${g.colour} against ${g.text}`);
});

test('a light brand colour is lettered in dark text when it fills the background', () => {
  const solid = [1, 2, 3, 4, 5, 6, 7].map((day) => groundFor(`w01-d${day}`, '#FFC15A')).find((g) => g.name === 'solid')!;
  assert.ok(lightness(solid.text) < 60);
});

test('the prompt names the background, and draws no hands unless the picture is of people', () => {
  const colors = { background: '#FFFFFF', ink: '#161618', accent: PURPLE };
  const manifest = { headline: 'Orders piling up?', brandName: '', domain: '' };
  const ground = groundFor('w01-d2', PURPLE);
  const concept = { concept: 'A stack of parcels', factToPicture: 'It shows the orders.' };
  const prompt = buildCreativePrompt(manifest, { fact: 'f', colors, ground, concept: { ...concept, people: false } });
  assert.ok(prompt.includes(ground.background));
  assert.match(prompt, /BACKGROUND\./);
  assert.match(prompt, /No hands/);
  assert.doesNotMatch(buildCreativePrompt(manifest, { fact: 'f', colors, ground, concept: { ...concept, people: true } }), /No hands/);
});

test('the director is told each post\'s background so its picture is composed on it', async () => {
  let asked = '';
  await directBatch(input({ posts: [{ id: 'p1', headline: 'h', fact: 'f', ground: 'near-black' }] }), {
    invent: async (posts) => {
      asked = JSON.stringify(posts);
      return [concept('p1', 'A tower of cardboard parcels', 'object', ['parcel'])];
    },
  });
  assert.match(asked, /near-black/);
  assert.match(DIRECTOR_SYSTEM, /"ground"/);
});

// ---- The picture says what the product is

test('the director must show something from the product\'s own world', () => {
  assert.match(DIRECTOR_SYSTEM, /RECOGNITION\./);
  assert.match(DIRECTOR_SYSTEM, /"productCue"/);
});

test('the picture model is told what the product is and which thing must show it', () => {
  const colors = { background: '#FFFFFF', ink: '#161618', accent: PURPLE };
  const manifest = { headline: 'Orders piling up?', brandName: '', domain: '' };
  const concept = { concept: 'A stack of parcels', factToPicture: 'It shows the orders.', productCue: 'a phone showing an order list' };
  const prompt = buildCreativePrompt(manifest, { fact: 'f', colors, concept, product: 'An order manager for small shops' });
  assert.match(prompt, /An order manager for small shops/);
  assert.match(prompt, /a phone showing an order list/);
  assert.match(buildCreativePrompt(manifest, { fact: 'f', colors, product: 'An order manager for small shops' }), /An order manager for small shops/);
  assert.doesNotMatch(buildCreativePrompt(manifest, { fact: 'f', colors }), /THE PRODUCT\./);
});

// ---- It works for any brand, not just the one it was tried on

test('a black, white or grey brand gets neutral backgrounds, not an invented hue', () => {
  for (const accent of ['#111111', '#808080', '#F5F5F5']) {
    for (const day of [1, 2, 3, 4, 5, 6, 7]) {
      const g = groundFor(`w01-d${day}`, accent);
      const c = channels(g.colour);
      assert.ok(Math.max(...c) - Math.min(...c) < 12, `${accent} ${g.name} became ${g.colour}`);
    }
  }
});

test('the director\'s rules name no one business', () => {
  assert.doesNotMatch(DIRECTOR_SYSTEM, /insect|purse|woven|pebble|clipboard manager|clipz/i);
});
