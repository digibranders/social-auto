// A draw that fails after its posts were marked "sent to be drawn" must not leave them reading "Drawn" with no picture. The engine is run as the job runner runs it,
// with placeholder pictures and a picture limit that refuses the draw before anything would be bought: no model is called and nothing leaves the machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { writeConnected } from './connected-networks.ts';
import { CopyStage, postLocked } from './copy-stage.ts';
import { decideFact, editFact, personFactsOf, savePerson } from './person-store.ts';
import { ProductBrands } from './product-brands.ts';

const brandJson = {
  name: 'Acme', website: 'https://acme.example', handleUrl: 'acme.example', offer: 'Project tracking software for small teams', audience: 'Small teams', tone: 'Warm',
  proofPoints: ['Teams cut 40% of status meetings'], callToAction: 'Book a demo', rules: ['No invented prices'],
  colors: { background: '#FFFFFF', ink: '#14213D', accent: '#FCA311', tile: '#F2F2F2' }, font: 'Inter',
  features: [{ icon: 'person', title: 'Deadline reminders', detail: 'Never miss a date' }], logo: 'assets/logo.svg', mark: 'assets/logo.svg',
};

const DAYS = ['2030-01-07', '2030-01-08'];
const planPost = (id: string, date: string) => ({ id, date: `${date}T10:00:00+05:30`, painPoint: 'p', mode: 'ai', headline: `A clear headline ${id}`, subline: '', caption: 'C', hashtags: ['#a'], imagePrompt: 'a picture', variants: { instagram: { caption: 'ig', hashtags: ['#a'] } } });

test('a draw refused by the picture limit leaves its topics open with the reason, not "drawn" with nothing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'draw-failed-'));
  try {
    const brandsRoot = join(root, 'brands');
    const dir = join(brandsRoot, 'bb-acme');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'brand.json'), JSON.stringify(brandJson));
    writeFileSync(join(dir, 'week-01.json'), JSON.stringify({ brand: 'bb-acme', timezone: '+05:30', renderMode: 'ai_v1', posts: DAYS.map((d, i) => planPost(`w01-d${i + 1}`, d)) }));
    new ProductBrands(brandsRoot).claim('bb-acme', 'brandbasket', () => false);
    writeConnected(dir, ['instagram']);
    const stage = new CopyStage(dir, 'bb-acme');
    stage.open('week-01.json', DAYS.map((date, i) => ({ postId: `w01-d${i + 1}`, date, headline: `A clear headline w01-d${i + 1}`, caption: 'C\n\n#a', captions: { instagram: { text: 'ig\n\n#a' } } })));
    for (const id of ['w01-d1', 'w01-d2']) stage.decide('week-01.json', id, 'kept', 'u1');

    const env = { PATH: process.env['PATH'] ?? '', OPENAI_API_KEY: 'sk-test-openai-key', PICTURE_MODE: 'placeholder', LOCAL_PLACEHOLDER_PICTURES: 'yes', PRODUCT_PICTURES_PER_CHANNEL_WEEK: '1' };
    const args = [join(import.meta.dirname, 'autopilot.ts'), '--site', 'https://acme.invalid', '--brand', 'bb-acme', '--draw-kept', 'week-01.json', '--draw-posts', 'w01-d1,w01-d2'];
    await assert.rejects(promisify(execFile)('node', args, { cwd: root, env }), (error: { stderr?: string }) => /picture/i.test(error.stderr ?? ''));

    const after = stage.get('week-01.json');
    for (const post of after.posts) {
      assert.equal(after.notDrawn?.[post.postId]?.code, 'PICTURE_LIMIT_REACHED', `${post.postId} says why it has no picture`);
      assert.equal(postLocked(after, post), false, `${post.postId} can be changed and drawn again`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a person\'s post is drawn after the line it came from was corrected and the post kept again: their own words are never "out of date"', async () => {
  const root = mkdtempSync(join(tmpdir(), 'draw-person-'));
  try {
    const dir = join(root, 'brands', 'bb-asha');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'brand.json'), JSON.stringify({ ...brandJson, name: 'Asha' }));
    // Every person's brand has this file, empty: with it the draw looks at the facts again.
    writeFileSync(join(dir, 'facts.json'), JSON.stringify({ version: 1, builtAt: new Date().toISOString(), site: 'https://person.invalid', facts: [], conflicts: [], snapshots: [], coverage: { pages: 0, structured: 0, flatText: 0, usable: 0, needsReview: 0, excluded: 0, notes: [] } }));
    const line = 'Built the route planning service used by 1,200 delivery partners';
    savePerson(dir, { id: 'p-1', profile: { name: 'Asha', role: 'Engineer', knownFor: '', audience: '', tone: '', samples: [], avoid: [], link: '' }, material: `Experience\n${line}`, consentBy: 'asha', now: new Date() });
    const factId = personFactsOf(dir).find((f) => f.text === line)?.id as string;
    decideFact(dir, factId, 'confirm');
    const post = (id: string, date: string) => ({ ...planPost(id, date), factIds: [factId], variants: { linkedin: { caption: 'li', hashtags: ['#a'] } } });
    writeFileSync(join(dir, 'week-01.json'), JSON.stringify({ brand: 'bb-asha', timezone: '+05:30', renderMode: 'ai_v1', posts: DAYS.map((d, i) => post(`w01-d${i + 1}`, d)) }));
    new ProductBrands(join(root, 'brands')).claim('bb-asha', 'brandbasket', () => false);
    writeConnected(dir, ['linkedin']);
    editFact(dir, factId, 'Built the route planning service used by 900 delivery partners');
    const stage = new CopyStage(dir, 'bb-asha');
    stage.open('week-01.json', DAYS.map((date, i) => ({ postId: `w01-d${i + 1}`, date, headline: `A clear headline w01-d${i + 1}`, caption: 'C\n\n#a', captions: { linkedin: { text: 'li\n\n#a' } } })));
    for (const id of ['w01-d1', 'w01-d2']) stage.decide('week-01.json', id, 'kept', 'u1');

    // The picture limit stops the run once it has decided what to draw, so nothing is bought and no model is asked.
    const env = { PATH: process.env['PATH'] ?? '', OPENAI_API_KEY: 'sk-test-openai-key', PICTURE_MODE: 'placeholder', LOCAL_PLACEHOLDER_PICTURES: 'yes', PRODUCT_PICTURES_PER_CHANNEL_WEEK: '1' };
    const args = [join(import.meta.dirname, 'autopilot.ts'), '--site', 'https://person.invalid', '--brand', 'bb-asha', '--draw-kept', 'week-01.json', '--draw-posts', 'w01-d1,w01-d2'];
    await assert.rejects(promisify(execFile)('node', args, { cwd: root, env }), (error: { stdout?: string }) => /Drawing 2 kept posts/.test(error.stdout ?? ''));
    assert.equal(stage.get('week-01.json').notDrawn?.['w01-d1']?.code, 'PICTURE_LIMIT_REACHED');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
