import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addGroup, createCampaign, createSequence, createTemplate, EMPTY_CRM, fillParams, importMetaTemplates, parseCrmFile, setTemplateStatus, CrmError, type CrmFile } from './whatsapp-crm.ts';
import { createComponents, sendComponents } from './whatsapp-template-shape.ts';
import { readMetaTemplate } from './whatsapp.ts';

const NOW = Date.parse('2026-12-10T10:00:00.000Z');
const LATER = NOW + 86_400_000;
const make = (input: Record<string, unknown>) => createTemplate(EMPTY_CRM, { name: 'rich', body: 'Hello there.', examples: [], ...input } as never, NOW);
const refused = (input: Record<string, unknown>, words: RegExp): void => assert.throws(() => make(input), (error: unknown) => error instanceof CrmError && words.test(error.message), JSON.stringify(input));
const approved = (made: ReturnType<typeof make>): CrmFile => setTemplateStatus(addGroup(made.crm, 'all'), made.template.id, 'approved');
const reread = (crm: CrmFile): CrmFile => parseCrmFile(JSON.parse(JSON.stringify(crm)));

const OFFER = {
  headerFormat: 'image',
  headerHandle: '4::abc',
  offer: { text: '50% off today', expires: true },
  ctas: [
    { type: 'url', text: 'Shop now', url: 'https://example.com' },
    { type: 'copy', example: 'FLASH50' },
  ],
};
const card = (words: string) => ({ body: words, handle: '4::card', buttons: [{ type: 'quick_reply', text: 'More' }, { type: 'url', text: 'Shop', url: 'https://example.com' }] });

test('a document heading is reviewed with its sample and sent with a file and its name', () => {
  const made = make({ headerFormat: 'document', headerHandle: '4::pdf' });
  assert.deepEqual(reread(made.crm).templates[0], made.template);
  assert.deepEqual(createComponents(made.template, [])[0], { type: 'HEADER', format: 'DOCUMENT', example: { header_handle: ['4::pdf'] } });
  assert.deepEqual(sendComponents(made.template, [], { media: [{ id: '700000000001', filename: 'bill.pdf' }] }), [{ type: 'header', parameters: [{ type: 'document', document: { id: '700000000001', filename: 'bill.pdf' } }] }]);
  refused({ headerFormat: 'image' }, /sample image/);
  refused({ headerFormat: 'image', headerHandle: '4::a', header: 'Hi' }, /not both/);
});

test('a limited-time offer puts the code button first and sends its end time', () => {
  const made = make(OFFER);
  assert.deepEqual(made.template.ctas?.map((c) => c.type), ['copy', 'url']);
  assert.deepEqual(createComponents(made.template, []).map((c) => c['type']), ['HEADER', 'LIMITED_TIME_OFFER', 'BODY', 'BUTTONS']);
  const sent = sendComponents(made.template, ['SAVE10'], { media: [{ id: '700000000001' }], offerEndsAt: LATER }, NOW);
  assert.deepEqual(sent.map((c) => c['type']), ['header', 'limited_time_offer', 'button']);
  assert.deepEqual(sent[1], { type: 'limited_time_offer', parameters: [{ type: 'limited_time_offer', limited_time_offer: { expiration_time_ms: LATER } }] });
  assert.deepEqual([sent[2]?.['index'], sent[2]?.['sub_type']], ['0', 'copy_code']);
  refused({ ...OFFER, footer: 'Bye' }, /no footer/);
  refused({ ...OFFER, category: 'UTILITY' }, /marketing/i);
  refused({ ...OFFER, ctas: [OFFER.ctas[0]] }, /coupon code button and one web button/);
  refused({ ...OFFER, body: 'x'.repeat(601) }, /600/);
  refused({ ...OFFER, offer: { text: 'x'.repeat(17) } }, /16/);
});

test('a carousel keeps its cards and sends one file for each', () => {
  const made = make({ cards: [card('One'), card('Two')], cardFormat: 'video' });
  assert.deepEqual(reread(made.crm).templates[0], made.template);
  const review = createComponents(made.template, []).find((c) => c['type'] === 'CAROUSEL') as { cards: Array<{ components: Array<Record<string, unknown>> }> };
  assert.deepEqual(review.cards[0]?.components.map((c) => [c['type'], c['format']]), [['HEADER', 'VIDEO'], ['BODY', undefined], ['BUTTONS', undefined]]);
  const sent = sendComponents(made.template, [], { media: [{ id: '700000000001' }, { id: '700000000002' }] });
  assert.deepEqual(sent, [
    {
      type: 'carousel',
      cards: [
        { card_index: 0, components: [{ type: 'header', parameters: [{ type: 'video', video: { id: '700000000001' } }] }] },
        { card_index: 1, components: [{ type: 'header', parameters: [{ type: 'video', video: { id: '700000000002' } }] }] },
      ],
    },
  ]);
  refused({ cards: [card('One')] }, /2 to 10/);
  refused({ cards: [card('One'), { ...card('Two'), buttons: [{ type: 'quick_reply', text: 'More' }] }] }, /same kinds/);
  refused({ cards: [card('One'), card('Hi {{1}}')] }, /variable/);
  refused({ cards: [card('One'), card('Two')], footer: 'Bye' }, /no heading, footer or buttons/);
});

test('a campaign needs the files and the offer end, and a sequence cannot use such a template', () => {
  const made = make(OFFER);
  const crm = approved(made);
  const input = { name: 'C', templateId: made.template.id, params: ['SAVE10'] };
  assert.throws(() => createCampaign(crm, input, NOW), /image/);
  assert.throws(() => createCampaign(crm, { ...input, media: [{ id: '700000000001' }] }, NOW), /when the offer ends/);
  assert.throws(() => createCampaign(crm, { ...input, media: [{ id: 'nope' }] }, NOW), /not valid/);
  const done = createCampaign(crm, { ...input, media: [{ id: '700000000001' }], offerEndsAt: new Date(LATER).toISOString() }, NOW);
  assert.deepEqual(reread(done.crm).campaigns[0], done.campaign);
  const far = new Date(NOW + 40 * 86_400_000).toISOString();
  assert.throws(() => createCampaign(crm, { ...input, media: [{ id: '700000000001' }], offerEndsAt: new Date(NOW + 50 * 86_400_000).toISOString(), scheduledAt: far }, NOW), /29 days/);
  assert.throws(() => createSequence(crm, { name: 'S', group: 'all', steps: [{ delayHours: 0, templateId: made.template.id, params: ['SAVE10'] }] }), /image/);
  const contact = { id: 'c', phone: '919800000001', groups: [], optIn: 'yes' as const, source: 'manual' as const, createdAt: new Date(NOW).toISOString() };
  assert.throws(() => fillParams(made.template, ['SAVE10'], contact), CrmError);
});

test("an offer and a carousel made in Meta's own screens can be read and sent", () => {
  const found = readMetaTemplate({
    id: '55',
    name: 'cards',
    language: 'en',
    status: 'APPROVED',
    category: 'MARKETING',
    components: [
      { type: 'BODY', text: 'Look.' },
      { type: 'CAROUSEL', cards: [1, 2].map(() => ({ components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Yes' }] }] })) },
    ],
  });
  assert.deepEqual([found?.unsendable, found?.cards?.length, found?.cardFormat, found?.metaId], [undefined, 2, 'image', '55']);
  assert.equal(importMetaTemplates(EMPTY_CRM, found ? [found] : [], NOW).added, 1);
});
