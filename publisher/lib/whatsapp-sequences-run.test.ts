import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';

let dir = '';
process.env['EDIT_SECRET'] = 'edit-secret';
process.env['CHANNEL_KEY'] = '07'.repeat(32);
process.env['SOCIAL_PUBLISHING_ENABLED'] = 'true';
delete process.env['WHATSAPP_PHONE_NUMBER_ID'];
delete process.env['WHATSAPP_ACCESS_TOKEN'];
delete process.env['WHATSAPP_WABA_ID'];
delete process.env['WHATSAPP_GRAPH_URL'];

const { POST, runSequences } = await import('../api/whatsapp-crm.ts');
const { saveWhatsAppNumbers, loadWhatsApp, loadWhatsAppCrm, loadWhatsAppNumbers, saveWhatsAppCrm } = await import('./store.ts');
const { onIncoming } = await import('./whatsapp-automation.ts');
const { brandConfig } = await import('./whatsapp-numbers.ts');
const { sequenceReport, setTemplateStatus } = await import('./whatsapp-crm.ts');
const { encrypt } = await import('./crypto.ts');

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'whatsapp-seq-'));
  process.env['LOCAL_STORE_DIR'] = dir;
  await saveWhatsAppNumbers({ numbers: [{ brand: 'brandbasket', phoneNumberId: '111222333', wabaId: '999000111', token: encrypt('BB-TOKEN', Buffer.from('07'.repeat(32), 'hex')) }] }, null);
  mock.method(globalThis, 'fetch', async () => Response.json({ messages: [{ id: `wamid.${++sentCount}` }] }));
});
after(async () => {
  mock.restoreAll();
  await rm(dir, { recursive: true, force: true });
});

let sentCount = 0;
const ok = async (body: Record<string, unknown>): Promise<Record<string, any>> => {
  const answer = await POST(new Request('https://x/api/whatsapp-crm', { method: 'POST', headers: { authorization: 'Bearer edit-secret', 'content-type': 'application/json' }, body: JSON.stringify({ brand: 'brandbasket', ...body }) }));
  const read = (await answer.json()) as Record<string, any>;
  assert.equal(answer.status, 200, JSON.stringify(read));
  return read;
};
const config = async () => brandConfig((await loadWhatsAppNumbers()).file, 'brandbasket')!;
const incoming = (id: string, text: string) => onIncoming([{ id, from: '919800000001', name: 'Asha', type: 'text', text, at: new Date().toISOString(), phoneNumberId: '111222333' }], Date.now());

test('a send is logged, waits outside its window, and stops on a reply; a chosen word opts out', async () => {
  await ok({ action: 'addContact', phone: '919800000001', name: 'Asha', optIn: 'yes' });
  const template = await ok({ action: 'createTemplate', name: 'hello', body: 'Hi there, welcome.', examples: [] });
  const { file, etag } = await loadWhatsAppCrm('brandbasket');
  await saveWhatsAppCrm('brandbasket', setTemplateStatus(file, template['id'], 'approved'), etag);
  await ok({ action: 'setWhatsappSettings', timezone: 'UTC', optOutWords: ['cancel'] });

  const step = { delayHours: 0, templateId: template['id'], params: [] };
  const made = await ok({ action: 'createSequence', name: 'Follow', trigger: 'list', phones: ['919800000001'], stopOnReply: true, window: { days: [4], from: '09:00', to: '17:00' }, steps: [step, step] });
  await ok({ action: 'setSequenceEnabled', id: made['id'], enabled: true });

  const day = new Date(Date.now() + 7 * 86_400_000);
  day.setUTCDate(day.getUTCDate() + ((4 - day.getUTCDay() + 7) % 7));
  const at = (hour: number): number => Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hour);
  assert.deepEqual(await runSequences('brandbasket', await config(), at(20)), { sent: 0, failed: 0 }, 'outside the window it waits');
  assert.deepEqual(await runSequences('brandbasket', await config(), at(10)), { sent: 1, failed: 0 });
  assert.equal((await loadWhatsApp()).file.messages.filter((m) => m.type === 'template').length, 1);

  await incoming('wamid.in-1', 'thanks!');
  let now = (await loadWhatsAppCrm('brandbasket')).file;
  assert.deepEqual(now.enrollments[0]?.exit, { why: 'replied', step: 1 });
  assert.deepEqual(await runSequences('brandbasket', await config(), at(12)), { sent: 0, failed: 0 });
  const report = sequenceReport(now, made['id'], new Map());
  assert.deepEqual([report.enrolled, report.replied, report.steps[0]?.sent, report.activity.length], [1, 1, 1, 1]);

  await incoming('wamid.in-2', 'Cancel');
  now = (await loadWhatsAppCrm('brandbasket')).file;
  assert.equal(now.contacts[0]?.optIn, 'no');
  assert.ok(now.stopped?.['919800000001']);
});
