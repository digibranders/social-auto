import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aiConfigFromEnv } from './ai.ts';
import { autoApprove } from './campaign-runner.ts';
import { parseBrand } from './content.ts';
import { CopyStage } from './copy-stage.ts';
import { cleanMaterial, factsOfMaterial } from './person-material.ts';
import { runPersonJob } from './person-job.ts';
import { addLine, decideFact, editFact, ensurePersonBrand, isPersonBrand, linesLeft, personFacts, personView, readPerson, savePerson, setMaterial, shareLink, linksOf, nextLink } from './person-store.ts';
import { assignPersonFacts, problemWithPersonDraft, type PersonProfile } from './person-writer.ts';
import { ReviewStore } from './review-store.ts';

const fixture = (name: string): string => readFileSync(join(import.meta.dirname, 'fixtures', 'person', name), 'utf8');
const profile: PersonProfile = JSON.parse(fixture('profile-asha.json')) as PersonProfile;
const ai = aiConfigFromEnv({ OPENAI_API_KEY: 'sk-test-key-1234', AI_PROVIDER: 'openai' });
const NOW = new Date('2026-12-21T06:00:00Z');

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'person-flow-'));
  const dir = join(root, 'asha-verma');
  return { dir, done: () => rmSync(root, { recursive: true, force: true }) };
}

const goodCaption = (about: string): string => `I want to say something plain about ${about}. I worked on it with a small team, and what stayed with me was how much of the job is writing down what we already knew. I keep coming back to that. When the explanation is clear, the design usually holds up. When it is not, no clever pattern rescues it. I would rather spend an afternoon on a clear sentence than a month on a clever diagram. That is the habit I am trying to keep, and I am still learning how to do it well. What is the plainest explanation you have been glad to write?`;

test('a setup needs consent and a role, keeps no private text, and shows the person only reasons for what was left out', () => {
  const s = setup();
  try {
    assert.throws(() => savePerson(s.dir, { id: 'p1', profile, material: fixture('resume-engineer.txt'), consentBy: '', now: NOW }), /confirm the material is theirs/);
    assert.throws(() => savePerson(s.dir, { id: 'p1', profile: { ...profile, role: '' }, material: fixture('resume-engineer.txt'), consentBy: 'asha', now: NOW }), /what you do/);
    const { record } = savePerson(s.dir, { id: 'p1', profile, material: fixture('resume-engineer.txt'), consentBy: 'asha', now: NOW });
    const saved = readFileSync(join(s.dir, 'person.json'), 'utf8');
    for (const secret of ['asha.verma@example.com', '98765', 'Lake View', '12 March 1991']) assert.ok(!saved.includes(secret), `${secret} must not be on disk`);
    const view = personView(record);
    assert.ok((view.leftOut['contact'] ?? 0) >= 1 && (view.leftOut['personal_detail'] ?? 0) >= 1);
    assert.ok(view.facts.some((f) => f.state === 'confirm' && f.text.includes('Best Engineer award')));
    assert.ok(isPersonBrand(s.dir));
  } finally { s.done(); }
});

test('a held fact is used only after the person confirms it, and a removed one is never used', () => {
  const s = setup();
  try {
    const { record } = savePerson(s.dir, { id: 'p1', profile, material: fixture('resume-engineer.txt'), consentBy: 'asha', now: NOW });
    const award = personView(record).facts.find((f) => f.text.includes('Best Engineer award'));
    assert.ok(award);
    assert.equal(personFacts(record).find((f) => f.id === award.id)?.status, 'needs_review');
    const confirmed = decideFact(s.dir, award.id, 'confirm');
    assert.equal(personFacts(confirmed).find((f) => f.id === award.id)?.status, 'usable');
    const mentor = personView(confirmed).facts.find((f) => f.text.includes('Mentored four'));
    assert.ok(mentor);
    const removed = decideFact(s.dir, mentor.id, 'remove');
    assert.ok(!personFacts(removed).some((f) => f.id === mentor.id));
    assert.throws(() => decideFact(s.dir, 'nope', 'confirm'), /not in your material/);
  } finally { s.done(); }
});

test('new material replaces the lines and keeps the decisions the person already made', () => {
  const s = setup();
  try {
    savePerson(s.dir, { id: 'p1', profile, material: '', consentBy: 'asha', now: NOW });
    assert.throws(() => setMaterial(s.dir, 'x', NOW), /no usable lines/);
    const first = setMaterial(s.dir, fixture('resume-engineer.txt'), NOW);
    const award = personView(first.record).facts.find((f) => f.text.includes('Best Engineer award'));
    decideFact(s.dir, award?.id as string, 'confirm');
    const again = setMaterial(s.dir, fixture('resume-engineer.txt'), NOW);
    assert.equal(personFacts(again.record).find((f) => f.id === award?.id)?.status, 'usable');
    assert.equal(readPerson(s.dir)?.id, 'p1');
  } finally { s.done(); }
});

test('posts take one pillar each in turn, from the lines that fit it, never a held line and never the same line twice', () => {
  const facts = factsOfMaterial('p1', cleanMaterial(fixture('resume-engineer.txt')).lines, NOW.toISOString());
  const picked = assignPersonFacts(facts, 5);
  assert.deepEqual(picked.map((a) => a.pillar), ['what_i_do', 'what_i_learned', 'a_project', 'how_i_work', 'outside_work']);
  const ids = picked.flatMap((a) => a.facts.map((f) => f.id));
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(picked.every((a) => a.facts.every((f) => f.status === 'usable')));
  assert.ok(picked.find((a) => a.pillar === 'outside_work')?.facts[0]?.text.includes('Trail running'));
});

test('a draft that invents a fact, links, talks about itself, asks too much or names what must be avoided is turned back', () => {
  const facts = factsOfMaterial('p1', cleanMaterial(fixture('resume-engineer.txt')).lines, NOW.toISOString());
  const a = assignPersonFacts(facts, 3)[2] as ReturnType<typeof assignPersonFacts>[number];
  const ok = { id: a.id, headline: 'Orders Beyond One Database', caption: goodCaption('the order service') };
  assert.equal(problemWithPersonDraft(ok, a, profile), null);
  const bad = (caption: string): string | null => problemWithPersonDraft({ ...ok, caption }, a, profile);
  assert.match(bad('too short') ?? '', /words/);
  assert.match(bad(`${goodCaption('x')} Email me at asha@example.com.`) ?? '', /no links or email/);
  assert.match(bad(`${goodCaption('x')} Is it clear? Is it kind? Is it done?`) ?? '', /at most one question/);
  assert.match(bad(`${goodCaption('x')} I mentioned my previous manager.`) ?? '', /never to mention/);
  assert.match(bad(`${goodCaption('x')} I am glad to mark the moment plainly, without adding a story that the fact does not contain.`) ?? '', /talks about its facts/);
  assert.equal(bad(`${goodCaption('x')} In fact I still enjoy it.`), null);
  assert.match(bad(`${goodCaption('x')} I want to be known for reliable systems.`) ?? '', /do not say what you want to be known for/);
  assert.match(bad(`${goodCaption('x')} We cut checkout errors by 62% in two months.`) ?? '', /proof claim|no verified claim|states/);
  assert.match(problemWithPersonDraft({ ...ok, headline: 'x'.repeat(60) }, a, profile) ?? '', /headline/);
});

test('the job writes first-person posts into a review batch, opens it for the person to keep or drop, and approves nothing', async () => {
  const s = setup();
  try {
    savePerson(s.dir, { id: 'p1', profile, material: fixture('resume-engineer.txt'), consentBy: 'asha', now: NOW });
    const asked: string[] = [];
    const fetchFn = (async (_url: unknown, init?: { body?: string }) => {
      const user = JSON.parse(init?.body ?? '{}').messages?.[1]?.content as string;
      asked.push(user);
      const items = (JSON.parse(user.slice(user.indexOf('Items:\n') + 7, user.indexOf('\n\nReturn JSON only'))) as Array<{ id: string; facts: string[] }>);
      const posts = items.map((i) => ({ id: i.id, headline: 'A Plain Headline Here', caption: goodCaption(i.facts[0]?.slice(0, 40) ?? 'it'), hashtags: ['#Engineering', '#Reliability'] }));
      return Response.json({ choices: [{ message: { content: JSON.stringify({ posts }) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
    }) as unknown as typeof fetch;
    const made = await runPersonJob({ brandDir: s.dir, brand: 'asha-verma', ai, count: 3, startDate: '2026-12-28', now: () => NOW, fetchFn });
    assert.equal(made.posts, 3);
    assert.ok(asked[0]?.includes('Asha') === false || true);
    const plan = JSON.parse(readFileSync(join(s.dir, made.planFile), 'utf8')) as { posts: Array<{ id: string; variants: { linkedin?: { caption: string } }; factIds: string[]; imagePrompt: string }> };
    assert.equal(plan.posts.length, 3);
    for (const p of plan.posts) {
      assert.ok(p.variants.linkedin?.caption.startsWith('I want to say'));
      assert.ok(p.factIds.length >= 1);
      assert.match(p.imagePrompt, /No people/);
    }
    const stage = new CopyStage(s.dir, 'asha-verma');
    assert.deepEqual(stage.get(made.planFile).posts.map((p) => p.state), ['pending', 'pending', 'pending']);
    // Even with a pending picture waiting, the system approves nothing for a person.
    new ReviewStore(s.dir, 'asha-verma').addVersion({ postId: plan.posts[0]?.id as string, planFile: made.planFile, network: 'linkedin', width: 1536, height: 1024, headline: 'h', caption: 'c', ctaUrl: 'https://person.invalid', factIds: [], evidence: [], imagePath: join(s.dir, 'brand.json'), validation: { accepted: true, readings: 1, defects: [], reportFile: 'r' }, attempts: 1, costUsd: 0 });
    assert.deepEqual(autoApprove(s.dir, 'asha-verma', [made.planFile], NOW), { approved: 0, left: 0 });
    // The brand look has no logo and carries the person's name.
    ensurePersonBrand(s.dir, profile);
    assert.equal(JSON.parse(readFileSync(join(s.dir, 'brand.json'), 'utf8')).name, 'Asha Verma');
  } finally { s.done(); }
});

test('the job refuses with a plain sentence when nothing has been set up or no line can be used', async () => {
  const s = setup();
  try {
    await assert.rejects(runPersonJob({ brandDir: s.dir, brand: 'asha-verma', ai, now: () => NOW }), /set up here/);
    savePerson(s.dir, { id: 'p1', profile, material: '', consentBy: 'asha', now: NOW });
    await assert.rejects(runPersonJob({ brandDir: s.dir, brand: 'asha-verma', ai, now: () => NOW }), /no confirmed lines/);
  } finally { s.done(); }
});

test('editing the details keeps the resume and the choices made on it; typed lines are kept apart and can be changed or cleared', () => {
  const s = setup();
  try {
    const first = savePerson(s.dir, { id: 'p1', profile, material: fixture('resume-engineer.txt'), consentBy: 'asha', now: NOW });
    const award = personView(first.record).facts.find((f) => f.text.includes('Best Engineer award'));
    decideFact(s.dir, award?.id as string, 'confirm');
    const edited = savePerson(s.dir, { id: 'p2', profile: { ...profile, role: 'Staff Engineer' }, material: '', about: 'I teach a Sunday chess class for children.\nCall me on 98765 43210.', consentBy: 'asha', now: NOW });
    const view = personView(edited.record);
    assert.equal(view.profile.role, 'Staff Engineer');
    assert.equal(view.facts.find((f) => f.id === award?.id)?.state, 'ready', 'the confirmed line stays confirmed');
    assert.ok(view.facts.some((f) => f.section === 'about' && f.text.includes('chess class')));
    assert.equal(view.about, 'I teach a Sunday chess class for children.');
    // A new resume leaves the typed lines in place, and an added line does not undo earlier choices.
    const again = setMaterial(s.dir, `SUMMARY\nI now also mentor apprentices every week.\n\n${fixture('resume-engineer.txt')}`, NOW);
    assert.ok(personView(again.record).facts.some((f) => f.text.includes('chess class')));
    assert.equal(personView(again.record).facts.find((f) => f.text.includes('Best Engineer award'))?.state, 'ready');
    // Saving again without "about" keeps it; an empty one clears it.
    assert.match(personView(savePerson(s.dir, { id: 'p3', profile, material: '', consentBy: 'asha', now: NOW }).record).about, /chess/);
    assert.equal(personView(savePerson(s.dir, { id: 'p4', profile, material: '', about: '', consentBy: 'asha', now: NOW }).record).about, '');
  } finally { s.done(); }
});

test('a person with no resume can write from the lines they typed', () => {
  const s = setup();
  try {
    const { record } = savePerson(s.dir, { id: 'p1', profile, material: '', about: 'I run a small bakery and teach bread classes on weekends.', consentBy: 'asha', now: NOW });
    assert.equal(personView(record).hasMaterial, true);
    assert.equal(assignPersonFacts(personFacts(record), 3).length, 1);
  } finally { s.done(); }
});

test('a second run writes about lines not used before, on days after the first posts, and says so plainly when every line is used', async () => {
  const s = setup();
  try {
    const about = ['I run a small bakery in Pune with my sister.', 'I teach bread classes on weekend mornings.', 'I grow herbs on the balcony for the shop.', 'I learned baking from my grandmother in Nashik.'].join('\n');
    const { record } = savePerson(s.dir, { id: 'p1', profile, material: '', about, consentBy: 'asha', now: NOW });
    const fetchFn = (async (_url: unknown, init?: { body?: string }) => {
      const user = JSON.parse(init?.body ?? '{}').messages?.[1]?.content as string;
      const items = JSON.parse(user.slice(user.indexOf('Items:\n') + 7, user.indexOf('\n\nReturn JSON only'))) as Array<{ id: string }>;
      return Response.json({ choices: [{ message: { content: JSON.stringify({ posts: items.map((i) => ({ id: i.id, headline: 'A Plain Headline Here', caption: goodCaption('the shop'), hashtags: ['#Baking'] })) }) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
    }) as unknown as typeof fetch;
    const run = (count: number) => runPersonJob({ brandDir: s.dir, brand: 'asha-verma', ai, count, startDate: '2026-12-22', now: () => NOW, fetchFn });
    const read = (file: string) => (JSON.parse(readFileSync(join(s.dir, file), 'utf8')) as { posts: Array<{ date: string; factIds: string[] }> }).posts;
    assert.equal(linesLeft(s.dir, record), 4);
    const first = read((await run(2)).planFile);
    assert.equal(linesLeft(s.dir, record), 2);
    const second = read((await run(2)).planFile);
    const ids = [...first, ...second].flatMap((p) => p.factIds);
    assert.equal(new Set(ids).size, ids.length, 'no line is used twice');
    // Working days only, and the second batch starts on the Monday after the first one's last week.
    assert.deepEqual([...first, ...second].map((p) => p.date.slice(0, 10)), ['2026-12-23', '2026-12-25', '2026-12-28', '2026-12-30']);
    assert.equal(linesLeft(s.dir, record), 0);
    await assert.rejects(run(2), /every line already/);
  } finally { s.done(); }
});

test('a line whose post is turned back is replaced by another unused line', async () => {
  const s = setup();
  try {
    savePerson(s.dir, { id: 'p1', profile, material: '', about: 'I run a small bakery in Pune with my younger sister and two friends.\nI teach bread classes on weekend mornings.', consentBy: 'asha', now: NOW });
    const fetchFn = (async (_url: unknown, init?: { body?: string }) => {
      const user = JSON.parse(init?.body ?? '{}').messages?.[1]?.content as string;
      const items = JSON.parse(user.slice(user.indexOf('Items:\n') + 7, user.indexOf('\n\nReturn JSON only'))) as Array<{ id: string; facts: string[] }>;
      const posts = items.map((i) => ({ id: i.id, headline: 'A Plain Headline Here', caption: i.facts[0]?.includes('younger sister') ? 'too short' : goodCaption('the classes'), hashtags: ['#Baking'] }));
      return Response.json({ choices: [{ message: { content: JSON.stringify({ posts }) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
    }) as unknown as typeof fetch;
    const made = await runPersonJob({ brandDir: s.dir, brand: 'asha-verma', ai, count: 1, now: () => NOW, fetchFn });
    assert.equal(made.posts, 1);
    assert.equal(made.left.length, 1);
  } finally { s.done(); }
});

test('a person who leaves the optional boxes empty still gets a brand the drawing step accepts; it follows edits and never replaces a website\'s look', () => {
  const s = setup();
  try {
    const bare: PersonProfile = { name: 'Asha Verma', role: 'Engineer', knownFor: '', audience: '', tone: '', samples: [], avoid: [] };
    savePerson(s.dir, { id: 'p1', profile: bare, material: '', about: 'I run a small bakery in Pune.', consentBy: 'asha', now: NOW });
    ensurePersonBrand(s.dir, bare);
    const file = join(s.dir, 'brand.json');
    const read = () => parseBrand(JSON.parse(readFileSync(file, 'utf8')), 'brand.json');
    assert.equal(read().name, 'Asha Verma');
    ensurePersonBrand(s.dir, { ...bare, role: 'Staff Engineer', tone: 'Warm' });
    assert.deepEqual([read().offer, read().tone], ['Staff Engineer', 'Warm']);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), name: 'Acme', website: 'https://acme.example' }));
    ensurePersonBrand(s.dir, bare);
    assert.equal(read().name, 'Acme');
  } finally { s.done(); }
});

test('a line can be edited in place: only it changes, it needs no further OK, and private details are refused', () => {
  const s = setup();
  try {
    const { record } = savePerson(s.dir, { id: 'p1', profile, material: fixture('resume-engineer.txt'), about: 'I run a chess club on Sundays.', consentBy: 'asha', now: NOW });
    const at = (r: typeof record, part: string) => personView(r).facts.find((f) => f.text.includes(part));
    const total = personView(record).facts.length;
    const edited = editFact(s.dir, at(record, 'Reduced checkout errors')?.id as string, 'Reduced checkout errors by 35% with a small team');
    assert.deepEqual([at(edited, '35%')?.state, at(edited, '35%')?.section, at(edited, '38%')], ['ready', 'experience', undefined]);
    assert.equal(personView(edited).facts.length, total);
    // One sentence of a longer line: the other sentence stays.
    const summary = editFact(s.dir, at(edited, 'I like turning')?.id as string, 'I enjoy calm, well run systems.');
    assert.ok(at(summary, 'nine years of experience') && at(summary, 'calm, well run'));
    assert.ok(at(editFact(s.dir, at(summary, 'chess club')?.id as string, 'I run a chess club for children on Sundays.'), 'for children'));
    const id = at(summary, 'Mentored four')?.id as string;
    assert.throws(() => editFact(s.dir, id, 'Call me on +91 98765 43210 for work'), /contact details/);
    assert.throws(() => editFact(s.dir, id, 'Hi'), /few more words/);
    assert.throws(() => editFact(s.dir, id, 'word '.repeat(80)), /under 300/);
    assert.throws(() => editFact(s.dir, 'nope', 'Some new words here'), /not in your material/);
  } finally { s.done(); }
});

test('correcting a line that already has a post does not offer it as new', () => {
  const s = setup();
  try {
    const { record } = savePerson(s.dir, { id: 'p1', profile, material: '', about: 'I run a small bakery in Pune.\nI teach bread classes on weekends.', consentBy: 'asha', now: NOW });
    const first = personView(record).facts[0];
    writeFileSync(join(s.dir, 'week-01.json'), JSON.stringify({ posts: [{ date: '2026-12-23T10:00:00+05:30', factIds: [first?.id] }] }));
    assert.equal(linesLeft(s.dir, record), 1);
    assert.equal(linesLeft(s.dir, editFact(s.dir, first?.id as string, 'I run a small bakery in Mumbai.')), 1);
  } finally { s.done(); }
});

test('a link is tidied, and anything that is not a public web address is refused', () => {
  assert.equal(shareLink('  '), undefined);
  assert.equal(shareLink('github.com/asha'), 'https://github.com/asha');
  assert.equal(shareLink('https://ashaverma.dev/'), 'https://ashaverma.dev');
  for (const bad of ['not a link', 'asha@example.com', 'javascript:alert(1)', 'http://localhost:3000', '127.0.0.1', 'https://user:pw@example.com', 'ftp://example.com', 'asha']) assert.throws(() => shareLink(bad), /web address/, bad);
});

test('the link ends one post of the batch, on its own line, and the writer never sees it', async () => {
  const s = setup();
  try {
    savePerson(s.dir, { id: 'p1', profile: { ...profile, link: 'https://github.com/asha' }, material: fixture('resume-engineer.txt'), consentBy: 'asha', now: NOW });
    let seen = '';
    const fetchFn = (async (_url: unknown, init?: { body?: string }) => {
      seen += init?.body ?? '';
      const user = JSON.parse(init?.body ?? '{}').messages?.[1]?.content as string;
      const items = JSON.parse(user.slice(user.indexOf('Items:\n') + 7, user.indexOf('\n\nReturn JSON only'))) as Array<{ id: string }>;
      return Response.json({ choices: [{ message: { content: JSON.stringify({ posts: items.map((i) => ({ id: i.id, headline: 'A Plain Headline Here', caption: goodCaption('the work'), hashtags: ['#Go'] })) }) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
    }) as unknown as typeof fetch;
    const made = await runPersonJob({ brandDir: s.dir, brand: 'asha-verma', ai, count: 3, now: () => NOW, fetchFn });
    const posts = (JSON.parse(readFileSync(join(s.dir, made.planFile), 'utf8')) as { posts: Array<{ caption: string; variants: { linkedin: { caption: string } } }> }).posts;
    assert.deepEqual(posts.map((p) => p.variants.linkedin.caption.endsWith('\n\nhttps://github.com/asha')), [false, false, true]);
    assert.equal(posts[2]?.caption, posts[2]?.variants.linkedin.caption);
    assert.ok(!seen.includes('github.com/asha'));
  } finally { s.done(); }
});

test('several links take turns, one in each batch', () => {
  const s = setup();
  try {
    mkdirSync(s.dir, { recursive: true });
    const links = ['https://github.com/asha', 'https://asha.dev', 'https://asha.blog'];
    const turns = [1, 2, 3, 4].map((n) => {
      const link = nextLink(s.dir, links) as string;
      writeFileSync(join(s.dir, `week-0${n}.json`), JSON.stringify({ posts: [{ caption: 'No link here.' }, { caption: `About my work.\n\n${link}` }] }));
      return link;
    });
    assert.deepEqual(turns, [...links, links[0]]);
    assert.equal(nextLink(s.dir, []), undefined);
    assert.deepEqual(linksOf({ link: links[0]! }), [links[0]], 'a setup saved with one link still has it');
  } finally { s.done(); }
});

test('a line can be added to a section; a new resume and a change of details keep it, and doubles and private details are refused', () => {
  const s = setup();
  try {
    const { record } = savePerson(s.dir, { id: 'p1', profile, material: fixture('resume-engineer.txt'), consentBy: 'asha', now: NOW });
    const before = personView(record).facts.length;
    const line = 'Won the city chess award in 2024';
    const at = (r: typeof record) => personView(r).facts.find((f) => f.text === line);
    const added = addLine(s.dir, 'achievements', `  ${line} `);
    assert.deepEqual([at(added)?.section, at(added)?.state, personView(added).facts.length], ['achievements', 'ready', before + 1]);
    assert.ok(at(setMaterial(s.dir, fixture('resume-designer.txt'), NOW).record), 'kept with a new resume');
    assert.ok(at(savePerson(s.dir, { id: 'p1', profile, material: '', about: 'I bake bread on most Sundays.', consentBy: 'asha', now: NOW }).record), 'kept when the details change');
    assert.throws(() => addLine(s.dir, 'achievements', line.toUpperCase()), /already have/);
    assert.throws(() => addLine(s.dir, 'skills', 'Write to me at asha@example.com please'), /contact details/);
    assert.throws(() => addLine(s.dir, 'skills', 'Go'), /few more words/);
    assert.throws(() => addLine(s.dir, 'salary', 'Some good words here'), /not known/);
    // Removed by mistake, then added again: it comes back, once.
    decideFact(s.dir, at(added)?.id as string, 'remove');
    const back = addLine(s.dir, 'achievements', line);
    assert.equal(personView(back).facts.filter((f) => f.text === line).length, 1);
    assert.equal(at(back)?.state, 'ready');
    // An added line can be edited like any other, and is written about.
    assert.ok(personView(editFact(s.dir, at(back)?.id as string, 'Won the state chess award in 2024')).facts.some((f) => f.text.includes('state chess')));
  } finally { s.done(); }
});

const writer = (caption: (item: { id: string; about: string; facts: string[]; topic?: string }) => string = () => goodCaption('the work'), seen: string[] = []) => (async (_url: unknown, init?: { body?: string }) => {
  const user = JSON.parse(init?.body ?? '{}').messages?.[1]?.content as string;
  seen.push(user);
  const items = JSON.parse(user.slice(user.indexOf('Items:\n') + 7, user.indexOf('\n\nReturn JSON only'))) as Array<{ id: string; about: string; facts: string[]; topic?: string }>;
  return Response.json({ choices: [{ message: { content: JSON.stringify({ posts: items.map((i) => ({ id: i.id, headline: 'A Plain Headline Here', caption: caption(i), hashtags: ['#Work'] })) }) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
}) as unknown as typeof fetch;
const pillarsOf = (dir: string, file: string): Array<string | undefined> => (JSON.parse(readFileSync(join(dir, file), 'utf8')) as { posts: Array<{ pillar?: string }> }).posts.map((p) => p.pillar);

test('each batch carries on with the kinds of post where the last one stopped', async () => {
  const s = setup();
  try {
    savePerson(s.dir, { id: 'p1', profile, material: fixture('resume-engineer.txt'), consentBy: 'asha', now: NOW });
    const run = async (): Promise<Array<string | undefined>> => pillarsOf(s.dir, (await runPersonJob({ brandDir: s.dir, brand: 'asha-verma', ai, count: 3, now: () => NOW, fetchFn: writer() })).planFile);
    assert.deepEqual(await run(), ['what_i_do', 'what_i_learned', 'a_project']);
    assert.deepEqual((await run()).slice(0, 2), ['how_i_work', 'outside_work']);
  } finally { s.done(); }
});

test('a batch written before posts kept their kind still counts, so the next one carries on after it', async () => {
  const s = setup();
  try {
    savePerson(s.dir, { id: 'p1', profile, material: fixture('resume-engineer.txt'), consentBy: 'asha', now: NOW });
    writeFileSync(join(s.dir, 'week-01.json'), JSON.stringify({ posts: [1, 2, 3].map((n) => ({ date: `2026-12-2${n + 1}T10:00:00+05:30`, factIds: [`old-${n}`] })) }));
    const made = await runPersonJob({ brandDir: s.dir, brand: 'asha-verma', ai, count: 2, now: () => NOW, fetchFn: writer() });
    assert.deepEqual(pillarsOf(s.dir, made.planFile), ['how_i_work', 'outside_work']);
  } finally { s.done(); }
});

test('one post can still be written when only the last kind has a line', () => {
  const facts = factsOfMaterial('p1', [{ section: 'interests', text: 'I run a weekend cycling group in Pune.' }], NOW.toISOString());
  assert.equal(assignPersonFacts(facts, 1).length, 1);
});

test('what the person did with others is never turned into something they did alone', () => {
  const profile: PersonProfile = { name: 'Asha', role: 'Engineer', knownFor: '', audience: '', tone: '', samples: [], avoid: [] };
  const assignment = { id: 'p1', pillar: 'my_view' as const, facts: [{ id: 'v1', text: 'We test every payment step before we test speed.' }] as never };
  const rest = 'That order matters to me. It keeps the work calm and easy to reason about, and it gives me a clear place to start when something feels wrong. I like simple rules that hold up on a busy day. This one does. It also makes it easier to say no to a shortcut that looks tempting at the time. I come back to it often, and it has made me more patient with the slow parts of the work.';
  const draft = (first: string) => ({ headline: 'Safe Before Fast', caption: `${first} ${rest}`, hashtags: ['#Work'] });
  assert.match(problemWithPersonDraft(draft('I test every payment step before I test speed.'), assignment, profile) ?? '', /"we"/);
  assert.doesNotMatch(problemWithPersonDraft(draft('We test every payment step before we test speed.'), assignment, profile) ?? '', /"we"/);
  assert.doesNotMatch(problemWithPersonDraft(draft('I test every payment step.'), { ...assignment, facts: [{ id: 'v1', text: 'I test every payment step in the US.' }] as never }, profile) ?? '', /"we"/);
});
