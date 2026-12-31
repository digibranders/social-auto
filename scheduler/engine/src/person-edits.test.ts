// What a person may change, and what follows from it: their own words in a post, and the posts written from a line they correct or remove.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { composeCaption, type WeekPlan } from './content.ts';
import { checkCopy } from './copy-gate.ts';
import { checkNewWords, editCopy } from './copy-edit.ts';
import { CopyStage } from './copy-stage.ts';
import { variantTexts } from './networks.ts';
import { cleanMaterial, suggestFromResume } from './person-material.ts';
import { recheckPosts } from './person-recheck.ts';
import { decideFact, editFact, personFactsOf, readPerson, savePerson, type PersonRecord } from './person-store.ts';
import { mentions, type PersonProfile } from './person-writer.ts';

const profile: PersonProfile = { name: 'Asha', role: 'Engineer', knownFor: '', audience: '', tone: '', samples: [], avoid: [], link: 'https://github.com/asha' };
const LINE = 'Built the route planning service used by 1,200 delivery partners';
const NOW = new Date('2026-12-21T06:00:00Z');

function setUp(state: 'pending' | 'kept' | 'dropped' | 'drawn' = 'pending'): { dir: string; stage: CopyStage; factId: string; record: PersonRecord; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'person-edits-'));
  mkdirSync(dir, { recursive: true });
  savePerson(dir, { id: 'p-1', profile, material: `Experience\n${LINE}\nWrote the on-call guide the whole team uses`, consentBy: 'asha', now: NOW });
  const factId = personFactsOf(dir).find((f) => f.text === LINE)?.id as string;
  // The line has a count in it, so it is written about only after the person says it is right.
  const record = decideFact(dir, factId, 'confirm');
  const caption = `I built the service 1,200 delivery partners use.\n\nI said yes to it.\n\nhttps://github.com/asha`;
  writeFileSync(join(dir, 'week-01.json'), JSON.stringify({ brand: 'x', posts: [{ id: 'person-01-1', date: '2026-12-28T10:00:00+05:30', headline: 'Routes for real work', imagePrompt: 'A calm picture about: Routes for real work. No people, no faces.', caption, hashtags: ['#go'], factIds: [factId], variants: { linkedin: { caption, hashtags: ['#go'] } } }] }));
  const stage = new CopyStage(dir, 'x', () => NOW);
  stage.open('week-01.json', [{ postId: 'person-01-1', date: '2026-12-28', headline: 'Routes for real work', caption, captions: { linkedin: { text: caption } } }]);
  if (state === 'dropped') stage.decide('week-01.json', 'person-01-1', 'dropped', 'asha');
  if (state === 'kept' || state === 'drawn') stage.decide('week-01.json', 'person-01-1', 'kept', 'asha');
  if (state === 'drawn') stage.markPostsDrawn('week-01.json', ['person-01-1']);
  return { dir, stage, factId, record, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const words = (caption: string, avoid: string[] = []): string => checkNewWords({ caption, wasHeadline: 'Routes for real work', wasCaption: 'old', network: 'linkedin', factIds: [], facts: [], ownWords: { avoid } }).caption;

test('a person may put their own true details into their post: a number, an award, another language', () => {
  for (const text of ['We rebuilt it 3 times.', 'It won the best project award at work.', 'मैंने यह 3 बार बनाया।']) assert.equal(words(text), text);
});

test('a brand with a website still has its new words checked against its facts', () => {
  assert.throws(() => checkNewWords({ caption: 'We rebuilt it 3 times.', wasHeadline: 'Routes for real work', wasCaption: 'old', factIds: [], facts: [] }), /does not support/);
});

test('contact details and words they asked us never to use are refused in a person\'s post, in plain words', () => {
  assert.throws(() => words('Write to asha@example.com about it.'), /email/i);
  assert.throws(() => words('Call me on +91 98765 43210 about it.'), /phone/i);
  assert.throws(() => words('The Kiteflow years were good.', ['kiteflow']), /never to mention "kiteflow"/);
  assert.throws(() => words('  '), /Write what the post should say/);
  assert.throws(() => words('a'.repeat(3001)), /3001 characters/);
  assert.throws(() => words('Write to asha@example.com.'), (error: { code?: string }) => error.code === 'PERSON_WORDS');
});

test('a word to avoid is matched as a word, not inside another one', () => {
  assert.equal(mentions('I said it was fair.', 'AI'), false);
  assert.equal(mentions('We tried AI, once.', 'ai'), true);
  assert.equal(mentions('Our C++ code', 'C++'), true);
  assert.equal(mentions('anything', ' '), false);
});

test('an edit of a person\'s post is saved in the words LinkedIn gets, with the hashtags kept', () => {
  const s = setUp();
  try {
    editCopy({ brandDir: s.dir, brand: 'x', planFile: 'week-01.json', postId: 'person-01-1', network: 'linkedin', caption: 'We rebuilt it 3 times.\n\n#go', by: 'asha', facts: [], ownWords: { avoid: [] } });
    const plan = JSON.parse(readFileSync(join(s.dir, 'week-01.json'), 'utf8')) as { posts: Array<{ variants: { linkedin: { caption: string } } }> };
    assert.equal(plan.posts[0]?.variants.linkedin.caption, 'We rebuilt it 3 times.');
    assert.match(s.stage.get('week-01.json').posts[0]?.captions?.['linkedin']?.text ?? '', /3 times\.[\s\S]*#go/);
  } finally { s.done(); }
});

test('a hashtag the person takes out stays out, and an edit with no network named still changes what LinkedIn gets', () => {
  const s = setUp();
  try {
    const edit = (caption: string): void => void editCopy({ brandDir: s.dir, brand: 'x', planFile: 'week-01.json', postId: 'person-01-1', caption, by: 'asha', facts: [], ownWords: { avoid: [] } });
    const now = () => ({ plan: (JSON.parse(readFileSync(join(s.dir, 'week-01.json'), 'utf8')) as { posts: Array<{ caption: string; hashtags: string[]; variants: { linkedin: { caption: string; hashtags: string[] } } }> }).posts[0], list: s.stage.get('week-01.json').posts[0] });
    edit('Just my own words.');
    assert.deepEqual([now().plan?.caption, now().plan?.hashtags, now().plan?.variants.linkedin], ['Just my own words.', [], { caption: 'Just my own words.', hashtags: [] }]);
    assert.deepEqual([now().list?.caption.trim(), now().list?.captions?.['linkedin']?.text], ['Just my own words.', 'Just my own words.']);
    edit('Just my own words.\n\n#routing');
    assert.deepEqual(now().plan?.variants.linkedin.hashtags, ['#routing']);
    assert.match(now().list?.captions?.['linkedin']?.text ?? '', /#routing$/);
  } finally { s.done(); }
});

test('an edited post is still ready to draw: with the line breaks a browser form sends, and with no hashtags left', () => {
  const s = setUp();
  try {
    const plan = 'week-01.json';
    const ready = (caption: string): { postIds: string[]; changed: string[] } => {
      editCopy({ brandDir: s.dir, brand: 'x', planFile: plan, postId: 'person-01-1', caption, by: 'asha', facts: [], ownWords: { avoid: [] } });
      s.stage.decide(plan, 'person-01-1', 'kept', 'asha');
      const post = (JSON.parse(readFileSync(join(s.dir, plan), 'utf8')) as WeekPlan).posts[0];
      assert.ok(post);
      assert.doesNotMatch(JSON.stringify(post), /\\r/);
      const captions = variantTexts(post);
      return s.stage.toDraw(plan, [{ postId: post.id, headline: post.headline, caption: composeCaption(post), ...(captions ? { captions } : {}) }]);
    };
    assert.deepEqual(ready('First line.\r\n\r\nSecond line.\r\n\r\n#Go #OpenSource'), { postIds: ['person-01-1'], changed: [] });
    assert.deepEqual((JSON.parse(readFileSync(join(s.dir, plan), 'utf8')) as WeekPlan).posts[0]?.hashtags, ['#Go', '#OpenSource']);
    assert.deepEqual(ready('No hashtags at all.'), { postIds: ['person-01-1'], changed: [] });
  } finally { s.done(); }
});

test('a new headline reaches the picture brief too, so the picture is not drawn about the old one', () => {
  const s = setUp();
  try {
    editCopy({ brandDir: s.dir, brand: 'x', planFile: 'week-01.json', postId: 'person-01-1', headline: 'The night we rebuilt routing', by: 'asha', facts: [], ownWords: { avoid: [] } });
    const plan = JSON.parse(readFileSync(join(s.dir, 'week-01.json'), 'utf8')) as { posts: Array<{ imagePrompt: string }> };
    assert.equal(plan.posts[0]?.imagePrompt, 'A calm picture about: The night we rebuilt routing. No people, no faces.');
  } finally { s.done(); }
});

test('correcting or removing a line puts the waiting posts written from it back to undecided, with a note', () => {
  for (const change of [(dir: string, id: string) => editFact(dir, id, 'Built the route planning service used by 900 delivery partners'), (dir: string, id: string) => decideFact(dir, id, 'remove')]) {
    const s = setUp('kept');
    try {
      const after = change(s.dir, s.factId);
      assert.deepEqual(recheckPosts({ brandDir: s.dir, brand: 'x', before: s.record, after, today: '2026-12-21' }), { waiting: 1, drawn: [] });
      const post = s.stage.get('week-01.json').posts[0];
      assert.equal(post?.state, 'pending');
      assert.match(post?.advice ?? '', /line/);
      // Reading it and keeping it anyway settles it.
      s.stage.decide('week-01.json', 'person-01-1', 'kept', 'asha');
      assert.equal(s.stage.get('week-01.json').posts[0]?.advice, undefined);
    } finally { s.done(); }
  }
});

test('a line corrected twice, put back as it was, or removed later is followed every time', () => {
  const s = setUp();
  try {
    let current = LINE;
    const change = (make: (id: string) => PersonRecord): number => {
      const before = readPerson(s.dir) as PersonRecord;
      const after = make(personFactsOf(s.dir).find((f) => f.text === current)?.id as string);
      const { waiting } = recheckPosts({ brandDir: s.dir, brand: 'x', before, after, today: '2026-12-21' });
      s.stage.decide('week-01.json', 'person-01-1', 'kept', 'asha');
      return waiting;
    };
    const correct = (text: string): number => { const n = change((id) => editFact(s.dir, id, text)); current = text; return n; };
    assert.equal(correct('Built the route planning service used by 900 delivery partners'), 1);
    assert.equal(correct('Built the route planning service used by 800 delivery partners'), 1);
    assert.equal(correct(LINE), 1);
    // Saving the details again does not forget which line the post came from.
    const { record } = savePerson(s.dir, { id: 'p-1', profile: { ...profile, tone: 'warm' }, material: '', consentBy: 'asha', now: NOW });
    assert.ok(record.became);
    assert.equal(correct('Built the route planning service used by 700 delivery partners'), 1);
    assert.equal(change((id) => decideFact(s.dir, id, 'remove')), 1);
  } finally { s.done(); }
});

test('a new resume, a new word to avoid and a changed link are followed too', () => {
  const s = setUp();
  try {
    const at = (p: Partial<PersonProfile>, material = ''): { waiting: number } => {
      const before = readPerson(s.dir) as PersonRecord;
      const { record } = savePerson(s.dir, { id: 'p-1', profile: { ...before.profile, ...p }, material, consentBy: 'asha', now: NOW });
      return recheckPosts({ brandDir: s.dir, brand: 'x', before, after: record, today: '2026-12-21' });
    };
    assert.equal(at({ tone: 'warm' }).waiting, 0);
    assert.equal(at({ avoid: ['AI'] }).waiting, 0);
    assert.equal(at({ avoid: ['AI', 'delivery'] }).waiting, 1);
    assert.equal(at({ links: ['https://asha.dev', 'https://github.com/asha'] }).waiting, 0, 'one more link changes nothing');
    assert.equal(at({ links: ['https://github.com/asha/orders'] }).waiting, 1);
    assert.equal(at({}, 'Experience\nRan the support desk for two years').waiting, 1);
  } finally { s.done(); }
});

test('posts already drawn are named, dropped and past ones are left alone, and unrelated lines change nothing', () => {
  const run = (state: 'dropped' | 'drawn', today: string) => {
    const s = setUp(state);
    try { return recheckPosts({ brandDir: s.dir, brand: 'x', before: s.record, after: decideFact(s.dir, s.factId, 'remove'), today }); } finally { s.done(); }
  };
  assert.deepEqual(run('drawn', '2026-12-21'), { waiting: 0, drawn: [{ headline: 'Routes for real work', date: '2026-12-28' }] });
  assert.deepEqual(run('drawn', '2026-12-29'), { waiting: 0, drawn: [] });
  assert.deepEqual(run('dropped', '2026-12-21'), { waiting: 0, drawn: [] });
  const s = setUp();
  try {
    const other = personFactsOf(s.dir).find((f) => f.id !== s.factId)?.id as string;
    assert.deepEqual(recheckPosts({ brandDir: s.dir, brand: 'x', before: s.record, after: decideFact(s.dir, other, 'remove'), today: '2026-12-21' }), { waiting: 0, drawn: [] });
  } finally { s.done(); }
});

test('a six-digit count is work, a PIN code is an address', () => {
  const kept = (line: string): boolean => cleanMaterial(`Experience\n${line}`).lines.length === 1;
  for (const line of ['Handled 250000 orders in one festive week', 'Raised ₹500000 for a school library', 'Raised Rs 500000 for a school library', 'Grew the list to 100000+ readers']) assert.equal(kept(line), true, line);
  for (const line of ['Flat 4, Baner Road, Pune 411045', 'Pune - 411045, Maharashtra', 'PIN code 411045 is my area', 'Baner, Pune 411045 India', 'I live in Pune 411045 and work from home']) assert.equal(kept(line), false, line);
});

test('the title of the document is not the person\'s name', () => {
  for (const title of ['Curriculum Vitae', 'My Resume', 'Resume', 'RESUME']) {
    const found = suggestFromResume(`${title}\nAsha Verma\nAccounts Manager\n`);
    assert.deepEqual([found.name, found.role], ['Asha Verma', 'Accounts Manager'], title);
  }
});

test('short and long forms of a unit are the same thing, a different number is not', () => {
  const says = (caption: string, fact: string): number => checkCopy({ headline: '', subline: '', caption }, [fact]).length;
  assert.equal(says('It took 5 minutes.', 'took 5 mins'), 0);
  assert.equal(says('It opened in 2 seconds.', 'opens in 2 secs'), 0);
  assert.equal(says('It took 5 mins.', 'took 5 minutes'), 0);
  assert.equal(says('It took 6 minutes.', 'took 5 mins'), 1);
});
