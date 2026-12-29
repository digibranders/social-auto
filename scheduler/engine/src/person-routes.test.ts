// The personal-brand routes of the review server, as Brandbasket uses them: set up, upload the resume, confirm or remove lines, ask for posts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobStore } from './job-store.ts';
import { createReviewServer } from './review-server.ts';

const PRODUCT = 'brandbasket-secret-0123456789';
const fixture = (name: string): string => readFileSync(join(import.meta.dirname, 'fixtures', 'person', name), 'utf8');

async function start() {
  const root = mkdtempSync(join(tmpdir(), 'person-routes-'));
  const brandsRoot = join(root, 'brands');
  mkdirSync(brandsRoot, { recursive: true });
  const server = createReviewServer({ brandsRoot, secret: 'staff-secret-0123456789', jobsRoot: join(root, 'jobs'), products: [{ id: 'brandbasket', secret: PRODUCT }], ledgerFile: join(root, 'none.jsonl'), now: () => new Date('2026-12-21T06:00:00Z') });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const as = (brand: string) => (path: string, init: { body?: unknown; method?: string; raw?: Buffer } = {}): Promise<Response> => fetch(`${base}${path}`, {
    method: init.method ?? (init.body === undefined && init.raw === undefined ? 'GET' : 'POST'),
    headers: { Authorization: `Bearer ${PRODUCT}`, 'X-Brand': brand, 'X-Actor': 'brandbasket:user-1', ...(init.raw ? {} : { 'Content-Type': 'application/json' }) },
    ...(init.raw ? { body: new Uint8Array(init.raw) } : init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  return { as, root, jobs: new JobStore(join(root, 'jobs')), done: async () => { await new Promise((resolve) => server.close(resolve)); rmSync(root, { recursive: true, force: true }); } };
}

const profile = { name: 'Asha Verma', role: 'Senior Backend Engineer', knownFor: 'Reliable systems', audience: 'Engineers', tone: 'calm', samples: ['Most outages are not clever.'], avoid: ['salary'] };

test('a customer sets up a personal brand, uploads a resume, decides on held lines and asks for posts', async () => {
  const s = await start();
  try {
    const asha = s.as('person-asha');
    assert.deepEqual(await (await asha('/review/person')).json(), { setUp: false });
    // Consent is required.
    assert.equal((await asha('/review/person', { body: { ...profile } })).status, 400);
    const set = await asha('/review/person', { body: { ...profile, consent: true } });
    assert.equal(set.status, 200, JSON.stringify(await set.clone().json()));
    assert.equal(((await set.json()) as { hasMaterial: boolean }).hasMaterial, false);
    // No posts without material.
    assert.equal((await asha('/review/jobs', { body: { kind: 'person' } })).status, 400);
    // The resume goes up as a file; the file is read and thrown away, private lines never come back.
    const up = await asha('/review/person/material?name=resume.txt', { method: 'PUT', raw: Buffer.from(fixture('resume-engineer.txt')) });
    assert.equal(up.status, 200, JSON.stringify(await up.clone().json()));
    const view = (await up.json()) as { facts: Array<{ id: string; text: string; state: string }>; leftOut: Record<string, number>; hasMaterial: boolean };
    assert.equal(view.hasMaterial, true);
    const everything = JSON.stringify(view);
    for (const secret of ['asha.verma@example.com', '98765', 'Lake View', '12 March 1991']) assert.ok(!everything.includes(secret), `${secret} must never be returned`);
    assert.ok((view.leftOut['contact'] ?? 0) >= 1);
    const award = view.facts.find((f) => f.text.includes('Best Engineer award'));
    assert.equal(award?.state, 'confirm');
    const confirmed = (await (await asha('/review/person/facts', { body: { factId: award?.id, decision: 'confirm' } })).json()) as { facts: Array<{ id: string; state: string }> };
    assert.equal(confirmed.facts.find((f) => f.id === award?.id)?.state, 'ready');
    assert.equal((await asha('/review/person/facts', { body: { factId: 'nope', decision: 'confirm' } })).status, 400);
    const edited = (await (await asha('/review/person/facts', { body: { factId: award?.id, decision: 'edit', text: 'Best Engineer award at Kiteflow in 2022' } })).json()) as { facts: Array<{ text: string; state: string }> };
    assert.equal(edited.facts.find((f) => f.text === 'Best Engineer award at Kiteflow in 2022')?.state, 'ready');
    assert.equal((await asha('/review/person/facts', { body: { factId: award?.id, decision: 'edit' } })).status, 400);
    const plus = (await (await asha('/review/person/facts', { body: { decision: 'add', section: 'skills', text: 'Running calm incident reviews' } })).json()) as { facts: Array<{ text: string; section: string }> };
    assert.equal(plus.facts.find((f) => f.text === 'Running calm incident reviews')?.section, 'skills');
    assert.equal((await asha('/review/person/facts', { body: { decision: 'add', section: 'skills' } })).status, 400);
    // Posts: LinkedIn only, one run at a time.
    const asked = await asha('/review/jobs', { body: { kind: 'person', count: 3, startDate: '2026-12-28' } });
    assert.equal(asked.status, 202, JSON.stringify(await asked.clone().json()));
    const { job } = (await asked.json()) as { job: { id: string; kind: string; networks: string[]; brand: string } };
    assert.deepEqual([job.kind, job.networks, job.brand], ['person', ['linkedin'], 'person-asha']);
    const again = await asha('/review/jobs', { body: { kind: 'person' } });
    assert.equal(((await again.json()) as { job: { id: string } }).job.id, job.id);
    assert.equal((await asha('/review/jobs', { body: { kind: 'person', count: 9 } })).status, 400);
  } finally { await s.done(); }
});

test('another customer sees nothing of a person\'s setup', async () => {
  const s = await start();
  try {
    await (await s.as('person-asha')('/review/person', { body: { ...profile, consent: true } })).json();
    const other = s.as('person-other');
    assert.deepEqual(await (await other('/review/person')).json(), { setUp: false });
    assert.equal(existsSync(join(s.root, 'brands', 'person-other', 'person.json')), false);
  } finally { await s.done(); }
});

test('a file that is not a resume is refused with a plain sentence', async () => {
  const s = await start();
  try {
    const asha = s.as('person-asha');
    await asha('/review/person', { body: { ...profile, consent: true } });
    const bad = await asha('/review/person/material?name=resume.pages', { method: 'PUT', raw: Buffer.from('x') });
    assert.equal(bad.status, 400);
    assert.match(((await bad.json()) as { error: string }).error, /use a PDF, a Word/);
  } finally { await s.done(); }
});

test('a real PDF resume goes through the route', { skip: (() => { try { execFileSync('which', ['pdftotext'], { stdio: 'ignore' }); return existsSync('/usr/sbin/cupsfilter') ? false : 'cupsfilter is not installed'; } catch { return 'pdftotext is not installed'; } })() }, async () => {
  const s = await start();
  try {
    const dir = mkdtempSync(join(tmpdir(), 'pdf-'));
    writeFileSync(join(dir, 'r.txt'), 'SKILLS\nGo, Python, PostgreSQL, system design\n');
    const pdf = execFileSync('cupsfilter', [join(dir, 'r.txt')], { stdio: ['ignore', 'pipe', 'ignore'] });
    rmSync(dir, { recursive: true, force: true });
    const asha = s.as('person-asha');
    await asha('/review/person', { body: { ...profile, consent: true } });
    const up = await asha('/review/person/material?name=resume.pdf', { method: 'PUT', raw: pdf });
    assert.equal(up.status, 200, JSON.stringify(await up.clone().json()));
    assert.ok(((await up.json()) as { facts: Array<{ text: string }> }).facts.some((f) => f.text.includes('PostgreSQL')));
  } finally { await s.done(); }
});

test('a full setup with long earlier posts and typed lines is accepted, and editing it keeps the resume', async () => {
  const s = await start();
  try {
    const asha = s.as('person-asha');
    const long = 'I write about the small things that make a payment system calm. '.repeat(14).slice(0, 900);
    await asha('/review/person', { body: { ...profile, samples: [long, long, long], about: 'I teach a chess class on Sundays. '.repeat(85).slice(0, 2900), consent: true } });
    const up = await asha('/review/person/material?name=resume.txt', { method: 'PUT', raw: Buffer.from(fixture('resume-engineer.txt')) });
    assert.equal(up.status, 200, JSON.stringify(await up.clone().json()));
    const edited = await asha('/review/person', { body: { ...profile, role: 'Staff Engineer', consent: true } });
    assert.equal(edited.status, 200, JSON.stringify(await edited.clone().json()));
    const view = (await edited.json()) as { profile: { role: string }; about: string; facts: Array<{ section: string }> };
    assert.equal(view.profile.role, 'Staff Engineer');
    assert.ok(view.facts.some((f) => f.section === 'experience'), 'the resume is still there');
    assert.match(view.about, /chess class/);
  } finally { await s.done(); }
});

test('a resume can be scanned to fill the boxes before anything is set up, and nothing is saved', async () => {
  const s = await start();
  try {
    const answer = await s.as('person-new')('/review/person/scan?name=resume.txt', { method: 'PUT', raw: Buffer.from(fixture('resume-engineer.txt')) });
    assert.equal(answer.status, 200, JSON.stringify(await answer.clone().json()));
    const { suggestion } = (await answer.json()) as { suggestion: { name: string; role: string } };
    assert.deepEqual([suggestion.name, suggestion.role], ['Asha Verma', 'Senior Backend Engineer']);
    assert.equal(existsSync(join(s.root, 'brands', 'person-new')), false, 'nothing is kept');
  } finally { await s.done(); }
});

test('the link to share is saved, shown back, changed and cleared; a wrong one is refused in plain words', async () => {
  const s = await start();
  try {
    const asha = s.as('person-asha');
    const save = (link?: string) => asha('/review/person', { body: { ...profile, consent: true, ...(link === undefined ? {} : { link }) } });
    const linkOf = async (r: Response) => ((await r.json()) as { profile: { link?: string } }).profile.link;
    assert.equal(await linkOf(await save('github.com/asha')), 'https://github.com/asha');
    const bad = await save('not a link');
    assert.equal(bad.status, 400);
    assert.match(((await bad.json()) as { error: string }).error, /web address/);
    assert.equal(await linkOf(await asha('/review/person')), 'https://github.com/asha', 'a refused save changes nothing');
    assert.equal(await linkOf(await save('')), undefined);
  } finally { await s.done(); }
});
