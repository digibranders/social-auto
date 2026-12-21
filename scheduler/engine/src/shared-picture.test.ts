// A topic the customer asked for herself, written for several networks, is drawn once and its one picture goes to every network. Run as the job runner runs it,
// with placeholder pictures: no picture model is called and nothing leaves the machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { writeConnected } from './connected-networks.ts';
import { CopyStage } from './copy-stage.ts';
import { customerFactsOf, saveStatement } from './customer-facts.ts';
import { ProductBrands } from './product-brands.ts';
import { ReviewStore } from './review-store.ts';
import { chromePath } from './platform.ts';

// The placeholder pictures are rendered by Chrome: without it (as on the CI runner) these tests are skipped, like the other Chrome tests.
const real = { skip: existsSync(chromePath(process.env, process.platform)) ? false : 'Chrome is not installed' };

const brandJson = {
  name: 'Acme', website: 'https://acme.example', handleUrl: 'acme.example', offer: 'Project tracking software for small teams', audience: 'Small teams', tone: 'Warm',
  proofPoints: ['Teams cut 40% of status meetings'], callToAction: 'Book a demo', rules: ['No invented prices'],
  colors: { background: '#FFFFFF', ink: '#14213D', accent: '#FCA311', tile: '#F2F2F2' }, font: 'Inter',
  features: [{ icon: 'person', title: 'Deadline reminders', detail: 'Never miss a date' }], logo: 'assets/logo.svg', mark: 'assets/logo.svg',
};

const SITE_FACT = {
  id: 'site1', category: 'capability', text: 'We make festival sweets boxes for gifting.', qualifiers: [],
  source: { url: 'https://acme.example/', contentHash: 'sha256:x', quote: 'We make festival sweets boxes for gifting.', context: '', heading: '', regionType: 'prose', pageRole: 'home' },
  associationStatus: 'confirmed', attribution: 'brand', intent: 'claim', values: { numbers: [], prices: [], currencies: [], periods: [], units: [] }, language: 'en', status: 'usable', reasonCodes: [], capturedAt: '2030-01-01T00:00:00Z',
};

function workspace(connected: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'shared-picture-'));
  const brandsRoot = join(root, 'brands');
  const dir = join(brandsRoot, 'bb-acme');
  mkdirSync(join(dir, 'assets'), { recursive: true });
  writeFileSync(join(dir, 'brand.json'), JSON.stringify(brandJson));
  writeFileSync(join(dir, 'facts.json'), JSON.stringify({ version: 1, builtAt: '2030-01-01T00:00:00Z', site: 'https://acme.example', facts: [SITE_FACT], conflicts: [], snapshots: [], coverage: { pages: 0, structured: 0, flatText: 0, usable: 0, needsReview: 0, excluded: 0, notes: [] } }));
  new ProductBrands(brandsRoot).claim('bb-acme', 'brandbasket', () => false);
  writeConnected(dir, connected);
  const saved = saveStatement(dir, { id: 't-1', text: 'Our Diwali box of sweets is on offer until 5 November.', by: 'owner', at: '2030-01-01T00:00:00Z' });
  assert.ok(saved, 'the statement was saved');
  const factId = customerFactsOf(dir)[0]?.id as string;
  const variants = Object.fromEntries(['instagram', 'linkedin'].map((n) => [n, { caption: `Diwali box (${n})`, hashtags: ['#diwali'] }]));
  const post = (id: string, withTopicFact: boolean) => ({ id, date: '2030-01-07T10:00:00+05:30', painPoint: 'p', mode: 'ai', headline: `Diwali sweets box ${id}`, subline: '', caption: 'Diwali box', hashtags: ['#diwali'], imagePrompt: 'a picture', variants, factIds: withTopicFact ? [factId] : [SITE_FACT.id] });
  return { root, dir, post, done: () => rmSync(root, { recursive: true, force: true }) };
}

async function draw(root: string, plan: string, ids: string[]): Promise<void> {
  const env = { PATH: process.env['PATH'] ?? '', OPENAI_API_KEY: 'sk-test-openai-key', PICTURE_MODE: 'placeholder', LOCAL_PLACEHOLDER_PICTURES: 'yes', PRODUCT_LIMITS: 'off' };
  await promisify(execFile)('node', [join(import.meta.dirname, 'autopilot.ts'), '--site', 'https://acme.invalid', '--brand', 'bb-acme', '--draw-kept', plan, '--draw-posts', ids.join(',')], { cwd: root, env });
}

function stageKept(dir: string, plan: string, posts: Array<{ id: string }>): void {
  const stage = new CopyStage(dir, 'bb-acme');
  stage.open(plan, posts.map((p) => ({ postId: p.id, date: '2030-01-07', headline: `Diwali sweets box ${p.id}`, caption: 'Diwali box\n\n#diwali', captions: Object.fromEntries(['instagram', 'linkedin'].map((n) => [n, { text: `Diwali box (${n})\n\n#diwali` }])) })));
  for (const p of posts) stage.decide(plan, p.id, 'kept', 'u1');
}

test('a customer topic for Instagram and LinkedIn gets one picture that both versions show', real, async () => {
  const s = workspace(['instagram', 'linkedin']);
  try {
    const posts = [s.post('topic-1', true)];
    writeFileSync(join(s.dir, 'week-01.json'), JSON.stringify({ brand: 'bb-acme', timezone: '+05:30', renderMode: 'ai_v1', posts }));
    stageKept(s.dir, 'week-01.json', posts);
    await draw(s.root, 'week-01.json', ['topic-1']);
    const versions = new ReviewStore(s.dir, 'bb-acme').list().map((i) => i.version);
    assert.deepEqual(versions.map((v) => v.network).sort(), ['instagram', 'linkedin']);
    assert.equal(new Set(versions.map((v) => v.imageSha256)).size, 1, 'both versions show the very same picture');
    assert.equal(new Set(versions.map((v) => v.imageFile)).size, 1);
    assert.ok(versions.every((v) => v.width === v.height), 'the square picture suits both');
  } finally {
    s.done();
  }
});

test('a planned post for the same two networks still gets a picture of its own for each', real, async () => {
  const s = workspace(['instagram', 'linkedin']);
  try {
    const posts = [s.post('planned-1', false)];
    writeFileSync(join(s.dir, 'week-01.json'), JSON.stringify({ brand: 'bb-acme', timezone: '+05:30', renderMode: 'ai_v1', posts }));
    stageKept(s.dir, 'week-01.json', posts);
    await draw(s.root, 'week-01.json', ['planned-1']);
    const versions = new ReviewStore(s.dir, 'bb-acme').list().map((i) => i.version);
    assert.deepEqual(versions.map((v) => v.network).sort(), ['instagram', 'linkedin']);
    assert.equal(new Set(versions.map((v) => v.imageSha256)).size, 2, 'one picture per network, as before');
  } finally {
    s.done();
  }
});

test('when only one of the topic\'s networks is connected, the topic is drawn once for that one', real, async () => {
  const s = workspace(['linkedin']);
  try {
    const posts = [s.post('topic-1', true)];
    writeFileSync(join(s.dir, 'week-01.json'), JSON.stringify({ brand: 'bb-acme', timezone: '+05:30', renderMode: 'ai_v1', posts }));
    stageKept(s.dir, 'week-01.json', posts);
    await draw(s.root, 'week-01.json', ['topic-1']);
    assert.deepEqual(new ReviewStore(s.dir, 'bb-acme').list().map((i) => i.version.network), ['linkedin']);
  } finally {
    s.done();
  }
});
