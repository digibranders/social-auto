import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WA_SECTIONS } from './route.ts';
import { WA_MENU, agoLabel, belongsTo, callbackAddress, campaignCounts, captionOf, mediaAddress, deliveryLabel, limitLabel, qualityLabel, sinceLabel, snippetOf, standingLabel, whoLabel, windowLabel } from './whatsapp.ts';

const NOW = Date.parse('2026-12-04T12:00:00Z');
const ago = (ms: number): string => new Date(NOW - ms).toISOString();

test('how long ago is said the way the inbox says it', () => {
  assert.equal(agoLabel(ago(10_000), NOW), 'now');
  assert.equal(agoLabel(ago(5 * 60_000), NOW), '5 min');
  assert.equal(agoLabel(ago(3 * 3_600_000), NOW), '3 h');
  assert.equal(agoLabel(ago(30 * 3_600_000), NOW), 'Yesterday');
  assert.equal(agoLabel(ago(4 * 24 * 3_600_000), NOW), '4 days');
  assert.equal(agoLabel(new Date(NOW + 60_000).toISOString(), NOW), 'now');
});

test('under a message the time reads as a sentence ending, never "now ago"', () => {
  assert.equal(sinceLabel(ago(5_000), NOW), 'just now');
  assert.equal(sinceLabel(ago(14 * 60_000), NOW), '14 min ago');
  assert.equal(sinceLabel(ago(2 * 3_600_000), NOW), '2 h ago');
  assert.equal(sinceLabel(ago(30 * 3_600_000), NOW), 'yesterday');
  assert.equal(sinceLabel(ago(4 * 24 * 3_600_000), NOW), '4 days ago');
});

test('the reply window says how long is left, or that it has closed', () => {
  assert.equal(windowLabel(0), 'Closed');
  assert.equal(windowLabel(-5), 'Closed');
  assert.equal(windowLabel(1), '1 min left');
  assert.equal(windowLabel(20 * 60_000), '20 min left');
  assert.equal(windowLabel(2 * 3_600_000), '2 h left');
  assert.equal(windowLabel(5 * 3_600_000 + 20 * 60_000), '5 h 20 min left');
  assert.equal(windowLabel(24 * 3_600_000), '24 h left');
});

test('a customer is shown by name, else by their number with a plus, else as WhatsApp gave them', () => {
  assert.equal(whoLabel('919800000001', 'Asha'), 'Asha');
  assert.equal(whoLabel('919800000001', null), '+919800000001');
  assert.equal(whoLabel('US.13491208655302741918', null), 'US.13491208655302741918');
});

test('under a sent message the page says where it got to, and why it failed', () => {
  assert.equal(deliveryLabel({ direction: 'in', status: null, error: null }), null);
  assert.equal(deliveryLabel({ direction: 'out', status: null, error: null }), null);
  assert.equal(deliveryLabel({ direction: 'out', status: 'sent', error: null }), 'Sent');
  assert.equal(deliveryLabel({ direction: 'out', status: 'delivered', error: null }), 'Delivered');
  assert.equal(deliveryLabel({ direction: 'out', status: 'read', error: null }), 'Read');
  assert.equal(deliveryLabel({ direction: 'out', status: 'failed', error: null }), 'Not delivered');
  assert.equal(deliveryLabel({ direction: 'out', status: 'failed', error: 'Re-engagement message' }), 'Not delivered: Re-engagement message');
});

test('the quality rating is put in words, and an unknown one is shown as it came', () => {
  assert.equal(qualityLabel('GREEN'), 'Good');
  assert.match(qualityLabel('yellow'), /Medium/);
  assert.match(qualityLabel('RED'), /Poor/);
  assert.equal(qualityLabel('UNKNOWN'), 'UNKNOWN');
  assert.equal(qualityLabel(null), 'Not known yet');
});

test('a conversation\'s line is flattened, and ours starts with "You:"', () => {
  assert.equal(snippetOf('Hello\n  there   friend', 'in'), 'Hello there friend');
  assert.equal(snippetOf(' Thanks! ', 'out'), 'You: Thanks!');
  assert.equal(snippetOf('Welcome!', 'out', true), 'Not delivered: Welcome!');
});

test('each conversation shows in the tabs it belongs to: resolved ones only in Resolved, open ones in Open, and in Mine or Unassigned by who has them', () => {
  const mine = { status: 'open', assignee: 'Priya' } as const;
  const theirs = { status: 'open', assignee: 'Ravi' } as const;
  const nobody = { status: 'open', assignee: null } as const;
  const done = { status: 'resolved', assignee: 'Priya' } as const;
  const tabs = (chat: Parameters<typeof belongsTo>[0], me: string | null): string[] => (['open', 'mine', 'unassigned', 'resolved'] as const).filter((tab) => belongsTo(chat, tab, me));
  assert.deepEqual(tabs(mine, 'Priya'), ['open', 'mine']);
  assert.deepEqual(tabs(theirs, 'Priya'), ['open']);
  assert.deepEqual(tabs(nobody, 'Priya'), ['open', 'unassigned']);
  assert.deepEqual(tabs(done, 'Priya'), ['resolved']);
  assert.deepEqual(tabs(mine, null), ['open'], 'with no name known nothing is "mine"');
});

test('the second menu lists every WhatsApp section once, in the order of the addresses', () => {
  assert.deepEqual(WA_MENU.map((entry) => entry.section), [...WA_SECTIONS]);
  assert.ok(WA_MENU.every((entry) => entry.label.trim() !== ''));
  const order = WA_MENU.map((entry) => entry.section);
  assert.equal(order.indexOf('connectors'), order.indexOf('developers') + 1, 'Connectors comes right after Developers');
  assert.equal(order.indexOf('settings'), order.indexOf('connectors') + 1, 'and before Settings');
});

test('the callback address for Meta is this site\'s own, with no doubled slash', () => {
  assert.equal(callbackAddress('https://social.digibranders.com'), 'https://social.digibranders.com/publisher/api/webhooks/whatsapp');
  assert.equal(callbackAddress('https://social.digibranders.com/'), 'https://social.digibranders.com/publisher/api/webhooks/whatsapp');
});

test("Meta's limit tier and status words are shown in plain words", () => {
  assert.deepEqual(['TIER_250', 'TIER_1K', 'TIER_UNLIMITED', null].map(limitLabel), ['250 people a day', '1,000 people a day', 'No limit', 'Not known']);
  assert.deepEqual(['verified', 'APPROVED', 'AVAILABLE_WITHOUT_REVIEW', 'SOMETHING_NEW', null].map(standingLabel), ['Verified', 'Approved', 'Usable without review', 'something new', 'Not known']);
});

test('a campaign counts what Meta refused to deliver as failed, not as sent', () => {
  const campaign = { sent: 10, failed: 1, skipped: 2, delivered: 6, read: 4, undelivered: 3 };
  assert.equal(campaignCounts(campaign), '7 sent · 6 delivered · 4 read · 4 failed · 2 skipped');
  assert.equal(campaignCounts({ ...campaign, undelivered: 0 }), '10 sent · 6 delivered · 4 read · 1 failed · 2 skipped');
});

test('the words under a file are its caption, without the stand-in label', () => {
  assert.equal(captionOf({ type: 'image', text: '[image] The broken part' }), 'The broken part');
  assert.equal(captionOf({ type: 'image', text: '[image]' }), '');
  assert.equal(captionOf({ type: 'text', text: '[image]' }), '[image]');
  assert.equal(mediaAddress('fynix-digital', 'wamid.a+b='), '/api/whatsapp-media?brand=fynix-digital&id=wamid.a%2Bb%3D');
});
