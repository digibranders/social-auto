/** Joining by contact changes, editing, removing, waiting for delivery, the extra variables and the report's numbers. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addContact,
  advanceEnrollment,
  compactSequenceLog,
  createSequence,
  createTemplate,
  CrmError,
  deliveryCheck,
  EMPTY_CRM,
  enrollChanged,
  enrollNew,
  parseCrmFile,
  recordSequenceSend,
  removeFromSequence,
  sequenceReport,
  setSequenceEnabled,
  setTemplateStatus,
  updateSequence,
  type CrmFile,
} from './whatsapp-crm.ts';

const NOW = Date.parse('2026-12-10T10:00:00.000Z');
const at = (ms: number): string => new Date(NOW + ms).toISOString();

function book(more: Record<string, unknown> = {}): { crm: CrmFile; id: string; templateId: string } {
  const withAsha = addContact(EMPTY_CRM, { phone: '919800000001', name: 'Asha', optIn: 'yes', tags: ['new-signup'] }, NOW - 1000);
  const made = createTemplate(withAsha, { name: 'hello', body: 'Hi {{1}}, welcome.', examples: ['Asha'] }, NOW);
  const approved = setTemplateStatus(made.crm, made.template.id, 'approved');
  const sequence = createSequence(approved, { name: 'S', trigger: 'newContact', steps: [{ delayHours: 0, templateId: made.template.id, params: ['$first_name'] }, { delayHours: 24, templateId: made.template.id, params: ['$company'], fallbacks: { company: 'you' } }], ...more }, NOW);
  return { crm: sequence.crm, id: sequence.sequence.id, templateId: made.template.id };
}

test('a contact rule with conditions joins people by what changed, not by who is there', () => {
  const made = book({ on: 'both', conditions: [{ field: 'tags', op: 'contains', value: 'signup' }] });
  const on = setSequenceEnabled(made.crm, made.id, true, NOW);
  assert.equal(enrollNew(on, NOW).enrollments.length, 0);
  const contactId = on.contacts[0]!.id;
  const joined = enrollChanged(on, made.id, [{ contactId, kind: 'update' }], NOW);
  assert.equal(joined.enrollments.length, 1);
  assert.equal(enrollChanged(joined, made.id, [{ contactId, kind: 'update' }], NOW).enrollments.length, 1);
  const read = parseCrmFile(JSON.parse(JSON.stringify(joined))).sequences[0]!;
  assert.deepEqual([read.on, read.conditions?.length, read.enabledAt], ['both', 1, at(0)]);
});

test('a sequence is changed only while it is off, and keeps who it is for', () => {
  const made = book();
  const input = { name: 'Renamed', steps: [{ delayHours: 1, templateId: made.templateId, params: ['x'] }], waitForDelivery: true };
  const changed = updateSequence(made.crm, made.id, input).sequences[0]!;
  assert.deepEqual([changed.name, changed.trigger, changed.steps.length, changed.waitForDelivery], ['Renamed', 'newContact', 1, true]);
  assert.throws(() => updateSequence(setSequenceEnabled(made.crm, made.id, true, NOW), made.id, input), CrmError);
});

test('a removed person stays out, and a step waits for delivery for two days at most', () => {
  const made = book({ waitForDelivery: true });
  const on = enrollChanged(setSequenceEnabled(made.crm, made.id, true, NOW), made.id, [{ contactId: made.crm.contacts[0]!.id, kind: 'create' }], NOW);
  // A rule without conditions or "changed" still joins by createdAt, so enrol that way.
  const joined = on.enrollments.length ? on : { ...on, enrollments: [{ contactId: on.contacts[0]!.id, sequenceId: made.id, step: 0, nextAt: at(0) }] };
  const sent = advanceEnrollment(joined, joined.enrollments[0]!, NOW, 'wamid.1');
  const sequence = sent.sequences[0]!;
  const waiting = sent.enrollments[0]!;
  assert.equal(deliveryCheck(sequence, waiting, 'sent', NOW + 3_600_000), 'wait');
  assert.equal(deliveryCheck(sequence, waiting, 'read', NOW + 3_600_000), 'go');
  assert.equal(deliveryCheck(sequence, waiting, 'sent', NOW + 48 * 3_600_000), 'give-up');
  assert.equal(deliveryCheck(sequence, waiting, 'failed', NOW), 'give-up');
  assert.equal(removeFromSequence(sent, made.id, '919800000001').enrollments[0]!.exit?.why, 'removed');
});

test('the report counts replies, taps and failures by step, and old sends stay counted after compaction', () => {
  const made = book();
  const contactId = made.crm.contacts[0]!.id;
  let crm = recordSequenceSend(made.crm, { sequenceId: made.id, contactId, phone: '919800000001', step: 0, at: at(0), messageId: 'm1' });
  crm = recordSequenceSend(crm, { sequenceId: made.id, contactId, phone: '919800000001', step: 1, at: at(7_200_000), error: 'Meta did not accept this one' });
  const report = sequenceReport(crm, made.id, new Map([['m1', 'read']]), [{ contact: '919800000001', at: at(60_000), type: 'button', replyTo: 'm1' }]);
  assert.deepEqual([report.steps[0]!.sent, report.steps[0]!.read, report.steps[0]!.replied, report.steps[0]!.clicked, report.steps[1]!.failed], [1, 1, 1, 1, 1]);
  assert.equal(report.series.length, 2);
  const compacted = compactSequenceLog(crm, new Map([['m1', 'read']]), 1);
  assert.equal(compacted.sequenceLog?.length, 1);
  assert.equal(sequenceReport(compacted, made.id, new Map()).steps[0]!.read, 1);
});
