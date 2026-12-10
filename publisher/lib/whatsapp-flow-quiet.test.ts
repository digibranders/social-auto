/** Once a person on the team has replied, flows and automatic replies stay quiet (the inbox setting "pause when a person replies"). */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';

process.env['CHANNEL_KEY'] = '07'.repeat(32);
process.env['SOCIAL_PUBLISHING_ENABLED'] = 'true';
delete process.env['WHATSAPP_AUTOMATION'];
delete process.env['WHATSAPP_GRAPH_URL'];

const { saveWhatsAppNumbers, saveWhatsAppCrm, saveWhatsAppTeam, saveFlowSessions, loadFlowSessions } = await import('./store.ts');
const { onIncoming } = await import('./whatsapp-automation.ts');
const { runDueFlowTimers } = await import('./whatsapp-flows-run.ts');
const { EMPTY_CRM, createFlow, setFlowEnabled } = await import('./whatsapp-crm.ts');
const { EMPTY_TEAM, assignChat, recordHumanReply, setInboxSettings } = await import('./whatsapp-team.ts');
const { brandConfig } = await import('./whatsapp-numbers.ts');
const { loadWhatsAppNumbers } = await import('./store.ts');
const { encrypt } = await import('./crypto.ts');

const NOW = Date.now();
const PERSON = '919800000077';
let dir = '';
let sent = 0;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'whatsapp-quiet-'));
  process.env['LOCAL_STORE_DIR'] = dir;
  const key = Buffer.from('07'.repeat(32), 'hex');
  await saveWhatsAppNumbers({ numbers: [{ brand: 'brandbasket', phoneNumberId: '111222333', wabaId: '999000111', token: encrypt('BB-TOKEN', key) }] }, null);
  const made = createFlow(EMPTY_CRM, { name: 'Price', keywords: ['price'], reply: 'It is 999.' });
  const flowGraphs = [{ id: 'f1', name: 'Wait', status: 'active' as const, trigger: { type: 'keywords' as const, keywords: ['wait'] }, priority: 0, nodes: [{ id: 'start', type: 'start' as const, x: 0, y: 0, config: {} }, { id: 'd', type: 'delay' as const, x: 0, y: 0, config: { minutes: 1 } }, { id: 's', type: 'sendText' as const, x: 0, y: 0, config: { text: 'later' } }], edges: [{ from: 'start', fromPort: 'next', to: 'd' }, { from: 'd', fromPort: 'next', to: 's' }] }];
  await saveWhatsAppCrm('brandbasket', { ...setFlowEnabled(made.crm, made.flow.id, true), flowGraphs }, null);
  const paused = setInboxSettings(EMPTY_TEAM, { pauseBot: true }, NOW);
  // Unassigned again after replying, so only the pause setting keeps the bot quiet.
  await saveWhatsAppTeam('brandbasket', assignChat(recordHumanReply(paused, PERSON, 'brandbasket:meera', NOW), PERSON, null, 'brandbasket:meera', NOW), null);
  mock.method(globalThis, 'fetch', async () => {
    sent++;
    return Response.json({ messages: [{ id: `wamid.quiet-${sent}` }] });
  });
});
after(async () => {
  mock.restoreAll();
  await rm(dir, { recursive: true, force: true });
});

test('neither a keyword reply, a flow nor a waiting flow speaks over a person', async () => {
  const message = (id: string, text: string) => ({ id, from: PERSON, type: 'text', text, at: new Date(NOW).toISOString(), phoneNumberId: '111222333' });
  await onIncoming([message('in-1', 'price'), message('in-2', 'wait')], NOW);
  assert.equal(sent, 0);

  const at = new Date(NOW - 120_000).toISOString();
  await saveFlowSessions('brandbasket', { sessions: [{ contact: PERSON, flowId: 'f1', nodeId: 'd', vars: {}, waitingFor: 'timer', resumeAt: new Date(NOW - 60_000).toISOString(), startedAt: at, updatedAt: at, retries: 0 }] }, (await loadFlowSessions('brandbasket')).etag);
  const config = brandConfig((await loadWhatsAppNumbers()).file, 'brandbasket');
  assert.ok(config);
  await runDueFlowTimers('brandbasket', config, NOW);
  assert.equal(sent, 0);
  assert.equal((await loadFlowSessions('brandbasket')).file.sessions.length, 0);
});
