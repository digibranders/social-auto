import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { describeNumber, fetchTemplates, readMetaTemplate } from './whatsapp.ts';
import { applyMetaStatuses, createCampaign, createSequence, createTemplate, dailyCap, EMPTY_CRM, importMetaTemplates, limitOfTier, parseCrmFile, addGroup } from './whatsapp-crm.ts';

const NOW = Date.parse('2026-12-08T08:00:00.000Z');
const config = { phoneNumberId: '111', token: 'T', wabaId: '999' };
const body = (text: string, example?: string[]) => ({ type: 'BODY', text, ...(example ? { example: { body_text: [example] } } : {}) });
const raw = (name: string, more: Record<string, unknown> = {}) => ({ name, language: 'en_US', status: 'APPROVED', category: 'UTILITY', components: [body('Hello.')], ...more });

test('a Meta template is read with its words, and one we cannot fill says why', () => {
  const plain = readMetaTemplate(raw('plain', { components: [{ type: 'HEADER', format: 'TEXT', text: 'Order' }, body('Hi {{1}}.', ['Asha']), { type: 'FOOTER', text: 'Shop' }, { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Yes' }, { type: 'URL', text: 'Site', url: 'https://example.com' }] }] }));
  assert.deepEqual([plain?.body, plain?.examples, plain?.footer, plain?.buttons, plain?.category, plain?.unsendable], ['Hi {{1}}.', ['Asha'], 'Shop', ['Yes'], 'UTILITY', undefined]);
  const why = (components: unknown[]) => readMetaTemplate(raw('x', { components }))?.unsendable;
  assert.equal(readMetaTemplate(raw('x', { components: [{ type: 'HEADER', format: 'IMAGE' }, body('Hi.')] }))?.headerFormat, 'image');
  assert.match(why([{ type: 'HEADER', format: 'LOCATION' }, body('Hi.')]) ?? '', /heading we cannot send/);
  assert.match(why([body('Hi.'), { type: 'CAROUSEL', cards: [] }]) ?? '', /cards we cannot send/);
  assert.match(why([body('Hi.'), { type: 'BUTTONS', buttons: [{ type: 'FLOW', text: 'Book' }] }]) ?? '', /button/);
  assert.match(why([body('Hi {{First Name}}.')]) ?? '', /blanks/);
  assert.equal(readMetaTemplate(raw('x', { components: [] }))?.body, undefined);
});

test('checking with Meta corrects the category, even when the status is unchanged', () => {
  const made = createTemplate(EMPTY_CRM, { name: 'fynix_test_hello', language: 'en', category: 'UTILITY', body: 'Hello.' }, NOW);
  const approved = { ...made.crm, templates: made.crm.templates.map((t) => ({ ...t, status: 'approved' as const })) };
  const done = applyMetaStatuses(approved, [{ name: 'fynix_test_hello', language: 'en', status: 'APPROVED', category: 'MARKETING' }]);
  assert.deepEqual([done.changed, done.crm.templates[0]?.category], [1, 'MARKETING']);
  assert.equal(applyMetaStatuses(done.crm, [{ name: 'fynix_test_hello', language: 'en', status: 'APPROVED', category: 'MARKETING' }]).changed, 0);
});

test('templates already on Meta are brought in once; sign-in codes and drafts of ours are left alone', () => {
  const mine = createTemplate(EMPTY_CRM, { name: 'mine', language: 'en_US', body: 'Mine.' }, NOW).crm;
  const meta = [
    readMetaTemplate(raw('mine'))!,
    readMetaTemplate(raw('hello_world'))!,
    readMetaTemplate(raw('with_place', { category: 'MARKETING', components: [{ type: 'HEADER', format: 'LOCATION' }, body('Look.')] }))!,
    readMetaTemplate(raw('code', { category: 'AUTHENTICATION' }))!,
  ];
  const done = importMetaTemplates(mine, meta, NOW);
  assert.equal(done.added, 2);
  assert.deepEqual(done.crm.templates.map((t) => [t.name, t.status, Boolean(t.unsendable)]), [['mine', 'draft', false], ['hello_world', 'approved', false], ['with_place', 'approved', true]]);
  assert.equal(importMetaTemplates(done.crm, meta, NOW).added, 0);
  const kept = parseCrmFile(JSON.parse(JSON.stringify(done.crm)));
  assert.equal(kept.templates[2]?.unsendable, done.crm.templates[2]?.unsendable, 'it survives saving and reading');
});

test('a template we cannot fill is refused for campaigns and sequences', () => {
  const done = importMetaTemplates(addGroup(EMPTY_CRM, 'all'), [readMetaTemplate(raw('with_place', { components: [{ type: 'HEADER', format: 'LOCATION' }, body('Look.')] }))!], NOW);
  const id = done.crm.templates[0]!.id;
  assert.throws(() => createCampaign(done.crm, { name: 'C', templateId: id, params: [] }, NOW), /cannot be sent from here/);
  assert.throws(() => createSequence(done.crm, { name: 'S', group: 'all', steps: [{ delayHours: 0, templateId: id, params: [] }] }), /cannot be sent from here/);
});

test("the daily limit follows Meta's tier, and our own setting can only lower it", () => {
  assert.deepEqual(['TIER_50', 'TIER_250', 'TIER_1K', 'TIER_2K', 'TIER_10K', 'TIER_100K', 'TIER_UNLIMITED', 'nonsense', null].map(limitOfTier), [50, 250, 1000, 2000, 10000, 100000, 1000000, null, null]);
  assert.equal(dailyCap({}, 1000), 1000);
  assert.equal(dailyCap({ WHATSAPP_DAILY_CAP: '100' }, 1000), 100);
  assert.equal(dailyCap({ WHATSAPP_DAILY_CAP: '5000' }, 250), 250);
  assert.equal(dailyCap({}, undefined), 250);
  assert.equal(parseCrmFile(JSON.parse(JSON.stringify({ ...EMPTY_CRM, metaLimit: 1000 }))).metaLimit, 1000);
});

test('asking about the number also gets its limit and the account standing, and still answers if the account cannot be read', async () => {
  const asked: string[] = [];
  const meta = mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input);
    asked.push(url);
    if (url.includes('/999?')) return Response.json({ account_review_status: 'APPROVED', business_verification_status: 'verified' });
    return Response.json({ display_phone_number: '+1 555', verified_name: 'Test', quality_rating: 'GREEN', status: 'CONNECTED', messaging_limit_tier: 'TIER_250', name_status: 'AVAILABLE_WITHOUT_REVIEW', code_verification_status: 'VERIFIED' });
  });
  try {
    const info = await describeNumber(config);
    assert.deepEqual([info.messagingLimit, info.nameStatus, info.codeVerification, info.accountReview, info.businessVerification], ['TIER_250', 'AVAILABLE_WITHOUT_REVIEW', 'VERIFIED', 'APPROVED', 'verified']);
    meta.mock.mockImplementation(async (input: string | URL | Request) => (String(input).includes('/999?') ? Response.json({ error: { message: 'no' } }, { status: 400 }) : Response.json({ status: 'CONNECTED' })));
    const partial = await describeNumber(config);
    assert.deepEqual([partial.status, partial.accountReview], ['CONNECTED', null]);
  } finally {
    meta.mock.restore();
  }
});

test('the templates are asked for with their category and parts', async () => {
  const meta = mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    assert.match(decodeURIComponent(String(input)), /fields=id,name,language,status,rejected_reason,category,components/);
    return Response.json({ data: [raw('hello_world')] });
  });
  try {
    assert.equal((await fetchTemplates(config))[0]?.category, 'UTILITY');
  } finally {
    meta.mock.restore();
  }
});
