import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import {
  addSent,
  applyEvents,
  conversations,
  describeNumber,
  EMPTY_WHATSAPP,
  extractRef,
  isSendableNumber,
  leadCounts,
  MAX_STORED_MESSAGES,
  parseWhatsAppFile,
  parseWhatsAppWebhook,
  sendText,
  SERVICE_WINDOW_MS,
  whatsappConfig,
  WhatsAppApiError,
  isTokenError,
  TOKEN_EXPIRED_MESSAGE,
  windowLeftMs,
  type WhatsAppFile,
  type WhatsAppMessage,
} from './whatsapp.ts';

const NOW = Date.parse('2026-12-04T10:00:00Z');
const seconds = (iso: string): string => String(Date.parse(iso) / 1000);

const post = (value: Record<string, unknown>): unknown => ({
  object: 'whatsapp_business_account',
  entry: [{ id: 'waba-1', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '15550000000', phone_number_id: 'pn-1' }, ...value } }] }],
});

const text = (id: string, from: string, body: string, at = '2026-12-04T09:00:00Z'): Record<string, unknown> => ({ from, id, timestamp: seconds(at), type: 'text', text: { body } });

test('a text message becomes one incoming message, with the name WhatsApp gave and the time Meta stamped', () => {
  const events = parseWhatsAppWebhook(post({ contacts: [{ profile: { name: 'Asha' }, wa_id: '919800000001' }], messages: [text('wamid.1', '919800000001', 'Hi there')] }), NOW);
  assert.deepEqual(events.messages, [{ id: 'wamid.1', from: '919800000001', type: 'text', text: 'Hi there', at: '2026-12-04T09:00:00.000Z', phoneNumberId: 'pn-1', name: 'Asha' }]);
  assert.deepEqual(events.statuses, []);
});

test('buttons, list replies and media become readable text', () => {
  const events = parseWhatsAppWebhook(
    post({
      messages: [
        { from: '919800000001', id: 'b', timestamp: seconds('2026-12-04T09:00:00Z'), type: 'button', button: { text: 'Yes please' } },
        { from: '919800000001', id: 'c', timestamp: seconds('2026-12-04T09:00:01Z'), type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: '1', title: 'Menu' } } },
        { from: '919800000001', id: 'd', timestamp: seconds('2026-12-04T09:00:02Z'), type: 'image', image: { id: 'm1', caption: 'my order' } },
        { from: '919800000001', id: 'e', timestamp: seconds('2026-12-04T09:00:03Z'), type: 'audio', audio: { id: 'm2' } },
      ],
    }),
    NOW,
  );
  assert.deepEqual(events.messages.map((m) => m.text), ['Yes please', 'Menu', '[image] my order', '[audio]']);
});

test('posts that are not WhatsApp messages, and entries that are malformed, give nothing and never throw', () => {
  const empty = { messages: [], statuses: [] };
  assert.deepEqual(parseWhatsAppWebhook(null, NOW), empty);
  assert.deepEqual(parseWhatsAppWebhook({ object: 'instagram', entry: [] }, NOW), empty);
  assert.deepEqual(parseWhatsAppWebhook({ object: 'whatsapp_business_account', entry: 'x' }, NOW), empty);
  const wrongField = { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'account_update', value: {} }] }] };
  assert.deepEqual(parseWhatsAppWebhook(wrongField, NOW), empty);
  const noNumber = { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { messages: [text('x', '1', 'hi')] } }] }] };
  assert.deepEqual(parseWhatsAppWebhook(noNumber, NOW), empty);
  const broken = post({ messages: [null, { id: 'a' }, { id: 'b', from: 'has spaces', type: 'text' }, text('ok', '919800000001', 'fine')] });
  assert.deepEqual(parseWhatsAppWebhook(broken, NOW).messages.map((m) => m.id), ['ok']);
});

test('a sender WhatsApp hides the number of is kept by the business-scoped user id', () => {
  const events = parseWhatsAppWebhook(post({ messages: [{ from_user_id: 'US.13491208655302741918', id: 'u1', timestamp: seconds('2026-12-04T09:00:00Z'), type: 'text', text: { body: 'hello' } }] }), NOW);
  assert.equal(events.messages[0]?.from, 'US.13491208655302741918');
});

test('delivery updates are read, with the reason for a failure', () => {
  const events = parseWhatsAppWebhook(
    post({
      statuses: [
        { id: 'wamid.out', status: 'delivered', timestamp: seconds('2026-12-04T09:01:00Z'), recipient_id: '919800000001' },
        { id: 'wamid.bad', status: 'failed', timestamp: seconds('2026-12-04T09:02:00Z'), recipient_id: '919800000002', errors: [{ code: 131047, title: 'Re-engagement message' }] },
        { id: 'wamid.odd', status: 'deleted', timestamp: seconds('2026-12-04T09:03:00Z') },
      ],
    }),
    NOW,
  );
  assert.deepEqual(events.statuses, [
    { id: 'wamid.out', status: 'delivered', at: '2026-12-04T09:01:00.000Z', recipient: '919800000001', phoneNumberId: 'pn-1' },
    { id: 'wamid.bad', status: 'failed', at: '2026-12-04T09:02:00.000Z', recipient: '919800000002', phoneNumberId: 'pn-1', error: 'Re-engagement message', errorCode: 131047 },
  ]);
});

test('a tap on a template button says which of our messages it answered, and a failed update keeps Meta\'s error number on the message', () => {
  const events = parseWhatsAppWebhook(
    post({
      messages: [
        { from: '919800000001', id: 'tap', timestamp: seconds('2026-12-04T09:00:00Z'), type: 'button', button: { text: 'Yes please', payload: 'Yes please' }, context: { from: '15550000000', id: 'wamid.campaign-1' } },
        { from: '919800000001', id: 'plain', timestamp: seconds('2026-12-04T09:00:01Z'), type: 'text', text: { body: 'hi' } },
      ],
    }),
    NOW,
  );
  assert.deepEqual(events.messages.map((m) => m.replyTo), ['wamid.campaign-1', undefined]);
  const file: WhatsAppFile = { messages: [{ id: 'wamid.bad', direction: 'out', contact: '919800000002', type: 'template', text: 't', at: '2026-12-04T08:00:00.000Z', phoneNumberId: 'pn-1', status: 'sent' }] };
  const failed = parseWhatsAppWebhook(post({ statuses: [{ id: 'wamid.bad', status: 'failed', timestamp: seconds('2026-12-04T09:02:00Z'), recipient_id: '919800000002', errors: [{ code: 131026, title: 'Message undeliverable' }] }] }), NOW);
  const applied = applyEvents(applyEvents(file, events).file, failed).file;
  assert.deepEqual([applied.messages.find((m) => m.id === 'wamid.bad')?.status, applied.messages.find((m) => m.id === 'wamid.bad')?.errorCode], ['failed', 131026]);
  assert.equal(applied.messages.find((m) => m.id === 'tap')?.replyTo, 'wamid.campaign-1');
  const again = parseWhatsAppFile(JSON.parse(JSON.stringify(applied)));
  assert.deepEqual([again.messages.find((m) => m.id === 'wamid.bad')?.errorCode, again.messages.find((m) => m.id === 'tap')?.replyTo], [131026, 'wamid.campaign-1'], 'both survive being saved and read back');
});

test('a Meta refusal carries its number', () => {
  assert.equal(new WhatsAppApiError('send template', JSON.stringify({ code: 131026, message: 'undeliverable' })).code, 131026);
  assert.equal(new WhatsAppApiError('send template', 'plain words').code, null);
});

test('a campaign code is read from a prefilled message, whichever way it is typed', () => {
  assert.equal(extractRef('Hi! I saw your offer. ref:SPRING1'), 'SPRING1');
  assert.equal(extractRef('hello ref#spring1 thanks'), 'SPRING1');
  assert.equal(extractRef('REF: ab12'), 'AB12');
  assert.equal(extractRef('I have a reference for the offer'), null);
  assert.equal(extractRef('ref:ab'), null);
  assert.equal(extractRef('no code here'), null);
});

test('only a full international number can be sent to', () => {
  assert.equal(isSendableNumber('919800000001'), true);
  assert.equal(isSendableNumber('+919800000001'), false);
  assert.equal(isSendableNumber('09800000001'), false);
  assert.equal(isSendableNumber('12345'), false);
  assert.equal(isSendableNumber('91 98000 00001'), false);
});

const incoming = (events: ReturnType<typeof parseWhatsAppWebhook>, file: WhatsAppFile = EMPTY_WHATSAPP) => applyEvents(file, events);

test('a message is kept once, however many times Meta posts it', () => {
  const events = parseWhatsAppWebhook(post({ contacts: [{ profile: { name: 'Asha' }, wa_id: '919800000001' }], messages: [text('wamid.1', '919800000001', 'Hi ref:SPRING1')] }), NOW);
  const first = incoming(events);
  assert.equal(first.added, 1);
  assert.deepEqual(first.file.messages[0], {
    id: 'wamid.1', direction: 'in', contact: '919800000001', type: 'text', text: 'Hi ref:SPRING1', at: '2026-12-04T09:00:00.000Z', phoneNumberId: 'pn-1', contactName: 'Asha', ref: 'SPRING1',
  });
  const again = incoming(events, first.file);
  assert.equal(again.added, 0);
  assert.deepEqual(again.file, first.file);
});

const sentMessage = (id: string, at: string, status?: WhatsAppMessage['status']): WhatsAppMessage => ({
  id, direction: 'out', contact: '919800000001', type: 'text', text: 'Reply', at, phoneNumberId: 'pn-1', ...(status ? { status } : {}),
});

const statusPost = (id: string, status: string, at: string): ReturnType<typeof parseWhatsAppWebhook> =>
  parseWhatsAppWebhook(post({ statuses: [{ id, status, timestamp: seconds(at), recipient_id: '919800000001' }] }), NOW);

test('a delivery status only moves a message forward, even when the updates arrive out of order', () => {
  let file: WhatsAppFile = { messages: [sentMessage('wamid.out', '2026-12-04T09:00:00Z', 'sent')] };
  file = incoming(statusPost('wamid.out', 'read', '2026-12-04T09:03:00Z'), file).file;
  assert.equal(file.messages[0]?.status, 'read');
  const late = incoming(statusPost('wamid.out', 'delivered', '2026-12-04T09:02:00Z'), file);
  assert.equal(late.updated, 0);
  assert.equal(late.file.messages[0]?.status, 'read');
});

test('a failure counts only for a message that was not delivered, and a failed message stays failed', () => {
  const sent = incoming(statusPost('a', 'failed', '2026-12-04T09:00:00Z'), { messages: [sentMessage('a', '2026-12-04T08:59:00Z', 'sent')] });
  assert.equal(sent.file.messages[0]?.status, 'failed');
  const delivered = incoming(statusPost('b', 'failed', '2026-12-04T09:00:00Z'), { messages: [sentMessage('b', '2026-12-04T08:59:00Z', 'delivered')] });
  assert.equal(delivered.file.messages[0]?.status, 'delivered');
  const afterFailure = incoming(statusPost('a', 'delivered', '2026-12-04T09:01:00Z'), sent.file);
  assert.equal(afterFailure.file.messages[0]?.status, 'failed');
});

test('a status for a message we do not hold changes nothing, and never touches a message the customer sent', () => {
  const file: WhatsAppFile = { messages: [{ ...sentMessage('in-1', '2026-12-04T09:00:00Z'), direction: 'in' }] };
  const applied = incoming(statusPost('in-1', 'read', '2026-12-04T09:01:00Z'), file);
  assert.equal(applied.updated, 0);
  assert.equal(incoming(statusPost('ghost', 'read', '2026-12-04T09:01:00Z'), file).updated, 0);
});

test('the window for a free-form reply is 24 hours from the customer\'s last message, and only theirs', () => {
  const file: WhatsAppFile = {
    messages: [
      { id: 'i1', direction: 'in', contact: '919800000001', type: 'text', text: 'hi', at: '2026-12-03T12:00:00.000Z', phoneNumberId: 'pn-1' },
      { id: 'o1', direction: 'out', contact: '919800000001', type: 'text', text: 'hello', at: '2026-12-04T09:00:00.000Z', phoneNumberId: 'pn-1', status: 'sent' },
    ],
  };
  assert.equal(windowLeftMs(file, '919800000001', Date.parse('2026-12-04T10:00:00Z')), 2 * 60 * 60 * 1000);
  assert.equal(windowLeftMs(file, '919800000001', Date.parse('2026-12-04T12:00:00Z')), 0);
  assert.equal(windowLeftMs(file, '919800000001', Date.parse('2026-12-04T13:00:00Z')), 0);
  assert.equal(windowLeftMs(file, '919800000099', NOW), 0);
  assert.equal(SERVICE_WINDOW_MS, 86_400_000);
});

test('conversations list each person once, the most recent first, with their name and window', () => {
  const file: WhatsAppFile = {
    messages: [
      { id: '1', direction: 'in', contact: 'A', type: 'text', text: 'one', at: '2026-12-04T08:00:00.000Z', phoneNumberId: 'pn-1', contactName: 'Asha' },
      { id: '2', direction: 'in', contact: 'B', type: 'text', text: 'two', at: '2026-12-02T08:00:00.000Z', phoneNumberId: 'pn-1' },
      { id: '3', direction: 'out', contact: 'A', type: 'text', text: 'three', at: '2026-12-04T09:00:00.000Z', phoneNumberId: 'pn-1', status: 'sent' },
    ],
  };
  const list = conversations(file, NOW);
  assert.deepEqual(list.map((c) => [c.contact, c.name, c.last.id, c.windowOpen]), [['A', 'Asha', '3', true], ['B', null, '2', false]]);
  assert.equal(list[0]?.lastInboundAt, '2026-12-04T08:00:00.000Z');
});

test('someone who has only been sent an order update is shown by the name on the order, until they write themselves', () => {
  const sent = (id: string, at: string, contactName?: string): WhatsAppMessage => ({ id, direction: 'out', contact: 'A', type: 'template', text: 'x', at, phoneNumberId: 'pn-1', status: 'sent', ...(contactName ? { contactName } : {}) });
  const ordered = [sent('1', '2026-12-04T07:00:00.000Z', 'Asha'), sent('2', '2026-12-04T08:00:00.000Z', 'Asha Rao'), sent('3', '2026-12-04T08:30:00.000Z')];
  assert.equal(conversations({ messages: ordered }, NOW)[0]?.name, 'Asha Rao');
  const wrote: WhatsAppMessage = { id: '4', direction: 'in', contact: 'A', type: 'text', text: 'hi', at: '2026-12-04T09:00:00.000Z', phoneNumberId: 'pn-1' };
  assert.equal(conversations({ messages: [...ordered, wrote] }, NOW)[0]?.name, 'Asha Rao');
  assert.equal(conversations({ messages: [...ordered, { ...wrote, contactName: 'asha.r' }] }, NOW)[0]?.name, 'asha.r');
});

test('campaign codes are counted by messages and by different people', () => {
  const message = (id: string, contact: string, ref: string | undefined, at: string): WhatsAppMessage => ({
    id, direction: 'in', contact, type: 'text', text: 'x', at, phoneNumberId: 'pn-1', ...(ref ? { ref } : {}),
  });
  const counts = leadCounts({
    messages: [
      message('1', 'A', 'SPRING1', '2026-12-01T08:00:00.000Z'),
      message('2', 'A', 'SPRING1', '2026-12-02T08:00:00.000Z'),
      message('3', 'B', 'SPRING1', '2026-12-03T08:00:00.000Z'),
      message('4', 'C', 'DIWALI', '2026-12-03T09:00:00.000Z'),
      message('5', 'D', undefined, '2026-12-03T10:00:00.000Z'),
      { ...message('6', 'E', 'SPRING1', '2026-12-03T11:00:00.000Z'), direction: 'out' },
    ],
  });
  assert.deepEqual(counts, [
    { ref: 'SPRING1', messages: 3, people: 2, firstAt: '2026-12-01T08:00:00.000Z', lastAt: '2026-12-03T08:00:00.000Z' },
    { ref: 'DIWALI', messages: 1, people: 1, firstAt: '2026-12-03T09:00:00.000Z', lastAt: '2026-12-03T09:00:00.000Z' },
  ]);
});

test('only the newest messages are kept', () => {
  let file: WhatsAppFile = EMPTY_WHATSAPP;
  for (let i = 0; i < MAX_STORED_MESSAGES + 5; i++) {
    file = addSent(file, { id: `m${i}`, direction: 'out', contact: 'A', type: 'text', text: 'x', at: new Date(NOW + i * 1000).toISOString(), phoneNumberId: 'pn-1', status: 'sent' });
  }
  assert.equal(file.messages.length, MAX_STORED_MESSAGES);
  assert.equal(file.messages[0]?.id, 'm5');
  assert.equal(addSent(file, file.messages[0] as WhatsAppMessage), file);
});

test('the saved file reads back as it was written, and a damaged one is refused with the reason', () => {
  const written: WhatsAppFile = { messages: [{ id: 'm1', direction: 'in', contact: 'A', type: 'text', text: 'hi', at: '2026-12-04T09:00:00.000Z', phoneNumberId: 'pn-1', contactName: 'Asha', ref: 'SPRING1' }, sentMessage('m2', '2026-12-04T09:01:00.000Z', 'read')] };
  assert.deepEqual(parseWhatsAppFile(JSON.parse(JSON.stringify(written))), written);
  assert.throws(() => parseWhatsAppFile({}), /"messages" must be an array/);
  assert.throws(() => parseWhatsAppFile({ messages: [{ id: 'x' }] }), /needs id, contact/);
  assert.throws(() => parseWhatsAppFile({ messages: [{ ...written.messages[0], at: 'soon' }] }), /not a date/);
  assert.throws(() => parseWhatsAppFile({ messages: [{ ...written.messages[0], direction: 'sideways' }] }), /direction/);
  assert.throws(() => parseWhatsAppFile({ messages: [{ ...written.messages[0], status: 'lost' }] }), /status/);
  assert.throws(() => parseWhatsAppFile({ messages: [{ ...written.messages[0], contact: 'bad contact!' }] }), /contact is not valid/);
});

test('the number to send from is read from the environment, and is missing unless both parts are set', () => {
  assert.equal(whatsappConfig({}), null);
  assert.equal(whatsappConfig({ WHATSAPP_PHONE_NUMBER_ID: '123' }), null);
  assert.equal(whatsappConfig({ WHATSAPP_ACCESS_TOKEN: 'tok' }), null);
  assert.deepEqual(whatsappConfig({ WHATSAPP_PHONE_NUMBER_ID: ' 123 ', WHATSAPP_ACCESS_TOKEN: ' tok ', WHATSAPP_WABA_ID: '9' }), { phoneNumberId: '123', token: 'tok', wabaId: '9' });
});

const config = { phoneNumberId: '1234567890', token: 'SECRET-TOKEN' };

test('a reply goes to the number\'s own address with the token in a header, never in the address', async () => {
  delete process.env['WHATSAPP_GRAPH_URL'];
  const fetchMock = mock.method(globalThis, 'fetch', async () => Response.json({ messaging_product: 'whatsapp', messages: [{ id: 'wamid.sent-1' }] }));
  try {
    assert.equal(await sendText(config, '919800000001', '  Thanks for writing  '), 'wamid.sent-1');
    const [url, init] = fetchMock.mock.calls[0]?.arguments as unknown as [string, RequestInit];
    assert.equal(url, 'https://graph.facebook.com/v23.0/1234567890/messages');
    assert.equal(url.includes('SECRET-TOKEN'), false);
    assert.equal((init.headers as Record<string, string>)['Authorization'], 'Bearer SECRET-TOKEN');
    assert.deepEqual(JSON.parse(String(init.body)), { messaging_product: 'whatsapp', recipient_type: 'individual', to: '919800000001', type: 'text', text: { body: 'Thanks for writing', preview_url: false } });
  } finally {
    fetchMock.mock.restore();
  }
});

test('a bad number or message is refused before anything is sent', async () => {
  const fetchMock = mock.method(globalThis, 'fetch', async () => Response.json({}));
  try {
    await assert.rejects(sendText(config, '+919800000001', 'hi'), /digits only/);
    await assert.rejects(sendText(config, '919800000001', '   '), /empty/);
    await assert.rejects(sendText(config, '919800000001', 'x'.repeat(5000)), /too long/);
    assert.equal(fetchMock.mock.calls.length, 0);
  } finally {
    fetchMock.mock.restore();
  }
});

test('a refusal from Meta is reported without the token, and an answer with no message id is an error', async () => {
  const refused = mock.method(globalThis, 'fetch', async () => Response.json({ error: { message: 'Invalid token SECRET-TOKEN', code: 190 } }, { status: 401 }));
  try {
    await assert.rejects(sendText(config, '919800000001', 'hi'), (error: unknown) => {
      assert.ok(error instanceof WhatsAppApiError);
      assert.equal(error.message.includes('SECRET-TOKEN'), false);
      assert.match(error.message, /190/);
      return true;
    });
  } finally {
    refused.mock.restore();
  }
  const noId = mock.method(globalThis, 'fetch', async () => Response.json({ messages: [] }));
  try {
    await assert.rejects(sendText(config, '919800000001', 'hi'), /message id/);
  } finally {
    noId.mock.restore();
  }
});

test('what Meta says about the number is read with the fields the screen shows', async () => {
  const fetchMock = mock.method(globalThis, 'fetch', async () => Response.json({ display_phone_number: '+1 555-000-0000', verified_name: 'Test Number', quality_rating: 'GREEN', status: 'CONNECTED', id: '1234567890' }));
  try {
    assert.deepEqual(await describeNumber(config), { displayPhoneNumber: '+1 555-000-0000', verifiedName: 'Test Number', qualityRating: 'GREEN', status: 'CONNECTED', messagingLimit: null, nameStatus: null, codeVerification: null, accountReview: null, businessVerification: null });
    const [url] = fetchMock.mock.calls[0]?.arguments as unknown as [string];
    assert.match(url, /^https:\/\/graph\.facebook\.com\/v23\.0\/1234567890\?fields=display_phone_number%2Cverified_name%2Cquality_rating%2Cstatus%2Cmessaging_limit_tier%2Cname_status%2Ccode_verification_status$/);
  } finally {
    fetchMock.mock.restore();
  }
});

test('an expired or invalid token is recognised from Meta\'s code 190, and other errors are not', () => {
  const expired = new WhatsAppApiError('read templates', '{"message":"Error validating access token: Session has expired","type":"OAuthException","code":190,"error_subcode":463}');
  assert.equal(isTokenError(expired), true);
  assert.equal(isTokenError(new WhatsAppApiError('send', '{"message":"Invalid parameter","code":100}')), false);
  assert.equal(isTokenError(new WhatsAppApiError('send', '{"message":"x","code":1900}')), false, 'only 190 exactly');
  assert.equal(isTokenError(new Error('code 190')), false, 'only Meta answers');
  assert.equal(isTokenError('code 190'), false);
  assert.match(TOKEN_EXPIRED_MESSAGE, /WHATSAPP_ACCESS_TOKEN/);
});
