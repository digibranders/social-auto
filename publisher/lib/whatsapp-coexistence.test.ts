import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyEvents, parseWhatsAppWebhook, type WhatsAppFile } from './whatsapp.ts';

const NOW = Date.parse('2026-12-21T10:00:00Z');
const BUSINESS = { display_phone_number: '91 98765 43210', phone_number_id: '106540352242922' };
const post = (field: string, value: Record<string, unknown>) => ({ object: 'whatsapp_business_account', entry: [{ id: '524126980791429', changes: [{ field, value: { messaging_product: 'whatsapp', metadata: BUSINESS, ...value } }] }] });
const empty: WhatsAppFile = { messages: [] };

test('a message the owner types on the phone (smb_message_echoes) is kept as one we sent, and does not count as an incoming message', () => {
  const events = parseWhatsAppWebhook(post('smb_message_echoes', { message_echoes: [{ from: '919876543210', to: '919811000001', id: 'wamid.E1', timestamp: '1739321024', type: 'text', text: { body: 'Your order is ready' } }] }), NOW);
  assert.equal(events.messages.length, 0, 'it must not trigger automations');
  assert.equal(events.synced?.length, 1);
  const { file, added } = applyEvents(empty, events);
  assert.equal(added, 1);
  assert.deepEqual(file.messages[0], { id: 'wamid.E1', direction: 'out', contact: '919811000001', type: 'text', text: 'Your order is ready', at: '2025-02-12T00:43:44.000Z', phoneNumberId: '106540352242922', status: 'sent' });
  assert.equal(applyEvents(file, events).added, 0, 'the same post again changes nothing');
});

test('an edit and a revoke of a phone message change the kept text; one for a message we never saw is ignored', () => {
  const sent = applyEvents(empty, parseWhatsAppWebhook(post('smb_message_echoes', { message_echoes: [{ from: '919876543210', to: '919811000001', id: 'wamid.E1', timestamp: '1739321024', type: 'text', text: { body: 'Ready at 5' } }] }), NOW)).file;
  const edited = applyEvents(sent, parseWhatsAppWebhook(post('smb_message_echoes', { message_echoes: [{ from: '919876543210', to: '919811000001', id: 'wamid.E2', timestamp: '1739321100', type: 'edit', edit: { original_message_id: 'wamid.E1', message: { type: 'text', text: { body: 'Ready at 6' } } } }] }), NOW));
  assert.equal(edited.file.messages.length, 1);
  assert.equal(edited.file.messages[0]?.text, 'Ready at 6');
  const revoked = applyEvents(edited.file, parseWhatsAppWebhook(post('smb_message_echoes', { message_echoes: [{ from: '919876543210', to: '919811000001', id: 'wamid.E3', timestamp: '1739321200', type: 'revoke', revoke: { original_message_id: 'wamid.E1' } }] }), NOW));
  assert.equal(revoked.file.messages[0]?.text, '[message deleted]');
  const unknown = applyEvents(revoked.file, parseWhatsAppWebhook(post('smb_message_echoes', { message_echoes: [{ from: '919876543210', to: '919811000001', id: 'wamid.E4', timestamp: '1739321300', type: 'revoke', revoke: { original_message_id: 'wamid.NOPE' } }] }), NOW));
  assert.deepEqual([unknown.added, unknown.updated], [0, 0]);
});

const history = (messages: Array<Record<string, unknown>>, id = '919811000001') => post('history', { history: [{ metadata: { phase: 0, chunk_order: 1, progress: 100 }, threads: [{ id, context: { wa_id: id, user_id: 'IN.123' }, messages }] }] });

test('shared chat history keeps each message on the right side of the chat, in the right order, and never starts an automation', () => {
  const events = parseWhatsAppWebhook(history([
    { from: '919811000001', from_user_id: 'IN.123', id: 'wamid.H1', timestamp: '1739300000', type: 'text', text: { body: 'Hi, is the cake available?' }, history_context: { status: 'READ' } },
    { from: '919876543210', id: 'wamid.H2', timestamp: '1739300100', type: 'text', text: { body: 'Yes, until 6 pm' }, history_context: { status: 'DELIVERED' } },
    { from: '919811000001', from_user_id: 'IN.123', id: 'wamid.H3', timestamp: '1739300200', type: 'media_placeholder' },
    { from: '919876543210', id: 'wamid.H4', timestamp: '1739300300', type: 'text', text: { body: 'Sent!' }, history_context: { status: 'ERROR' } },
  ]), NOW);
  assert.equal(events.messages.length, 0, 'history must not start automations');
  const { file, added } = applyEvents(empty, events);
  assert.equal(added, 4);
  const byId = Object.fromEntries(file.messages.map((m) => [m.id, m]));
  assert.deepEqual([byId['wamid.H1']?.direction, byId['wamid.H1']?.contact], ['in', '919811000001']);
  assert.deepEqual([byId['wamid.H2']?.direction, byId['wamid.H2']?.contact, byId['wamid.H2']?.status], ['out', '919811000001', 'delivered']);
  assert.equal(byId['wamid.H3']?.text, '[media]');
  assert.equal(byId['wamid.H4']?.status, 'failed');
  assert.equal(applyEvents(file, events).added, 0, 'a chunk delivered twice is kept once');
});

test('history the owner declined to share (error 2593109) and the contacts sync give nothing and do not throw', () => {
  const declined = { messaging_product: 'whatsapp', metadata: BUSINESS, history: [{ errors: [{ code: 2593109, title: 'History sync is turned off by the business from the WhatsApp Business App' }] }] };
  const events = parseWhatsAppWebhook(declined, NOW);
  assert.deepEqual([events.messages.length, events.statuses.length, events.synced?.length ?? 0], [0, 0, 0]);
  const contacts = parseWhatsAppWebhook(post('smb_app_state_sync', { state_sync: [{ type: 'contact', action: 'add', contact: { full_name: 'Asha', first_name: 'Asha', phone_number: '919811000001', user_id: 'IN.123' }, metadata: { timestamp: '1739300000' } }] }), NOW);
  assert.deepEqual([contacts.messages.length, contacts.synced?.length ?? 0], [0, 0], 'the owner\'s contacts are not imported as marketing contacts');
});

test('a malformed echo or history item is skipped without losing the good ones', () => {
  const events = parseWhatsAppWebhook(history([{ id: 'wamid.X' }, { from: 'not a number', id: 'wamid.Y', type: 'text', text: { body: 'x' } }, { from: '919811000001', from_user_id: 'IN.1', id: 'wamid.OK', timestamp: '1739300000', type: 'text', text: { body: 'ok' } }]), NOW);
  assert.deepEqual((events.synced ?? []).map((m) => m.id), ['wamid.OK']);
});
