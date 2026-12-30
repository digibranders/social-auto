// A question about a line of the person's own resume, their answer, and the post written from that answer alone. Nothing here depends on the person's profession.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aiConfigFromEnv } from './ai.ts';
import { runPersonJob } from './person-job.ts';
import { findQuestions, linesToAsk, questionsOf, readQuestions } from './person-questions.ts';
import { decideFact, editFact, linesLeft, personFacts, personView, readPerson, savePerson, saveStories, unwrittenStories } from './person-store.ts';
import { problemWithPersonDraft, type PersonAssignment, type PersonProfile, STORY_PILLAR, careNote, writePersonPosts } from './person-writer.ts';

const NOW = new Date('2026-12-21T06:00:00Z');
const ai = () => aiConfigFromEnv({ OPENAI_API_KEY: 'sk-test-key-1234', AI_PROVIDER: 'openai' });
const profile: PersonProfile = { name: 'Rohan Kulkarni', role: 'SEO Specialist', knownFor: 'technical SEO', audience: 'shop owners', tone: 'plain', samples: [], avoid: ['salary'] };
const RESUME = ['Experience', 'Fixed crawl problems on a shop with many pages', 'Rewrote the category pages with the product team', 'Skills', 'Technical audits and internal linking for shops', 'Interests', 'Long walks along the river with my dog'].join('\n');
const ANSWER = 'We blamed the redirects for two days. Then Isha, our developer, found a noindex line left over from the test site on every category page. We took it out that afternoon.';
const POST = 'We spent two days blaming the redirects.\n\nThen Isha, our developer, found the real cause: a noindex line left over from the test site, on every category page.\n\nWe took it out that afternoon. I had never even looked there.';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'person-stories-'));
  const dir = join(root, 'rohan');
  savePerson(dir, { id: 'p1', profile, material: RESUME, consentBy: 'rohan', now: NOW });
  return { dir, done: () => rmSync(root, { recursive: true, force: true }) };
}
const reply = (value: unknown) => (async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(value) } }], usage: { prompt_tokens: 10, completion_tokens: 10 } }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
const factOf = (dir: string, words: string): string => {
  const found = personFacts(readPerson(dir)!).find((f) => f.text.includes(words));
  assert.ok(found, words);
  return found.id;
};

test('lines to ask about come from different parts of the resume, and never one a post was written from or that waits for an OK', () => {
  const s = setup();
  try {
    const asked = linesToAsk(s.dir, readPerson(s.dir)!).map((f) => f.source.heading);
    assert.deepEqual(asked.slice(0, 3), ['experience', 'skills', 'interests']);
    decideFact(s.dir, factOf(s.dir, 'Long walks'), 'remove');
    assert.ok(!linesToAsk(s.dir, readPerson(s.dir)!).some((f) => f.text.includes('Long walks')));
  } finally { s.done(); }
});

test('a question is kept only when it is one plain question about a line that was asked about', () => {
  const lines = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ id, text: `Did the work called ${id} for a shop` }));
  const kept = questionsOf({ questions: [
    { id: 'q1', question: 'What had actually gone wrong there?' },
    { id: 'q2', question: 'Tell me about it.' },
    { id: 'q3', question: 'Who helped? And why?' },
    { id: 'q4', question: 'How did you win 40 clients?' },
    { id: 'q5', question: 'What was your salary then?' },
    { id: 'q9', question: 'What did you do first that week?' },
  ] }, lines, profile);
  assert.deepEqual(kept, [{ factId: 'a', line: 'Did the work called a for a shop', question: 'What had actually gone wrong there?' }]);
});

test('questions are found once and saved, and the request carries the lines but not the name', async () => {
  const s = setup();
  try {
    let sent = '';
    const fetchFn = (async (_url: unknown, init: RequestInit) => { sent = String(init.body); return reply({ questions: [{ id: 'q1', question: 'What had actually gone wrong there?' }] })(_url as string); }) as typeof fetch;
    const file = await findQuestions({ brandDir: s.dir, ai: ai(), now: () => NOW, fetchFn });
    assert.equal(file.questions.length, 1);
    assert.deepEqual(readQuestions(s.dir), file);
    assert.ok(sent.includes('Fixed crawl problems') && !sent.includes('Rohan') && !sent.includes('Kulkarni'));
  } finally { s.done(); }
});

test('an answer is kept as the person wrote it; one too short, or with contact details, is refused in plain words and nothing is saved', () => {
  const s = setup();
  try {
    const factId = factOf(s.dir, 'Fixed crawl');
    const ask = { factId, line: 'Fixed crawl problems on a shop with many pages', question: 'What had actually gone wrong there?' };
    assert.throws(() => saveStories(s.dir, [{ ...ask, text: 'A lot.' }]), /Write a little more/);
    assert.throws(() => saveStories(s.dir, [{ ...ask, text: ANSWER }, { ...ask, factId: 'x', text: 'Call me on 98765 43210 and I will tell you the whole long story about it.' }]), /contact details/);
    assert.equal(readPerson(s.dir)!.stories, undefined);
    const saved = saveStories(s.dir, [{ ...ask, text: ANSWER }]);
    assert.equal(saved.stories?.[0]?.text, ANSWER);
    assert.equal(unwrittenStories(s.dir, saved).length, 1);
    // The answer is not one more line to write a plain post from.
    assert.equal(linesLeft(s.dir, saved), 4);
    // A new resume or an edited setup never loses it, and the person can correct it like any other line.
    const again = savePerson(s.dir, { id: 'p1', profile, material: RESUME, consentBy: 'rohan', now: NOW }).record;
    assert.equal(again.stories?.length, 1);
    const line = personView(again).facts.find((f) => f.section === 'stories' && f.text.includes('two days'));
    assert.ok(line);
    assert.match(editFact(s.dir, line.id, 'We blamed the redirects for three days.').stories?.[0]?.text ?? '', /three days/);
  } finally { s.done(); }
});

test('posts are written from the answers alone, carry both the line and the answer as their source, and are not written twice', async () => {
  const s = setup();
  try {
    const factId = factOf(s.dir, 'Fixed crawl');
    saveStories(s.dir, [{ factId, line: 'Fixed crawl problems on a shop with many pages', question: 'What had actually gone wrong there?', text: ANSWER }]);
    const made = await runPersonJob({ brandDir: s.dir, brand: 'rohan', ai: ai(), now: () => NOW, fetchFn: reply({ posts: [{ id: 'p1', headline: 'Two days on the wrong thing', caption: POST, hashtags: ['#SEO'] }] }) });
    assert.equal(made.posts, 1);
    const plan = JSON.parse(readFileSync(join(s.dir, made.planFile), 'utf8')) as { posts: Array<{ caption: string; factIds: string[]; pillar: string }> };
    assert.equal(plan.posts[0]?.pillar, 'my_story');
    assert.equal(plan.posts[0]?.caption, POST);
    assert.ok(plan.posts[0]?.factIds.includes(factId) && plan.posts[0].factIds.some((f) => f.endsWith('-stories')));
    assert.deepEqual(unwrittenStories(s.dir, readPerson(s.dir)!), []);
    assert.ok(!linesToAsk(s.dir, readPerson(s.dir)!).some((f) => f.id === factId));
  } finally { s.done(); }
});

test('an answer whose post did not pass the checks stays, so it can be written again', async () => {
  const s = setup();
  try {
    saveStories(s.dir, [{ factId: factOf(s.dir, 'Fixed crawl'), line: 'Fixed crawl problems on a shop with many pages', question: 'What had gone wrong?', text: ANSWER }]);
    await assert.rejects(runPersonJob({ brandDir: s.dir, brand: 'rohan', ai: ai(), now: () => NOW, fetchFn: reply({ posts: [{ id: 'p1', headline: 'Too short', caption: 'I did it.', hashtags: [] }] }) }), /no post passed/);
    assert.equal(unwrittenStories(s.dir, readPerson(s.dir)!).length, 1);
  } finally { s.done(); }
});

test('a story keeps to the answer: no new figure, no new name, no lesson the person did not draw, no hype', () => {
  const s = setup();
  try {
    const record = saveStories(s.dir, [{ factId: factOf(s.dir, 'Fixed crawl'), line: 'Fixed crawl problems on a shop with many pages', question: 'What had gone wrong?', text: ANSWER }]);
    const facts = personFacts(record).filter((f) => f.source.heading === 'stories');
    const a: PersonAssignment = { id: 'p1', pillar: 'my_story', facts, story: { line: 'Fixed crawl problems on a shop with many pages', question: 'What had gone wrong?', answer: ANSWER } };
    const check = (caption: string, headline = 'Two days on the wrong thing'): string | null => problemWithPersonDraft({ id: 'p1', headline, caption, hashtags: [] }, a, profile);
    assert.equal(check(POST), null);
    assert.match(check(`${POST} Traffic rose by 40 percent.`) ?? '', /40/);
    assert.match(check(POST.replace('Isha', 'Priya')) ?? '', /Priya/);
    assert.match(check(`${POST}\n\nIt taught me to look closely.`) ?? '', /lesson/);
    assert.match(check(`${POST}\n\nThat was a real game changer.`) ?? '', /hype/);
    assert.match(check(POST.replaceAll('We', 'I').replaceAll('our', 'my')) ?? '', /we/i);
  } finally { s.done(); }
});

test('nobody else is named in a post: the writer says who they are to the person, and a story about a patient or from inside the work carries a note', () => {
  const assignment = { id: 'p1', pillar: STORY_PILLAR, facts: [], story: { line: 'Ran the kitchen', question: 'What went wrong?', answer: 'My sous chef Anoop showed me the bin at closing time and it had half a tray of fish in it, so I took the dish off that same night.' } } as unknown as Parameters<typeof problemWithPersonDraft>[1];
  const who = { name: 'Sam', role: 'Chef', knownFor: '', audience: '', tone: '', samples: [], avoid: [] };
  const caption = (name: string): string => `My sous chef${name} showed me the bin at closing time. It had half a tray of fish in it. I took the dish off that same night, and it was my call.`;
  const draft = (name: string) => ({ id: 'p1', headline: 'Half a tray of fish', caption: caption(name), hashtags: ['#Kitchen'], names: ['Anoop', 'Nobody'] });
  assert.match(problemWithPersonDraft(draft(' Anoop'), assignment, who) ?? '', /Anoop/);
  assert.doesNotMatch(problemWithPersonDraft(draft(''), assignment, who) ?? '', /Anoop|Nobody/);
  assert.match(careNote('trust') ?? '', /who it is/);
  assert.match(careNote('work') ?? '', /employer/);
  assert.equal(careNote('none'), undefined);
  assert.equal(careNote('<b>made up</b>'), undefined, 'only our own sentences are ever shown');
});

test('a story the person told with "we" stays "we": it is not turned back for having no "I"', () => {
  const assignment = { id: 'p1', pillar: STORY_PILLAR, facts: [], story: { line: 'Reduced checkout errors', question: 'What did your team fix first?', answer: 'People were pressing pay twice because the button did nothing for 4 seconds. We thought it was the bank. So we just made the button go grey after the first press.' } } as unknown as Parameters<typeof problemWithPersonDraft>[1];
  const who = { name: 'Asha', role: 'Engineer', knownFor: '', audience: '', tone: '', samples: [], avoid: [] };
  const caption = 'People were pressing pay twice. The button did nothing for 4 seconds.\n\nWe thought it was the bank.\n\nSo we just made the button go grey after the first press.';
  assert.equal(problemWithPersonDraft({ headline: 'Pressing pay twice', caption, hashtags: [] }, assignment, who), null);
  assert.match(problemWithPersonDraft({ headline: 'Pressing pay twice', caption: caption.replace('We thought', 'They thought').replace('So we', 'So they') , hashtags: [] }, assignment, who) ?? '', /first person/);
});

test('a post a stranger cannot follow is written again with what was unclear, and the clear one is kept', async () => {
  const answer = 'people were pressing pay twice because the button did nothing for 4 seconds. my colleague sat next to his mother while she bought a cake and she pressed it 3 times. so we made the button go grey after the first press';
  const assignments: PersonAssignment[] = [{ id: 'p1', pillar: STORY_PILLAR, facts: [], story: { line: 'Reduced checkout errors', question: 'What went wrong?', answer } }];
  const vague = { id: 'p1', headline: 'The button went grey', caption: 'People were pressing pay twice. My colleague sat next to his mother while she bought a cake and she pressed it 3 times. We made the button go grey after the first press.', hashtags: [] };
  const clear = { ...vague, caption: 'People were pressing pay twice because the button did nothing for 4 seconds. My colleague watched his mother buy a cake and she pressed it 3 times. So we made the button go grey after the first press.' };
  const run = async (answers: unknown[]) => {
    const asked: string[] = [];
    const fetchFn = (async (url: unknown, init: RequestInit) => { asked.push(String(init.body)); return reply(answers.shift())(url as string); }) as typeof fetch;
    return { asked, result: await writePersonPosts({ ai: ai(), profile, assignments, fetchFn }) };
  };
  const unclear = { unclear: 'why people pressed pay twice' };
  const fixed = await run([{ posts: [vague] }, unclear, { posts: [clear] }, { unclear: '' }]);
  assert.match(fixed.asked[2] ?? '', /why people pressed pay twice/);
  assert.match(fixed.result.posts[0]?.caption ?? '', /because the button did nothing/);
  // The reader only advises: a true post is never lost because of it.
  const kept = await run([{ posts: [vague] }, unclear, { posts: [vague] }, unclear, { posts: [vague] }, unclear]);
  assert.equal(kept.result.posts.length, 1);
  assert.equal(kept.result.left.length, 0);
});

test('the link the person shares never stands under a story: it has nothing to do with it', async () => {
  const s = setup();
  try {
    savePerson(s.dir, { id: 'p1', profile: { ...profile, link: 'https://github.com/rohan-demo' }, material: RESUME, consentBy: 'rohan', now: NOW });
    saveStories(s.dir, [{ factId: factOf(s.dir, 'Fixed crawl'), line: 'Fixed crawl problems on a shop with many pages', question: 'What had gone wrong?', text: ANSWER }]);
    const made = await runPersonJob({ brandDir: s.dir, brand: 'rohan', ai: ai(), now: () => NOW, fetchFn: reply({ posts: [{ id: 'p1', headline: 'Two days on the wrong thing', caption: POST, hashtags: [] }] }) });
    assert.ok(!readFileSync(join(s.dir, made.planFile), 'utf8').includes('rohan-demo'));
  } finally { s.done(); }
});
