import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addQuickReply,
  assignChat,
  cleanName,
  deleteQuickReply,
  EMPTY_TEAM,
  isResolved,
  MAX_QUICK_REPLIES,
  parseTeamFile,
  reopenChat,
  resolveChat,
  TeamError,
  type TeamFile,
} from './whatsapp-team.ts';

const NOW = Date.parse('2026-12-04T10:00:00Z');
const AT = '2026-12-04T10:00:00.000Z';

test('a conversation is resolved only until the customer writes again', () => {
  const chat = { resolvedAt: '2026-12-04T09:00:00.000Z' };
  assert.equal(isResolved(undefined, null), false);
  assert.equal(isResolved({ assignee: 'Asha' }, '2026-12-04T08:00:00.000Z'), false);
  assert.equal(isResolved(chat, null), true);
  assert.equal(isResolved(chat, '2026-12-04T08:59:00.000Z'), true);
  assert.equal(isResolved(chat, '2026-12-04T09:00:00.000Z'), true);
  assert.equal(isResolved(chat, '2026-12-04T09:00:01.000Z'), false);
});

test('resolving, reopening and assigning change one conversation and leave the rest alone', () => {
  let team: TeamFile = EMPTY_TEAM;
  team = assignChat(team, '919800000001', 'Priya', 'Steve', NOW);
  team = resolveChat(team, '919800000001', 'Steve', NOW);
  team = assignChat(team, '919800000002', 'Ravi', 'Steve', NOW);
  assert.deepEqual(team.chats['919800000001'], { assignee: 'Priya', resolvedAt: AT, by: 'Steve', at: AT });
  assert.deepEqual(team.chats['919800000002'], { assignee: 'Ravi', by: 'Steve', at: AT });

  team = reopenChat(team, '919800000001', 'Asha', NOW + 1000);
  assert.deepEqual(team.chats['919800000001'], { assignee: 'Priya', by: 'Asha', at: '2026-12-04T10:00:01.000Z' });
  team = assignChat(team, '919800000001', null, 'Asha', NOW + 2000);
  assert.equal(team.chats['919800000001']?.assignee, undefined);
  assert.equal(team.chats['919800000002']?.assignee, 'Ravi');
  assert.equal(EMPTY_TEAM.chats['919800000001'], undefined, 'the starting value is never changed');
});

test('names and contacts are checked before anything is kept', () => {
  assert.equal(cleanName('  Asha   Rao  '), 'Asha Rao');
  assert.equal(cleanName('Asha\nRao\t'), 'Asha Rao');
  assert.throws(() => cleanName(''), /who you are/);
  assert.throws(() => cleanName('   '), /who you are/);
  assert.throws(() => cleanName(5), /who you are/);
  assert.throws(() => cleanName('x'.repeat(41)), /at most 40/);
  assert.throws(() => resolveChat(EMPTY_TEAM, 'bad contact!', 'Steve', NOW), TeamError);
  assert.throws(() => assignChat(EMPTY_TEAM, '919800000001', 'x'.repeat(41), 'Steve', NOW), /at most 40/);
  assert.throws(() => assignChat(EMPTY_TEAM, '919800000001', 'Priya', '', NOW), /who you are/);
});

test('saved replies are added with a title and words, once each, and can be deleted', () => {
  const first = addQuickReply(EMPTY_TEAM, ' Opening hours ', ' We are open every day. ');
  assert.deepEqual([first.reply.title, first.reply.text], ['Opening hours', 'We are open every day.']);
  assert.equal(first.team.quickReplies.length, 1);
  assert.throws(() => addQuickReply(first.team, 'opening HOURS', 'again'), (error: unknown) => error instanceof TeamError && error.status === 409);
  assert.throws(() => addQuickReply(first.team, '', 'words'), /title/);
  assert.throws(() => addQuickReply(first.team, 'Title', '  '), /Write the saved reply/);
  assert.throws(() => addQuickReply(first.team, 'x'.repeat(41), 'words'), /at most 40/);
  assert.throws(() => addQuickReply(first.team, 'Long', 'x'.repeat(1025)), /at most 1024/);
  const second = addQuickReply(first.team, 'Thanks', 'Thank you!');
  const after = deleteQuickReply(second.team, first.reply.id);
  assert.deepEqual(after.quickReplies.map((r) => r.title), ['Thanks']);
  assert.throws(() => deleteQuickReply(after, 'nope'), (error: unknown) => error instanceof TeamError && error.status === 404);
});

test('there is a ceiling on saved replies', () => {
  let team: TeamFile = EMPTY_TEAM;
  for (let i = 0; i < MAX_QUICK_REPLIES; i++) team = addQuickReply(team, `Reply ${i}`, 'words').team;
  assert.throws(() => addQuickReply(team, 'One more', 'words'), (error: unknown) => error instanceof TeamError && error.status === 409);
});

test('the saved file reads back as written, an older or empty one is accepted, and a damaged one is refused with the reason', () => {
  const written: TeamFile = { chats: { '919800000001': { assignee: 'Priya', resolvedAt: AT, by: 'Steve', at: AT } }, quickReplies: [{ id: 'r1', title: 'Hours', text: 'Open daily' }] };
  assert.deepEqual(parseTeamFile(JSON.parse(JSON.stringify(written))), written);
  assert.deepEqual(parseTeamFile({}), EMPTY_TEAM);
  assert.throws(() => parseTeamFile(null), /must be an object/);
  assert.throws(() => parseTeamFile({ chats: [] }), /"chats" must be an object/);
  assert.throws(() => parseTeamFile({ chats: { 'bad contact': {} } }), /not a valid contact/);
  assert.throws(() => parseTeamFile({ chats: { A: { resolvedAt: 'soon' } } }), /not a date/);
  assert.throws(() => parseTeamFile({ quickReplies: {} }), /"quickReplies" must be an array/);
  assert.throws(() => parseTeamFile({ quickReplies: [{ id: 'x' }] }), /needs id, title and text/);
});
