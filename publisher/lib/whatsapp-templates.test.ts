import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTemplate, fillParams, importMetaTemplates, readTemplate } from './whatsapp-crm-templates.ts';
import { createComponents, renderTemplate, sendComponents, slotsOf } from './whatsapp-template-shape.ts';
import { readMetaTemplate } from './whatsapp.ts';
import { CrmError } from './whatsapp-crm-base.ts';
import { EMPTY_CRM } from './whatsapp-crm.ts';

const NOW = Date.parse('2026-12-10T10:00:00.000Z');
const make = (input: Record<string, unknown>) => createTemplate(EMPTY_CRM, { name: 'offer', body: 'Hello there.', examples: [], ...input } as never, NOW).template;
const refused = (input: Record<string, unknown>, words: RegExp): void => {
  assert.throws(() => make(input), (error: unknown) => error instanceof CrmError && words.test(error.message), JSON.stringify(input));
};

const FULL = {
  parameterFormat: 'named',
  header: 'News for {{first_name}}',
  headerExample: 'Priya',
  body: 'Order {{order_id}} is ready, {{first_name}}.',
  examples: ['A1', 'Priya'],
  buttons: ['Stop'],
  ctas: [
    { type: 'url', text: 'Track', url: 'https://example.com/t/{{1}}', example: 'A1' },
    { type: 'phone', text: 'Call us', phone: '+91 98000 00000' },
    { type: 'copy', example: 'SAVE20' },
  ],
  ttlSeconds: 43200,
};

test('a template with a heading, named variables and every kind of button is kept and survives a reload', () => {
  const template = make(FULL);
  assert.deepEqual(readTemplate(JSON.parse(JSON.stringify(template)), 'x'), template);
  assert.equal(template.ctas?.[1]?.type === 'phone' && template.ctas[1].phone, '+919800000000');
  assert.deepEqual(slotsOf(template).map((s) => [s.part, s.name ?? s.index]), [['header', 'first_name'], ['body', 'order_id'], ['body', 'first_name'], ['url', 1], ['copy', 3]]);
});

test('what Meta is given to review: named samples, the full sample address and the validity', () => {
  const template = make(FULL);
  assert.deepEqual(createComponents(template, template.examples, template.headerExample), [
    { type: 'HEADER', format: 'TEXT', text: FULL.header, example: { header_text_named_params: [{ param_name: 'first_name', example: 'Priya' }] } },
    { type: 'BODY', text: FULL.body, example: { body_text_named_params: [{ param_name: 'order_id', example: 'A1' }, { param_name: 'first_name', example: 'Priya' }] } },
    {
      type: 'BUTTONS',
      buttons: [
        { type: 'QUICK_REPLY', text: 'Stop' },
        { type: 'URL', text: 'Track', url: 'https://example.com/t/{{1}}', example: ['https://example.com/t/A1'] },
        { type: 'PHONE_NUMBER', text: 'Call us', phone_number: '+919800000000' },
        { type: 'COPY_CODE', example: 'SAVE20' },
      ],
    },
  ]);
});

test('a send carries each value in its place, and the record shows the words', () => {
  const template = make(FULL);
  const params = ['Asha', 'B2', 'Asha', 'B2', 'DIWALI'];
  assert.deepEqual(sendComponents(template, params), [
    { type: 'header', parameters: [{ type: 'text', parameter_name: 'first_name', text: 'Asha' }] },
    { type: 'body', parameters: [{ type: 'text', parameter_name: 'order_id', text: 'B2' }, { type: 'text', parameter_name: 'first_name', text: 'Asha' }] },
    { type: 'button', sub_type: 'url', index: '1', parameters: [{ type: 'text', text: 'B2' }] },
    { type: 'button', sub_type: 'copy_code', index: '3', parameters: [{ type: 'coupon_code', coupon_code: 'DIWALI' }] },
  ]);
  assert.equal(renderTemplate(template, params), 'News for Asha\nOrder B2 is ready, Asha.');
  const contact = { id: 'c', phone: '919800000001', name: 'Asha K', groups: [], optIn: 'yes' as const, source: 'manual' as const, createdAt: new Date(NOW).toISOString() };
  assert.deepEqual(fillParams(template, ['$first_name', 'B2', '$first_name', 'B2', 'DIWALI'], contact), params);
  assert.throws(() => fillParams(template, params.slice(0, 4), contact), /5 variable/);
  assert.throws(() => fillParams(template, ['a', 'b', 'c', 'd', 'x'.repeat(16)], contact), /coupon code/);
});

test("Meta's rules are checked before anything is saved", () => {
  refused({ body: '{{1}} is here.', examples: ['a'] }, /start or end/);
  refused({ body: 'Here is {{1}}', examples: ['a'] }, /start or end/);
  refused({ body: 'Hi {{name}}.', examples: ['a'] }, /numbered|named/i);
  refused({ parameterFormat: 'named', body: 'Hi {{1}}.', examples: ['a'] }, /lower-case/);
  refused({ header: '{{1}} and {{2}}', headerExample: 'a' }, /one variable/);
  refused({ header: 'Hi {{1}}' }, /example/);
  refused({ header: 'h'.repeat(61) }, /60/);
  refused({ footer: 'Bye {{1}}' }, /footer/);
  refused({ buttons: Array.from({ length: 11 }, (_, i) => `b${i}`) }, /10/);
  refused({ ctas: [{ type: 'phone', text: 'a', phone: '+919800000000' }, { type: 'phone', text: 'b', phone: '+919800000001' }] }, /one call button/);
  refused({ ctas: ['a', 'b', 'c'].map((text) => ({ type: 'url', text, url: 'https://example.com' })) }, /two/);
  refused({ ctas: [{ type: 'url', text: 'a', url: 'ftp://x' }] }, /address/);
  refused({ ctas: [{ type: 'url', text: 'a', url: 'https://x.com/{{1}}/y', example: 'z' }] }, /end/);
  refused({ ctas: [{ type: 'url', text: 'a', url: 'https://x.com/{{1}}' }] }, /example/);
  refused({ buttons: ['Go'], ctas: [{ type: 'url', text: 'go', url: 'https://example.com' }] }, /same words/);
  refused({ category: 'UTILITY', ctas: [{ type: 'copy', example: 'A' }] }, /marketing/i);
  refused({ category: 'UTILITY', ttlSeconds: 86400 }, /validity/i);
  refused({ ttlSeconds: 60 }, /validity/i);
  assert.equal(make({ category: 'UTILITY', ttlSeconds: 60 }).ttlSeconds, 60);
});

test('templates made at Meta with headings and buttons that need values can now be sent', () => {
  const found = readMetaTemplate({
    name: 'from_meta',
    language: 'en_US',
    status: 'APPROVED',
    category: 'MARKETING',
    components: [
      { type: 'HEADER', format: 'TEXT', text: 'Sale {{1}}', example: { header_text: ['now'] } },
      { type: 'BODY', text: 'Hi {{1}}, come in.', example: { body_text: [['Asha']] } },
      { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Shop', url: 'https://x.com/p/{{1}}', example: ['https://x.com/p/abc'] }, { type: 'QUICK_REPLY', text: 'Stop' }] },
    ],
  });
  assert.equal(found?.unsendable, undefined);
  assert.deepEqual([found?.header, found?.headerExample, found?.ctas, found?.ctasFirst], ['Sale {{1}}', 'now', [{ type: 'url', text: 'Shop', url: 'https://x.com/p/{{1}}', example: 'abc' }], true]);
  const kept = importMetaTemplates(EMPTY_CRM, found ? [found] : [], NOW).crm.templates[0];
  assert.ok(kept);
  assert.deepEqual(slotsOf(kept).map((s) => s.part), ['header', 'body', 'url']);
  assert.equal(slotsOf(kept)[2]?.index, 0);
});
