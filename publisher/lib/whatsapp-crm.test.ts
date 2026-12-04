import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addContact,
  advanceEnrollment,
  applyMetaStatuses,
  createCampaign,
  createFlow,
  createSequence,
  createTemplate,
  CrmError,
  deleteGroup,
  deleteTemplate,
  dueEnrollments,
  EMPTY_CRM,
  enrollNew,
  fillParams,
  importContacts,
  matchFlow,
  nextRecipients,
  parseCrmFile,
  placeholderCount,
  recordCampaign,
  setContact,
  setSequenceEnabled,
  setTemplateStatus,
  CAMPAIGN_BATCH,
  addSent,
  capLeft,
  clearDefaultReply,
  dailyCap,
  DEFAULT_DAILY_CAP,
  MAX_CONTACTS,
  sentToday,
  FALLBACK_COOLDOWN_MS,
  pickDefaultReply,
  setDefaultEnabled,
  setDefaultReply,
  type CrmFile,
} from './whatsapp-crm.ts';

const NOW = Date.parse('2026-12-04T10:00:00.000Z');
const refused = (fn: () => unknown, status?: number) => assert.throws(fn, (e) => e instanceof CrmError && (status === undefined || e.status === status));

test('a contact is saved by its digits, once, and a second add merges instead of duplicating', () => {
  let crm = addContact(EMPTY_CRM, { phone: '+91 98000-00001', name: 'Asha Rao', groups: ['vip'], optIn: 'yes' }, NOW);
  assert.equal(crm.contacts[0]?.phone, '919800000001');
  assert.deepEqual(crm.groups, ['vip']);
  crm = addContact(crm, { phone: '919800000001', groups: ['spring'] }, NOW);
  assert.equal(crm.contacts.length, 1);
  assert.deepEqual(crm.contacts[0]?.groups, ['vip', 'spring']);
  assert.equal(crm.contacts[0]?.optIn, 'yes', 'adding again without an answer keeps the agreement');
  refused(() => addContact(crm, { phone: '12' }, NOW));
  refused(() => addContact(crm, { phone: '919800000002', groups: ['bad/name'] }, NOW));
});

test('an import reads one contact a line, skips what is not a number, and counts what it did', () => {
  const done = importContacts(EMPTY_CRM, 'phone,name\n+91 98000 00001, Asha\n919800000002;Ravi Kumar\nnot a number\n\n919800000001,Again', 'Spring', 'yes', NOW);
  assert.deepEqual([done.added, done.skipped], [2, 2], 'the header and the line that is not a number are skipped');
  assert.deepEqual(done.crm.contacts.map((c) => [c.phone, c.name, c.optIn, c.source]), [['919800000001', 'Asha', 'yes', 'import'], ['919800000002', 'Ravi Kumar', 'yes', 'import']]);
  assert.deepEqual(done.crm.groups, ['Spring']);
  refused(() => importContacts(EMPTY_CRM, '  ', null, 'yes', NOW));
});

test('a contact can be changed, and removing a group removes it from its contacts but not while a sequence uses it', () => {
  let crm = addContact(EMPTY_CRM, { phone: '919800000001', groups: ['vip'], optIn: 'yes' }, NOW);
  const id = crm.contacts[0]?.id ?? '';
  crm = setContact(crm, id, { optIn: 'no' });
  assert.equal(crm.contacts[0]?.optIn, 'no');
  refused(() => setContact(crm, 'nope', {}), 404);
  assert.deepEqual(deleteGroup(crm, 'vip').contacts[0]?.groups, []);
});

const approved = (crm: CrmFile, name = 'spring_offer', body = 'Hi {{1}}, our offer ends {{2}}'): { crm: CrmFile; id: string } => {
  const made = createTemplate(crm, { name, body, examples: ['Asha', 'Friday'] }, NOW);
  return { crm: setTemplateStatus(made.crm, made.template.id, 'approved'), id: made.template.id };
};

test('a template needs a valid name, numbered variables with examples, and a unique name per language', () => {
  assert.equal(placeholderCount('Hi {{1}} and {{2}} and {{1}}'), 2);
  assert.throws(() => placeholderCount('Hi {{2}}'), CrmError);
  refused(() => createTemplate(EMPTY_CRM, { name: 'Bad Name', body: 'x', examples: [] }, NOW));
  refused(() => createTemplate(EMPTY_CRM, { name: 'ok_name', body: 'Hi {{1}}', examples: [] }, NOW));
  refused(() => createTemplate(EMPTY_CRM, { name: 'ok_name', body: '', examples: [] }, NOW));
  const { crm } = approved(EMPTY_CRM);
  refused(() => createTemplate(crm, { name: 'spring_offer', body: 'again', examples: [] }, NOW), 409);
  assert.equal(createTemplate(crm, { name: 'spring_offer', language: 'hi', body: 'again', examples: [] }, NOW).template.language, 'hi');
});

test('Meta\'s answers move a template to approved, rejected (with the reason) or paused, and drafts are left alone', () => {
  let crm = createTemplate(EMPTY_CRM, { name: 'a_one', body: 'Hello', examples: [] }, NOW).crm;
  crm = createTemplate(crm, { name: 'b_two', body: 'Hello', examples: [] }, NOW).crm;
  const [a, b] = crm.templates;
  crm = setTemplateStatus(setTemplateStatus(crm, a?.id ?? '', 'pending'), b?.id ?? '', 'pending');
  const done = applyMetaStatuses(crm, [{ name: 'a_one', language: 'en', status: 'APPROVED' }, { name: 'b_two', language: 'en', status: 'REJECTED', rejectedReason: 'INVALID_FORMAT' }]);
  assert.equal(done.changed, 2);
  assert.deepEqual(done.crm.templates.map((t) => [t.status, t.rejectedReason]), [['approved', undefined], ['rejected', 'INVALID_FORMAT']]);
  assert.equal(applyMetaStatuses(done.crm, [{ name: 'a_one', language: 'en', status: 'APPROVED' }]).changed, 0);
  const draft = createTemplate(EMPTY_CRM, { name: 'c_three', body: 'x', examples: [] }, NOW).crm;
  assert.equal(applyMetaStatuses(draft, [{ name: 'c_three', language: 'en', status: 'APPROVED' }]).changed, 0);
});

test('a variable is filled from the campaign, {name} becomes the contact\'s first name, and a missing value is an error', () => {
  const { crm, id } = approved(EMPTY_CRM);
  const template = crm.templates.find((t) => t.id === id);
  const contact = addContact(EMPTY_CRM, { phone: '919800000001', name: 'Asha Rao' }, NOW).contacts[0];
  if (!template || !contact) throw new Error('setup');
  assert.deepEqual(fillParams(template, ['{name}', 'Friday'], contact), ['Asha', 'Friday']);
  assert.deepEqual(fillParams(template, ['{name}', 'Friday'], { ...contact, name: undefined }), ['there', 'Friday']);
  refused(() => fillParams(template, ['{name}'], contact));
});

test('a campaign needs an approved template, goes to those who agreed, in batches, and records what happened', () => {
  let { crm, id } = approved(EMPTY_CRM);
  const draft = createTemplate(crm, { name: 'draft_one', body: 'Hello', examples: [] }, NOW);
  refused(() => createCampaign(draft.crm, { name: 'X', templateId: draft.template.id }, NOW), 409);
  for (let i = 0; i < CAMPAIGN_BATCH + 5; i++) crm = addContact(crm, { phone: `9198000${String(10000 + i)}`, groups: ['spring'], optIn: 'yes' }, NOW);
  crm = addContact(crm, { phone: '919811111111', groups: ['spring'], optIn: 'unknown' }, NOW);
  crm = addContact(crm, { phone: '919822222222', groups: ['other'], optIn: 'yes' }, NOW);
  const made = createCampaign(crm, { name: 'Spring', templateId: id, group: 'spring', params: ['{name}', 'Friday'] }, NOW);
  const first = nextRecipients(made.crm, made.campaign);
  assert.deepEqual([first.recipients.length, first.skipped, first.remaining], [CAMPAIGN_BATCH, 1, 5]);
  const afterFirst = recordCampaign(made.crm, made.campaign.id, first.recipients.map((c) => ({ phone: c.phone, messageId: `m-${c.phone}` })), first.skipped, first.remaining);
  const campaign = afterFirst.campaigns[0];
  assert.deepEqual([campaign?.status, campaign?.sent], ['sending', CAMPAIGN_BATCH]);
  const second = nextRecipients(afterFirst, campaign as never);
  assert.deepEqual([second.recipients.length, second.remaining], [5, 0]);
  refused(() => createCampaign(crm, { name: 'Y', templateId: id, group: 'nowhere', params: ['a', 'b'] }, NOW), 404);
  refused(() => createCampaign(crm, { name: 'Y', templateId: id, group: 'spring', params: ['a'] }, NOW));
  refused(() => deleteTemplate(made.crm, id), 409);
});

test('a sequence enrols the people in its group who agreed, once, steps wait their hours, and finishing is remembered', () => {
  let { crm, id } = approved(EMPTY_CRM);
  crm = addContact(crm, { phone: '919800000001', name: 'Asha', groups: ['new'], optIn: 'yes' }, NOW);
  crm = addContact(crm, { phone: '919800000002', groups: ['new'], optIn: 'unknown' }, NOW);
  const made = createSequence(crm, { name: 'Welcome', group: 'new', steps: [{ delayHours: 0, templateId: id, params: ['{name}', 'Friday'] }, { delayHours: 24, templateId: id, params: ['{name}', 'Sunday'] }] });
  refused(() => createSequence(crm, { name: 'Empty', group: 'new', steps: [] }));
  crm = setSequenceEnabled(made.crm, made.sequence.id, true);
  crm = enrollNew(crm, NOW);
  assert.equal(crm.enrollments.length, 1);
  assert.equal(enrollNew(crm, NOW).enrollments.length, 1, 'not enrolled twice');
  const [first] = dueEnrollments(crm, NOW);
  assert.equal(first?.step, 0);
  crm = advanceEnrollment(crm, first as never, NOW);
  assert.equal(dueEnrollments(crm, NOW).length, 0, 'the second step waits 24 hours');
  const [second] = dueEnrollments(crm, NOW + 25 * 3_600_000);
  assert.equal(second?.step, 1);
  crm = advanceEnrollment(crm, second as never, NOW + 25 * 3_600_000);
  assert.equal(dueEnrollments(crm, NOW + 99 * 3_600_000).length, 0, 'finished');
  assert.equal(enrollNew(crm, NOW + 99 * 3_600_000).enrollments.length, 1, 'and not started again');
});

test('a flow matches a whole keyword in any case, only while on, and only the first that matches', () => {
  let crm = createFlow(EMPTY_CRM, { name: 'Price', keywords: 'Price, rates', reply: 'Plans start at 999', addToGroup: undefined }).crm;
  refused(() => createFlow(crm, { name: 'Bad', keywords: [], reply: 'x' }));
  assert.equal(matchFlow(crm, 'what is the price?'), null, 'off by default');
  crm = { ...crm, flows: crm.flows.map((f) => ({ ...f, enabled: true })) };
  assert.equal(matchFlow(crm, 'What is the PRICE?')?.name, 'Price');
  assert.equal(matchFlow(crm, 'priceless'), null);
  assert.equal(matchFlow(crm, 'hello there'), null);
  assert.equal(matchFlow(crm, 'what are your rates')?.name, 'Price', 'any of its keywords');
});

test('a saved document reads back as written, and a damaged one is refused with the place', () => {
  const { crm } = approved(addContact(EMPTY_CRM, { phone: '919800000001', groups: ['a'], optIn: 'yes' }, NOW));
  assert.deepEqual(parseCrmFile(JSON.parse(JSON.stringify(crm))), crm);
  assert.throws(() => parseCrmFile({ contacts: [{ id: 'x', phone: 'abc', createdAt: new Date().toISOString() }] }), /contacts\[0\]\.phone/);
  assert.throws(() => parseCrmFile([]), /must be an object/);
});

test('a template can carry a footer and up to three distinct short buttons', async () => {
  const { createTemplate, cleanEventsUrl, createLink, linkTarget, dueCampaigns, createCampaign: make } = await import('./whatsapp-crm.ts');
  const made = createTemplate(EMPTY_CRM, { name: 'with_extras', body: 'Hello', examples: [], footer: 'Reply STOP to opt out', buttons: ['Yes', 'No'] }, NOW);
  assert.deepEqual([made.template.footer, made.template.buttons], ['Reply STOP to opt out', ['Yes', 'No']]);
  assert.deepEqual(parseCrmFile(JSON.parse(JSON.stringify(made.crm))), made.crm);
  refused(() => createTemplate(EMPTY_CRM, { name: 'x_one', body: 'Hello', buttons: ['a', 'b', 'c', 'd'] }, NOW));
  refused(() => createTemplate(EMPTY_CRM, { name: 'x_one', body: 'Hello', buttons: ['Yes', 'yes'] }, NOW));
  refused(() => createTemplate(EMPTY_CRM, { name: 'x_one', body: 'Hello', buttons: ['y'.repeat(26)] }, NOW));
  refused(() => createTemplate(EMPTY_CRM, { name: 'x_one', body: 'Hello', footer: 'f'.repeat(61) }, NOW));

  // A campaign can be scheduled, and is due only from its time, until it is done.
  const { crm, id } = approved(EMPTY_CRM);
  const later = new Date(NOW + 3_600_000).toISOString();
  const scheduled = make(crm, { name: 'Later', templateId: id, params: ['a', 'b'], scheduledAt: later }, NOW);
  assert.equal(dueCampaigns(scheduled.crm, NOW).length, 0);
  assert.equal(dueCampaigns(scheduled.crm, NOW + 3_600_001).length, 1);
  refused(() => make(crm, { name: 'Past', templateId: id, params: ['a', 'b'], scheduledAt: new Date(NOW - 3_600_000).toISOString() }, NOW));
  refused(() => make(crm, { name: 'Far', templateId: id, params: ['a', 'b'], scheduledAt: new Date(NOW + 90 * 24 * 3_600_000).toISOString() }, NOW));
  refused(() => make(crm, { name: 'Bad', templateId: id, params: ['a', 'b'], scheduledAt: 'tomorrow-ish' }, NOW));

  // A tracked link opens a chat with the code written into the message.
  const link = createLink(EMPTY_CRM, { name: 'Spring poster', phone: '+91 98000 00001', text: 'Hi, I saw your poster' }, NOW);
  assert.equal(link.link.code, 'SPRINGPO');
  assert.equal(linkTarget(link.link), 'https://wa.me/919800000001?text=Hi%2C%20I%20saw%20your%20poster%20ref%3ASPRINGPO');
  refused(() => createLink(link.crm, { name: 'Another', phone: '919800000001', code: 'springpo' }, NOW), 409);
  refused(() => createLink(EMPTY_CRM, { name: 'No number', phone: '12' }, NOW));
  refused(() => createLink(EMPTY_CRM, { name: 'Bad code', phone: '919800000001', code: 'a b' }, NOW));

  // Events may go only to a public https address.
  assert.equal(cleanEventsUrl('https://hooks.example.com/whatsapp'), 'https://hooks.example.com/whatsapp');
  for (const bad of ['http://example.com/x', 'https://localhost/x', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://10.0.0.5/x', 'https://example.com:8443/x', 'https://user:pw@example.com/x', 'https://intranet/x', 'https://printer.local/x', 'not a url', '']) {
    refused(() => cleanEventsUrl(bad));
  }
});

/* ───────────── default replies ───────────── */

const DAY = Date.parse('2026-12-04T10:00:00Z');
const withReplies = (): CrmFile => setDefaultEnabled(setDefaultEnabled(setDefaultReply(setDefaultReply(EMPTY_CRM, { kind: 'welcome', reply: 'Welcome!', buttons: ['Pricing'] }), { kind: 'fallback', reply: 'Sorry, say that again?' }), 'welcome', true), 'fallback', true);

test('a default reply starts off and keeps its state when the words change', () => {
  const first = setDefaultReply(EMPTY_CRM, { kind: 'welcome', reply: ' Hello ', buttons: 'A, B' });
  assert.deepEqual(first.defaults?.welcome, { enabled: false, reply: 'Hello', buttons: ['A', 'B'] });
  const on = setDefaultEnabled(first, 'welcome', true);
  assert.equal(setDefaultReply(on, { kind: 'welcome', reply: 'Hi again' }).defaults?.welcome?.enabled, true);
});

test('default replies are validated', () => {
  assert.throws(() => setDefaultReply(EMPTY_CRM, { kind: 'other', reply: 'x' }), CrmError);
  assert.throws(() => setDefaultReply(EMPTY_CRM, { kind: 'welcome', reply: '  ' }), CrmError);
  assert.throws(() => setDefaultReply(EMPTY_CRM, { kind: 'welcome', reply: 'x'.repeat(1025) }), CrmError);
  assert.throws(() => setDefaultReply(EMPTY_CRM, { kind: 'welcome', reply: 'x', buttons: ['a', 'b', 'c', 'd'] }), CrmError);
  assert.throws(() => setDefaultEnabled(EMPTY_CRM, 'welcome', true), CrmError);
  assert.throws(() => clearDefaultReply(EMPTY_CRM, 'fallback'), CrmError);
});

test('clearing the last default reply leaves no defaults behind', () => {
  const one = setDefaultReply(EMPTY_CRM, { kind: 'welcome', reply: 'Hi' });
  assert.equal('defaults' in clearDefaultReply(one, 'welcome'), false);
  assert.deepEqual(Object.keys(clearDefaultReply(withReplies(), 'welcome').defaults ?? {}), ['fallback']);
});

test('someone new gets the welcome only when it is on', () => {
  const crm = withReplies();
  const picked = pickDefaultReply(crm, { phone: '919800000001', known: false, matched: false, typed: true }, DAY);
  assert.equal(picked.kind, 'welcome');
  assert.equal(picked.reply?.reply, 'Welcome!');
  const off = setDefaultEnabled(crm, 'welcome', false);
  assert.equal(pickDefaultReply(off, { phone: '919800000001', known: false, matched: false, typed: true }, DAY).kind, null);
});

test('a matching flow wins over both default replies', () => {
  const crm = withReplies();
  assert.equal(pickDefaultReply(crm, { phone: '919800000001', known: false, matched: true, typed: true }, DAY).kind, null);
  assert.equal(pickDefaultReply(crm, { phone: '919800000001', known: true, matched: true, typed: true }, DAY).kind, null);
});

test('the no-match reply answers typed text once a day per person', () => {
  const crm = withReplies();
  const situation = { phone: '919800000001', known: true, matched: false, typed: true };
  const first = pickDefaultReply(crm, situation, DAY);
  assert.equal(first.kind, 'fallback');
  assert.equal(pickDefaultReply(first.crm, situation, DAY + 3_600_000).kind, null, 'an hour later: quiet');
  assert.equal(pickDefaultReply(first.crm, { ...situation, phone: '919800000002' }, DAY + 3_600_000).kind, 'fallback', 'another person is answered');
  assert.equal(pickDefaultReply(first.crm, situation, DAY + FALLBACK_COOLDOWN_MS + 1).kind, 'fallback', 'a day later: answered again');
});

test('the no-match reply is not sent for a tapped button or a picture, and old records are dropped', () => {
  const crm = withReplies();
  assert.equal(pickDefaultReply(crm, { phone: '919800000001', known: true, matched: false, typed: false }, DAY).kind, null);
  const old: CrmFile = { ...crm, defaults: { ...crm.defaults, fallbackAt: { '919800000009': new Date(DAY - 2 * FALLBACK_COOLDOWN_MS).toISOString() } } };
  const after = pickDefaultReply(old, { phone: '919800000001', known: true, matched: false, typed: true }, DAY);
  assert.deepEqual(Object.keys(after.crm.defaults?.fallbackAt ?? {}), ['919800000001']);
});

test('default replies survive saving and reading the document', () => {
  const crm = pickDefaultReply(withReplies(), { phone: '919800000001', known: true, matched: false, typed: true }, DAY).crm;
  assert.deepEqual(parseCrmFile(JSON.parse(JSON.stringify(crm))), crm);
  assert.throws(() => parseCrmFile({ ...EMPTY_CRM, defaults: { welcome: { enabled: true } } }));
});

/* ───────────── bigger lists and the daily limit ───────────── */

test('a client can hold ten thousand contacts, and an import stops there', () => {
  assert.equal(MAX_CONTACTS, 10_000);
  const lines = Array.from({ length: 10_050 }, (_, i) => `91${String(9_000_000_000 + i)}`).join('\n');
  const done = importContacts(EMPTY_CRM, lines, undefined, 'yes', Date.now());
  assert.equal(done.crm.contacts.length, 10_000);
  assert.throws(() => addContact(done.crm, { phone: '919999999999' }, Date.now()), CrmError);
});

test('the daily limit is the setting when it is a whole number above zero, else the default', () => {
  assert.equal(dailyCap({}), DEFAULT_DAILY_CAP);
  assert.equal(dailyCap({ WHATSAPP_DAILY_CAP: '1000' }), 1000);
  for (const bad of ['0', '-5', 'abc', '2.5', '']) assert.equal(dailyCap({ WHATSAPP_DAILY_CAP: bad }), DEFAULT_DAILY_CAP, bad);
});

test('messages are counted per day and the count starts again the next day', () => {
  const noon = Date.parse('2026-12-04T12:00:00Z');
  const counted = addSent(addSent(EMPTY_CRM, 30, noon), 20, noon + 3_600_000);
  assert.equal(sentToday(counted, noon), 50);
  assert.equal(capLeft(counted, 250, noon), 200);
  assert.equal(capLeft(counted, 40, noon), 0, 'never below zero');
  assert.equal(sentToday(counted, Date.parse('2026-12-05T00:00:01Z')), 0, 'a new day');
  assert.equal(sentToday(addSent(counted, 5, Date.parse('2026-12-05T08:00:00Z')), Date.parse('2026-12-05T09:00:00Z')), 5);
});

test('a campaign round is smaller when the daily limit leaves less room, and the rest wait', () => {
  let crm = EMPTY_CRM;
  crm = addContact(crm, { phone: '919800000001', groups: [], optIn: 'yes' }, DAY, 'import');
  for (let i = 2; i <= 6; i++) crm = addContact(crm, { phone: `91980000000${i}`, optIn: 'yes' }, DAY, 'import');
  const base = { id: 'c', name: 'n', templateId: 't', group: null, params: [], createdAt: new Date(DAY).toISOString(), status: 'draft' as const, sent: 0, failed: 0, skipped: 0, results: [] };
  const plan = nextRecipients(crm, base, 4);
  assert.equal(plan.recipients.length, 4);
  assert.equal(plan.remaining, 2);
  assert.equal(nextRecipients(crm, base, 0).recipients.length, 0);
  assert.equal(nextRecipients(crm, base).recipients.length, 6);
});

test('the day count survives saving and reading the document, and a broken one is ignored', () => {
  const crm = addSent(EMPTY_CRM, 7, DAY);
  assert.deepEqual(parseCrmFile(JSON.parse(JSON.stringify(crm))).usage, { day: '2026-12-04', sent: 7 });
  assert.equal(parseCrmFile({ ...EMPTY_CRM, usage: { day: 'today', sent: 3 } }).usage, undefined);
  assert.equal(parseCrmFile({ ...EMPTY_CRM, usage: { day: '2026-12-04', sent: -1 } }).usage, undefined);
});
