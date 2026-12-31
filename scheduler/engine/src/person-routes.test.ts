// The personal-brand routes of the review server, as Brandbasket uses them: set up, upload the resume, confirm or remove lines, ask for posts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CopyStage } from './copy-stage.ts';
import { JobStore } from './job-store.ts';
import { ReviewStore } from './review-store.ts';
import { createReviewServer } from './review-server.ts';
import { photoJpeg } from './own-photo-fixture.ts';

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

test('several links are saved in their order, each once; a wrong one is named, and a product that sends one link still can', async () => {
  const s = await start();
  try {
    const asha = s.as('person-asha');
    const save = (more: object) => asha('/review/person', { body: { ...profile, consent: true, ...more } });
    const read = async (r: Response) => { const { links, link } = ((await r.json()) as { profile: { links?: string[]; link?: string } }).profile; return { links, link }; };
    assert.deepEqual(await read(await save({ links: ['github.com/asha', '', 'https://asha.dev/', 'github.com/asha/'] })), { links: ['https://github.com/asha', 'https://asha.dev'], link: 'https://github.com/asha' });
    const bad = await save({ links: ['asha.dev', 'my site'] });
    assert.equal(bad.status, 400);
    assert.match(((await bad.json()) as { error: string }).error, /"my site" is not a web address/);
    assert.equal((await save({ links: Array.from({ length: 6 }, (_, i) => `asha.dev/${i}`) })).status, 400);
    assert.deepEqual((await read(await asha('/review/person'))).links, ['https://github.com/asha', 'https://asha.dev'], 'a refused save changes nothing');
    assert.deepEqual(await read(await save({ link: 'asha.blog' })), { links: ['https://asha.blog'], link: 'https://asha.blog' });
    assert.deepEqual(await read(await save({ links: [] })), { links: undefined, link: undefined });
  } finally { await s.done(); }
});

const IDEA = { id: 't-0123456789', topic: 'Smaller review queues', question: 'What has helped your team read changes sooner?', url: 'https://news.example.com/a', site: 'news.example.com' };
type Trends = { state: string; canFind: boolean; ideas: Array<{ id: string; view: string; written: boolean }> };

test('topics are searched for when the person asks, one search at a time and a few a week', async () => {
  const s = await start();
  try {
    const asha = s.as('person-asha');
    assert.equal((await asha('/review/person/trends', { body: {} })).status, 404, 'not before the setup');
    await asha('/review/person', { body: { ...profile, consent: true } });
    const trends = async (): Promise<Trends> => ((await (await asha('/review/person')).json()) as { trends: Trends }).trends;
    assert.deepEqual(await trends(), { state: 'none', canFind: true, ideas: [] });
    for (let n = 0; n < 3; n += 1) {
      const asked = await asha('/review/person/trends', { body: {} });
      assert.equal(asked.status, 202, JSON.stringify(await asked.clone().json()));
      assert.equal((await trends()).state, 'finding');
      assert.equal((await asha('/review/person/trends', { body: {} })).status, 200, 'the one running is shown again');
      const job = s.jobs.list({ brand: 'person-asha' }).find((j) => j.kind === 'trends' && j.state === 'queued');
      s.jobs.update(job?.id as string, { state: n === 0 ? 'failed' : 'succeeded' });
      if (n === 0) assert.equal((await trends()).state, 'failed');
      writeFileSync(join(s.root, 'brands', 'person-asha', 'trends.json'), JSON.stringify({ version: 1, at: '2026-12-21T06:00:00Z', ideas: [IDEA] }));
    }
    const again = await asha('/review/person/trends', { body: {} });
    assert.equal(again.status, 202, 'a search that failed is not counted against them');
    s.jobs.update(s.jobs.list({ brand: 'person-asha' }).find((j) => j.state === 'queued')?.id as string, { state: 'succeeded' });
    assert.deepEqual([(await trends()).state, (await trends()).canFind, (await trends()).ideas.length], ['ready', false, 1]);
    const over = await asha('/review/person/trends', { body: {} });
    assert.equal(over.status, 400);
    assert.match(((await over.json()) as { error: string }).error, /this week/);
  } finally { await s.done(); }
});

test('a view on a topic starts the posts, and is refused for a topic that is not theirs or while posts are being written', async () => {
  const s = await start();
  try {
    const asha = s.as('person-asha');
    await asha('/review/person', { body: { ...profile, about: 'I teach a chess class on Sundays.', consent: true } });
    writeFileSync(join(s.root, 'brands', 'person-asha', 'trends.json'), JSON.stringify({ version: 1, at: '2026-12-21T06:00:00Z', ideas: [IDEA] }));
    const text = 'We stopped letting reviews wait overnight and I would not go back.';
    const say = (body: Record<string, unknown>) => asha('/review/person/view', { body });
    assert.equal((await say({ ideaId: 't-9999999999', text })).status, 400);
    const short = await say({ ideaId: IDEA.id, text: 'I agree with this idea.' });
    assert.match(((await short.json()) as { error: string }).error, /little more/);
    assert.equal(s.jobs.list({ brand: 'person-asha' }).length, 0, 'nothing is started for a refused view');
    const made = await say({ ideaId: IDEA.id, text, startDate: '2026-12-28' });
    assert.equal(made.status, 202, JSON.stringify(await made.clone().json()));
    const { job } = (await made.json()) as { job: { kind: string; topicId: string; days: number; startDate: string } };
    assert.deepEqual([job.kind, job.topicId, job.days, job.startDate], ['person', IDEA.id, 3, '2026-12-28']);
    const busy = await say({ ideaId: IDEA.id, text: `${text} Really.` });
    assert.equal(busy.status, 400);
    assert.match(((await busy.json()) as { error: string }).error, /still being written/);
    const view = (await (await asha('/review/person')).json()) as { trends: Trends };
    assert.deepEqual([view.trends.ideas[0]?.view, view.trends.ideas[0]?.written], [text, false]);
    // Another customer sees nothing of it.
    assert.deepEqual(await (await s.as('person-other')('/review/person')).json(), { setUp: false });
  } finally { await s.done(); }
});

test('through the routes: a person edits their own post freely, and changing a line says which posts it touches', async () => {
  const s = await start();
  try {
    const asha = s.as('person-asha');
    await (await asha('/review/person', { body: { ...profile, consent: true } })).json();
    type View = { facts: Array<{ id: string; text: string }>; affected?: { waiting: number; drawn: unknown[] } };
    const view = (await (await asha('/review/person/material?name=resume.txt', { method: 'PUT', raw: Buffer.from('Experience\nWrote the on-call guide the whole team uses\nRan the support desk for two years') })).json()) as View;
    const line = view.facts.find((f) => f.text.startsWith('Wrote the on-call'))?.id as string;
    const dir = join(s.root, 'brands', 'person-asha');
    const caption = 'I wrote the guide.';
    writeFileSync(join(dir, 'week-01.json'), JSON.stringify({ brand: 'person-asha', posts: [{ id: 'person-01-1', date: '2026-12-28T10:00:00+05:30', headline: 'The guide we all use', caption, hashtags: [], factIds: [line], variants: { linkedin: { caption, hashtags: [] } } }] }));
    new CopyStage(dir, 'person-asha').open('week-01.json', [{ postId: 'person-01-1', date: '2026-12-28', headline: 'The guide we all use', caption, captions: { linkedin: { text: caption } } }]);
    const edit = (text: string): Promise<Response> => asha('/review/copy/person-asha/week-01.json/person-01-1/edit', { method: 'PUT', body: { caption: text, network: 'linkedin' } });
    const own = await edit('I rewrote the guide 3 times.');
    assert.equal(own.status, 200, JSON.stringify(await own.clone().json()));
    const banned = await edit('It changed my salary.');
    assert.ok(banned.status >= 400);
    assert.match(JSON.stringify(await banned.json()), /never to mention/);
    const same = (await (await asha('/review/person/facts', { body: { factId: view.facts.find((f) => f.id !== line)?.id, decision: 'remove' } })).json()) as View;
    assert.equal(same.affected, undefined);
    const changed = (await (await asha('/review/person/facts', { body: { factId: line, decision: 'edit', text: 'Wrote half of the on-call guide' } })).json()) as View;
    assert.deepEqual(changed.affected, { waiting: 1, drawn: [] });
    assert.equal((await edit('I wrote half of it, over 2 weeks.')).status, 200);
    const avoided = (await (await asha('/review/person', { body: { ...profile, avoid: ['salary', 'weeks'], consent: true } })).json()) as View;
    assert.deepEqual(avoided.affected, { waiting: 1, drawn: [] });
  } finally { await s.done(); }
});

type Stories = { state: string; canFind: boolean; questions: Array<{ factId: string; line: string; question: string; answer: string; written: boolean }> };

test('the person is asked one question about each line, and their answers start the posts', async () => {
  const s = await start();
  try {
    const asha = s.as('person-asha');
    assert.equal((await asha('/review/person/questions', { body: {} })).status, 404, 'not before the setup');
    await asha('/review/person', { body: { ...profile, consent: true } });
    const stories = async (): Promise<Stories> => ((await (await asha('/review/person')).json()) as { stories: Stories }).stories;
    const early = await asha('/review/person/questions', { body: {} });
    assert.match(((await early.json()) as { error: string }).error, /resume|few lines/, 'nothing is paid for when there is no line to ask about');
    const up = (await (await asha('/review/person/material?name=resume.txt', { method: 'PUT', raw: Buffer.from('Experience\nWrote the on-call guide the whole team uses\nRan the support desk for two years') })).json()) as { facts: Array<{ id: string; text: string }> };
    const [guide, desk] = ['Wrote the on-call', 'Ran the support'].map((start) => up.facts.find((f) => f.text.startsWith(start)) as { id: string; text: string });
    assert.deepEqual(await stories(), { state: 'none', canFind: true, questions: [] });
    assert.equal((await asha('/review/person/questions', { body: {} })).status, 202);
    assert.equal((await stories()).state, 'finding');
    assert.equal((await asha('/review/person/questions', { body: {} })).status, 200, 'the one running is shown again');
    s.jobs.update(s.jobs.list({ brand: 'person-asha' }).find((j) => j.kind === 'questions')?.id as string, { state: 'succeeded' });
    const dir = join(s.root, 'brands', 'person-asha');
    writeFileSync(join(dir, 'questions.json'), JSON.stringify({ version: 1, at: '2026-12-21T06:00:00Z', questions: [{ factId: guide?.id, line: guide?.text, question: 'What went wrong before the guide?' }, { factId: desk?.id, line: desk?.text, question: 'Who called most often?' }] }));
    assert.deepEqual([(await stories()).state, (await stories()).questions.map((q) => [q.question, q.answer, q.written])], ['ready', [['What went wrong before the guide?', '', false], ['Who called most often?', '', false]]]);

    const tell = (body: Record<string, unknown>): Promise<Response> => asha('/review/person/stories', { body });
    const text = 'Someone called me at 3 at night because only I knew how to restart it. I wrote the steps down the next morning.';
    assert.equal((await tell({ answers: [] })).status, 400);
    assert.equal((await tell({ answers: [{ factId: 'nope', text }] })).status, 400);
    assert.match(((await (await tell({ answers: [{ factId: guide?.id, text }, { factId: desk?.id, text: 'A lot.' }] })).json()) as { error: string }).error, /little more/);
    assert.equal(s.jobs.list({ brand: 'person-asha' }).filter((j) => j.kind === 'person').length, 0, 'all of it or nothing');
    assert.equal((await stories()).questions[0]?.answer, '');
    const made = await tell({ answers: [{ factId: guide?.id, text }], startDate: '2026-12-28' });
    assert.equal(made.status, 202, JSON.stringify(await made.clone().json()));
    const { job } = (await made.json()) as { job: { kind: string; days: number; startDate: string } };
    assert.deepEqual([job.kind, job.days, job.startDate], ['person', 1, '2026-12-28'], 'one post for each answer');
    assert.equal((await stories()).questions[0]?.answer, text);
    assert.match(((await (await tell({ answers: [{ factId: desk?.id, text }] })).json()) as { error: string }).error, /still being written/);
    // A line the person takes away is not asked about any more.
    await asha('/review/person/facts', { body: { factId: desk?.id, decision: 'remove' } });
    assert.deepEqual((await stories()).questions.map((q) => q.factId), [guide?.id]);
  } finally { await s.done(); }
});

test('a person puts their own photo on a post: it waits for approval again, can be chosen twice, and is refused once approved or for a business', async () => {
  const s = await start();
  try {
    const asha = s.as('person-asha');
    await asha('/review/person', { body: { ...profile, consent: true } });
    const dir = join(s.root, 'brands', 'person-asha');
    const drawn = join(s.root, 'drawn.jpg');
    writeFileSync(drawn, photoJpeg(1080, 1080));
    const add = (brand: string, createdBy?: string): string => new ReviewStore(join(s.root, 'brands', brand), brand).addVersion({ postId: 'person-01-1', planFile: 'week-01.json', network: 'linkedin', width: 1080, height: 1080, headline: 'H', caption: 'My words', ctaUrl: 'https://person.invalid', factIds: [], evidence: [], imagePath: drawn, validation: { accepted: true, readings: 1, defects: [], reportFile: 'x' }, attempts: 1, costUsd: 0, ...(createdBy ? { createdBy, again: true } : {}) }).versionId;
    const first = add('person-asha');
    const put = (id: string, raw: Buffer): Promise<Response> => asha(`/review/posts/${id}/photo`, { method: 'PUT', raw });
    const refused = await put(first, Buffer.from('not a photo'));
    assert.equal(refused.status, 400);
    assert.match(((await refused.json()) as { error: string }).error, /could not be read/);
    const mine = photoJpeg(1200, 900, 'Exif GPS here');
    const made = await put(first, mine);
    assert.equal(made.status, 200, JSON.stringify(await made.clone().json()));
    const { version } = (await made.json()) as { version: { versionId: string; status: string; caption: string } };
    assert.deepEqual([version.status, version.caption], ['pending', 'My words']);
    const shown = Buffer.from(await (await asha(`/review/posts/${version.versionId}/image`)).arrayBuffer());
    assert.deepEqual(shown, photoJpeg(1200, 900), 'what the photo says about the place is gone');
    assert.equal((await put(first, mine)).status, 409, 'the older picture is no longer the one to change');
    const redrawn = add('person-asha', 'engine');
    const again = ((await (await put(redrawn, mine)).json()) as { version: { versionId: string; status: string } }).version;
    assert.equal(again.status, 'pending', 'the same photo can come back after a drawing');
    assert.equal((await asha(`/review/posts/${again.versionId}/approve`, { body: {} })).status, 200);
    assert.equal((await put(again.versionId, photoJpeg(1000, 1000))).status, 409);
    assert.equal((await s.as('person-other')(`/review/posts/${again.versionId}/photo`, { method: 'PUT', raw: mine })).status, 404);
    rmSync(join(dir, 'person.json'));
    assert.equal((await put(add('person-asha', 'engine'), mine)).status, 409, 'a business keeps its posters');
  } finally { await s.done(); }
});
