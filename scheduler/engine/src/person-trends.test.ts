// Topic ideas from the web for a personal brand: what is asked for, what is kept, and how the person's own view becomes a post.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aiConfigFromEnv } from './ai.ts';
import { budgetLimitsFromEnv, PaidLedger } from './paid-ledger.ts';
import { runPersonJob } from './person-job.ts';
import { linesLeft, personFacts, personView, readPerson, savePerson, saveView } from './person-store.ts';
import { findTrends, readTrends, trendIdeasOf } from './person-trends.ts';
import type { PersonProfile } from './person-writer.ts';

const NOW = new Date('2026-12-21T06:00:00Z');
const ai = () => aiConfigFromEnv({ OPENAI_API_KEY: 'sk-test-key-1234', AI_PROVIDER: 'openai' });
const profile: PersonProfile = { name: 'Asha Verma', role: 'Backend Engineer', knownFor: 'Reliable systems', audience: 'Engineers', tone: 'calm', samples: ['A private sample.'], avoid: ['crypto'] };
const about = ['I run a small bakery in Pune with my sister.', 'I teach bread classes on weekend mornings.', 'I grow herbs on the balcony for the shop.'].join('\n');

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'person-trends-'));
  const dir = join(root, 'asha');
  savePerson(dir, { id: 'p1', profile, material: '', about, consentBy: 'asha', now: NOW });
  return { root, dir, done: () => rmSync(root, { recursive: true, force: true }) };
}
const idea = (topic: string, path: string, more: Record<string, unknown> = {}) => ({ topic, question: `What have you seen of ${topic} at work?`, sourceUrl: `https://news.example.com/${path}`, publishedAt: '2026-12-17', ...more });
const answer = (ideas: unknown[], sources: string[]) => ({
  output: [
    { type: 'web_search_call', action: { type: 'search', sources: sources.map((url) => ({ type: 'url', url })) } },
    { type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ ideas }) }] },
  ],
  usage: { input_tokens: 40_000, output_tokens: 1_000 },
});

test('only ideas from a page the search really found, recent, and free of what the person avoids are kept', () => {
  const page = (p: string) => `https://news.example.com/${p}`;
  const kept = trendIdeasOf(answer([
    idea('Smaller review queues', 'a'),
    idea('Made up source', 'invented'),
    idea('Old news', 'b', { publishedAt: '2026-10-01' }),
    idea('Crypto payments at work', 'c'),
    idea('Costs fell by 40%', 'd'),
    idea('Plain page', 'e', { sourceUrl: 'http://news.example.com/e' }),
    idea('Same page again', 'a'),
    idea('No question', 'f', { question: 'Tell us.' }),
    idea('Quiet on-call weeks', 'g', { sourceUrl: 'https://news.example.com/g?utm_source=openai' }),
  ], ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(page)), profile, NOW);
  assert.deepEqual(kept.map((k) => k.topic), ['Smaller review queues', 'Quiet on-call weeks']);
  assert.equal(kept[0]?.site, 'news.example.com');
  assert.equal(kept[1]?.url, page('g'), 'tracking is taken off the link');
});

test('the search is given the field only, never the name or writing, and its cost is on the ledger', async () => {
  const s = setup();
  try {
    let sent = '';
    const config = ai();
    config.ledger = new PaidLedger(join(s.root, 'ledger.jsonl'), budgetLimitsFromEnv({}), { jobId: 'j', tenantId: 'owner', brandId: 'asha' });
    const fetchFn = (async (url: unknown, init?: { body?: string }) => {
      assert.match(String(url), /\/responses$/);
      sent = init?.body ?? '';
      return Response.json(answer([idea('Smaller review queues', 'a')], ['https://news.example.com/a']));
    }) as unknown as typeof fetch;
    await findTrends({ brandDir: s.dir, ai: config, now: () => NOW, fetchFn });
    assert.ok(sent.includes('Backend Engineer'));
    for (const secret of ['Asha', 'private sample', 'bakery']) assert.ok(!sent.includes(secret), `${secret} is not sent`);
    assert.equal(readTrends(s.dir)?.ideas.length, 1);
    const call = config.ledger.calls()[0];
    assert.equal(call?.status, 'completed');
    assert.ok((call?.actualCostUsd ?? 0) > 0.01, 'the search itself is counted, not only the words');
  } finally { s.done(); }
});

test('a search that fails or finds nothing keeps the ideas already there', async () => {
  const s = setup();
  try {
    const good = (async () => Response.json(answer([idea('Smaller review queues', 'a')], ['https://news.example.com/a']))) as unknown as typeof fetch;
    await findTrends({ brandDir: s.dir, ai: ai(), now: () => NOW, fetchFn: good });
    await assert.rejects(findTrends({ brandDir: s.dir, ai: ai(), now: () => NOW, fetchFn: (async () => Response.json(answer([], []))) as unknown as typeof fetch }), /no topics/i);
    await assert.rejects(findTrends({ brandDir: s.dir, ai: ai(), now: () => NOW, fetchFn: (async () => new Response('no', { status: 500 })) as unknown as typeof fetch }));
    assert.equal(readTrends(s.dir)?.ideas.length, 1);
  } finally { s.done(); }
});

const topic = { id: 't-0123456789', topic: 'Smaller review queues' };
const VIEW = 'We stopped letting reviews wait overnight. I think a small change read the same day beats a perfect one read on Friday.';

test("the person's view is kept as their own line, can be reworded until it is written, and private details are refused", () => {
  const s = setup();
  try {
    assert.throws(() => saveView(s.dir, topic, 'I agree with this idea.'), /little more/);
    assert.throws(() => saveView(s.dir, topic, `${VIEW} Write to me at asha@example.com.`), /contact details/);
    assert.throws(() => saveView(s.dir, topic, 'word '.repeat(200)), /under 600/);
    saveView(s.dir, topic, 'My first try at saying what I think about waiting for reviews.');
    const record = saveView(s.dir, topic, VIEW);
    const views = personView(record).facts.filter((f) => f.section === 'views');
    assert.ok(views.length > 0 && views.every((f) => f.state === 'ready'));
    assert.ok(!personView(record).facts.some((f) => f.text.includes('first try')), 'the new words replace the old');
    assert.ok(personFacts(savePerson(s.dir, { id: 'p1', profile, material: '', consentBy: 'asha', now: NOW }).record).some((f) => f.source.heading === 'views'), 'kept when the details change');
  } finally { s.done(); }
});

test('the post about a trend is written from the view alone, comes first, and two from their story follow', async () => {
  const s = setup();
  try {
    saveView(s.dir, topic, VIEW);
    const items: Array<{ id: string; topic?: string; facts: string[] }> = [];
    const caption = 'I used to let reviews wait overnight, and I thought that was normal. We stopped doing that. I think a small change read the same day beats a perfect one read on Friday. A short wait keeps the work fresh in my head, and the person reading it can still ask me why I did something. It is a modest habit and it asks for a little discipline from everyone. I like it because it keeps the talk going while it still matters. What has helped your team to read each other sooner?';
    const fetchFn = (async (_url: unknown, init?: { body?: string }) => {
      const user = JSON.parse(init?.body ?? '{}').messages?.[1]?.content as string;
      const asked = JSON.parse(user.slice(user.indexOf('Items:\n') + 7, user.indexOf('\n\nReturn JSON only'))) as typeof items;
      items.push(...asked);
      return Response.json({ choices: [{ message: { content: JSON.stringify({ posts: asked.map((i) => ({ id: i.id, headline: 'A Plain Headline Here', caption, hashtags: ['#Work'] })) }) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
    }) as unknown as typeof fetch;
    const made = await runPersonJob({ brandDir: s.dir, brand: 'asha', ai: ai(), ideaId: topic.id, now: () => NOW, fetchFn });
    const posts = (JSON.parse(readFileSync(join(s.dir, made.planFile), 'utf8')) as { posts: Array<{ pillar: string; factIds: string[] }> }).posts;
    assert.deepEqual(posts.map((p) => p.pillar), ['my_view', 'what_i_do', 'what_i_learned']);
    assert.equal(items[0]?.topic, 'Smaller review queues');
    assert.ok(items[0]?.facts.join(' ').includes('same day'));
    assert.ok(items.slice(1).every((i) => i.topic === undefined && !i.facts.join(' ').includes('overnight')));
    // Every sentence of the view is spent, so no later batch writes the same view again.
    const record = readPerson(s.dir);
    assert.equal(linesLeft(s.dir, record as NonNullable<typeof record>), 1);
    assert.throws(() => saveView(s.dir, topic, VIEW), /already have a post/);
    await assert.rejects(runPersonJob({ brandDir: s.dir, brand: 'asha', ai: ai(), ideaId: 't-nope', now: () => NOW, fetchFn }), /your view/);
  } finally { s.done(); }
});

test('nothing is kept for a brand with no person set up', async () => {
  const root = mkdtempSync(join(tmpdir(), 'person-trends-'));
  try {
    await assert.rejects(findTrends({ brandDir: join(root, 'x'), ai: ai(), now: () => NOW }), /set up/);
    assert.equal(existsSync(join(root, 'x')), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
