/** Staff notices, login codes and the room kept for them in the day's limit, against a fake Meta. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changeCrm } from '../api/_crm/change-crm.ts';
import { POST as publicSend } from '../api/_public/whatsapp-send.ts';
import { POST as staffNotify } from '../api/_public/whatsapp-staff-notify.ts';
import { approvedTemplate, fakeMeta, manage, view, withWhatsApp, workspace } from '../dev/whatsapp-test-kit.ts';
import { loadClients, loadWhatsAppCrm, loadWhatsAppStaff, saveClients } from './store.ts';
import { runAllSequences } from './whatsapp-automation.ts';
import { addContact, blockNumber, bulkLeft, keptRoom, stopContact } from './whatsapp-crm.ts';

const ASHA = '919800000001';
const RAVI = '919800000002';
const MEERA = '919800000003';

async function office(): Promise<{ brand: string; templateId: string }> {
  const brand = await workspace();
  const templateId = await approvedTemplate(brand, { name: 'staff_notice', body: 'Hi {{1}}, {{2}}. Thank you.', examples: ['Asha', 'office is closed on Friday'] });
  const added = await manage({ action: 'importStaff', text: `phone, name, team\n${ASHA}, Asha Rao, Sales\n+91 98000 00002, Ravi, Warehouse\nnot a number, X`, agreed: true });
  assert.deepEqual([added.status, added.body['added'], added.body['skipped']], [200, 2, 1], JSON.stringify(added.body));
  assert.equal((await manage({ action: 'addStaff', name: 'Meera', phone: MEERA, team: 'Sales', agreed: false })).status, 200);
  return { brand, templateId };
}

const api = async (handler: (r: Request) => Promise<Response>, path: string, body: unknown): Promise<{ status: number; body: any }> => {
  const response = await handler(new Request(`https://x${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` }, body: JSON.stringify(body) }));
  return { status: response.status, body: await response.json() };
};
let apiKey = '';
const makeKey = async (): Promise<void> => {
  apiKey = String((await manage({ action: 'createApiKey', name: 'HR' })).body['key']);
};

test('a notice goes to everyone who agreed, with their own name, and staff are not mixed with customers', async () => {
  await withWhatsApp(async () => {
    const { brand, templateId } = await office();
    const sent = fakeMeta();
    const done = await manage({ action: 'sendNotice', templateId, params: ['$first_name', 'office is closed on Friday'] });
    assert.deepEqual([done.status, done.body['sent'], done.body['waiting']], [200, 2, 0], JSON.stringify(done.body));
    assert.deepEqual(sent.map((s) => [s.to, s.values[0]]), [[ASHA, 'Asha'], [RAVI, 'Ravi']]);
    assert.deepEqual((await loadWhatsAppCrm(brand)).file.contacts, [], 'a customer campaign can never reach them');
    const shown = await view('staff');
    assert.deepEqual([shown['staff'].length, shown['teams'], shown['notices'][0].sent, shown['notices'][0].status], [3, ['Sales', 'Warehouse'], 2, 'done']);
  });
});

test('a notice to one team reaches only that team', async () => {
  await withWhatsApp(async () => {
    const { templateId } = await office();
    const sent = fakeMeta();
    await manage({ action: 'sendNotice', team: 'Warehouse', templateId, params: ['$first_name', 'stock count today'] });
    assert.deepEqual(sent.map((s) => s.to), [RAVI]);
    assert.equal((await manage({ action: 'sendNotice', team: 'Nobody', templateId, params: ['a', 'b'] })).status, 409);
  });
});

test('staff who wrote STOP are passed over, and a refusal by WhatsApp is shown for that person', async () => {
  await withWhatsApp(async () => {
    const { brand, templateId } = await office();
    await changeCrm(brand, (crm) => ({ crm: stopContact(crm, ASHA, Date.now()), extra: null }));
    fakeMeta((to) => to === RAVI);
    await manage({ action: 'sendNotice', templateId, params: ['$first_name', 'x'] }).then((r) => assert.deepEqual([r.body['sent'], r.body['failed']], [0, 1]));
    assert.deepEqual((await view('staff'))['staff'].map((s: any) => [s.name, s.stopped]), [['Asha Rao', true], ['Ravi', false], ['Meera', false]]);
  });
});

test('a long list goes in batches that the timer carries on, each person once', async () => {
  await withWhatsApp(async () => {
    const { templateId } = await office();
    const many = Array.from({ length: 48 }, (_, i) => `9197000${String(10000 + i)}, Person ${i}, Store`).join('\n');
    await manage({ action: 'importStaff', text: many, agreed: true });
    const sent = fakeMeta();
    const first = await manage({ action: 'sendNotice', templateId, params: ['$first_name', 'x'] });
    assert.deepEqual([first.body['sent'], first.body['waiting']], [20, 30]);
    await Promise.all([runAllSequences(Date.now()), runAllSequences(Date.now())]);
    await runAllSequences(Date.now());
    await runAllSequences(Date.now());
    assert.equal(sent.length, 50);
    assert.equal(new Set(sent.map((s) => s.to)).size, 50);
    assert.equal((await view('staff'))['notices'][0].status, 'done');
  });
});

test('a notice still going out stops when the account is put away', async () => {
  await withWhatsApp(async () => {
    const { brand, templateId } = await office();
    await manage({ action: 'importStaff', text: Array.from({ length: 30 }, (_, i) => `9197000${String(10000 + i)}, Person ${i}`).join('\n'), agreed: true });
    const sent = fakeMeta();
    await manage({ action: 'sendNotice', templateId, params: ['$first_name', 'x'] });
    const { file, etag } = await loadClients();
    await saveClients({ ...file, clients: file.clients.map((c) => (c.brand === brand ? { ...c, archived: true } : c)) }, etag);
    await runAllSequences(Date.now());
    assert.equal(sent.length, 20);
    assert.equal((await loadWhatsAppStaff(brand)).file.notices[0]?.waiting.length, 12);
  });
});

test('staff are kept once per number, can be changed and removed', async () => {
  await withWhatsApp(async () => {
    await office();
    assert.equal((await manage({ action: 'addStaff', name: 'Twin', phone: ASHA, team: '', agreed: true })).status, 409);
    const meera = (await view('staff'))['staff'].find((s: any) => s.name === 'Meera');
    assert.equal((await manage({ action: 'updateStaff', id: meera.id, name: 'Meera K', team: 'Accounts', agreed: true })).status, 200);
    assert.deepEqual((await view('staff'))['staff'].filter((s: any) => s.id === meera.id).map((s: any) => [s.name, s.team, s.agreed]), [['Meera K', 'Accounts', true]]);
    assert.equal((await manage({ action: 'removeStaff', id: meera.id })).status, 200);
    assert.equal((await manage({ action: 'removeStaff', id: meera.id })).status, 404);
  });
});

test('the office system can send a notice with an API key', async () => {
  await withWhatsApp(async () => {
    await office();
    await makeKey();
    const sent = fakeMeta();
    const path = '/api/public/v1/staff/notify';
    const done = await api(staffNotify, path, { template_name: 'staff_notice', team: 'Sales', body_data: { '1': '$first_name', '2': 'target reached' } });
    assert.deepEqual([done.status, done.body.status, done.body.sent, sent.map((s) => s.to)], [200, 'success', 1, [ASHA]], JSON.stringify(done.body));
    assert.equal((await api(staffNotify, path, { template_name: 'staff_notice', body_data: { '1': 'a', '2': 'b' } })).status, 400, 'the team is always said: "all" is never a guess');
    assert.equal((await api(staffNotify, path, { template_name: 'staff_notice', team: 'all', body_data: { '1': 'a', '2': 'b' } })).body.sent, 2);
  });
});

test('a login code reaches someone who wrote STOP, because they asked for it, but never a blocked number', async () => {
  await withWhatsApp(async () => {
    const brand = await workspace();
    await approvedTemplate(brand, { name: 'login_code', category: 'AUTHENTICATION', auth: { security: true } });
    await makeKey();
    await changeCrm(brand, (crm) => ({ crm: stopContact(addContact(crm, { phone: ASHA, name: 'Asha' }, Date.now()), ASHA, Date.now()), extra: null }));
    const sent = fakeMeta();
    const code = (phone: string) => api(publicSend, '/api/public/v1/messages/send', { template_name: 'login_code', contact_phone: phone, body_data: { '1': '482913' } });
    assert.equal((await code(ASHA)).status, 200);
    assert.deepEqual(sent.map((s) => [s.to, s.values]), [[ASHA, ['482913']]]);
    await changeCrm(brand, (crm) => ({ crm: blockNumber(crm, RAVI, 'user_42', Date.now()), extra: null }));
    assert.equal((await code(RAVI)).status, 409);
  });
});

test('one number gets at most five codes in ten minutes, so nobody can be flooded', async () => {
  await withWhatsApp(async () => {
    const brand = await workspace();
    await approvedTemplate(brand, { name: 'login_code', category: 'AUTHENTICATION', auth: { security: true } });
    await makeKey();
    const sent = fakeMeta();
    const code = (phone: string) => api(publicSend, '/api/public/v1/messages/send', { template_name: 'login_code', contact_phone: phone, body_data: { '1': '482913' } });
    for (let i = 0; i < 5; i++) assert.equal((await code(ASHA)).status, 200);
    const sixth = await code(ASHA);
    assert.deepEqual([sixth.status, sixth.body.code], [429, 'TOO_MANY_CODES']);
    assert.equal((await code(MEERA)).status, 200);
    assert.equal(sent.length, 6);
  });
});

test('room is kept in the day for orders and codes only when they are used', async () => {
  await withWhatsApp(async () => {
    const brand = await workspace();
    const crm = async () => (await loadWhatsAppCrm(brand)).file;
    assert.equal(keptRoom(await crm(), 250), 0);
    await approvedTemplate(brand, { name: 'login_code', category: 'AUTHENTICATION', auth: { security: true } });
    const used = await crm();
    assert.equal(keptRoom(used, 250), 50);
    assert.equal(bulkLeft({ ...used, usage: { day: new Date().toISOString().slice(0, 10), sent: 210 } }, 250, Date.now()), 0);
    assert.equal(bulkLeft({ ...used, usage: { day: new Date().toISOString().slice(0, 10), sent: 150 } }, 250, Date.now()), 50);
    assert.equal((await view('overview'))['usage'].kept, 50);
  });
});

test('a campaign stops where the kept room starts, and a login code still goes out', async () => {
  await withWhatsApp(async () => {
    process.env['WHATSAPP_DAILY_CAP'] = '5';
    const brand = await workspace();
    await approvedTemplate(brand, { name: 'login_code', category: 'AUTHENTICATION', auth: { security: true } });
    const offer = await approvedTemplate(brand, { name: 'offer', category: 'MARKETING', body: 'Sale today.' });
    await changeCrm(brand, (crm) => ({ crm: Array.from({ length: 8 }, (_, i) => `91970000000${i}`).reduce((next, phone) => addContact(next, { phone, optIn: 'yes' }, Date.now()), crm), extra: null }));
    await makeKey();
    const sent = fakeMeta();
    const made = await manage({ action: 'createCampaign', name: 'Sale', templateId: offer });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const id = String(made.body['id'] ?? (made.body['campaign'] as { id: string } | undefined)?.id);
    await manage({ action: 'sendCampaign', id });
    assert.equal(sent.length, 4);
    assert.equal((await api(publicSend, '/api/public/v1/messages/send', { template_name: 'login_code', contact_phone: ASHA, body_data: { '1': '1234' } })).status, 200);
    assert.equal(sent.length, 5);
  });
});
