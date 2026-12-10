import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assignChat,
  autoAssign,
  effectiveAssignee,
  EMPTY_TEAM,
  humanHasTakenOver,
  inboxSettingsOf,
  markRead,
  parseTeamFile,
  recordHumanReply,
  releaseMember,
  reopenChat,
  resolveChat,
  setInboxSettings,
  addQuickReply,
  updateQuickReply,
  unreadCount,
  type TeamFile,
} from './whatsapp-team.ts';
import { applyEvents, EMPTY_WHATSAPP, MAX_STORED_MESSAGES, type IncomingMessage } from './whatsapp.ts';

const NOW = Date.parse('2026-12-04T10:00:00Z');
const iso = (offset: number): string => new Date(NOW + offset).toISOString();
const ME = 'brandbasket:u1';
const C = '919800000001';

test('the history cap holds for each number, so a busy client cannot push another one out', () => {
  const message = (id: string, phoneNumberId: string, offset: number): IncomingMessage => ({ id, from: C, type: 'text', text: 'hi', at: iso(offset), phoneNumberId });
  const quiet = applyEvents(EMPTY_WHATSAPP, { messages: [message('quiet', '111', 0)], statuses: [] }).file;
  const busy = Array.from({ length: MAX_STORED_MESSAGES + 5 }, (_, i) => message(`b${i}`, '222', 1000 + i));
  const after = applyEvents(quiet, { messages: busy, statuses: [] }).file.messages;
  assert.equal(after.filter((m) => m.phoneNumberId === '111').length, 1);
  assert.equal(after.filter((m) => m.phoneNumberId === '222').length, MAX_STORED_MESSAGES);
  assert.equal(after.some((m) => m.id === 'b0'), false);
});

test('a reply by a person assigns an unassigned chat to them and keeps an assigned one', () => {
  const first = recordHumanReply(EMPTY_TEAM, C, ME, NOW);
  assert.equal(first.chats[C]?.assignee, 'u1');
  assert.equal(first.chats[C]?.humanAt, iso(0));
  const kept = recordHumanReply(assignChat(EMPTY_TEAM, C, 'u2', ME, NOW), C, ME, NOW + 1);
  assert.equal(kept.chats[C]?.assignee, 'u2');
});

test('the bot is paused after a person replies, until the chat is resolved or the setting is off', () => {
  assert.equal(humanHasTakenOver(EMPTY_TEAM, C), false);
  const replied = recordHumanReply(EMPTY_TEAM, C, ME, NOW);
  assert.equal(humanHasTakenOver(replied, C), true);
  assert.equal(humanHasTakenOver(resolveChat(replied, C, ME, NOW + 1), C), false);
  assert.equal(humanHasTakenOver(setInboxSettings(replied, { pauseBot: false }, NOW), C), false);
  assert.equal(humanHasTakenOver(assignChat(EMPTY_TEAM, C, 'u2', ME, NOW), C), false);
});

test('reopening gives the chat to whoever reopens it', () => {
  const resolved = resolveChat(assignChat(EMPTY_TEAM, C, 'u2', ME, NOW), C, ME, NOW + 1);
  const reopened = reopenChat(resolved, C, ME, NOW + 2);
  assert.equal(reopened.chats[C]?.assignee, 'u1');
  assert.equal(reopened.chats[C]?.resolvedAt, undefined);
});

test('a customer writing again goes back to the same person, or to nobody when that is switched off', () => {
  const resolved = resolveChat(assignChat(EMPTY_TEAM, C, 'u2', ME, NOW), C, ME, NOW + 1);
  assert.equal(effectiveAssignee(resolved, C, iso(10)), 'u2');
  const off = setInboxSettings(resolved, { reopenToAgent: false }, NOW);
  assert.equal(effectiveAssignee(off, C, iso(10)), null);
  assert.equal(effectiveAssignee(off, C, iso(-10)), 'u2', 'still resolved: nothing changes');
  assert.equal(effectiveAssignee(assignChat(off, C, 'u3', ME, NOW + 20), C, iso(10)), 'u3', 'given again since');
});

test('unread counts what they wrote after we last looked or answered', () => {
  const messages = [
    { direction: 'in', at: iso(0) },
    { direction: 'out', at: iso(1) },
    { direction: 'in', at: iso(2) },
    { direction: 'in', at: iso(3) },
  ] as const;
  assert.equal(unreadCount(messages, undefined), 2);
  assert.equal(unreadCount(messages, markRead(EMPTY_TEAM, C, NOW + 2).chats[C]), 1);
  assert.equal(unreadCount(messages, markRead(EMPTY_TEAM, C, NOW + 5).chats[C]), 0);
});

test('someone who leaves keeps no chats and is taken out of the sharing', () => {
  let team: TeamFile = setInboxSettings(EMPTY_TEAM, { autoAssign: true, agents: ['u1', 'u2'] }, NOW);
  team = assignChat(team, C, 'u2', ME, NOW);
  team = assignChat(team, '919800000002', 'u1', ME, NOW);
  const after = releaseMember(team, 'u2', ME, NOW + 1);
  assert.equal(after.chats[C]?.assignee, undefined);
  assert.equal(after.chats['919800000002']?.assignee, 'u1');
  assert.deepEqual(inboxSettingsOf(after).agents, ['u1']);
});

test('new conversations are shared out evenly, only those that began after it was switched on', () => {
  const team = setInboxSettings(EMPTY_TEAM, { autoAssign: true, agents: ['u1', 'u2'] }, NOW);
  const after = autoAssign(team, [
    { contact: 'old', firstInboundAt: iso(-10) },
    { contact: 'a', firstInboundAt: iso(1) },
    { contact: 'b', firstInboundAt: iso(2) },
    { contact: 'c', firstInboundAt: iso(3) },
  ], NOW + 5);
  assert.equal(after.chats['old'], undefined);
  assert.deepEqual([after.chats['a']?.assignee, after.chats['b']?.assignee, after.chats['c']?.assignee], ['u1', 'u2', 'u1']);
  assert.equal(autoAssign(after, [{ contact: 'a', firstInboundAt: iso(1) }], NOW + 6), after, 'nothing to do changes nothing');
  assert.equal(autoAssign(EMPTY_TEAM, [{ contact: 'a', firstInboundAt: iso(1) }], NOW).chats['a'], undefined);
});

test('inbox settings start as Waplify does and read back from the file', () => {
  assert.deepEqual(inboxSettingsOf(EMPTY_TEAM), { reopenToAgent: true, pauseBot: true, autoAssign: false, agents: [] });
  let team = setInboxSettings(EMPTY_TEAM, { autoAssign: true, agents: ['u1'], pauseBot: false }, NOW);
  team = markRead(recordHumanReply(team, C, ME, NOW), C, NOW);
  assert.deepEqual(parseTeamFile(JSON.parse(JSON.stringify(team))), team);
  assert.throws(() => setInboxSettings(EMPTY_TEAM, { pauseBot: 'yes' }, NOW), /on or off/);
  assert.throws(() => setInboxSettings(EMPTY_TEAM, { agents: 'u1' }, NOW), /list/);
});

test('a saved reply can be edited, keeping titles unique', () => {
  const one = addQuickReply(EMPTY_TEAM, 'Hours', 'Open');
  const two = addQuickReply(one.team, 'Thanks', 'Thanks!');
  const edited = updateQuickReply(two.team, one.reply.id, 'Opening hours', 'Open daily');
  assert.deepEqual(edited.quickReplies[0], { id: one.reply.id, title: 'Opening hours', text: 'Open daily' });
  assert.throws(() => updateQuickReply(two.team, one.reply.id, 'thanks', 'x'), /already exists/);
  assert.throws(() => updateQuickReply(two.team, 'nope', 'T', 'x'), /does not exist/);
});
