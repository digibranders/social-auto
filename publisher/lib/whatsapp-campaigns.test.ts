import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';

let dir = '';
process.env['EDIT_SECRET'] = 'edit-secret';
process.env['CRON_SECRET'] = 'cron-secret';
process.env['CHANNEL_KEY'] = '07'.repeat(32);
process.env['SOCIAL_PUBLISHING_ENABLED'] = 'true';
delete process.env['WHATSAPP_PHONE_NUMBER_ID'];
delete process.env['WHATSAPP_ACCESS_TOKEN'];
delete process.env['WHATSAPP_WABA_ID'];
delete process.env['WHATSAPP_GRAPH_URL'];
process.env['WHATSAPP_DAILY_CAP'] = '10000';

const { GET, POST } = await import('../api/whatsapp-crm.ts');
const { GET: collect } = await import('../api/whatsapp-collect.ts');
const { saveWhatsAppNumbers, loadWhatsAppCrm } = await import('./store.ts');
const { changeCrm } = await import('../api/_crm/change-crm.ts');
const { keepCampaignDeliveries } = await import('../api/_crm/campaign-deliveries.ts');
const { waitingFor, createCampaign, cleanFallbacks } = await import('./whatsapp-crm.ts');
const { encrypt } = await import('./crypto.ts');

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'whatsapp-campaigns-'));
  process.env['LOCAL_STORE_DIR'] = dir;
  await saveWhatsAppNumbers({ numbers: [{ brand: 'brandbasket', phoneNumberId: '111222333', wabaId: '999000111', token: encrypt('BB-TOKEN', Buffer.from('07'.repeat(32), 'hex')) }] }, null);
  await changeCrm('brandbasket', (crm) => ({
    crm: { ...crm, templates: [{ id: 'tpl', name: 'offer', language: 'en', category: 'MARKETING', body: 'Offer', examples: [], status: 'approved', createdAt: new Date().toISOString() }] },
    extra: null,
  }));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const authed = { authorization: 'Bearer edit-secret' };
const post = (body: Record<string, unknown>): Promise<Response> =>
  POST(new Request('https://x/api/whatsapp-crm', { method: 'POST', headers: { ...authed, 'content-type': 'application/json' }, body: JSON.stringify({ brand: 'brandbasket', ...body }) }));
const tick = () => collect(new Request('https://x/api/whatsapp-collect', { headers: { authorization: 'Bearer cron-secret' } }));

let sentTo: string[] = [];
let counter = 0;
const fakeMeta = () =>
  mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
    sentTo.push(String((JSON.parse(String(init?.body)) as { to: string }).to));
    return Response.json({ messages: [{ id: `wamid.c-${++counter}` }] });
  });

let group = 0;
const make = async (people: number, more: Record<string, unknown> = {}): Promise<string> => {
  const name = `g${++group}`;
  const phones = Array.from({ length: people }, (_, i) => `9198${String(group).padStart(2, '0')}${String(i).padStart(6, '0')}`);
  await post({ action: 'addGroup', name });
  await post({ action: 'importContacts', text: phones.join('\n'), group: name, optIn: 'yes' });
  const made = (await (await post({ action: 'createCampaign', name, templateId: 'tpl', group: name, params: [], ...more })).json()) as { id: string };
  return made.id;
};
const campaign = async (id: string) => (await loadWhatsAppCrm('brandbasket')).file.campaigns.find((c) => c.id === id)!;
const withCap = async (room: number, run: () => Promise<void>): Promise<void> => {
  const view = (await (await GET(new Request('https://x/api/whatsapp-crm?brand=brandbasket', { headers: authed }))).json()) as { usage: { sentToday: number } };
  process.env['WHATSAPP_DAILY_CAP'] = String(view.usage.sentToday + room);
  try {
    await run();
  } finally {
    process.env['WHATSAPP_DAILY_CAP'] = '10000';
  }
};
const once = (list: string[]) => assert.equal(new Set(list).size, list.length, 'nobody got it twice');

test('one confirm sends everyone: the timer sends the later batches and records when it started', async () => {
  const id = await make(150);
  sentTo = [];
  const meta = fakeMeta();
  try {
    assert.equal((await post({ action: 'sendCampaign', id })).status, 200);
    assert.equal(sentTo.length, 100);
    assert.equal((await campaign(id)).status, 'sending');
    assert.ok((await campaign(id)).startedAt);
    await tick();
  } finally {
    meta.mock.restore();
  }
  assert.equal(sentTo.length, 150);
  once(sentTo);
  assert.deepEqual([(await campaign(id)).status, (await campaign(id)).claim], ['done', undefined]);
});

test('runs that overlap never send a person twice', async () => {
  const id = await make(120);
  sentTo = [];
  const meta = fakeMeta();
  try {
    await Promise.all([post({ action: 'sendCampaign', id }), post({ action: 'sendCampaign', id }), tick(), post({ action: 'sendCampaign', id })]);
    await Promise.all([tick(), tick()]);
    await tick();
  } finally {
    meta.mock.restore();
  }
  once(sentTo);
  assert.equal(sentTo.length, 120);
});

test('a confirm with no room left today is kept and goes out when there is room', async () => {
  const id = await make(2);
  sentTo = [];
  const meta = fakeMeta();
  try {
    await withCap(0, async () => {
      assert.equal((await post({ action: 'sendCampaign', id })).status, 429);
      await tick();
    });
    assert.deepEqual([sentTo.length, (await campaign(id)).status], [0, 'sending']);
    await tick();
  } finally {
    meta.mock.restore();
  }
  assert.deepEqual([sentTo.length, (await campaign(id)).status], [2, 'done']);
});

test('a batch that was interrupted is never sent again, and says so', async () => {
  const id = await make(3);
  const first = (await loadWhatsAppCrm('brandbasket')).file.contacts.filter((c) => c.groups.includes(`g${group}`))[0]!.phone;
  await changeCrm('brandbasket', (crm) => ({
    crm: { ...crm, campaigns: crm.campaigns.map((c) => (c.id === id ? { ...c, status: 'sending' as const, startedAt: new Date(0).toISOString(), claim: { phones: [first], at: new Date(Date.now() - 3_600_000).toISOString() } } : c)) },
    extra: null,
  }));
  sentTo = [];
  const meta = fakeMeta();
  try {
    await tick();
  } finally {
    meta.mock.restore();
  }
  assert.equal(sentTo.includes(first), false);
  assert.equal(sentTo.length, 2);
  const done = await campaign(id);
  assert.deepEqual([done.status, done.sent, done.failed], ['done', 2, 1]);
  assert.match(done.results.find((r) => r.phone === first)?.error ?? '', /interrupted/);
});

test('a campaign left sending before this change is not sent by the timer', async () => {
  const id = await make(2);
  await changeCrm('brandbasket', (crm) => ({ crm: { ...crm, campaigns: crm.campaigns.map((c) => (c.id === id ? { ...c, status: 'sending' as const } : c)) }, extra: null }));
  sentTo = [];
  const meta = fakeMeta();
  try {
    await tick();
  } finally {
    meta.mock.restore();
  }
  assert.equal(sentTo.length, 0);
});

test('delivery updates are kept with the campaign and only move forward', async () => {
  const id = await make(2);
  sentTo = [];
  const meta = fakeMeta();
  try {
    await post({ action: 'sendCampaign', id });
  } finally {
    meta.mock.restore();
  }
  const [one, two] = (await campaign(id)).results;
  const update = (messageId: string, status: 'delivered' | 'read' | 'failed') => ({ id: messageId, status, phoneNumberId: '111222333', at: new Date().toISOString(), recipient: '', ...(status === 'failed' ? { error: 'No', errorCode: 131026 } : {}) });
  await keepCampaignDeliveries([update(one!.messageId!, 'read'), update(two!.messageId!, 'failed')]);
  await keepCampaignDeliveries([update(one!.messageId!, 'delivered')]);
  const [a, b] = (await campaign(id)).results;
  assert.deepEqual([a!.status, b!.status, b!.code], ['read', 'failed', 131026]);
});

test('a description is kept, and the people still to be sent are listed until it finishes', async () => {
  const id = await make(2, { description: 'Spring offer for regulars' });
  assert.equal((await campaign(id)).description, 'Spring offer for regulars');
  const crm = (await loadWhatsAppCrm('brandbasket')).file;
  assert.equal(waitingFor(crm, await campaign(id)).length, 2);
  assert.equal(waitingFor(crm, { ...(await campaign(id)), status: 'done' }).length, 0);
  assert.throws(() => createCampaign(crm, { name: 'x', templateId: 'tpl', description: 'd'.repeat(301) }, Date.now()), /300/);
});

test('a backup text is accepted for her own fields, whatever letters or length the key has', () => {
  const long = `cf_${'a'.repeat(50)}`;
  assert.deepEqual(Object.keys(cleanFallbacks({ first_name: 'friend', 'cf_शहर': 'your city', [long]: 'x' })), ['first_name', 'cf_शहर', long]);
  assert.throws(() => cleanFallbacks({ 'Bad Key': 'x' }), /not a field name/);
});
