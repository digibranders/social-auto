import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addContact,
  createSequence,
  createTemplate,
  dueEnrollments,
  EMPTY_CRM,
  enrollNew,
  exitOnReply,
  inSendWindow,
  optWordOf,
  parseCrmFile,
  recordSequenceSend,
  advanceEnrollment,
  sequenceReport,
  setSequenceEnabled,
  setTemplateStatus,
  setWorkspaceSettings,
  stopContact,
  CrmError,
  type CrmFile,
} from './whatsapp-crm.ts';

const NOW = Date.parse('2026-12-10T10:00:00.000Z'); // Thursday, 15:30 in India
const refused = (fn: () => unknown) => assert.throws(fn, (e) => e instanceof CrmError);

function book(): { crm: CrmFile; templateId: string } {
  let crm = addContact(EMPTY_CRM, { phone: '919800000001', name: 'Asha', groups: ['new'], optIn: 'yes' }, NOW - 1000);
  crm = addContact(crm, { phone: '919800000002', name: 'Ravi', optIn: 'unknown' }, NOW - 1000);
  const made = createTemplate(crm, { name: 'hello', body: 'Hi {{1}}, welcome.', examples: ['Asha'] }, NOW);
  return { crm: setTemplateStatus(made.crm, made.template.id, 'approved'), templateId: made.template.id };
}
const step = (templateId: string, more: Record<string, unknown> = {}) => ({ delayHours: 0, templateId, params: ['$first_name'], ...more });

test('a fixed list enrols the chosen numbers at launch, adds unknown ones as contacts and, by default, only those who agreed', () => {
  const { crm, templateId } = book();
  const made = createSequence(crm, { name: 'List', trigger: 'list', phones: ['919800000001', '919800000002', '919800000009'], steps: [step(templateId)] }, NOW);
  assert.equal(made.crm.contacts.length, 3);
  const on = enrollNew(setSequenceEnabled(made.crm, made.sequence.id, true, NOW), NOW);
  assert.equal(on.enrollments.length, 1);
  const open = createSequence(crm, { name: 'Open', trigger: 'list', phones: ['919800000001', '919800000002'], optedInOnly: false, steps: [step(templateId)] }, NOW);
  assert.equal(enrollNew(setSequenceEnabled(open.crm, open.sequence.id, true, NOW), NOW).enrollments.length, 2);
});

test('the new contact rule takes only contacts added after the switch on', () => {
  const { crm, templateId } = book();
  const made = createSequence(crm, { name: 'Fresh', trigger: 'newContact', steps: [step(templateId)] }, NOW);
  let on = enrollNew(setSequenceEnabled(made.crm, made.sequence.id, true, NOW), NOW);
  assert.equal(on.enrollments.length, 0);
  on = enrollNew(addContact(on, { phone: '919800000003', optIn: 'yes' }, NOW + 5000), NOW + 6000);
  assert.equal(on.enrollments.length, 1);
});

test('a new sequence has at most 7 steps, delays of up to 30 days, minutes allowed, and checked fallbacks and window', () => {
  const { crm, templateId } = book();
  const make = (more: Record<string, unknown>) => createSequence(crm, { name: 'S', group: 'new', steps: [step(templateId)], ...more }, NOW);
  refused(() => make({ steps: Array.from({ length: 8 }, () => step(templateId)) }));
  refused(() => make({ steps: [step(templateId, { delayHours: 721 })] }));
  refused(() => make({ window: { days: [], from: '09:00', to: '21:00' } }));
  refused(() => make({ window: { days: [1], from: '09:00', to: '09:10' } }));
  refused(() => make({ description: 'x'.repeat(501) }));
  const kept = make({ steps: [step(templateId, { delayHours: undefined, delayMinutes: 30, fallbacks: { first_name: 'there' } })], window: { days: [4, 1, 1], from: '09:00', to: '21:00' }, stopOnReply: true, description: 'hi' }).sequence;
  assert.equal(kept.steps[0]?.delayHours, 0.5);
  assert.deepEqual(kept.steps[0]?.fallbacks, { first_name: 'there' });
  assert.deepEqual(kept.window, { days: [1, 4], from: '09:00', to: '21:00' });
});

test('every stored field survives a read, and a sequence saved before them reads as it was', () => {
  const { crm, templateId } = book();
  const made = createSequence(crm, { name: 'S', group: 'new', description: 'd', stopOnReply: true, optedInOnly: false, window: { days: [1], from: '09:00', to: '21:00' }, steps: [step(templateId, { fallbacks: { first_name: 'x' } })] }, NOW);
  let next = enrollNew(setSequenceEnabled(made.crm, made.sequence.id, true, NOW), NOW);
  const enrollment = next.enrollments[0]!;
  next = recordSequenceSend(next, { sequenceId: made.sequence.id, contactId: enrollment.contactId, phone: '919800000001', step: 0, at: new Date(NOW).toISOString(), messageId: 'wamid.1' });
  next = advanceEnrollment(next, enrollment, NOW);
  next = setWorkspaceSettings(next, { optOutWords: ['Cancel'], timezone: 'Europe/London' });
  const read = parseCrmFile(JSON.parse(JSON.stringify(next)));
  assert.deepEqual(read.sequences, next.sequences);
  assert.deepEqual(read.enrollments, next.enrollments);
  assert.deepEqual(read.sequenceLog, next.sequenceLog);
  assert.deepEqual(read.settings, next.settings);
  const list = createSequence(crm, { name: 'L', trigger: 'list', phones: ['919800000001'], steps: [step(templateId)] }, NOW);
  assert.deepEqual(parseCrmFile(JSON.parse(JSON.stringify(list.crm))).sequences, list.crm.sequences);
  const old = parseCrmFile({ sequences: [{ id: 'a', name: 'Old', enabled: true, group: 'new', steps: Array.from({ length: 9 }, () => ({ delayHours: 24, templateId: 't', params: [] })) }], enrollments: [{ contactId: 'c', sequenceId: 'a', step: 2, nextAt: new Date(NOW).toISOString() }] });
  assert.deepEqual(old.sequences[0], { id: 'a', name: 'Old', enabled: true, group: 'new', steps: Array.from({ length: 9 }, () => ({ delayHours: 24, templateId: 't', params: [] })) });
  assert.deepEqual(old.enrollments[0], { contactId: 'c', sequenceId: 'a', step: 2, nextAt: new Date(NOW).toISOString() });
});

test('the send window is read in the workspace time zone', () => {
  const window = { days: [4], from: '09:00', to: '16:00' };
  assert.equal(inSendWindow(undefined, 'Asia/Kolkata', NOW), true);
  assert.equal(inSendWindow(window, 'Asia/Kolkata', NOW), true);
  assert.equal(inSendWindow(window, 'Asia/Tokyo', NOW), false);
  assert.equal(inSendWindow({ ...window, days: [5] }, 'Asia/Kolkata', NOW), false);
});

test('a reply ends a sequence that stops on reply, once something was sent, and STOP is remembered as the reason', () => {
  const { crm, templateId } = book();
  const made = createSequence(crm, { name: 'S', group: 'new', stopOnReply: true, steps: [step(templateId), step(templateId, { delayHours: 24 })] }, NOW);
  let next = enrollNew(setSequenceEnabled(made.crm, made.sequence.id, true, NOW), NOW);
  assert.equal(exitOnReply(next, '919800000001'), next, 'nothing sent yet, so nothing to reply to');
  next = advanceEnrollment(next, next.enrollments[0]!, NOW);
  const replied = exitOnReply(next, '919800000001');
  assert.deepEqual(replied.enrollments[0]?.exit, { why: 'replied', step: 1 });
  assert.equal(dueEnrollments(replied, NOW + 48 * 3_600_000).length, 0);
  assert.deepEqual(stopContact(next, '919800000001', NOW).enrollments[0]?.exit, { why: 'stopped', step: 1 });
});

test('opt-out words are editable, matched whole after trimming without case, STOP always counts, and at most 20', () => {
  assert.equal(optWordOf(' Cancel ', 'text', ['cancel']), 'stop');
  assert.equal(optWordOf('cancel my order', 'text', ['cancel']), null);
  assert.equal(optWordOf('STOP', 'text', ['cancel']), 'stop');
  assert.equal(optWordOf('unsubscribe', 'text', ['cancel']), null);
  assert.equal(optWordOf('unsubscribe', 'text'), 'stop');
  refused(() => setWorkspaceSettings(EMPTY_CRM, { optOutWords: Array.from({ length: 21 }, (_, i) => `w${i}`) }));
  refused(() => setWorkspaceSettings(EMPTY_CRM, { optOutWords: ['start'] }));
  refused(() => setWorkspaceSettings(EMPTY_CRM, { timezone: 'Mars/Olympus' }));
  assert.deepEqual(setWorkspaceSettings(EMPTY_CRM, { optOutWords: [' Cancel ', 'cancel', ''] }).settings, { optOutWords: ['stop', 'cancel'] });
});

test('the report counts each step and lists who is where', () => {
  const { crm, templateId } = book();
  const made = createSequence(crm, { name: 'S', group: 'new', steps: [step(templateId), step(templateId, { delayHours: 24 })] }, NOW);
  let next = enrollNew(setSequenceEnabled(made.crm, made.sequence.id, true, NOW), NOW);
  const enrollment = next.enrollments[0]!;
  next = recordSequenceSend(next, { sequenceId: made.sequence.id, contactId: enrollment.contactId, phone: '919800000001', step: 0, at: new Date(NOW).toISOString(), messageId: 'wamid.1' });
  next = advanceEnrollment(next, enrollment, NOW);
  const report = sequenceReport(next, made.sequence.id, new Map([['wamid.1', 'read']]));
  assert.equal(report.enrolled, 1);
  assert.deepEqual(report.steps, [{ waiting: 0, sent: 1, failed: 0, delivered: 1, read: 1, replied: 0, clicked: 0, exited: 0 }, { waiting: 1, sent: 0, failed: 0, delivered: 0, read: 0, replied: 0, clicked: 0, exited: 0 }]);
  assert.equal(report.people[0]?.status, 'active');
  assert.equal(report.activity[0]?.status, 'read');
});
