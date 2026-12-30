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

const { GET, POST } = await import('../api/whatsapp-crm.ts');
const { GET: collect } = await import('../api/whatsapp-collect.ts');
const { saveWhatsAppNumbers, loadWhatsApp } = await import('./store.ts');
const { onIncoming } = await import('./whatsapp-automation.ts');
const { encrypt } = await import('./crypto.ts');

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'whatsapp-crm-'));
  process.env['LOCAL_STORE_DIR'] = dir;
  await saveWhatsAppNumbers({ numbers: [{ brand: 'brandbasket', phoneNumberId: '111222333', wabaId: '999000111', token: encrypt('BB-TOKEN', Buffer.from('07'.repeat(32), 'hex')) }] }, null);
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const authed = { authorization: 'Bearer edit-secret' };
const post = (body: Record<string, unknown>): Promise<Response> =>
  POST(new Request('https://x/api/whatsapp-crm', { method: 'POST', headers: { ...authed, 'content-type': 'application/json' }, body: JSON.stringify({ brand: 'brandbasket', ...body }) }));
const read = async (): Promise<{ crm: Record<string, any[]>; setup: { send: boolean; waba: boolean } }> =>
  (await (await GET(new Request('https://x/api/whatsapp-crm?brand=brandbasket', { headers: authed }))).json()) as never;
const ok = async (body: Record<string, unknown>): Promise<Record<string, any>> => {
  const answer = await post(body);
  assert.equal(answer.status, 200, JSON.stringify(await answer.clone().json()));
  return (await answer.json()) as Record<string, any>;
};

type Call = { url: string; auth: string | null; body: any };
let calls: Call[] = [];
let outCounter = 0;
const fakeMeta = (templates: unknown[] = []) =>
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, auth: new Headers(init?.headers).get('authorization'), body: init?.body ? JSON.parse(String(init.body)) : null });
    if (url.includes('/message_templates') && init?.method === 'POST') return Response.json({ id: 't1', status: 'PENDING' });
    if (url.includes('/message_templates')) return Response.json({ data: templates });
    return Response.json({ messages: [{ id: `wamid.out-${++outCounter}` }] });
  });

test('the endpoints need the dashboard secret, a real client, and a known action', async () => {
  assert.equal((await GET(new Request('https://x/api/whatsapp-crm?brand=brandbasket'))).status, 401);
  assert.equal((await GET(new Request('https://x/api/whatsapp-crm?brand=ghost', { headers: authed }))).status, 400);
  assert.equal((await GET(new Request('https://x/api/whatsapp-crm?brand=unassigned', { headers: authed }))).status, 400);
  assert.equal((await post({ action: 'explode' })).status, 400);
  assert.equal((await post({ brand: 'ghost', action: 'addGroup', name: 'x' })).status, 400);
  // No Meta app on this server, so no template with a file can be made.
  assert.deepEqual((await read()).setup, { send: true, waba: true, templateSamples: false, wabaId: '999000111' });
});

test('contacts and groups are added, imported and changed', async () => {
  await ok({ action: 'addGroup', name: 'spring' });
  await ok({ action: 'addContact', phone: '+91 98000 00001', name: 'Asha Rao', groups: ['spring'], optIn: 'yes' });
  const imported = await ok({ action: 'importContacts', text: '919800000002, Ravi\n919800000003, Meera', group: 'spring', optIn: 'yes' });
  assert.deepEqual([imported['added'], imported['skipped']], [2, 0]);
  await ok({ action: 'addContact', phone: '919800000004', name: 'No Consent', groups: ['spring'], optIn: 'unknown' });
  assert.equal((await read()).crm['contacts']?.length, 4);
  assert.equal((await post({ action: 'addContact', phone: '12' })).status, 400);
});

test('a template is saved as a draft, sent to Meta for review with its examples, and then read back as approved', async () => {
  const made = await ok({ action: 'createTemplate', name: 'spring_offer', body: 'Hi {{1}}, the offer ends {{2}}.', examples: ['Asha', 'Friday'], category: 'MARKETING' });
  const id = made['id'] as string;
  calls = [];
  const meta = fakeMeta([{ name: 'spring_offer', language: 'en', status: 'APPROVED' }]);
  try {
    assert.equal((await ok({ action: 'submitTemplate', id }))['status'], 'PENDING');
    assert.equal(calls[0]?.url, 'https://graph.facebook.com/v23.0/999000111/message_templates');
    assert.equal(calls[0]?.auth, 'Bearer BB-TOKEN');
    assert.deepEqual(calls[0]?.body, { name: 'spring_offer', language: 'en', category: 'MARKETING', components: [{ type: 'BODY', text: 'Hi {{1}}, the offer ends {{2}}.', example: { body_text: [['Asha', 'Friday']] } }] });
    assert.equal((await post({ action: 'submitTemplate', id })).status, 409, 'not twice');
    assert.equal((await read()).crm['templates']?.[0].status, 'pending');
    assert.equal((await ok({ action: 'syncTemplates' }))['changed'], 1);
    assert.equal((await read()).crm['templates']?.[0].status, 'approved');
  } finally {
    meta.mock.restore();
  }
});

test('a campaign sends the approved template to the group members who agreed, fills the name, keeps the messages, and counts', async () => {
  const crm = (await read()).crm;
  const template = crm['templates']?.[0];
  const made = await ok({ action: 'createCampaign', name: 'Spring blast', templateId: template?.id, group: 'spring', params: ['{name}', 'Friday'] });
  calls = [];
  const meta = fakeMeta();
  try {
    const sent = await ok({ action: 'sendCampaign', id: made['id'] });
    assert.deepEqual([sent['sent'], sent['failed'], sent['skipped'], sent['remaining']], [3, 0, 1, 0]);
    assert.deepEqual(calls.map((c) => c.body.to), ['919800000001', '919800000002', '919800000003']);
    assert.deepEqual(calls[0]?.body.template, { name: 'spring_offer', language: { code: 'en' }, components: [{ type: 'body', parameters: [{ type: 'text', text: 'Asha' }, { type: 'text', text: 'Friday' }] }] });
    assert.equal(calls[0]?.auth, 'Bearer BB-TOKEN');
    assert.equal((await post({ action: 'sendCampaign', id: made['id'] })).status, 409, 'nobody left to send to');
  } finally {
    meta.mock.restore();
  }
  const campaign = (await read()).crm['campaigns']?.[0];
  assert.deepEqual([campaign.status, campaign.sent, campaign.skipped], ['done', 3, 1]);
  const kept = (await loadWhatsApp()).file.messages.filter((m) => m.type === 'template');
  assert.equal(kept.length, 3);
  assert.match(kept[0]?.text ?? '', /Hi Asha, the offer ends Friday/);
});

test('a refusal by Meta for one number is counted as failed and the rest still go', async () => {
  const template = (await read()).crm['templates']?.[0];
  await ok({ action: 'addGroup', name: 'late' });
  await ok({ action: 'importContacts', text: '919811000001\n919811000002', group: 'late', optIn: 'yes' });
  const made = await ok({ action: 'createCampaign', name: 'Late', templateId: template?.id, group: 'late', params: ['{name}', 'Sunday'] });
  let n = 0;
  const meta = mock.method(globalThis, 'fetch', async () => (++n === 1 ? Response.json({ error: { message: 'bad token BB-TOKEN' } }, { status: 400 }) : Response.json({ messages: [{ id: 'wamid.ok' }] })));
  try {
    const sent = await ok({ action: 'sendCampaign', id: made['id'] });
    assert.deepEqual([sent['sent'], sent['failed']], [1, 1]);
    assert.equal(JSON.stringify(await read()).includes('BB-TOKEN'), false);
  } finally {
    meta.mock.restore();
  }
});

test('a sequence sends its steps when they are due, once, and only to people who agreed', async () => {
  const crm = (await read()).crm;
  const template = crm['templates']?.[0];
  await ok({ action: 'addGroup', name: 'welcome' });
  await ok({ action: 'addContact', phone: '919822000001', name: 'Zoya', groups: ['welcome'], optIn: 'yes' });
  await ok({ action: 'addContact', phone: '919822000002', name: 'Quiet', groups: ['welcome'], optIn: 'no' });
  const made = await ok({ action: 'createSequence', name: 'Welcome', group: 'welcome', steps: [{ delayHours: 0, templateId: template?.id, params: ['{name}', 'today'] }, { delayHours: 48, templateId: template?.id, params: ['{name}', 'soon'] }] });
  await ok({ action: 'setSequenceEnabled', id: made['id'], enabled: true });
  calls = [];
  const meta = fakeMeta();
  try {
    const first = await collect(new Request('https://x/api/whatsapp-collect', { headers: { authorization: 'Bearer cron-secret' } }));
    assert.deepEqual(((await first.json()) as any).clients.brandbasket, { sent: 1, failed: 0 });
    assert.deepEqual(calls.map((c) => c.body.to), ['919822000001']);
    const again = await collect(new Request('https://x/api/whatsapp-collect', { headers: { authorization: 'Bearer cron-secret' } }));
    assert.deepEqual(((await again.json()) as any).clients.brandbasket, { sent: 0, failed: 0 }, 'the second step waits 48 hours');
    assert.equal((await collect(new Request('https://x/api/whatsapp-collect'))).status, 401);
  } finally {
    meta.mock.restore();
  }
});

test('a person who writes in becomes a contact, and a keyword gets the flow\'s reply, but only while publishing is on', async () => {
  await ok({ action: 'addGroup', name: 'asked' });
  const flow = await ok({ action: 'createFlow', name: 'Price', keywords: 'price', reply: 'Plans start at 999', addToGroup: 'asked' });
  await ok({ action: 'setFlowEnabled', id: flow['id'], enabled: true });
  const message = (id: string, text: string) => ({ id, from: '919833000001', name: 'Nila', type: 'text', text, at: new Date().toISOString(), phoneNumberId: '111222333' });
  calls = [];
  const meta = fakeMeta();
  try {
    process.env['SOCIAL_PUBLISHING_ENABLED'] = 'false';
    await onIncoming([message('in-1', 'what is the price')], Date.now());
    assert.equal(calls.length, 0, 'publishing off: no reply');
    process.env['SOCIAL_PUBLISHING_ENABLED'] = 'true';
    await onIncoming([message('in-2', 'hello'), message('in-3', 'What is the PRICE?')], Date.now());
    assert.deepEqual(calls.map((c) => c.body.text.body), ['Plans start at 999']);
    assert.equal(calls[0]?.body.to, '919833000001');
  } finally {
    meta.mock.restore();
  }
  const contact = (await read()).crm['contacts']?.find((c) => c.phone === '919833000001');
  assert.deepEqual([contact?.name, contact?.source, contact?.optIn, contact?.groups], ['Nila', 'inbound', 'unknown', ['asked']]);
});

test('deleting a template or group that something still uses is refused', async () => {
  const crm = (await read()).crm;
  assert.equal((await post({ action: 'deleteTemplate', id: crm['templates']?.[0].id })).status, 409);
  assert.equal((await post({ action: 'deleteGroup', name: 'welcome' })).status, 409);
});

const { GET: link } = await import('../api/whatsapp-link.ts');
const { POST: webhookPost } = await import('../api/webhooks/whatsapp.ts');
const { createHmac } = await import('node:crypto');

test('a scheduled campaign is sent by the timer once its time comes, and its delivery counts come from Meta\'s updates', async () => {
  const crm = (await read()).crm;
  const template = crm['templates']?.[0];
  await ok({ action: 'addGroup', name: 'timed' });
  await ok({ action: 'addContact', phone: '919844000001', name: 'Timo', groups: ['timed'], optIn: 'yes' });
  const soon = new Date(Date.now() + 2000).toISOString();
  const made = await ok({ action: 'createCampaign', name: 'Timed', templateId: template?.id, group: 'timed', params: ['{name}', 'Friday'], scheduledAt: soon });
  calls = [];
  const meta = fakeMeta();
  try {
    const early = await collect(new Request('https://x/api/whatsapp-collect', { headers: { authorization: 'Bearer cron-secret' } }));
    assert.equal(calls.filter((c) => c.body?.to === '919844000001').length, 0, 'not before its time');
    await early.text();
    await new Promise((resolve) => setTimeout(resolve, 2100));
    await collect(new Request('https://x/api/whatsapp-collect', { headers: { authorization: 'Bearer cron-secret' } }));
    assert.deepEqual(calls.filter((c) => c.body?.to === '919844000001').length, 1);
    await collect(new Request('https://x/api/whatsapp-collect', { headers: { authorization: 'Bearer cron-secret' } }));
    assert.equal(calls.filter((c) => c.body?.to === '919844000001').length, 1, 'and only once');
  } finally {
    meta.mock.restore();
  }
  const sentId = (await loadWhatsApp()).file.messages.find((m) => m.contact === '919844000001' && m.type === 'template')?.id ?? '';
  const secret = 'app-secret';
  process.env['WHATSAPP_APP_SECRET'] = secret;
  process.env['WHATSAPP_WEBHOOK_VERIFY_TOKEN'] = 'v';
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: '999000111', changes: [{ field: 'messages', value: { metadata: { phone_number_id: '111222333' }, statuses: [{ id: sentId, status: 'read', recipient_id: '919844000001', timestamp: String(Math.floor(Date.now() / 1000)) }] } }] }] });
  const signed = await webhookPost(new Request('https://x/api/webhooks/whatsapp', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` }, body }));
  assert.equal(signed.status, 200);
  const view = (await (await GET(new Request('https://x/api/whatsapp-crm?brand=brandbasket', { headers: authed }))).json()) as any;
  assert.deepEqual(view.stats[made['id']], { delivered: 1, read: 1, undelivered: 0 });
});

test('a message Meta takes and later refuses to deliver is counted against the campaign', async () => {
  const template = (await read()).crm['templates']?.[0];
  await ok({ action: 'addGroup', name: 'refused' });
  await ok({ action: 'addContact', phone: '919855000001', name: 'Rhea', groups: ['refused'], optIn: 'yes' });
  const made = await ok({ action: 'createCampaign', name: 'Refused later', templateId: template?.id, group: 'refused', params: ['{name}', 'Friday'] });
  const meta = fakeMeta();
  try {
    await ok({ action: 'sendCampaign', id: made['id'] });
  } finally {
    meta.mock.restore();
  }
  const sentId = (await loadWhatsApp()).file.messages.find((m) => m.contact === '919855000001')?.id ?? '';
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: '999000111', changes: [{ field: 'messages', value: { metadata: { phone_number_id: '111222333' }, statuses: [{ id: sentId, status: 'failed', recipient_id: '919855000001', timestamp: String(Math.floor(Date.now() / 1000)), errors: [{ title: 'Not delivered to maintain healthy ecosystem engagement.' }] }] } }] }] });
  assert.equal((await webhookPost(new Request('https://x/api/webhooks/whatsapp', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', 'app-secret').update(body).digest('hex')}` }, body }))).status, 200);
  const view = (await (await GET(new Request('https://x/api/whatsapp-crm?brand=brandbasket', { headers: authed }))).json()) as any;
  assert.deepEqual(view.stats[made['id']], { delivered: 0, read: 0, undelivered: 1 });
});

test('Meta\'s template review posts update the client that owns the business account', async () => {
  const made = await ok({ action: 'createTemplate', name: 'review_me', body: 'Hello', examples: [] });
  const id = made['id'] as string;
  calls = [];
  const meta = fakeMeta();
  try {
    await ok({ action: 'submitTemplate', id });
  } finally {
    meta.mock.restore();
  }
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: '999000111', changes: [{ field: 'message_template_status_update', value: { event: 'REJECTED', message_template_name: 'review_me', message_template_language: 'en', reason: 'INVALID_FORMAT' } }] }] });
  const answer = await webhookPost(new Request('https://x/api/webhooks/whatsapp', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', 'app-secret').update(body).digest('hex')}` }, body }));
  assert.equal(answer.status, 200);
  const t = ((await read()).crm['templates'] ?? []).find((x) => x.id === id);
  assert.deepEqual([t?.status, t?.rejectedReason], ['rejected', 'INVALID_FORMAT']);
});

test('a tracked link counts the visit and sends the visitor to WhatsApp with the code; an unknown link is a 404', async () => {
  const made = await ok({ action: 'createLink', name: 'Poster', phone: '919800000001', text: 'Hi' });
  const url = `https://x/api/whatsapp-link?b=brandbasket&l=${made['id']}`;
  const first = await link(new Request(url));
  assert.equal(first.status, 302);
  assert.equal(first.headers.get('location'), 'https://wa.me/919800000001?text=Hi%20ref%3APOSTER');
  await link(new Request(url));
  assert.equal((await read()).crm['links']?.[0].views, 2);
  assert.equal((await link(new Request('https://x/api/whatsapp-link?b=brandbasket&l=00000000-0000-0000-0000-000000000000'))).status, 404);
  assert.equal((await link(new Request('https://x/api/whatsapp-link?b=../x&l=1'))).status, 404);
});

test('a flow with buttons sends them, a tapped button starts the flow with those words, and events are posted signed to the client\'s address', async () => {
  await ok({ action: 'addGroup', name: 'chain' });
  const first = await ok({ action: 'createFlow', name: 'Menu', keywords: 'menu', reply: 'What do you need?', buttons: ['Pricing', 'Book a call'] });
  const second = await ok({ action: 'createFlow', name: 'Pricing', keywords: 'pricing', reply: 'Plans start at 999.' });
  await ok({ action: 'setFlowEnabled', id: first['id'], enabled: true });
  await ok({ action: 'setFlowEnabled', id: second['id'], enabled: true });
  assert.equal((await post({ action: 'createFlow', name: 'Too many', keywords: 'x', reply: 'y', buttons: ['a', 'b', 'c', 'd'] })).status, 400);
  const bad = await post({ action: 'setEvents', url: 'https://localhost/hook' });
  assert.equal(bad.status, 400);
  const set = await ok({ action: 'setEvents', url: 'https://hooks.example.com/wa' });
  const secret = set['secret'] as string;
  assert.match(secret, /^[0-9a-f]{48}$/);
  assert.equal(JSON.stringify(await read()).includes(secret), false, 'the secret is never read back');
  calls = [];
  const posted: Array<{ url: string; body: any }> = [];
  const deliver = async (request: { url: string; body?: string }) => {
    posted.push({ url: request.url, body: JSON.parse(request.body as string) });
    return { status: 200, contentType: '', text: '', truncated: false };
  };
  const meta = fakeMeta();
  try {
    const m = (id: string, type: string, text: string) => ({ id, from: '919855000001', name: 'Rhea', type, text, at: new Date().toISOString(), phoneNumberId: '111222333' });
    await onIncoming([m('in-menu', 'text', 'menu please')], Date.now(), deliver);
    await onIncoming([m('in-tap', 'interactive', 'Pricing')], Date.now(), deliver);
    await new Promise((resolve) => setTimeout(resolve, 100));
  } finally {
    meta.mock.restore();
  }
  const sends = calls.filter((c) => c.url.includes('/messages'));
  assert.deepEqual(sends[0]?.body.interactive, { type: 'button', body: { text: 'What do you need?' }, action: { buttons: [{ type: 'reply', reply: { id: 'btn_1', title: 'Pricing' } }, { type: 'reply', reply: { id: 'btn_2', title: 'Book a call' } }] } });
  assert.equal(sends[1]?.body.text.body, 'Plans start at 999.');
  assert.deepEqual(posted.map((p) => p.url), ['https://hooks.example.com/wa', 'https://hooks.example.com/wa']);
  assert.equal(posted[0]?.body.event, 'message.received');
  assert.equal(posted[0]?.body.from, '919855000001');
  await ok({ action: 'clearEvents' });
  assert.equal((await (await GET(new Request('https://x/api/whatsapp-crm?brand=brandbasket', { headers: authed }))).json() as any).events, null);
});

const { GET: qr } = await import('../api/whatsapp-qr.ts');

test('a link\'s QR picture is an SVG or PNG of the link\'s address, and an unknown link has none', async () => {
  process.env['PUBLIC_ORIGIN'] = 'https://social.example/publisher';
  const made = await ok({ action: 'createLink', name: 'QR test', phone: '919800000001' });
  const svg = await qr(new Request(`https://x/api/whatsapp-qr?b=brandbasket&l=${made['id']}`));
  assert.equal(svg.status, 200);
  assert.match(svg.headers.get('content-type') ?? '', /image\/svg\+xml/);
  const text = await svg.text();
  assert.match(text, /^<\?xml|^<svg/);
  assert.equal(text.includes('919800000001'), false, 'the number is not in the picture');
  const png = await qr(new Request(`https://x/api/whatsapp-qr?b=brandbasket&l=${made['id']}&format=png`));
  assert.equal(png.headers.get('content-type'), 'image/png');
  assert.deepEqual([...new Uint8Array(await png.arrayBuffer()).slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.equal((await qr(new Request('https://x/api/whatsapp-qr?b=brandbasket&l=00000000-0000-0000-0000-000000000000'))).status, 404);
  assert.equal((await qr(new Request('https://x/api/whatsapp-qr?b=../x&l=1'))).status, 404);
  delete process.env['PUBLIC_ORIGIN'];
});

test('default replies: a new person gets the welcome, a known one the no-match reply once a day, a matching flow wins, and nothing goes out while publishing is off', async () => {
  assert.equal((await post({ action: 'setDefaultReply', kind: 'bogus', reply: 'x' })).status, 400);
  assert.equal((await post({ action: 'setDefaultEnabled', kind: 'welcome', enabled: true })).status, 404, 'write it first');
  await ok({ action: 'setDefaultReply', kind: 'welcome', reply: 'Welcome to Brandbasket!', buttons: ['Pricing'] });
  await ok({ action: 'setDefaultReply', kind: 'fallback', reply: 'Sorry, I did not catch that.' });
  const saved = (await read()).crm['defaults'] as unknown as { welcome: { enabled: boolean } };
  assert.equal(saved.welcome.enabled, false, 'starts off');
  await ok({ action: 'setDefaultEnabled', kind: 'welcome', enabled: true });
  await ok({ action: 'setDefaultEnabled', kind: 'fallback', enabled: true });
  const m = (id: string, from: string, type: string, text: string) => ({ id, from, name: 'Test', type, text, at: new Date().toISOString(), phoneNumberId: '111222333' });
  calls = [];
  const meta = fakeMeta();
  try {
    process.env['SOCIAL_PUBLISHING_ENABLED'] = 'false';
    await onIncoming([m('d-0', '919866000001', 'text', 'hi')], Date.now());
    assert.equal(calls.length, 0, 'publishing off: nothing sent, and the person is now known');
    process.env['SOCIAL_PUBLISHING_ENABLED'] = 'true';
    await onIncoming([m('d-1', '919866000002', 'text', 'hi there')], Date.now());
    await onIncoming([m('d-2', '919866000002', 'text', 'anyone?')], Date.now());
    await onIncoming([m('d-3', '919866000002', 'text', 'hello again')], Date.now());
    await onIncoming([m('d-4', '919866000001', 'interactive', 'Pricing')], Date.now()); // starts the earlier Pricing flow, so no default reply
    await onIncoming([m('d-5', '919866000001', 'text', 'blah')], Date.now());
    const menu = await ok({ action: 'createFlow', name: 'Hours', keywords: 'hours', reply: 'We open at 9.' });
    await ok({ action: 'setFlowEnabled', id: menu['id'], enabled: true });
    await onIncoming([m('d-6', '919866000003', 'text', 'what are your hours')], Date.now());
  } finally {
    meta.mock.restore();
  }
  const sent = calls.filter((c) => c.url.includes('/messages')).map((c) => `${c.body.to}: ${c.body.text?.body ?? c.body.interactive?.body?.text}`);
  assert.deepEqual(sent, [
    '919866000002: Welcome to Brandbasket!',
    '919866000002: Sorry, I did not catch that.',
    '919866000001: Plans start at 999.',
    '919866000001: Sorry, I did not catch that.',
    '919866000003: We open at 9.',
  ]);
  await ok({ action: 'clearDefaultReply', kind: 'welcome' });
  await ok({ action: 'clearDefaultReply', kind: 'fallback' });
  assert.equal((await read()).crm['defaults'], undefined);
});

test('the daily limit stops a campaign for the day, counts what was sent, and lets the rest go out when there is room', async () => {
  const usage = async (): Promise<{ sentToday: number; cap: number }> => ((await (await GET(new Request('https://x/api/whatsapp-crm?brand=brandbasket', { headers: authed }))).json()) as { usage: { sentToday: number; cap: number } }).usage;
  const before = (await usage()).sentToday;
  const template = (await read()).crm['templates']?.[0];
  await ok({ action: 'addGroup', name: 'capped' });
  await ok({ action: 'importContacts', text: '919877000001\n919877000002\n919877000003\n919877000004\n919877000005', group: 'capped', optIn: 'yes' });
  const made = await ok({ action: 'createCampaign', name: 'Capped', templateId: template?.id, group: 'capped', params: ['{name}', 'Monday'] });
  const previous = process.env['WHATSAPP_DAILY_CAP'];
  process.env['WHATSAPP_DAILY_CAP'] = String(before + 3);
  calls = [];
  const meta = fakeMeta();
  try {
    assert.deepEqual(await usage(), { sentToday: before, cap: before + 3, kept: 0 });
    const first = await ok({ action: 'sendCampaign', id: made['id'] });
    assert.deepEqual([first['sent'], first['remaining']], [3, 2]);
    assert.equal((await read()).crm['campaigns']?.find((c) => c.id === made['id']).status, 'sending');
    const blocked = await post({ action: 'sendCampaign', id: made['id'] });
    assert.equal(blocked.status, 429);
    assert.match(((await blocked.json()) as { error: string }).error, /limit/i);
    assert.equal(calls.length, 3, 'nothing more was sent once the limit was reached');
    assert.equal((await usage()).sentToday, before + 3);
    process.env['WHATSAPP_DAILY_CAP'] = String(before + 13);
    const rest = await ok({ action: 'sendCampaign', id: made['id'] });
    assert.deepEqual([rest['sent'], rest['remaining']], [2, 0]);
    assert.equal((await read()).crm['campaigns']?.find((c) => c.id === made['id']).status, 'done');
  } finally {
    meta.mock.restore();
    if (previous === undefined) delete process.env['WHATSAPP_DAILY_CAP'];
    else process.env['WHATSAPP_DAILY_CAP'] = previous;
  }
});

test('the timer leaves a scheduled campaign for tomorrow when the day\'s limit is reached, and does not close it', async () => {
  const usage = async (): Promise<number> => ((await (await GET(new Request('https://x/api/whatsapp-crm?brand=brandbasket', { headers: authed }))).json()) as { usage: { sentToday: number } }).usage.sentToday;
  const used = await usage();
  const template = (await read()).crm['templates']?.[0];
  await ok({ action: 'addGroup', name: 'waiting' });
  await ok({ action: 'importContacts', text: '919878000001\n919878000002', group: 'waiting', optIn: 'yes' });
  const made = await ok({ action: 'createCampaign', name: 'Waiting', templateId: template?.id, group: 'waiting', params: ['{name}', 'Tuesday'], scheduledAt: new Date(Date.now() - 30_000).toISOString() });
  const previous = process.env['WHATSAPP_DAILY_CAP'];
  process.env['WHATSAPP_DAILY_CAP'] = String(used);
  calls = [];
  const meta = fakeMeta();
  try {
    await collect(new Request('https://x/api/whatsapp-collect', { headers: { authorization: 'Bearer cron-secret' } }));
    assert.equal(calls.filter((c) => c.body?.template).length, 0, 'no room: nothing sent');
    const waiting = (await read()).crm['campaigns']?.find((c) => c.id === made['id']);
    assert.notEqual(waiting.status, 'done', 'still waiting, not closed');
    process.env['WHATSAPP_DAILY_CAP'] = String(used + 10);
    await collect(new Request('https://x/api/whatsapp-collect', { headers: { authorization: 'Bearer cron-secret' } }));
    assert.equal(calls.filter((c) => c.body?.template).length, 2, 'with room it goes out');
  } finally {
    meta.mock.restore();
    if (previous === undefined) delete process.env['WHATSAPP_DAILY_CAP'];
    else process.env['WHATSAPP_DAILY_CAP'] = previous;
  }
});

const expiredToken = () => mock.method(globalThis, 'fetch', async () => Response.json({ error: { message: 'Error validating access token: Session has expired', type: 'OAuthException', code: 190, error_subcode: 463 } }, { status: 401 }));

test('an expired token is explained, nothing is marked as failed, and a campaign and its sequence steps wait for a new token', async () => {
  const template = (await read()).crm['templates']?.[0];
  await ok({ action: 'addGroup', name: 'expired' });
  await ok({ action: 'importContacts', text: '919879000001\n919879000002\n919879000003', group: 'expired', optIn: 'yes' });
  const made = await ok({ action: 'createCampaign', name: 'Expired', templateId: template?.id, group: 'expired', params: ['{name}', 'Friday'] });
  const bad = expiredToken();
  try {
    const refused = await post({ action: 'sendCampaign', id: made['id'] });
    assert.equal(refused.status, 409);
    assert.match(((await refused.json()) as { error: string }).error, /access token has expired/i);
    const campaign = (await read()).crm['campaigns']?.find((c) => c.id === made['id']);
    assert.deepEqual([campaign.status, campaign.sent, campaign.failed, campaign.results.length], ['draft', 0, 0, 0], 'nobody was recorded as failed or done');
    const sync = await post({ action: 'syncTemplates' });
    assert.equal(sync.status, 409, 'reading templates says the same, not a vague failure');
  } finally {
    bad.mock.restore();
  }
  calls = [];
  const good = fakeMeta();
  try {
    const sent = await ok({ action: 'sendCampaign', id: made['id'] });
    assert.deepEqual([sent['sent'], sent['failed'], sent['remaining']], [3, 0, 0], 'with a working token the same campaign goes out to everyone');
  } finally {
    good.mock.restore();
  }
});

test('the timer does not close a scheduled campaign or advance sequence steps while the token is expired', async () => {
  const template = (await read()).crm['templates']?.[0];
  await ok({ action: 'addGroup', name: 'expired-timer' });
  await ok({ action: 'importContacts', text: '919880000001', group: 'expired-timer', optIn: 'yes' });
  const made = await ok({ action: 'createCampaign', name: 'Expired timer', templateId: template?.id, group: 'expired-timer', params: ['{name}', 'Sunday'], scheduledAt: new Date(Date.now() - 30_000).toISOString() });
  const bad = expiredToken();
  try {
    const run = await collect(new Request('https://x/api/whatsapp-collect', { headers: { authorization: 'Bearer cron-secret' } }));
    assert.equal(run.status, 200, 'the timer itself does not fail');
    const campaign = (await read()).crm['campaigns']?.find((c) => c.id === made['id']);
    assert.notEqual(campaign.status, 'done');
    assert.equal(campaign.results.length, 0);
  } finally {
    bad.mock.restore();
  }
  calls = [];
  const good = fakeMeta();
  try {
    await collect(new Request('https://x/api/whatsapp-collect', { headers: { authorization: 'Bearer cron-secret' } }));
    assert.ok(calls.some((c) => c.body?.to === '919880000001'), 'it goes out on the next run with a working token');
  } finally {
    good.mock.restore();
  }
});

test('a campaign fills field tokens and backup texts, records a value it could not fill as failed without sending, and keeps the number of a refusal by Meta', async () => {
  const template = (await read()).crm['templates']?.[0];
  await ok({ action: 'addGroup', name: 'tokens' });
  await ok({ action: 'addContact', phone: '919830000001', name: 'Asha Rao Iyer', groups: ['tokens'], optIn: 'yes' });
  await ok({ action: 'addContact', phone: '919830000002', groups: ['tokens'], optIn: 'yes' });
  await ok({ action: 'addContact', phone: '919830000003', name: 'Meera', groups: ['tokens'], optIn: 'yes' });
  await ok({ action: 'addContact', phone: '919830000004', name: 'Zed', groups: ['tokens'], optIn: 'yes' });
  const made = await ok({ action: 'createCampaign', name: 'Tokens', templateId: template?.id, group: 'tokens', params: ['$first_name', '$last_name'], fallbacks: { first_name: 'there', last_name: 'there' } });
  const noBackup = await ok({ action: 'createCampaign', name: 'No backup', templateId: template?.id, group: 'tokens', params: ['$first_name', 'Friday'] });
  calls = [];
  const meta = mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url: String(_input), auth: null, body });
    if (body?.to === '919830000004') return Response.json({ error: { code: 131026, message: 'Message undeliverable' } }, { status: 400 });
    return Response.json({ messages: [{ id: `wamid.out-${++outCounter}` }] });
  });
  const quiet = mock.method(console, 'error', () => {});
  try {
    const sent = await ok({ action: 'sendCampaign', id: made['id'] });
    assert.deepEqual([sent['sent'], sent['failed']], [3, 1]);
    const texts = calls.map((c) => [c.body.to, c.body.template.components[0].parameters.map((p: { text: string }) => p.text)]);
    assert.deepEqual(texts.slice(0, 3), [['919830000001', ['Asha', 'Rao Iyer']], ['919830000002', ['there', 'there']], ['919830000003', ['Meera', 'there']]]);
    const campaign = (await read()).crm['campaigns']?.find((c) => c.id === made['id']);
    assert.deepEqual(campaign.results.find((r: { phone: string }) => r.phone === '919830000004'), { phone: '919830000004', error: 'Meta did not accept this one', code: 131026 });
    assert.deepEqual(campaign.fallbacks, { first_name: 'there', last_name: 'there' });
    calls = [];
    const second = await ok({ action: 'sendCampaign', id: noBackup['id'] });
    assert.deepEqual([second['sent'], second['failed']], [2, 2], 'the one with no name is refused with its own sentence, the others go');
    assert.equal(calls.some((c) => c.body.to === '919830000002'), false, 'nothing is sent for the one with no value');
    const results = (await read()).crm['campaigns']?.find((c) => c.id === noBackup['id']).results as Array<{ phone: string; error?: string }>;
    assert.equal(results.find((r) => r.phone === '919830000002')?.error, 'No value for $first_name and no backup text');
  } finally {
    meta.mock.restore();
    quiet.mock.restore();
  }
});

test('a campaign to given numbers adds the new ones as contacts, can include people who have not answered, and addContactsToGroup fills a group', async () => {
  const template = (await read()).crm['templates']?.[0];
  await ok({ action: 'addContact', phone: '919840000001', name: 'Known', optIn: 'yes' });
  await ok({ action: 'addContact', phone: '919840000002', name: 'Maybe', optIn: 'unknown' });
  await ok({ action: 'addContact', phone: '919840000003', name: 'Refused', optIn: 'no' });
  const made = await ok({ action: 'createCampaign', name: 'Typed', templateId: template?.id, group: 'tokens', phones: ['919840000001', '919840000002', '919840000003', '919840000004'], optedInOnly: false, params: ['{name}', 'Monday'] });
  const stored = (await read()).crm;
  assert.equal(stored['campaigns']?.find((c) => c.id === made['id']).group, null);
  assert.deepEqual(stored['contacts']?.filter((c) => c.phone === '919840000004').map((c) => [c.optIn, c.name]), [['unknown', undefined]]);
  calls = [];
  const meta = fakeMeta();
  try {
    const sent = await ok({ action: 'sendCampaign', id: made['id'] });
    assert.deepEqual([sent['sent'], sent['skipped']], [3, 1]);
    assert.deepEqual(calls.map((c) => c.body.to), ['919840000001', '919840000002', '919840000004']);
  } finally {
    meta.mock.restore();
  }
  assert.equal((await post({ action: 'createCampaign', name: 'Bad', templateId: template?.id, phones: ['12'], params: ['a', 'b'] })).status, 400);
  const grouped = await ok({ action: 'addContactsToGroup', group: ' Typed list ', phones: ['919840000001', '919840000002', '919840000099'] });
  assert.deepEqual([grouped['added'], grouped['skipped']], [2, 1]);
  const after = (await read()).crm;
  assert.ok((after['groups'] as string[]).includes('Typed list'));
  assert.deepEqual(after['contacts']?.filter((c) => c.groups.includes('Typed list')).map((c) => c.phone), ['919840000001', '919840000002']);
  assert.equal((await post({ action: 'addContactsToGroup', group: 'x', phones: [] })).status, 400);
});

test('contacts: a number change moves the chat and the STOP, and a blocked number gets nothing', async () => {
  const calls: { method: string; url: string }[] = [];
  const real = globalThis.fetch;
  let refuse = false;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ method: init?.method ?? 'GET', url: String(url) });
    const body = refuse
      ? { block_users: { failed_users: [{ input: '919811100009', errors: [{ code: 131047 }] }] }, error: { code: 139100 } }
      : { block_users: { added_users: [{ wa_id: '919811100009' }] } };
    return Response.json(body, { status: refuse ? 400 : 200 });
  }) as typeof fetch;
  try {
    const { addContact, stopContact, EMPTY_CRM } = await import('./whatsapp-crm.ts');
    const { loadWhatsAppCrm, saveWhatsAppCrm, saveWhatsApp } = await import('./store.ts');
    const { sendText } = await import('./whatsapp.ts');
    const { etag } = await loadWhatsAppCrm('brandbasket');
    await saveWhatsAppCrm('brandbasket', stopContact(addContact(EMPTY_CRM, { phone: '919811100001', name: 'Asha' }, Date.now()), '919811100001', Date.now()), etag);
    const messages = await loadWhatsApp();
    await saveWhatsApp({ messages: [...messages.file.messages, { id: 'move-1', direction: 'in', contact: '919811100001', type: 'text', text: 'hi', at: new Date().toISOString(), phoneNumberId: '111222333' }] }, messages.etag);
    const id = (await read()).crm['contacts']![0].id;

    assert.deepEqual(await ok({ action: 'changeContactPhone', id, phone: '919811100009' }), { ok: true, chatMoved: true });
    const after = (await loadWhatsAppCrm('brandbasket')).file;
    assert.deepEqual(Object.keys(after.stopped ?? {}).sort(), ['919811100001', '919811100009']);
    assert.equal((await loadWhatsApp()).file.messages.find((m) => m.id === 'move-1')?.contact, '919811100009');

    refuse = true;
    const no = await post({ action: 'blockContact', phone: '919811100009' });
    assert.equal(no.status, 409);
    assert.match(((await no.json()) as { error: string }).error, /last 24 hours/);
    assert.equal((await loadWhatsAppCrm('brandbasket')).file.blocked, undefined);

    refuse = false;
    await ok({ action: 'blockContact', phone: '919811100009', by: 'brandbasket:u1' });
    assert.equal(calls.at(-1)?.method, 'POST');
    assert.match(calls.at(-1)!.url, /\/111222333\/block_users$/);
    const before = calls.length;
    await assert.rejects(sendText({ phoneNumberId: '111222333', token: 't' }, '919811100009', 'hello'), /blocked/);
    assert.equal(calls.length, before);
    await ok({ action: 'unblockContact', phone: '919811100009' });
    assert.equal(calls.at(-1)?.method, 'DELETE');
  } finally {
    globalThis.fetch = real;
  }
});
