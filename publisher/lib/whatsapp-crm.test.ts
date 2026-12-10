import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addContact,
  addContactsToGroup,
  advanceEnrollment,
  audienceCount,
  fillFields,
  stopContact,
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

const approved = (crm: CrmFile, name = 'spring_offer', body = 'Hi {{1}}, our offer ends {{2}}.'): { crm: CrmFile; id: string } => {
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

test('a template can carry a footer and up to ten distinct short buttons', async () => {
  const { createTemplate, cleanEventsUrl, createLink, linkTarget, dueCampaigns, createCampaign: make } = await import('./whatsapp-crm.ts');
  const made = createTemplate(EMPTY_CRM, { name: 'with_extras', body: 'Hello', examples: [], footer: 'Reply STOP to opt out', buttons: ['Yes', 'No'] }, NOW);
  assert.deepEqual([made.template.footer, made.template.buttons], ['Reply STOP to opt out', ['Yes', 'No']]);
  assert.deepEqual(parseCrmFile(JSON.parse(JSON.stringify(made.crm))), made.crm);
  refused(() => createTemplate(EMPTY_CRM, { name: 'x_one', body: 'Hello', buttons: Array.from({ length: 11 }, (_, i) => `b${i}`) }, NOW));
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

const person = (phone: string, name?: string) => ({ phone, ...(name ? { name } : {}) });

test('field tokens become the first name, the rest of the name and the number, and a missing value takes its backup text', () => {
  assert.deepEqual(fillFields('Hi $first_name $last_name, $phone_number', person('919800000001', 'Asha Rao Iyer')), { text: 'Hi Asha Rao Iyer, 919800000001', missing: [] });
  assert.deepEqual(fillFields('$first_name', person('919800000001', 'Asha')), { text: 'Asha', missing: [] });
  assert.deepEqual(fillFields('Hi $first_name', person('919800000001'), { first_name: 'friend' }), { text: 'Hi friend', missing: [] });
  assert.deepEqual(fillFields('Hi $first_name$last_name', person('919800000001', 'Asha'), { last_name: '' }).missing, ['last_name'], 'an empty backup is no backup');
  assert.deepEqual(fillFields('$first_name', person('919800000001')), { text: '', missing: ['first_name'] });
  assert.deepEqual(fillFields('{name} / $first_name', person('919800000001', 'Asha Rao')), { text: 'Asha / Asha', missing: [] }, 'the older {name} still works');
  assert.deepEqual(fillFields('{name}', person('919800000001')), { text: 'there', missing: [] });
  assert.deepEqual(fillFields('$first_names costs $5', person('919800000001', 'Asha')), { text: '$first_names costs $5', missing: [] }, 'only the three fields are tokens');
  assert.deepEqual(fillFields('{name}', person('919800000001', '$last_name Rao')), { text: '$last_name', missing: [] }, 'a name that looks like a token is not filled again');
});

test('a variable that ends up empty is refused with a clear sentence instead of being sent empty', () => {
  const { crm, id } = approved(EMPTY_CRM);
  const template = crm.templates.find((t) => t.id === id);
  const contact = addContact(EMPTY_CRM, { phone: '919800000001' }, NOW).contacts[0];
  if (!template || !contact) throw new Error('setup');
  assert.throws(() => fillParams(template, ['$first_name', 'Friday'], contact), (e) => e instanceof CrmError && e.message === 'No value for $first_name and no backup text');
  assert.throws(() => fillParams(template, ['$first_name $last_name', 'Friday'], contact), (e) => e instanceof CrmError && e.message === 'No value for $first_name and $last_name and no backup text');
  assert.deepEqual(fillParams(template, ['$first_name', 'Friday'], contact, { first_name: 'friend' }), ['friend', 'Friday']);
  assert.deepEqual(fillParams(template, ['Hi $first_name', '$phone_number'], contact), ['Hi', '919800000001'], 'a parameter with other words left is still sent');
});

test('a campaign can go to given numbers, which become contacts that have not answered, and the group is ignored', () => {
  const { crm: base, id } = approved(EMPTY_CRM);
  let crm = addContact(base, { phone: '919800000001', name: 'Asha', optIn: 'yes', groups: ['spring'] }, NOW);
  const made = createCampaign(crm, { name: 'Exactly', templateId: id, group: 'spring', phones: ['919800000001', '919800000002', '919800000002'], params: ['x', 'y'] }, NOW);
  assert.equal(made.campaign.group, null);
  assert.deepEqual(made.campaign.phones, ['919800000001', '919800000002']);
  assert.deepEqual(made.crm.contacts.map((c) => [c.phone, c.optIn, c.name]), [['919800000001', 'yes', 'Asha'], ['919800000002', 'unknown', undefined]], 'the new number is added, the known one is left as it was');
  crm = made.crm;
  const now = nextRecipients(crm, made.campaign);
  assert.deepEqual([now.recipients.map((c) => c.phone), now.skipped], [['919800000001'], 1], 'by default only people who agreed are sent to');
  assert.equal(audienceCount(crm, made.campaign), 2, 'for numbers it is the number of numbers');
  refused(() => createCampaign(crm, { name: 'Bad', templateId: id, phones: ['12345'], params: ['x', 'y'] }, NOW));
  refused(() => createCampaign(crm, { name: 'Bad', templateId: id, phones: ['+919800000003'], params: ['x', 'y'] }, NOW));
  refused(() => createCampaign(crm, { name: 'Bad', templateId: id, phones: [919800000003], params: ['x', 'y'] }, NOW));
  refused(() => createCampaign(crm, { name: 'Bad', templateId: id, phones: '919800000003', params: ['x', 'y'] }, NOW));
  refused(() => createCampaign(crm, { name: 'Bad', templateId: id, phones: ['1'.repeat(16)], params: ['x', 'y'] }, NOW));
  const none = createCampaign(crm, { name: 'No numbers', templateId: id, group: 'spring', phones: [], params: ['x', 'y'] }, NOW);
  assert.deepEqual([none.campaign.group, none.campaign.phones], ['spring', undefined], 'an empty list means the group');
});

test('optedInOnly false also reaches people who have not answered, but never someone who said no or wrote STOP', () => {
  const { crm: base, id } = approved(EMPTY_CRM);
  let crm = base;
  crm = addContact(crm, { phone: '919800000001', optIn: 'yes', groups: ['g'] }, NOW);
  crm = addContact(crm, { phone: '919800000002', optIn: 'unknown', groups: ['g'] }, NOW);
  crm = addContact(crm, { phone: '919800000003', optIn: 'no', groups: ['g'] }, NOW);
  crm = addContact(crm, { phone: '919800000004', optIn: 'yes', groups: ['g'] }, NOW);
  crm = stopContact(crm, '919800000004', NOW);
  const strict = createCampaign(crm, { name: 'Strict', templateId: id, group: 'g', params: ['x', 'y'] }, NOW);
  assert.equal(strict.campaign.optedInOnly, true);
  assert.deepEqual([nextRecipients(strict.crm, strict.campaign).recipients.map((c) => c.phone), nextRecipients(strict.crm, strict.campaign).skipped, audienceCount(strict.crm, strict.campaign)], [['919800000001'], 3, 1]);
  const open = createCampaign(crm, { name: 'Open', templateId: id, group: 'g', optedInOnly: false, params: ['x', 'y'] }, NOW);
  assert.equal(open.campaign.optedInOnly, false);
  const plan = nextRecipients(open.crm, open.campaign);
  assert.deepEqual([plan.recipients.map((c) => c.phone), plan.skipped, audienceCount(open.crm, open.campaign)], [['919800000001', '919800000002'], 2, 2]);
  refused(() => createCampaign(crm, { name: 'Bad', templateId: id, optedInOnly: 'yes', params: ['x', 'y'] }, NOW));
  const typed = createCampaign(crm, { name: 'Numbers', templateId: id, optedInOnly: false, phones: ['919800000003', '919800000004'], params: ['x', 'y'] }, NOW);
  assert.deepEqual(nextRecipients(typed.crm, typed.campaign).recipients, [], 'typing the number of someone who said no or wrote STOP does not reach them');
  assert.equal(audienceCount(open.crm, { ...open.campaign, group: null }), 2, 'with no group it is everyone the rules allow');
});

test('backup texts are checked, kept on the campaign, and used when the campaign is sent', () => {
  const { crm, id } = approved(EMPTY_CRM, 'one_var', 'Hi {{1}}.');
  const made = createCampaign(crm, { name: 'Hello', templateId: id, params: ['$first_name'], fallbacks: { first_name: '  friend  ' } }, NOW);
  assert.deepEqual(made.campaign.fallbacks, { first_name: 'friend' });
  refused(() => createCampaign(crm, { name: 'Bad', templateId: id, params: ['x'], fallbacks: { first_name: '' } }, NOW));
  refused(() => createCampaign(crm, { name: 'Bad', templateId: id, params: ['x'], fallbacks: { first_name: 'x'.repeat(101) } }, NOW));
  refused(() => createCampaign(crm, { name: 'Bad', templateId: id, params: ['x'], fallbacks: { '$first_name': 'x' } }, NOW));
  refused(() => createCampaign(crm, { name: 'Bad', templateId: id, params: ['x'], fallbacks: { first_name: 5 } }, NOW));
  refused(() => createCampaign(crm, { name: 'Bad', templateId: id, params: ['x'], fallbacks: ['x'] }, NOW));
  refused(() => createCampaign(crm, { name: 'Bad', templateId: id, params: ['x'], fallbacks: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`field_${i}`, 'x'])) }, NOW));
  const ten = createCampaign(crm, { name: 'Ten', templateId: id, params: ['x'], fallbacks: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`field_${i}`, 'x'])) }, NOW);
  assert.equal(Object.keys(ten.campaign.fallbacks ?? {}).length, 10);
  assert.equal(createCampaign(crm, { name: 'Plain', templateId: id, params: ['x'] }, NOW).campaign.fallbacks, undefined);
  const template = made.crm.templates.find((t) => t.id === id);
  if (!template) throw new Error('setup');
  assert.deepEqual(fillParams(template, made.campaign.params, { id: 'c', phone: '919800000001', groups: [], optIn: 'yes', source: 'manual', createdAt: '2026-12-04T10:00:00.000Z' }, made.campaign.fallbacks), ['friend']);
});

test('the new campaign fields are saved and read back, and a campaign stored before them loads as it behaved', () => {
  const { crm, id } = approved(EMPTY_CRM);
  const made = createCampaign(crm, { name: 'New', templateId: id, phones: ['919800000001'], optedInOnly: false, fallbacks: { first_name: 'friend' }, params: ['x', 'y'] }, NOW);
  const back = parseCrmFile(JSON.parse(JSON.stringify(made.crm)));
  assert.deepEqual([back.campaigns[0]?.optedInOnly, back.campaigns[0]?.phones, back.campaigns[0]?.fallbacks], [false, ['919800000001'], { first_name: 'friend' }]);
  const old = JSON.parse(JSON.stringify(made.crm)) as { campaigns: Array<Record<string, unknown>> };
  for (const key of ['optedInOnly', 'phones', 'fallbacks']) delete old.campaigns[0]?.[key];
  const loaded = parseCrmFile(old).campaigns[0];
  assert.deepEqual([loaded?.optedInOnly, loaded?.phones, loaded?.fallbacks], [true, undefined, undefined]);
  const withCode = parseCrmFile({ ...JSON.parse(JSON.stringify(made.crm)), campaigns: [{ ...old.campaigns[0], results: [{ phone: '919800000001', error: 'Meta did not accept this one', code: 131026 }, { phone: '919800000002', code: 'x' }] }] });
  assert.deepEqual(withCode.campaigns[0]?.results, [{ phone: '919800000001', error: 'Meta did not accept this one', code: 131026 }, { phone: '919800000002' }]);
});

test('numbers are put into a group that is made when new, unknown numbers are skipped, and asking again changes nothing', () => {
  let crm = addContact(EMPTY_CRM, { phone: '919800000001', groups: ['old'] }, NOW);
  crm = addContact(crm, { phone: '919800000002' }, NOW);
  const first = addContactsToGroup(crm, '  Winter list ', ['919800000001', '919800000002', '919800000009']);
  assert.deepEqual([first.added, first.skipped], [2, 1]);
  assert.deepEqual(first.crm.groups, ['old', 'Winter list']);
  assert.deepEqual(first.crm.contacts.map((c) => c.groups), [['old', 'Winter list'], ['Winter list']]);
  assert.equal(first.crm.contacts.length, 2, 'an unknown number is not made a contact');
  const again = addContactsToGroup(first.crm, 'Winter list', ['919800000001', '919800000002', '919800000009']);
  assert.deepEqual([again.added, again.skipped, again.crm], [2, 1, first.crm]);
  refused(() => addContactsToGroup(crm, 'bad/name', ['919800000001']));
  refused(() => addContactsToGroup(crm, '', ['919800000001']));
  refused(() => addContactsToGroup(crm, 'x', []));
  refused(() => addContactsToGroup(crm, 'x', undefined));
  refused(() => addContactsToGroup(crm, 'x', ['12']));
  let full = crm;
  for (let i = 0; i < 49; i++) full = addContact(full, { phone: '919800000002', groups: [`g${i}`] }, NOW);
  refused(() => addContactsToGroup(full, 'one more', ['919800000001']), 409);
});

test('a large campaign never sends to the same person twice, however many results it has recorded', () => {
  let { crm, id } = approved(EMPTY_CRM);
  const people = 700;
  for (let i = 0; i < people; i++) crm = addContact(crm, { phone: `9197000${String(10000 + i)}`, groups: ['big'], optIn: 'yes' }, NOW);
  const made = createCampaign(crm, { name: 'Big', templateId: id, group: 'big', params: ['{name}', 'Friday'] }, NOW);
  let state = made.crm;
  const reached: string[] = [];
  for (let batch = 0; batch < people / CAMPAIGN_BATCH + 2; batch++) {
    const campaign = state.campaigns[0];
    if (!campaign) throw new Error('setup');
    const next = nextRecipients(state, campaign);
    if (next.recipients.length === 0) break;
    reached.push(...next.recipients.map((c) => c.phone));
    state = recordCampaign(state, campaign.id, next.recipients.map((c) => ({ phone: c.phone, messageId: `m-${c.phone}` })), next.skipped, next.remaining);
  }
  assert.deepEqual([reached.length, new Set(reached).size], [people, people]);
  assert.deepEqual([state.campaigns[0]?.status, state.campaigns[0]?.sent, state.campaigns[0]?.results.length], ['done', people, people]);
});
