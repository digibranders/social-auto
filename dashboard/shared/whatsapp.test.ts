import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseWhatsApp } from './whatsapp.ts';

const message = { id: 'wamid.1', direction: 'in', contact: '919800000001', contactName: 'Asha', type: 'text', text: 'Hi ref:SPRING1', at: '2026-12-04T09:00:00.000Z', phoneNumberId: 'pn-1', ref: 'SPRING1' };

const answer = {
  brand: 'fynix',
  clients: [{ brand: 'fynix', phoneNumberId: '555000111', conversations: 1 }, { brand: 'acme', phoneNumberId: null, conversations: 0 }, { brand: '' }, null],
  unassigned: 2,
  clientNumber: { brand: 'fynix', phoneNumberId: '555000111', wabaId: null, source: 'saved', token: 'must not pass' },
  setup: { send: true, webhook: false, waba: true },
  number: { displayPhoneNumber: '+1 555-000-0000', verifiedName: 'Test Number', qualityRating: 'GREEN', status: 'CONNECTED' },
  numberError: null,
  conversations: [{ contact: '919800000001', name: 'Asha', last: message, lastInboundAt: message.at, windowOpen: true, windowLeftMs: 3_600_000, status: 'resolved', assignee: 'Priya' }],
  quickReplies: [{ id: 'r1', title: 'Hours', text: 'Open daily' }],
  messages: [message, { id: 'wamid.2', direction: 'out', contact: '919800000001', type: 'text', text: 'Thanks', at: '2026-12-04T09:01:00.000Z', phoneNumberId: 'pn-1', status: 'delivered' }],
  leads: [{ ref: 'SPRING1', messages: 1, people: 1, firstAt: message.at, lastAt: message.at }],
  secret: 'must not pass',
};

test('the publisher\'s answer is read into what the screen shows, and anything else is dropped', () => {
  const data = parseWhatsApp(answer);
  assert.deepEqual(data.setup, { send: true, webhook: false, waba: true });
  assert.deepEqual(data.number, { displayPhoneNumber: '+1 555-000-0000', verifiedName: 'Test Number', qualityRating: 'GREEN', status: 'CONNECTED', messagingLimit: null, nameStatus: null, codeVerification: null, accountReview: null, businessVerification: null });
  assert.deepEqual(data.conversations, [{ contact: '919800000001', name: 'Asha', lastText: 'Hi ref:SPRING1', lastAt: message.at, lastDirection: 'in', lastFailed: false, windowOpen: true, windowLeftMs: 3_600_000, status: 'resolved', assignee: 'Priya' }]);
  assert.deepEqual(data.quickReplies, [{ id: 'r1', title: 'Hours', text: 'Open daily' }]);
  assert.equal(data.messages.length, 2);
  assert.equal(data.messages[1]?.status, 'delivered');
  assert.deepEqual(data.leads, [{ ref: 'SPRING1', messages: 1, people: 1, firstAt: message.at, lastAt: message.at }]);
  assert.equal('secret' in data, false);
  assert.equal(data.brand, 'fynix');
  assert.deepEqual(data.clients, [{ brand: 'fynix', phoneNumberId: '555000111', conversations: 1 }, { brand: 'acme', phoneNumberId: null, conversations: 0 }]);
  assert.equal(data.unassigned, 2);
  assert.deepEqual(data.clientNumber, { phoneNumberId: '555000111', wabaId: null, source: 'saved' });
  assert.equal(JSON.stringify(data).includes('must not pass'), false);
});

test('a part that cannot be read is left out so the rest still shows', () => {
  const data = parseWhatsApp({
    ...answer,
    messages: [message, null, { id: 'x' }, { ...message, id: 'bad-direction', direction: 'sideways' }, { ...message, id: 'bad-time', at: 'soon' }, { ...message, id: 'no-status', status: 'lost' }],
    conversations: [{ contact: 'A' }, answer.conversations[0]],
    quickReplies: [{ id: 'x' }, { id: 'y', title: '', text: 'no title' }, null, answer.quickReplies[0]],
    leads: [{ ref: 'X' }, answer.leads[0]],
  });
  assert.deepEqual(data.quickReplies.map((r) => r.id), ['r1']);
  assert.deepEqual(data.messages.map((m) => m.id), ['wamid.1', 'no-status']);
  assert.equal(data.messages[1]?.status, null);
  assert.equal(data.conversations.length, 1);
  assert.equal(data.leads.length, 1);
});

test('an empty or unknown answer shows nothing set up rather than failing, and only the wrong shape as a whole is refused', () => {
  assert.deepEqual(parseWhatsApp({}), { brand: 'unassigned', clients: [], unassigned: 0, clientNumber: null, setup: { send: false, webhook: false, waba: false }, number: null, numberError: null, conversations: [], quickReplies: [], messages: [], leads: [] });
  const bare = parseWhatsApp({ conversations: [{ contact: 'A', last: message }] });
  assert.deepEqual([bare.conversations[0]?.status, bare.conversations[0]?.assignee], ['open', null], 'an answer from before status and assignee existed reads as open and unassigned');
  assert.equal(parseWhatsApp({ numberError: 'Meta did not answer' }).numberError, 'Meta did not answer');
  assert.throws(() => parseWhatsApp(null), /not an object/);
  assert.throws(() => parseWhatsApp([]), /not an object/);
  assert.throws(() => parseWhatsApp('text'), /not an object/);
});
