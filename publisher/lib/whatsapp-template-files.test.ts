import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';
import { matchRoute } from '../server/routes.ts';
import { loadWhatsAppFiles, saveWhatsAppCrm } from './store.ts';
import { addGroup, cleanLibraryChoice, createCampaign, createSequence, createTemplate, CrmError, EMPTY_CRM, fillParams, importMetaTemplates, parseCrmFile, setTemplateStatus, type CrmFile } from './whatsapp-crm.ts';
import { automationExtras, keepTemplateFile, looksLike, MAX_OTHER_FILE_BYTES, MAX_VIDEO_BYTES, maxBytesFor, mediaIdFor, readStoredFile, resolveMedia } from './whatsapp-files.ts';
import { createComponents, renderTemplate, sendComponents } from './whatsapp-template-shape.ts';
import { browseLibrary, createFromLibrary, readMetaTemplate } from './whatsapp.ts';

const NOW = Date.parse('2026-12-10T10:00:00.000Z');
const DAY = 86_400_000;
const CONFIG = { phoneNumberId: '111222333', token: 'TOKEN', wabaId: '999' };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const picture = (name = 'sale.png'): File => new File([PNG], name, { type: 'image/png' });
const FILE_A = '11111111-1111-1111-1111-111111111111';

let dir = '';
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'whatsapp-files-'));
  process.env['LOCAL_STORE_DIR'] = dir;
});
after(async () => {
  delete process.env['LOCAL_STORE_DIR'];
  await rm(dir, { recursive: true, force: true });
});

const make = (input: Record<string, unknown>) => createTemplate(EMPTY_CRM, { name: 'rich', body: 'Hello there.', examples: [], ...input } as never, NOW);
const approved = (made: ReturnType<typeof make>): CrmFile => setTemplateStatus(addGroup(made.crm, 'all'), made.template.id, 'approved');

test('a kept file is read back by its id, for its own client only, and the name it came with is never a path', async () => {
  const kept = await keepTemplateFile('shop', picture('../../etc/passwd.png'), NOW);
  assert.ok(kept);
  assert.equal(kept.name.includes('/'), false);
  assert.deepEqual([...(await readStoredFile('shop', kept.id))!.bytes], [...PNG]);
  assert.equal(await readStoredFile('other', kept.id), null);
  assert.equal(await readStoredFile('shop', '../whatsapp.json'), null);
});

test('a file that is not what it says it is, or is too big, is not kept', async () => {
  assert.equal(await keepTemplateFile('shop', new File(['<html>'], 'a.png', { type: 'image/png' }), NOW), null);
  assert.equal(await keepTemplateFile('shop', new File(['<svg/>'], 'a.svg', { type: 'image/svg+xml' }), NOW), null);
  assert.equal(looksLike('video/mp4', new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70])), true);
  assert.equal(maxBytesFor('video/mp4'), MAX_VIDEO_BYTES);
  assert.equal(maxBytesFor('image/png'), MAX_OTHER_FILE_BYTES);
});

test('a file nothing names is removed after a week; one a template names stays', async () => {
  const used = await keepTemplateFile('tidy', picture(), NOW);
  const unused = await keepTemplateFile('tidy', picture(), NOW);
  const made = make({ headerFormat: 'image', headerHandle: '4::a', headerFileId: used!.id });
  await saveWhatsAppCrm('tidy', made.crm, null);
  await keepTemplateFile('tidy', picture(), NOW + 8 * DAY);
  const left = (await loadWhatsAppFiles('tidy')).file.files.map((f) => f.id);
  assert.equal(left.includes(used!.id), true);
  assert.equal(left.includes(unused!.id), false);
  assert.equal(await readStoredFile('tidy', unused!.id), null);
});

test('a media id is used while Meta keeps it and the file is uploaded again after', async () => {
  const kept = (await keepTemplateFile('again', picture(), NOW, { mediaId: '700000000001', phoneNumberId: CONFIG.phoneNumberId }))!;
  const meta = mock.method(globalThis, 'fetch', async () => Response.json({ id: '700000000002' }));
  try {
    assert.deepEqual(await mediaIdFor(CONFIG, 'again', kept.id, NOW + DAY), { id: '700000000001' });
    assert.equal(meta.mock.callCount(), 0);
    assert.deepEqual(await mediaIdFor(CONFIG, 'again', kept.id, NOW + 26 * DAY), { id: '700000000002' });
    assert.deepEqual(await resolveMedia(CONFIG, 'again', [{ fileId: kept.id }], NOW + 27 * DAY), [{ id: '700000000002' }]);
    assert.equal(meta.mock.callCount(), 1);
    // Another number cannot use the first one's media id.
    await mediaIdFor({ ...CONFIG, phoneNumberId: '555' }, 'again', kept.id, NOW + 27 * DAY);
    assert.equal(meta.mock.callCount(), 2);
  } finally {
    meta.mock.restore();
  }
  await assert.rejects(mediaIdFor(CONFIG, 'again', FILE_A, NOW), CrmError);
});

test('a sequence sends a picture template with the saved file, and an offer ends hours after the send', async () => {
  const kept = (await keepTemplateFile('seq', picture(), NOW, { mediaId: '700000000005', phoneNumberId: CONFIG.phoneNumberId }))!;
  const made = make({ headerFormat: 'image', headerHandle: '4::a', headerFileId: kept.id, offer: { text: 'Half off', expires: true }, ctas: [{ type: 'copy', example: 'AB' }, { type: 'url', text: 'Shop', url: 'https://example.com' }] });
  const crm = approved(made);
  const step = { delayHours: 0, templateId: made.template.id, params: ['SAVE10'] };
  assert.throws(() => createSequence(crm, { name: 'S', group: 'all', steps: [step] }), /how many hours/);
  const done = createSequence(crm, { name: 'S', group: 'all', steps: [{ ...step, offerHours: 24 }] });
  assert.equal(done.sequence.steps[0]?.offerHours, 24);
  assert.deepEqual(parseCrmFile(JSON.parse(JSON.stringify(done.crm))).sequences[0], done.sequence);
  assert.deepEqual(await automationExtras(CONFIG, 'seq', made.template, done.sequence.steps[0]!, NOW), { media: [{ id: '700000000005' }], offerEndsAt: NOW + DAY });
});

test('a template with no saved file needs one on the step', () => {
  const made = make({ headerFormat: 'image', headerHandle: '4::a' });
  const crm = approved(made);
  const step = { delayHours: 0, templateId: made.template.id, params: [] };
  assert.throws(() => createSequence(crm, { name: 'S', group: 'all', steps: [step] }), /Add the image/);
  assert.deepEqual(createSequence(crm, { name: 'S', group: 'all', steps: [{ ...step, media: [{ fileId: FILE_A }] }] }).sequence.steps[0]?.media, [{ fileId: FILE_A }]);
});

test('a campaign with a kept file can wait longer than Meta keeps an upload', () => {
  const made = make({ headerFormat: 'image', headerHandle: '4::a' });
  const input = { name: 'C', templateId: made.template.id, params: [], scheduledAt: new Date(NOW + 40 * DAY).toISOString() };
  assert.throws(() => createCampaign(approved(made), { ...input, media: [{ id: '700000000001' }] }, NOW), /29 days/);
  assert.deepEqual(createCampaign(approved(made), { ...input, media: [{ fileId: FILE_A }] }, NOW).campaign.media, [{ fileId: FILE_A }]);
});

test('a changed template keeps its files when only the handles are sent back', () => {
  const made = make({ headerFormat: 'image', headerHandle: '4::a', headerFileId: FILE_A });
  assert.equal(made.template.headerFileId, FILE_A);
  assert.equal(parseCrmFile(JSON.parse(JSON.stringify(made.crm))).templates[0]?.headerFileId, FILE_A);
});

test('a login code template is made of what Meta wants, sends the code twice and never keeps it', () => {
  const made = make({ category: 'AUTHENTICATION', auth: { security: true, expiresMinutes: 10 }, body: 'ignored' });
  const { template } = made;
  assert.equal(template.body, '{{1}} is your verification code. For your security, do not share this code.');
  assert.deepEqual(createComponents(template, template.examples), [
    { type: 'BODY', add_security_recommendation: true },
    { type: 'FOOTER', code_expiration_minutes: 10 },
    { type: 'BUTTONS', buttons: [{ type: 'OTP', otp_type: 'COPY_CODE' }] },
  ]);
  const code = { type: 'text', text: '482913' };
  assert.deepEqual(sendComponents(template, ['482913']), [{ type: 'body', parameters: [code] }, { type: 'button', sub_type: 'url', index: '0', parameters: [code] }]);
  assert.equal(renderTemplate(template, ['482913']).includes('482913'), false);
  assert.deepEqual(parseCrmFile(JSON.parse(JSON.stringify(made.crm))).templates[0], template);
  const contact = { id: 'c', phone: '919800000001', groups: [], optIn: 'yes' as const, source: 'manual' as const, createdAt: new Date(NOW).toISOString() };
  assert.throws(() => fillParams(template, ['x'.repeat(16)], contact), /15/);
  assert.throws(() => createCampaign(approved(made), { name: 'C', templateId: template.id, params: ['1'] }, NOW), /one person/);
  assert.throws(() => createSequence(approved(made), { name: 'S', group: 'all', steps: [{ delayHours: 0, templateId: template.id, params: ['1'] }] }), /login code/i);
  assert.throws(() => make({ category: 'AUTHENTICATION', auth: { expiresMinutes: 91 } }), /90/);
});

test("a copy-code template made on Meta's side is brought in and can be sent", () => {
  const found = readMetaTemplate({
    name: 'login',
    language: 'en_US',
    status: 'APPROVED',
    category: 'AUTHENTICATION',
    components: [
      { type: 'BODY', text: '*{{1}}* is your verification code.', add_security_recommendation: false },
      { type: 'FOOTER', text: 'This code expires in 5 minutes.' },
      { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Copy code', url: 'https://www.whatsapp.com/otp/code/?otp_type=COPY_CODE&code=otp{{1}}' }] },
    ],
  });
  assert.deepEqual(found?.auth, { security: false, expiresMinutes: 5 });
  assert.equal(found?.unsendable, undefined);
  assert.equal(importMetaTemplates(EMPTY_CRM, [found!], NOW).added, 1);
});

test('the library is searched, and a template is added with the address its button opens', async () => {
  const asked: Array<{ url: string; body?: string }> = [];
  const meta = mock.method(globalThis, 'fetch', async (url: string | URL, init?: RequestInit) => {
    asked.push({ url: String(url), ...(typeof init?.body === 'string' ? { body: init.body } : {}) });
    return Response.json(String(url).includes('library?') ? { data: [{ name: 'delivery_update_1', language: 'en_US', category: 'UTILITY', body: 'Order {{1}} is on the way.', body_params: ['A1'], buttons: [{ type: 'URL', text: 'Track', url: 'https://x/{{1}}' }] }] } : { id: '5', status: 'APPROVED' });
  });
  try {
    const [one] = await browseLibrary(CONFIG, 'order', 'en_US');
    assert.deepEqual([one?.name, one?.bodyParams, one?.buttons[0]?.type], ['delivery_update_1', ['A1'], 'URL']);
    assert.match(asked[0]!.url, /message_template_library\?limit=50&search=order&language=en_US$/);
    const choice = cleanLibraryChoice(EMPTY_CRM, { name: 'order_update', language: 'en_US', libraryName: 'delivery_update_1', buttons: [{ type: 'URL', url: 'https://shop.example.com/', variable: true }] });
    await createFromLibrary(CONFIG, choice);
    assert.deepEqual(JSON.parse(asked[1]!.body!), {
      name: 'order_update',
      language: 'en_US',
      category: 'UTILITY',
      library_template_name: 'delivery_update_1',
      library_template_button_inputs: [{ type: 'URL', url: { base_url: 'https://shop.example.com/{{1}}', url_suffix_example: 'https://shop.example.com/example' } }],
    });
  } finally {
    meta.mock.restore();
  }
  assert.throws(() => cleanLibraryChoice(EMPTY_CRM, { name: 'Bad Name', language: 'en', libraryName: 'x' }), CrmError);
});

test('the WhatsApp addresses take a 16 MB video with its form', () => {
  for (const path of ['/api/v1/whatsapp', '/api/whatsapp']) {
    const match = matchRoute('POST', path);
    assert.ok(match.kind === 'ok' && (match.route.maxBodyBytes ?? 0) > MAX_VIDEO_BYTES);
  }
});
