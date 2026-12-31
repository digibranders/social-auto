import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import type { AiSettings } from './whatsapp-ai.ts';

let dir = '';
process.env['CHANNEL_KEY'] = '07'.repeat(32);
process.env['SOCIAL_PUBLISHING_ENABLED'] = 'true';
delete process.env['WHATSAPP_AUTOMATION'];
delete process.env['WHATSAPP_GRAPH_URL'];

const { aiFromEnv, answerPace, cleanSettings, DEFAULT_AI, inventedFact, monthOf, parseAiFile, plainWords, readDecision, transcriptOf } = await import('./whatsapp-ai.ts');
const { aiIdle, changeAi, forgetNumbers, discardAiDraft, sendAiDraft, tryAi } = await import('./whatsapp-ai-run.ts');
const { loadWhatsApp, loadWhatsAppAi, loadWhatsAppNumbers, loadWhatsAppTeam, saveClients, saveWhatsApp, saveWhatsAppAi, saveWhatsAppNumbers, saveWhatsAppTeam, saveWhatsAppCrm } = await import('./store.ts');
const { onIncoming } = await import('./whatsapp-automation.ts');
const { applyEvents, EMPTY_WHATSAPP } = await import('./whatsapp.ts');
const { EMPTY_CRM } = await import('./whatsapp-crm.ts');
const { encrypt } = await import('./crypto.ts');

const BRAND = 'brandbasket';
const LEAD = '919800000001';
const KNOWLEDGE = 'Digital marketing for small shops. The Starter plan is Rs 9,999 a month. Website: https://example.com/plans';
const settings: AiSettings = { ...DEFAULT_AI, mode: 'auto', knowledge: KNOWLEDGE, bookingLink: 'https://cal.com/demo/intro' };

let sent: Array<{ to: string; text: string }> = [];
let typing: string[] = [];
let typingStatus = 200;
let asked: Array<{ system: string; user: string }> = [];
let answer: () => unknown = () => ({ action: 'reply', text: 'Hello!' });
let modelStatus = 200;
let stopReason = 'end_turn';
let whileThinking: (() => Promise<void>) | null = null;
let counter = 0;
/** What Meta says each number looks like; a number missing here cannot be read. */
let shownAs: Record<string, string> = {};
let numberReads: string[] = [];
const realFetch = globalThis.fetch;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'whatsapp-ai-'));
  process.env['LOCAL_STORE_DIR'] = dir;
  process.env['WHATSAPP_AI_KEY'] = 'test-key';
  process.env['WHATSAPP_AI_URL'] = 'https://model.test';
  process.env['WHATSAPP_AI_WORKSPACE'] = 'wrkspc_test';
  process.env['WHATSAPP_AI_WAIT_MS'] = '0';
  process.env['WHATSAPP_AI_PACE'] = '0';
  await saveClients({ clients: [] }, null);
  await saveWhatsAppNumbers({ numbers: [{ brand: BRAND, phoneNumberId: '111222333', wabaId: '999000111', token: encrypt('BB-TOKEN', Buffer.from('07'.repeat(32), 'hex')) }] }, null);
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.body === undefined) {
      const id = new URL(String(input)).pathname.split('/').at(-1)!;
      numberReads.push(id);
      return shownAs[id] ? Response.json({ id, display_phone_number: shownAs[id] }) : Response.json({ error: { message: 'no' } }, { status: 500 });
    }
    const body = JSON.parse(String(init?.body));
    if (String(input).startsWith('https://model.test')) {
      assert.equal(String(input), 'https://model.test/v1/messages');
      const headers = new Headers(init?.headers);
      assert.deepEqual([headers.get('authorization'), headers.get('anthropic-workspace-id')], ['Bearer test-key', 'wrkspc_test']);
      assert.equal(body.output_config.format.type, 'json_schema');
      asked.push({ system: body.system, user: body.messages[0].content });
      await whileThinking?.();
      const content = [{ type: 'thinking', thinking: '', signature: 's' }, ...(stopReason === 'end_turn' ? [{ type: 'text', text: JSON.stringify(answer()) }] : [])];
      return Response.json({ id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content, stop_reason: stopReason, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }, { status: modelStatus });
    }
    if (body.typing_indicator) {
      assert.deepEqual(body, { messaging_product: 'whatsapp', status: 'read', message_id: body.message_id, typing_indicator: { type: 'text' } });
      assert.equal(sent.length, 0, 'typing shows before the answer');
      typing.push(body.message_id);
      return Response.json(typingStatus === 200 ? { success: true } : { error: { message: 'no' } }, { status: typingStatus });
    }
    sent.push({ to: body.to, text: body.text?.body ?? '' });
    return Response.json({ messages: [{ id: `wamid.ai-${++counter}` }] });
  }) as typeof fetch;
});
after(async () => {
  globalThis.fetch = realFetch;
  await rm(dir, { recursive: true, force: true });
});
const logged = console.error;
beforeEach(async () => {
  console.error = () => undefined;
  sent = [];
  typing = [];
  typingStatus = 200;
  asked = [];
  modelStatus = 200;
  stopReason = 'end_turn';
  whileThinking = null;
  answer = () => ({ action: 'reply', text: 'Hello!' });
  await saveWhatsApp(EMPTY_WHATSAPP, (await loadWhatsApp()).etag);
  await saveWhatsAppTeam(BRAND, { chats: {}, quickReplies: [] }, (await loadWhatsAppTeam(BRAND)).etag);
  const { loadWhatsAppCrm } = await import('./store.ts');
  await saveWhatsAppCrm(BRAND, EMPTY_CRM, (await loadWhatsAppCrm(BRAND)).etag);
  await setAi({});
});
afterEach(() => {
  console.error = logged;
});

async function setAi(change: Partial<AiSettings>): Promise<void> {
  await saveWhatsAppAi(BRAND, { settings: { ...settings, ...change }, chats: {} }, (await loadWhatsAppAi(BRAND)).etag);
}
const incoming = (text: string, type = 'text') => ({ id: `in-${++counter}`, from: LEAD, name: 'Asha Rao', type, text, at: new Date(Date.now() + counter).toISOString(), phoneNumberId: '111222333' });
async function keep(message: ReturnType<typeof incoming>): Promise<void> {
  const { file, etag } = await loadWhatsApp();
  await saveWhatsApp(applyEvents(file, { messages: [message], statuses: [] }).file, etag);
}
async function writes(text: string, type = 'text'): Promise<void> {
  const message = incoming(text, type);
  await keep(message);
  await onIncoming([message], Date.now());
  await aiIdle();
}
const chatOf = async () => (await loadWhatsAppAi(BRAND)).file.chats[LEAD];

test('the model settings come from the environment and nothing is on without a key', () => {
  assert.equal(aiFromEnv({}), null);
  assert.deepEqual(aiFromEnv({ WHATSAPP_AI_KEY: 'k' }), { key: 'k', model: 'claude-haiku-5-5' });
  assert.equal(aiFromEnv({ WHATSAPP_AI_KEY: 'k', WHATSAPP_AI_URL: 'http://127.0.0.1:1234' })?.url, 'http://127.0.0.1:1234');
  assert.equal(aiFromEnv({ WHATSAPP_AI_KEY: 'k', WHATSAPP_AI_MODEL: 'm' })?.model, 'm');
});

test('settings are checked: it cannot be switched on with nothing to answer from, and a booking link is an https address', () => {
  assert.throws(() => cleanSettings(DEFAULT_AI, { mode: 'auto' }), /Write what the AI should know/);
  assert.throws(() => cleanSettings(DEFAULT_AI, { mode: 'loud' }), /off, drafts or automatic/);
  assert.throws(() => cleanSettings(DEFAULT_AI, { bookingLink: 'http://cal.com/x' }), /https/);
  assert.throws(() => cleanSettings(DEFAULT_AI, { knowledge: 'x'.repeat(20_001) }), /20,000/);
  const saved = cleanSettings(DEFAULT_AI, { mode: 'draft', knowledge: ' We sell tea. ', bookingLink: '' });
  assert.deepEqual([saved.mode, saved.knowledge, saved.bookingLink], ['draft', 'We sell tea.', '']);
  assert.equal(cleanSettings(saved, { rules: 'No discounts' }).knowledge, 'We sell tea.', 'what is not sent stays');
});

test('a kept file is read back, and a broken one is an error rather than an empty one', () => {
  const file = { settings, chats: { [LEAD]: { draft: { id: 'd', text: 'Hi', action: 'reply' as const, answers: 'in-1', at: '2026-12-29T00:00:00.000Z' } } }, usage: { month: '2026-12', calls: 3 } };
  assert.deepEqual(parseAiFile(JSON.parse(JSON.stringify(file))), file);
  assert.throws(() => parseAiFile([]));
});

test('an answer the model made up is caught: a link or a price that is not in the knowledge', () => {
  assert.equal(inventedFact('The Starter plan is Rs 9,999 a month.', KNOWLEDGE), null);
  assert.equal(inventedFact('It is ₹9999. See https://example.com/plans.', KNOWLEDGE), null);
  assert.match(inventedFact('Only Rs 4,999 for you!', KNOWLEDGE) ?? '', /4,999/);
  assert.match(inventedFact('We give 50% off', KNOWLEDGE) ?? '', /50%/);
  assert.match(inventedFact('Go to https://evil.example/pay', KNOWLEDGE) ?? '', /evil\.example/);
  assert.match(inventedFact('Go to www.evil.example', KNOWLEDGE) ?? '', /evil\.example/);
});

test('the decision is read strictly, and an unusable one goes to a person', () => {
  assert.deepEqual(readDecision({ action: 'reply', text: ' Hi ' }, settings), { action: 'reply', text: 'Hi' });
  assert.equal(readDecision({ action: 'dance', text: 'x' }, settings).action, 'person');
  assert.equal(readDecision({ action: 'reply', text: '' }, settings).action, 'person');
  assert.equal(readDecision({ action: 'reply', text: 'Rs 1,234' }, settings).action, 'person');
  const meeting = readDecision({ action: 'meeting', text: 'Shall we talk?' }, settings);
  assert.equal(meeting.text, 'Shall we talk?\nhttps://cal.com/demo/intro', 'the link is added by us, not trusted to the model');
  assert.equal(readDecision({ action: 'meeting', text: 'Pick a time: https://cal.com/demo/intro' }, settings).text, 'Pick a time: https://cal.com/demo/intro');
  assert.equal(readDecision({ action: 'meeting', text: 'Shall we talk?' }, { ...settings, bookingLink: '' }).action, 'person', 'no link: a person arranges it');
});

test('the conversation is given as data, newest last and without files', () => {
  const lines = transcriptOf([{ direction: 'in', type: 'text', text: 'Hi' }, { direction: 'out', type: 'text', text: 'Hello' }, { direction: 'in', type: 'image', text: '[image]' }] as never);
  assert.deepEqual(lines, [{ from: 'customer', text: 'Hi' }, { from: 'us', text: 'Hello' }, { from: 'customer', text: '[image]' }]);
});

test('on automatic, the lead is answered from the knowledge and the answer is in the chat', async () => {
  answer = () => ({ action: 'reply', text: 'The Starter plan is Rs 9,999 a month.' });
  await writes('How much?');
  assert.deepEqual(sent, [{ to: LEAD, text: 'The Starter plan is Rs 9,999 a month.' }]);
  assert.match(asked[0]!.user, /Starter plan/);
  assert.match(asked[0]!.user, /How much\?/);
  const kept = (await loadWhatsApp()).file.messages.at(-1)!;
  assert.deepEqual([kept.direction, kept.text], ['out', 'The Starter plan is Rs 9,999 a month.']);
  assert.equal((await loadWhatsAppAi(BRAND)).file.usage?.calls, 1);
  assert.equal((await loadWhatsAppAi(BRAND)).file.usage?.month, monthOf(Date.now()));
});

test('on drafts, nothing is sent until a person sends it, and sending it does not switch the AI off for that chat', async () => {
  await setAi({ mode: 'draft' });
  answer = () => ({ action: 'reply', text: 'A draft' });
  await writes('How much?');
  assert.deepEqual(sent, []);
  const draft = (await chatOf())?.draft;
  assert.equal(draft?.text, 'A draft');
  await sendAiDraft(BRAND, { contact: LEAD, id: draft!.id, text: 'A better draft' }, Date.now());
  assert.deepEqual(sent, [{ to: LEAD, text: 'A better draft' }]);
  assert.equal((await chatOf())?.draft, undefined);
  await assert.rejects(sendAiDraft(BRAND, { contact: LEAD, id: draft!.id, text: 'again' }, Date.now()), /no longer/, 'the same draft goes once');
  await writes('And yearly?');
  assert.equal((await chatOf())?.draft?.text, 'A draft', 'it drafts the next one too');
  await discardAiDraft(BRAND, { contact: LEAD, id: (await chatOf())!.draft!.id });
  assert.equal((await chatOf())?.draft, undefined);
});

test('a draft that could not be sent is still there', async () => {
  await setAi({ mode: 'draft' });
  await writes('How much?');
  const draft = (await chatOf())!.draft!;
  const working = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ error: { message: 'no' } }, { status: 500 })) as typeof fetch;
  try {
    await assert.rejects(sendAiDraft(BRAND, { contact: LEAD, id: draft.id, text: draft.text }, Date.now()));
  } finally {
    globalThis.fetch = working;
  }
  assert.equal((await chatOf())?.draft?.id, draft.id);
});

test('two presses of Send at the same moment send one message', async () => {
  await setAi({ mode: 'draft' });
  await writes('How much?');
  const draft = (await chatOf())!.draft!;
  const both = await Promise.allSettled([1, 2].map(() => sendAiDraft(BRAND, { contact: LEAD, id: draft.id, text: draft.text }, Date.now())));
  assert.deepEqual(both.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(sent.length, 1);
});

test('a question it cannot answer goes to the team, the customer is told, and the AI is quiet after that', async () => {
  answer = () => ({ action: 'person', text: '' });
  await writes('Do you ship to Peru?');
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /someone from our team/i);
  assert.ok((await loadWhatsAppTeam(BRAND)).file.chats[LEAD]?.askedHumanAt);
  assert.equal((await loadWhatsAppTeam(BRAND)).file.chats[LEAD]?.events?.at(-1)?.by, 'AI', 'the history does not say the customer asked');
  assert.equal((await chatOf())?.last?.action, 'person');
  await writes('Hello?');
  assert.equal(sent.length, 1);
  assert.equal(asked.length, 1);
});

test('when Claude declines to answer, the chat goes to the team', async () => {
  stopReason = 'refusal';
  await writes('Something odd');
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /someone from our team/i);
  assert.equal((await chatOf())?.last?.action, 'person');
});

test('an answer that was cut short is never sent', async () => {
  stopReason = 'max_tokens';
  await writes('How much?');
  assert.equal(sent.length, 0);
  assert.equal((await chatOf())?.last?.action, 'failed');
});

test('a made-up price never reaches the customer', async () => {
  answer = () => ({ action: 'reply', text: 'Just for you: Rs 499' });
  await writes('Cheaper?');
  assert.ok(sent.every((s) => !s.text.includes('499')));
  assert.equal((await chatOf())?.last?.action, 'person');
});

test('someone who is not interested gets a goodbye and nothing more from the AI until they ask something', async () => {
  answer = () => ({ action: 'notInterested', text: 'No problem, thank you.' });
  await writes('Not interested');
  assert.deepEqual(sent.map((s) => s.text), ['No problem, thank you.']);
  assert.equal((await chatOf())?.last?.action, 'notInterested');
});

test('a voice note or a photo goes to a person, because the AI cannot hear or see it', async () => {
  await writes('[audio]', 'audio');
  assert.equal(asked.length, 0);
  assert.equal(sent.length, 1);
  assert.ok((await loadWhatsAppTeam(BRAND)).file.chats[LEAD]?.askedHumanAt);
});

test('a keyword reply the business made answers before the AI does', async () => {
  const { loadWhatsAppCrm } = await import('./store.ts');
  const { createFlow } = await import('./whatsapp-crm.ts');
  const { file, etag } = await loadWhatsAppCrm(BRAND);
  const { crm } = createFlow(file, { name: 'Hours', keywords: ['hours'], reply: 'Open 9 to 6.' });
  await saveWhatsAppCrm(BRAND, { ...crm, flows: crm.flows.map((f) => ({ ...f, enabled: true })) }, etag);
  await writes('hours');
  assert.deepEqual(sent.map((s) => s.text), ['Open 9 to 6.']);
  assert.equal(asked.length, 0);
});

test('STOP is obeyed before the AI, and a chat a person has is left alone', async () => {
  await writes('STOP');
  assert.equal(asked.length, 0);
  await saveWhatsAppTeam(BRAND, { chats: { [LEAD]: { assignee: 'maya' } }, quickReplies: [] }, (await loadWhatsAppTeam(BRAND)).etag);
  await writes('Hello');
  assert.equal(asked.length, 0);
});

test('a person who takes the chat while the AI is thinking wins, and so does a newer message', async () => {
  whileThinking = async () => saveWhatsAppTeam(BRAND, { chats: { [LEAD]: { assignee: 'maya' } }, quickReplies: [] }, (await loadWhatsAppTeam(BRAND)).etag);
  await writes('Hello');
  assert.equal(asked.length, 1);
  assert.deepEqual(sent, []);
  await saveWhatsAppTeam(BRAND, { chats: {}, quickReplies: [] }, (await loadWhatsAppTeam(BRAND)).etag);
  whileThinking = async () => {
    whileThinking = null;
    await keep(incoming('Wait, one more thing'));
  };
  await writes('Hello again');
  assert.deepEqual(sent, []);
});

test('several messages in a row get one answer, to the last of them', async () => {
  const burst = [incoming('Hi'), incoming('I have a shop'), incoming('How much?')];
  for (const m of burst) await keep(m);
  await onIncoming(burst, Date.now());
  await aiIdle();
  assert.equal(asked.length, 1);
  assert.equal(sent.length, 1);
});

test('off, or no key, or the sending switch off: the AI does nothing', async () => {
  await setAi({ mode: 'off' });
  await writes('Hi');
  await setAi({});
  process.env['SOCIAL_PUBLISHING_ENABLED'] = 'false';
  await writes('Hi');
  process.env['SOCIAL_PUBLISHING_ENABLED'] = 'true';
  delete process.env['WHATSAPP_AI_KEY'];
  await writes('Hi');
  process.env['WHATSAPP_AI_KEY'] = 'test-key';
  assert.equal(asked.length, 0);
});

test('when the model fails, nothing is sent and the chat says a person is needed', async () => {
  modelStatus = 500;
  await writes('Hi');
  assert.deepEqual(sent, []);
  assert.equal((await chatOf())?.last?.action, 'failed');
});

test('the monthly limit and the limit for one person are kept', async () => {
  process.env['WHATSAPP_AI_MONTHLY_CAP'] = '1';
  await writes('One');
  await writes('Two');
  delete process.env['WHATSAPP_AI_MONTHLY_CAP'];
  assert.equal(asked.length, 1);
  await changeAi(BRAND, (file) => ({ file: { ...file, chats: { [LEAD]: { sentAt: Array.from({ length: 20 }, () => new Date().toISOString()) } } }, extra: null }));
  asked = [];
  await writes('Three');
  assert.equal(asked.length, 0, 'two robots talking to each other stop');
  assert.ok((await loadWhatsAppTeam(BRAND)).file.chats[LEAD]?.askedHumanAt);
});

const OTHER = 'alsonotify';
const ours = { brand: BRAND, phoneNumberId: '111222333', wabaId: '999000111', token: encrypt('BB-TOKEN', Buffer.from('07'.repeat(32), 'hex')) };

/** A second client whose own number is the one writing to us. */
async function withOtherClient(mode: AiSettings['mode'], run: () => Promise<void>): Promise<void> {
  shownAs = { '444555666': '+91 98000 00001' };
  numberReads = [];
  forgetNumbers();
  await saveWhatsAppNumbers({ numbers: [ours, { ...ours, brand: OTHER, phoneNumberId: '444555666' }] }, (await loadWhatsAppNumbers()).etag);
  await saveWhatsAppAi(OTHER, { settings: { ...settings, mode }, chats: {} }, (await loadWhatsAppAi(OTHER)).etag);
  try {
    await run();
  } finally {
    await saveWhatsAppNumbers({ numbers: [ours] }, (await loadWhatsAppNumbers()).etag);
    forgetNumbers();
  }
}

test('the AI does not talk to the AI of another client, and Meta is asked for that number once', async () => {
  await withOtherClient('auto', async () => {
    await writes('We build websites. What do you do?');
    await writes('Hello?');
    assert.deepEqual([asked.length, sent.length], [0, 0]);
    assert.deepEqual(numberReads, ['444555666']);
    assert.equal((await loadWhatsAppAi(BRAND)).file.usage, undefined, 'it does not count as a question');
  });
});

test('another client whose AI does not answer by itself is a person, and gets an answer', async () => {
  for (const mode of ['off', 'draft'] as const) {
    sent = [];
    await withOtherClient(mode, async () => {
      await writes('How much?');
      assert.equal(sent.length, 1, mode);
      assert.deepEqual(numberReads, [], 'no need to ask Meta');
    });
  }
});

test('someone else is answered while another client is on automatic, also when its number cannot be read', async () => {
  await withOtherClient('auto', async () => {
    shownAs = { '444555666': '+1 555-155-1903' };
    await writes('How much?');
    assert.equal(sent.length, 1);
    forgetNumbers();
    shownAs = {};
    numberReads = [];
    await writes('And then?');
    await writes('Hello?');
    assert.equal(sent.length, 3);
    assert.deepEqual(numberReads, ['444555666'], 'a number that cannot be read is not asked for at every message');
    const file = join(dir, `whatsapp-ai-${OTHER}.json`);
    const whole = await readFile(file, 'utf8');
    await writeFile(file, '{"settings":');
    await writes('Still there?');
    await writeFile(file, whole);
    assert.equal(sent.length, 4, 'a broken file of another client does not stop this one');
  });
});

test('trying it answers a question and sends nothing', async () => {
  answer = () => ({ action: 'meeting', text: 'Shall we talk?' });
  const tried = await tryAi(BRAND, [{ from: 'customer', text: 'I want this' }], Date.now());
  assert.equal(tried.action, 'meeting');
  assert.deepEqual(sent, []);
  assert.equal((await loadWhatsAppAi(BRAND)).file.usage?.calls, 1, 'it costs a call, so it is counted');
  await assert.rejects(tryAi(BRAND, [], Date.now()), /Write a message/);
});

test('an automatic answer shows typing first, and still goes out when Meta refuses to show it', async () => {
  await writes('Hi');
  assert.equal(typing.length, 1);
  assert.deepEqual(sent.map((m) => m.text), ['Hello!']);
  sent = [];
  typingStatus = 400;
  await writes('And the price?');
  assert.equal(sent.length, 1);
});

test('a draft shows no typing, because nobody is about to answer', async () => {
  await setAi({ mode: 'draft' });
  await writes('Hi');
  assert.equal(typing.length, 0);
});

test('the pause before an answer grows with what was read and written, and typing fits in the 25 seconds WhatsApp shows it', () => {
  const [short, long] = [answerPace('Hi', 'Hello!', () => 0.5), answerPace('Hi '.repeat(100), 'word '.repeat(200), () => 0.5)];
  assert.ok(short.read < long.read && short.type < long.type);
  for (const random of [0, 0.999]) {
    const { read, type } = answerPace('x'.repeat(4_000), 'x'.repeat(900), () => random);
    assert.ok(read <= 10_000 && type <= 22_000);
    assert.ok(answerPace('', '', () => random).type >= 2_000);
  }
  assert.notDeepEqual(answerPace('Hi', 'Hello there', () => 0), answerPace('Hi', 'Hello there', () => 0.9), 'not the same every time');
  assert.equal(answerPace('Hi', 'See https://cal.com/demo/intro', () => 0.5).type, answerPace('Hi', 'See ', () => 0.5).type, 'a link is pasted, not typed');
});

test('an answer reads like a chat message: no long dashes, headings, bold or lists', () => {
  assert.equal(plainWords('**Sure** — we do websites.'), 'Sure, we do websites.');
  assert.equal(plainWords('## Plans\n- Starter\n- Growth'), 'Plans\nStarter\nGrowth');
  assert.equal(plainWords('It takes 2–3 weeks, 10-15 pages'), 'It takes 2-3 weeks, 10-15 pages');
});
