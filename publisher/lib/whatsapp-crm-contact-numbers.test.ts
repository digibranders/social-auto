import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addContact, blockNumber, campaignById, changeContactNumber, claimBatch, CrmError, EMPTY_CRM, isBlocked, MAX_EXPORTS, nextRecipients, noteExport, parseCrmFile, stopContact, unblockNumber, type CrmFile } from './whatsapp-crm.ts';

const NOW = Date.parse('2026-12-10T10:00:00.000Z');
const OLD = '919800000001';
const NEW = '919800000009';
const refused = (fn: () => unknown, words: RegExp) => assert.throws(fn, (e) => e instanceof CrmError && words.test(e.message));
const reread = (crm: CrmFile): CrmFile => parseCrmFile(JSON.parse(JSON.stringify(crm)));
const book = (): CrmFile => addContact(addContact(EMPTY_CRM, { phone: OLD, name: 'Asha', optIn: 'yes', groups: ['vip'] }, NOW), { phone: '919800000002', name: 'Ravi' }, NOW);
const idOf = (crm: CrmFile): string => crm.contacts[0]!.id;
const campaign = (more: Record<string, unknown> = {}) => ({ id: 'k', name: 'Sale', templateId: 't', group: null, params: [], status: 'sending' as const, sent: 1, failed: 0, skipped: 0, results: [], createdAt: new Date(NOW).toISOString(), ...more });

test('a new number keeps the contact, groups and agreement, and moves every list that names the old one', () => {
  const crm: CrmFile = { ...book(), campaigns: [campaign({ phones: [OLD], results: [{ phone: OLD, messageId: 'm1' }] })], defaults: { fallbackAt: { [OLD]: new Date(NOW).toISOString() } } };
  const done = changeContactNumber(crm, idOf(crm), '+91 98000 00009', NOW);
  assert.deepEqual([done.from, done.to], [OLD, NEW]);
  const moved = done.crm.contacts[0]!;
  assert.deepEqual([moved.id, moved.phone, moved.optIn, moved.groups], [idOf(crm), NEW, 'yes', ['vip']]);
  assert.deepEqual(done.crm.campaigns[0]?.phones, [NEW]);
  assert.equal(done.crm.campaigns[0]?.results[0]?.phone, NEW);
  assert.deepEqual(Object.keys(done.crm.defaults?.fallbackAt ?? {}), [NEW]);
});

test('a STOP follows to the new number and stays on the old one', () => {
  const crm = stopContact(book(), OLD, NOW);
  const done = changeContactNumber(crm, idOf(crm), NEW, NOW + 1000);
  assert.deepEqual(Object.keys(done.crm.stopped ?? {}).sort(), [OLD, NEW]);
  assert.equal(done.crm.stopped?.[NEW], new Date(NOW).toISOString());
  assert.equal(done.crm.contacts[0]?.optIn, 'no');
});

test('a STOP already sent from the new number wins over the old agreement', () => {
  const crm = stopContact(book(), NEW, NOW);
  assert.equal(changeContactNumber(crm, idOf(crm), NEW, NOW).crm.contacts[0]?.optIn, 'no');
});

test('a number change is refused for a duplicate, the same number, a bad one, a blocked one and one being sent to', () => {
  const crm = book();
  refused(() => changeContactNumber(crm, idOf(crm), '919800000002', NOW), /Ravi already has/);
  refused(() => changeContactNumber(crm, idOf(crm), OLD, NOW), /already their number/);
  refused(() => changeContactNumber(crm, idOf(crm), '12', NOW), /country code/);
  refused(() => changeContactNumber(blockNumber(crm, OLD, 'u1', NOW), idOf(crm), NEW, NOW), /Unblock/);
  const sending: CrmFile = { ...crm, campaigns: [campaign({ claim: { phones: [OLD], at: new Date(NOW).toISOString() } })] };
  refused(() => changeContactNumber(sending, idOf(crm), NEW, NOW), /being sent/);
});

test('a blocked number is kept, gets no campaign, and comes back when unblocked', () => {
  const blocked = reread(blockNumber(book(), OLD, 'brandbasket:u1', NOW));
  assert.deepEqual(blocked.blocked?.[OLD], { at: new Date(NOW).toISOString(), by: 'brandbasket:u1' });
  assert.equal(isBlocked(blocked, OLD), true);
  const withCampaign: CrmFile = { ...blocked, campaigns: [campaign({ status: 'draft', optedInOnly: false })] };
  assert.deepEqual(nextRecipients(withCampaign, campaignById(withCampaign, 'k')).recipients.map((c) => c.phone), ['919800000002']);
  assert.equal(claimBatch(withCampaign, 'k', 100, NOW).recipients.length, 1);
  assert.equal(isBlocked(unblockNumber(blocked, OLD), OLD), false);
});

test('exports are listed newest last, with who and how many, and old ones drop off', () => {
  let crm = EMPTY_CRM;
  for (let i = 0; i < MAX_EXPORTS + 2; i++) crm = noteExport(crm, i + 1, 'brandbasket:u1', NOW + i);
  const kept = reread(crm).exports!;
  assert.equal(kept.length, MAX_EXPORTS);
  assert.deepEqual(kept.at(-1), { at: new Date(NOW + MAX_EXPORTS + 1).toISOString(), by: 'brandbasket:u1', count: MAX_EXPORTS + 2 });
  refused(() => noteExport(EMPTY_CRM, 0, 'u1', NOW), /how many/);
});
