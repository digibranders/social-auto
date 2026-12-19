import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aiConfigFromEnv } from './ai.ts';
import type { Brand } from './content.ts';
import type { Concept, ConceptRecord } from './concepts.ts';
import { conceptRecordOf, InsufficientConceptsError, planWeek, recomposeCaption, splitClosing, validateDraft } from './planner.ts';

const brand = {
  name: 'Acme Dental', handleUrl: 'acme.com', offer: 'Family dental care in town', audience: 'Families', tone: 'Warm', proofPoints: ['Free first visit for new patients'],
  callToAction: 'Visit acme.com (link in bio)', rules: ['No invented prices'], colors: { background: '#FCFBF9', ink: '#102234', accent: '#E9AF88', tile: '#0C1E2E' }, font: 'Inter', features: [],
  identity: { line: 'Family dental care for the whole town', kind: 'homepage', type: 'descriptive', source: null, verification: { status: 'verified', reasons: [] } },
} as unknown as Brand;
const ai = aiConfigFromEnv({ OPENAI_API_KEY: 'sk-test-key-1234' });
const schedule = { startDate: '2026-11-04', time: '10:00', utcOffset: '+05:30', count: 3 };
const TOPICS = ['waiting rooms', 'tooth care', 'check-ups', 'braces', 'cleaning', 'sensitive teeth', 'new patients'];
const PROOF_TEXT = { subline: 'Acme Dental offers a free first visit.', caption: 'New patients start with a free first visit.' };

interface Behaviour {
  /** Write every headline as a question whatever hook was assigned. */
  ignoreHooks?: boolean;
  /** Build proof and education posts on their proof point. */
  anchored?: boolean;
  /** Replaces the concept of a post: given the slot and which call this is (1-based); undefined leaves the concept out. */
  concept?: (slot: number, call: number, own: Concept) => Concept | undefined;
}

/** A pretend model: reads "Post N (pillar, hook)" from the prompt and writes a draft that follows it (or ignores it). */
const COMPOSITIONS = ['close-up', 'overhead', 'wide', 'macro', 'low angle', 'side view', 'top down'];
const ownConcept = (i: number): Concept => {
  const topic = TOPICS[i % TOPICS.length] as string;
  return { subject: topic, angle: `how people feel about ${topic}`, message: `a calm note about ${topic}`, visualSubject: `${topic} object`, visualAction: `slowly ${['opening', 'turning', 'rising', 'folding', 'glowing', 'sliding', 'tilting'][i % 7]}`, visualComposition: COMPOSITIONS[i % COMPOSITIONS.length] as string };
};

function model(behaviour: Behaviour = {}) {
  const prompts: string[] = [];
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    const body = String(init?.body);
    prompts.push(body);
    const call = prompts.length;
    const slots = [...body.matchAll(/Post (\d+) \((\w+), (\w+)\)/g)].map((m) => ({ pillar: m[2] as string, hook: m[3] as string }));
    const posts = slots.map(({ pillar, hook }, i) => {
      const topic = TOPICS[i % TOPICS.length] as string;
      const asked = behaviour.ignoreHooks ? 'question' : hook;
      const headline = asked === 'question' ? `Thinking about ${topic}?` : asked === 'numbered_list' ? `3 things about ${topic}` : `Notes on ${topic}`;
      const anchored = (behaviour.anchored ?? true) && (pillar === 'proof' || pillar === 'education');
      const concept = behaviour.concept ? behaviour.concept(i, call, ownConcept(i)) : ownConcept(i);
      return {
        ...(concept ? { concept } : {}),
        painPoint: `A post about ${topic}`, headline, subline: 'Acme Dental keeps it simple.', visual: 'A single glowing key on a table.', visualLink: 'the key stands for access',
        caption: `A short note about ${topic}.`, hashtags: ['#acme'], ...(anchored ? PROOF_TEXT : {}),
        ...(asked === 'numbered_list' && !behaviour.ignoreHooks ? { listItems: ['Ask us anything', 'Plan one small step', 'Share what you learn'] } : {}),
      };
    });
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ posts }) } }] }), { status: 200 });
  }) as typeof fetch;
  return { fetchFn, prompts };
}

const plan = (count: number, over: Partial<Parameters<typeof planWeek>[0]> = {}, behaviour: Behaviour = {}) => {
  const m = model(behaviour);
  return planWeek({ ai, brand, brandSlug: 'acme', weekNumber: 1, schedule: { ...schedule, count }, usedPainPoints: [], fetchFn: m.fetchFn, ...over }).then((result) => ({ result, prompts: m.prompts }));
};

test('every post of a week gets its pillar and hook from code, the prompt carries the assignments, and the plan records them', async () => {
  const { result, prompts } = await plan(3);
  assert.deepEqual(result.posts.map((p) => p.pillar), ['problem', 'education', 'proof']);
  assert.ok(result.posts.every((p) => typeof p.hook === 'string'));
  assert.match(prompts[0] ?? '', /Post 1 \(problem, \w+\)/);
  assert.match(prompts[0] ?? '', /Free first visit for new patients/);
  assert.match(prompts[0] ?? '', /Headline hook:/);
});

test('a seven-post week uses several hooks, never the same twice in a row, with one model call and nothing else', async () => {
  const { result, prompts } = await plan(7);
  const hooks = result.posts.map((p) => p.hook as string);
  assert.ok(new Set(hooks).size >= 3, hooks.join(','));
  for (let i = 1; i < hooks.length; i++) assert.notEqual(hooks[i], hooks[i - 1]);
  assert.equal(prompts.length, 1);
  assert.ok(result.posts.every((p) => p.requestedHook === undefined));
});

test('a numbered-list post keeps its promise: the items are in the caption and recorded', async () => {
  const { result } = await plan(7);
  const listed = result.posts.find((p) => p.hook === 'numbered_list');
  assert.ok(listed, 'a week of seven includes a numbered list');
  assert.deepEqual(listed.listItems, ['Ask us anything', 'Plan one small step', 'Share what you learn']);
  assert.match(listed.caption, /\n\n1\. Ask us anything\n2\. Plan one small step\n3\. Share what you learn$/);
});

test('a proof or education post that ignores its proof point is sent back to the model, then accepted when it is built on it', async () => {
  let calls = 0;
  const first = model({ anchored: false });
  const second = model({ anchored: true });
  const result = await planWeek({
    ai, brand, brandSlug: 'acme', weekNumber: 1, schedule, usedPainPoints: [], recentPillars: ['problem', 'education'],
    fetchFn: (async (url: string, init?: RequestInit) => (++calls === 1 ? first : second).fetchFn(url, init)) as typeof fetch,
  });
  assert.equal(calls, 2);
  assert.equal(result.posts.length, 3);
});

test('a brand without proof points gets a week without proof or education posts', async () => {
  const { result } = await plan(4, { brand: { ...brand, proofPoints: [] } });
  assert.ok(result.posts.every((p) => p.pillar !== 'proof' && p.pillar !== 'education'));
  assert.equal(result.posts.length, 4);
});

test('headlines that ignore their hook are sent back once, then replaced by a complete safe line, with the requested hook kept apart from the real one', async () => {
  const { result, prompts } = await plan(7, {}, { ignoreHooks: true });
  assert.equal(prompts.length, 3);
  const replaced = result.posts.filter((p) => p.requestedHook !== undefined);
  assert.ok(replaced.length > 0);
  for (const post of replaced) {
    assert.equal(post.hook, 'direct_statement');
    assert.notEqual(post.requestedHook, 'direct_statement');
    const safe = ['Free first visit for new patients', 'Family dental care for the whole town'];
    assert.ok(safe.includes(post.headline), post.headline);
    // A post built on a proof point may only fall back to that whole proof point, never to a generic line.
    if (post.pillar === 'proof' || post.pillar === 'education') assert.equal(post.headline, 'Free first visit for new patients');
  }
  // A post that was assigned "direct_statement" and got the safe line has nothing to report apart; the others kept the question that was valid.
  for (const post of result.posts.filter((p) => p.requestedHook === undefined)) {
    assert.ok(post.hook === 'question' || post.hook === 'direct_statement', post.hook);
    if (post.hook === 'question') assert.match(post.headline, /\?$/);
  }
});

test('when no safe complete line exists the plan fails before any picture is made', async () => {
  const bare = { ...brand, proofPoints: [], identity: { ...(brand.identity as object), kind: 'name-only', line: 'Acme Dental' } } as unknown as Brand;
  await assert.rejects(plan(4, { brand: bare }, { ignoreHooks: true }), /question|statement|hook/i);
});

test('repetition with recent headlines is a recorded warning, not a retry', async () => {
  const { result, prompts } = await plan(3, { recentHeadlines: ['Thinking about waiting rooms?', 'Notes on waiting rooms'] });
  assert.equal(prompts.length, 1);
  const warned = result.posts.flatMap((p) => p.hookWarnings ?? []);
  assert.ok(warned.some((w) => w.startsWith('opening:')), warned.join('|'));
});

// ---- 1.4: repeated ideas are caught before any picture is made
/** A concept no slot of the pretend model ever writes, so a draft can repeat it on purpose. */
const oldConcept = (k: number): Concept => ({ subject: `legacy subject ${k}`, angle: `legacy angle ${k}`, message: `legacy message ${k}`, visualSubject: `legacy thing ${k}`, visualAction: `legacy action ${k}`, visualComposition: `legacy frame ${k}` });
const sevenWeek = (behaviour: Behaviour, over: Partial<Parameters<typeof planWeek>[0]> = {}) => plan(7, over, behaviour);
const historyOf = (...indexes: number[]): ConceptRecord[] =>
  indexes.map((i) => ({ id: `old-${i}`, date: '2026-09-01T10:00:00+05:30', concept: oldConcept(i), headline: `old headline ${i}`, pillar: 'education', hook: 'direct_statement', format: 'illustration' }));

test('every accepted post keeps its concept, anchor and a history record, and the prompt shows recent concepts', async () => {
  const { result, prompts } = await sevenWeek({}, { recentConcepts: historyOf(1, 2).map((r, i) => ({ ...r, concept: { ...r.concept, subject: `earlier topic ${'ab'[i]}`, angle: `earlier angle ${'cd'[i]}`, message: `earlier message ${'ef'[i]}`, visualSubject: `earlier thing ${'gh'[i]}`, visualAction: `earlier act ${'ij'[i]}`, visualComposition: `earlier frame ${'kl'[i]}` } })) });
  assert.ok(result.posts.every((p) => p.concept !== undefined));
  assert.match(prompts[0] ?? '', /Avoid repeating these recent creative angles and pictures/);
  assert.match(prompts[0] ?? '', /earlier topic a/);
  const records = result.posts.map((p) => conceptRecordOf(p) as ConceptRecord);
  assert.equal(records.length, 7);
  assert.deepEqual(records.map((r) => r.id), result.posts.map((p) => p.id));
  assert.ok(result.posts.some((p) => p.anchor === 'Free first visit for new patients'));
});

test('a draft that repeats the history is sent back, and accepted once the model writes a new idea; no picture is involved', async () => {
  const { result, prompts } = await sevenWeek({ concept: (slot, call, own) => (slot === 0 && call === 1 ? oldConcept(3) : own) }, { recentConcepts: historyOf(3) });
  assert.equal(prompts.length, 2);
  assert.equal(result.posts.length, 7);
  assert.equal(result.insufficientConcepts, undefined);
});

test('a repeated picture idea alone asks only for a new picture', async () => {
  const { result } = await sevenWeek({ concept: (slot, call, own) => (slot === 0 && call === 1 ? { ...own, subject: 'brand new subject', angle: 'brand new angle', message: 'brand new message', visualSubject: oldConcept(3).visualSubject, visualAction: oldConcept(3).visualAction, visualComposition: oldConcept(3).visualComposition } : own) }, { recentConcepts: historyOf(3) });
  assert.equal(result.posts.length, 7);
});

test('a duplicate inside the same plan is caught like a duplicate of history', async () => {
  const { prompts } = await sevenWeek({ concept: (slot, call, own) => (slot === 1 && call === 1 ? ownConcept(0) : own) });
  assert.equal(prompts.length, 2);
});

test('a draft that still repeats after the last try is left out: a narrow brand gets fewer posts, never a repeat, and the plan says why', async () => {
  const { result, prompts } = await sevenWeek({ concept: (slot, _call, own) => (slot < 2 ? oldConcept(5) : own) }, { recentConcepts: historyOf(5) });
  assert.equal(prompts.length, 3);
  assert.equal(result.posts.length, 5);
  assert.equal(result.insufficientConcepts?.requested, 7);
  assert.equal(result.insufficientConcepts?.produced, 5);
  assert.equal(result.insufficientConcepts?.reasons.length, 2);
  assert.ok(result.posts.every((p) => p.concept?.subject !== 'legacy subject 5'));
});

test('when no draft is a new idea the plan fails with a clear status before any picture', async () => {
  await assert.rejects(sevenWeek({ concept: () => oldConcept(5) }, { recentConcepts: historyOf(5) }), (error: Error) => error instanceof InsufficientConceptsError && /insufficient_distinct_concepts/.test(error.message));
  await assert.rejects(plan(2, { recentConcepts: historyOf(0, 1) }, { concept: (slot) => oldConcept(slot) }), /insufficient_distinct_concepts/);
});

test('a missing or malformed concept is sent back, never skipped', async () => {
  const { result, prompts } = await sevenWeek({ concept: (slot, call, own) => (slot === 2 && call === 1 ? undefined : own) });
  assert.equal(prompts.length, 2);
  assert.equal(result.posts.length, 7);
  await assert.rejects(sevenWeek({ concept: (slot, _call, own) => (slot === 2 ? undefined : own) }), /concept/);
});

test('a one-product brand can reuse its subject across a week when the angles, messages and pictures differ', async () => {
  const { result } = await sevenWeek({ concept: (slot, _call, own) => ({ ...own, subject: 'the planner', angle: `use case ${'abcdefg'[slot]}${slot}`, message: `message number ${slot} ${['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf'][slot]}` }) });
  assert.equal(result.posts.length, 7);
  assert.equal(result.insufficientConcepts, undefined);
});

test('older posts without a concept are simply not compared', () => {
  assert.equal(conceptRecordOf({ id: 'x', date: '2026-01-01T00:00:00Z', painPoint: 'p', mode: 'template', headline: 'h', subline: 's', caption: 'c', hashtags: [] }), undefined);
});

test('a rewritten caption gets its closing line back on a line of its own, never run on to the last sentence', async () => {
  const { recomposeCaption } = await import('./planner.ts');
  const body = 'Ready to grow your business.';
  assert.equal(recomposeCaption(body, '\n\nExplore our services at digibranders.com (link in bio)'), 'Ready to grow your business.\n\nExplore our services at digibranders.com (link in bio)');
  assert.equal(recomposeCaption(body, 'Explore our services at digibranders.com (link in bio)'), 'Ready to grow your business.\n\nExplore our services at digibranders.com (link in bio)', 'a tail with no leading break, the exact bug');
  assert.equal(recomposeCaption(`${body}  \n`, ' Explore our services at digibranders.com (link in bio)'), 'Ready to grow your business.\n\nExplore our services at digibranders.com (link in bio)');
  assert.equal(recomposeCaption(body, ''), body, 'no closing line: the new body alone');
  assert.equal(recomposeCaption(body, '  \n'), body);
});

test('one chunk the writer cannot get right is asked for once more, and when that fails too only that chunk is left out and the plan says so; the rest is delivered', async () => {
  const good = model();
  const result = await planWeek({
    ai, brand, brandSlug: 'acme', weekNumber: 1, schedule: { ...schedule, count: 14 }, usedPainPoints: [],
    fetchFn: (async (url: string, init?: RequestInit) => {
      // The posts are written in chunks of 10 and then 4; the second chunk's answers are always invalid.
      const isSecondChunk = /Write 4 posts/.test(String(init?.body));
      if (isSecondChunk) return new Response(JSON.stringify({ choices: [{ message: { content: 'this is not json' } }] }), { status: 200 });
      return good.fetchFn(url, init);
    }) as typeof fetch,
  });
  assert.ok(result.posts.length > 0 && result.posts.length < 14, `a part of the plan was delivered (${result.posts.length})`);
  assert.ok(result.insufficientConcepts?.reasons.some((r) => /gave no valid answer twice, so they are left out/.test(r)), JSON.stringify(result.insufficientConcepts));
});

test('when the writer gives no valid answer for any chunk the plan still fails, with the reasons', async () => {
  await assert.rejects(planWeek({
    ai, brand, brandSlug: 'acme', weekNumber: 1, schedule: { ...schedule, count: 3 }, usedPainPoints: [],
    fetchFn: (async () => new Response(JSON.stringify({ choices: [{ message: { content: 'not json' } }] }), { status: 200 })) as typeof fetch,
  }), (error: Error) => error instanceof InsufficientConceptsError && /gave no valid answer twice/.test(error.message + JSON.stringify((error as { reasons?: unknown }).reasons ?? '')));
});

test('a second request for the same posts is different from the first, so the paid-call guard (which refuses an identical request in a job) lets it through; an identical one is still refused', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { PaidLedger, defaultBudgetLimits, BudgetError } = await import('./paid-ledger.ts');
  const dir = mkdtempSync(join(tmpdir(), 'planner-ledger-'));
  try {
    const guarded = aiConfigFromEnv({ OPENAI_API_KEY: 'sk-test-key-1234' });
    guarded.ledger = new PaidLedger(join(dir, 'ledger.jsonl'), { ...defaultBudgetLimits }, { jobId: 'job', tenantId: 'o', brandId: 'acme' });
    const bodies: string[] = [];
    const m = model();
    const fetchFn = (async (url: string, init?: RequestInit) => { bodies.push(String(init?.body)); return m.fetchFn(url, init); }) as typeof fetch;
    const base = { ai: guarded, brand, brandSlug: 'acme', weekNumber: 1, schedule: { ...schedule, count: 1 }, usedPainPoints: [] as string[], fetchFn };
    await planWeek({ ...base, requestNote: 'Write ONE post, for 2026-12-08. It must be about a different idea from: "A"' });
    await planWeek({ ...base, requestNote: 'Write ONE post, for 2026-12-09. It must be about a different idea from: "A"; "B"' });
    assert.equal(bodies.length, 2);
    assert.notEqual(bodies[0], bodies[1]);
    assert.match(bodies[0] ?? '', /2026-12-08/);
    assert.match(bodies[1] ?? '', /2026-12-09/);
    // The same request again in the same job is still refused: nothing is paid for twice by accident.
    await assert.rejects(planWeek({ ...base, requestNote: 'Write ONE post, for 2026-12-08. It must be about a different idea from: "A"' }), (error: unknown) => error instanceof BudgetError && error.code === 'REPLAY_BLOCKED');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a chunk the writer cannot get right is asked for again with a different request, so the paid-call guard does not stop the second try', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { PaidLedger, defaultBudgetLimits } = await import('./paid-ledger.ts');
  const dir = mkdtempSync(join(tmpdir(), 'planner-ledger-'));
  try {
    const guarded = aiConfigFromEnv({ OPENAI_API_KEY: 'sk-test-key-1234' });
    guarded.ledger = new PaidLedger(join(dir, 'ledger.jsonl'), { ...defaultBudgetLimits }, { jobId: 'job', tenantId: 'o', brandId: 'acme' });
    const bodies: string[] = [];
    const fetchFn = (async (_url: string, init?: RequestInit) => { bodies.push(String(init?.body)); return new Response(JSON.stringify({ choices: [{ message: { content: 'not json' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 }); }) as typeof fetch;
    await assert.rejects(planWeek({ ai: guarded, brand, brandSlug: 'acme', weekNumber: 1, schedule: { ...schedule, count: 2 }, usedPainPoints: [], fetchFn }), (error: Error) => error instanceof InsufficientConceptsError && /gave no valid answer twice/.test(JSON.stringify((error as { reasons?: unknown }).reasons ?? '') + error.message));
    // The first request is corrected twice inside the call (3 bodies), then asked for again as a different request (3 more); none was refused as a repeat.
    assert.equal(bodies.length, 6);
    assert.notEqual(bodies[0], bodies[3], 'the second request is not the same text as the first');
    assert.match(bodies[3] ?? '', /could not be used.*from scratch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the writer is told what the captions and proof points need, and corrected twice, naming every failing post

/** Answers with the first model for the first `badCalls` requests and with the second for the rest. */
function badThenGood(badCalls: number) {
  const bad = model({ anchored: false });
  const good = model({ anchored: true });
  const sent: string[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    sent.push(String(init?.body));
    return (sent.length <= badCalls ? bad : good).fetchFn(url, init);
  }) as typeof fetch;
  return { fetchFn, sent };
}

test('the writer is told to open a caption with what the headline promises, never repeat the headline or hook, and quote a proof point unchanged', async () => {
  const { prompts } = await plan(3);
  assert.match(prompts[0] ?? '', /opens with what the headline promises/);
  assert.match(prompts[0] ?? '', /never say the headline again/);
  assert.match(prompts[0] ?? '', /keep its figures and meaning unchanged/);
  assert.match(prompts[0] ?? '', /Never describe the fact, its wording, the statement or the post/);
});

test('one correction names every post that failed and what each failed, not only the first', async () => {
  const m = badThenGood(1);
  const result = await planWeek({ ai, brand, brandSlug: 'acme', weekNumber: 1, schedule: { ...schedule, count: 7 }, usedPainPoints: [], fetchFn: m.fetchFn });
  assert.equal(m.sent.length, 2);
  const correction = m.sent[1] ?? '';
  assert.ok((correction.match(/must be built on this proof point/g) ?? []).length >= 2, 'more than one post is named');
  assert.match(correction, /fixing exactly what is said for each/);
  assert.equal(result.posts.length, 7);
});

test('a post that fails twice is corrected a second time and kept when the third answer is right', async () => {
  const m = badThenGood(2);
  const result = await planWeek({ ai, brand, brandSlug: 'acme', weekNumber: 1, schedule: { ...schedule, count: 7 }, usedPainPoints: [], fetchFn: m.fetchFn });
  assert.equal(m.sent.length, 3);
  assert.equal(result.posts.length, 7);
  assert.equal(result.insufficientConcepts, undefined);
});

test('the claim checks are not loosened: a post that still fails on the third try is left out, never published', async () => {
  const m = badThenGood(99);
  const result = await planWeek({ ai, brand, brandSlug: 'acme', weekNumber: 1, schedule: { ...schedule, count: 7 }, usedPainPoints: [], fetchFn: m.fetchFn });
  assert.equal(m.sent.length, 3);
  assert.ok(result.posts.length > 0 && result.posts.length < 7, String(result.posts.length));
  assert.ok(result.posts.every((p) => p.pillar !== 'proof' && p.pillar !== 'education'));
  assert.ok(result.insufficientConcepts?.reasons.some((r) => /must be built on this proof point/.test(r)), JSON.stringify(result.insufficientConcepts));
});

test('the closing line is cut off exactly where it starts, so no letter of it is ever lost', () => {
  const cta = 'Explore our services at digibranders.com (link in bio)';
  // The writer left a full stop after the closing line: the old cut came out one letter late ("xplore ...").
  const caption = `A partnership with us is for staying ahead of the curve.\n\n${cta}.`;
  const { body, tail } = splitClosing(caption, [cta]);
  assert.equal(body, 'A partnership with us is for staying ahead of the curve.');
  assert.equal(tail, `${cta}.`);
  assert.equal(recomposeCaption('A new body.', tail), `A new body.\n\n${cta}.`);
});

test('a closing line that is only the address is cut whole, with the first words kept', () => {
  const caption = 'Seamlessly integrate with the tools you already use.\n\nVisit alsonotify.com.';
  const { body, tail } = splitClosing(caption, ['Visit alsonotify.com']);
  assert.equal(body, 'Seamlessly integrate with the tools you already use.');
  assert.equal(tail, 'Visit alsonotify.com.');
});

test('the body keeps every word and paragraph as written, only the end is trimmed', () => {
  const cta = 'Visit acme.test (link in bio)';
  const caption = `First  paragraph with  two spaces.\n\n\nSecond paragraph.   \n\n${cta}`;
  const { body, tail } = splitClosing(caption, [cta]);
  assert.equal(body, 'First  paragraph with  two spaces.\n\n\nSecond paragraph.');
  assert.equal(tail, cta);
});

test('without the engine\'s closing line there is no tail, and the whole caption is the body', () => {
  assert.deepEqual(splitClosing('Just words.', ['Visit acme.test']), { body: 'Just words.', tail: '' });
});

test('the engine\'s own "(link in bio)" line is the tail even when the call to action is worded differently', () => {
  const { body, tail } = splitClosing('Words here.\n\nSee more at acme.test (link in bio)', ['Visit acme.test']);
  assert.equal(body, 'Words here.');
  assert.equal(tail, 'See more at acme.test (link in bio)');
});

test('a call to action named in the middle of the words is not taken for the closing line', () => {
  const caption = 'Visit acme.test today, it is easy, and we will help you.\n\nMore words follow.';
  assert.deepEqual(splitClosing(caption, ['Visit acme.test']), { body: caption, tail: '' });
});

test('a caption that talks about its own wording is sent back to the writer with the sentence named', () => {
  const draft = { headline: 'Does your site work on every phone?', subline: 'Built for every screen', caption: 'Does your site work on every phone? We build pages that fit every screen. This post keeps to one verified statement. Talk to us about your website today.', hashtags: [], visual: 'a phone standing on a clean desk', visualLink: 'the page fits the phone', painPoint: 'sites that break on phones' };
  assert.throws(() => validateDraft(draft as never, 1), /talks about the post or its wording.*This post keeps to one verified statement/);
  assert.doesNotThrow(() => validateDraft({ ...draft, caption: 'Does your site work on every phone? We build pages that fit every screen. Talk to us about your website today.' } as never, 1));
});
