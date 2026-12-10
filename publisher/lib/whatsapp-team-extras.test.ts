import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addContact, addContactsToGroup, addGroup, deleteGroup, EMPTY_CRM, parseCrmFile, renameGroup, updateGroup, uploadContacts } from './whatsapp-crm.js';
import { askForHuman, autoAssign, effectiveAssignee, handBack, humanHasTakenOver, inboxSettingsOf, parseTeamFile, recordHumanReply, resolveChat, setInboxSettings, takeOver, wantsHuman } from './whatsapp-team.js';
import { parseWhatsAppWebhook } from './whatsapp.js';
import { describeRuns, type FlowRun } from './whatsapp-flow-sessions.js';

const NOW = Date.parse('2026-12-10T10:00:00Z');
const C = '919800000001';
const ME = 'brandbasket:me';
const EMPTY_TEAM = parseTeamFile({});

test('taking over gives the chat to that person and pauses automatic replies', () => {
  const team = takeOver(EMPTY_TEAM, C, ME, NOW);
  assert.equal(effectiveAssignee(team, C, null), 'me');
  assert.equal(humanHasTakenOver(team, C), true);
  assert.deepEqual(team.chats[C]?.events?.map((e) => e.type), ['takenOver']);
});

test('handing back clears the person and every pause', () => {
  const taken = recordHumanReply(askForHuman(EMPTY_TEAM, C, NOW), C, ME, NOW + 1);
  const back = handBack(taken, C, ME, NOW + 2);
  assert.equal(effectiveAssignee(back, C, null), null);
  assert.equal(humanHasTakenOver(back, C), false);
  assert.equal(back.chats[C]?.events?.at(-1)?.type, 'handedBack');
});

test('asking for a person pauses even when pausing on replies is off, and leaves the chat unassigned', () => {
  const off = setInboxSettings(EMPTY_TEAM, { pauseBot: false }, NOW);
  const asked = askForHuman(off, C, NOW);
  assert.equal(humanHasTakenOver(asked, C), true);
  assert.equal(effectiveAssignee(asked, C, null), null);
  assert.equal(humanHasTakenOver(resolveChat(asked, C, ME, NOW + 1), C), false);
  assert.equal(parseTeamFile(JSON.parse(JSON.stringify(asked))).chats[C]?.askedHumanAt, new Date(NOW).toISOString());
  const shared = setInboxSettings(asked, { autoAssign: true, agents: ['u1'] }, NOW - 1000);
  assert.equal(autoAssign(shared, [{ contact: C, firstInboundAt: new Date(NOW).toISOString() }], NOW), shared);
});

test('a person who already has the chat keeps it', () => {
  const team = takeOver(EMPTY_TEAM, C, ME, NOW);
  assert.equal(askForHuman(team, C, NOW + 1), team);
});

test('the chosen word is off by default, kept in the settings and matched loosely', () => {
  assert.equal(inboxSettingsOf(EMPTY_TEAM).humanWord, undefined);
  assert.equal(inboxSettingsOf(EMPTY_TEAM).style, undefined);
  const set = setInboxSettings(EMPTY_TEAM, { humanWord: '  Agent ', style: 'simple' }, NOW);
  const read = inboxSettingsOf(parseTeamFile(JSON.parse(JSON.stringify(set))));
  assert.equal(read.humanWord, 'Agent');
  assert.equal(read.style, 'simple');
  assert.equal(inboxSettingsOf(setInboxSettings(set, { humanWord: '' }, NOW)).humanWord, undefined);
  assert.throws(() => setInboxSettings(EMPTY_TEAM, { humanWord: 'stop' }, NOW));
  assert.throws(() => setInboxSettings(EMPTY_TEAM, { style: 'other' }, NOW));
  assert.equal(wantsHuman('Agent', ' agent! '), true);
  assert.equal(wantsHuman('Agent', 'travel agent'), false);
  assert.equal(wantsHuman(undefined, 'agent'), false);
});

test('a message that came from an ad is marked as such', () => {
  const post = (referral: unknown) => ({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: '1' }, messages: [{ id: 'w1', from: C, type: 'text', text: { body: 'Hi' }, ...(referral ? { referral } : {}) }] } }] }] });
  assert.equal(parseWhatsAppWebhook(post({ source_type: 'ad', source_id: '12' }), NOW).messages[0]?.fromAd, true);
  assert.equal(parseWhatsAppWebhook(post({ source_type: 'post' }), NOW).messages[0]?.fromAd, undefined);
  assert.equal(parseWhatsAppWebhook(post(null), NOW).messages[0]?.fromAd, undefined);
});

test('ad is a contact source, kept on reading and accepted in an uploaded file', () => {
  const added = addContact(EMPTY_CRM, { phone: C }, NOW, 'ad');
  assert.equal(parseCrmFile(JSON.parse(JSON.stringify(added))).contacts[0]?.source, 'ad');
  const uploaded = uploadContacts(EMPTY_CRM, 'first_name,mobile_number,source\nB,919800000002,Ad\n', null, NOW);
  assert.equal(uploaded.crm.contacts[0]?.source, 'ad');
});

test('a group has a description, tags and the day it was made, and they follow it', () => {
  const made = addGroup(EMPTY_CRM, 'Regulars', { description: ' Weekly buyers ', tags: ['shop', 'shop'] }, NOW);
  assert.deepEqual(made.groupDetails?.['Regulars'], { createdAt: new Date(NOW).toISOString(), description: 'Weekly buyers', tags: ['shop'] });
  const edited = updateGroup(made, 'Regulars', { description: '', tags: ['vip'] });
  assert.deepEqual(edited.groupDetails?.['Regulars'], { createdAt: new Date(NOW).toISOString(), tags: ['vip'] });
  const renamed = renameGroup(edited, 'Regulars', 'Best');
  assert.deepEqual(Object.keys(renamed.groupDetails ?? {}), ['Best']);
  assert.deepEqual(parseCrmFile(JSON.parse(JSON.stringify(renamed))).groupDetails, renamed.groupDetails);
  assert.deepEqual(deleteGroup(renamed, 'Best').groupDetails, {});
  assert.throws(() => updateGroup(made, 'Nobody', {}));
  const withPerson = addContact(EMPTY_CRM, { phone: C }, NOW);
  const filled = addContactsToGroup(withPerson, 'New', [C], { description: 'Fresh' }, NOW);
  assert.equal(filled.crm.groupDetails?.['New']?.description, 'Fresh');
  const again = addContactsToGroup(filled.crm, 'New', [C], { description: 'Other' }, NOW + 1);
  assert.equal(again.crm.groupDetails?.['New']?.description, 'Fresh');
});

test('a flow run says the step it waits at and how each message it sent did', () => {
  const run: FlowRun = { id: 'r1', flowId: 'f1', contact: C, startedAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString(), status: 'running', vars: {}, entries: [{ at: new Date(NOW).toISOString(), kind: 'sent', text: 'Hi', messageId: 'm1' }, { at: new Date(NOW).toISOString(), kind: 'step', text: 'Next' }] };
  const [seen] = describeRuns([run], { sessions: [{ contact: C, flowId: 'f1', nodeId: 'n1', updatedAt: new Date(NOW).toISOString() }], titles: new Map([['n1', 'Ask a question']]), status: new Map([['m1', 'read']]), now: NOW });
  assert.equal(seen?.step, 'Ask a question');
  assert.deepEqual(seen?.entries.map((e) => e.delivery), ['read', undefined]);
  const [over] = describeRuns([{ ...run, status: 'running' }], { sessions: [], titles: new Map(), status: new Map(), now: NOW });
  assert.equal(over?.status, 'stopped');
  assert.equal(over?.step, undefined);
});
