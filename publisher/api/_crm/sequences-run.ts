/** Sending the sequence steps that are due. Called by the timer every 15 minutes and by "Send due messages now". */
import { describeError } from '../../lib/http.js';
import { loadFlowSessions, loadWhatsApp, loadWhatsAppCrm } from '../../lib/store.js';
import { contactChanges } from '../../lib/whatsapp-flow-conditions.js';
import { changeSessions } from '../../lib/whatsapp-flows-run.js';
import {
  addSent,
  advanceEnrollment,
  bulkLeft,
  compactSequenceLog,
  deliveryCheck,
  enrollChanged,
  leaveSequence,
  watchesContacts,
  CrmError,
  dailyCap,
  dueEnrollments,
  enrollNew,
  fillParams,
  inSendWindow,
  mayReceive,
  recordSequenceSend,
  templateById,
  timezoneOf,
  type SequenceSend,
} from '../../lib/whatsapp-crm.js';
import { automationExtras } from '../../lib/whatsapp-files.js';
import { sendAndKeep } from '../../lib/whatsapp-keep.js';
import { renderTemplate } from '../../lib/whatsapp-template-shape.js';
import { isTokenError, sendTemplate, type WhatsAppConfig } from '../../lib/whatsapp.js';
import { changeCrm } from './change-crm.js';

/** Enrols the people added or changed since the last look, for the sequences that start that way. */
async function enrollFromChanges(brand: string, now: number): Promise<void> {
  const { file: crm } = await loadWhatsAppCrm(brand);
  for (const sequence of crm.sequences) {
    if (!sequence.enabled || !sequence.enabledAt || !watchesContacts(sequence)) continue;
    const key = `sequence:${sequence.id}`;
    const { events, watch } = contactChanges(crm.contacts, (await loadFlowSessions(brand)).file.watch?.[key], sequence.enabledAt);
    if (events.length) await changeCrm(brand, (current) => ({ crm: enrollChanged(current, sequence.id, events, now), extra: null }));
    // Remembered only after they are in, so a failure here is tried again; joining twice is not possible.
    await changeSessions(brand, (file) => ({ ...file, watch: { ...file.watch, [key]: watch } }));
  }
}

/** What Meta last said about each message, by its id. */
const deliveries = async (): Promise<Map<string, string>> => new Map((await loadWhatsApp()).file.messages.flatMap((m): [string, string][] => (m.status ? [[m.id, m.status]] : [])));

/** A run for a client that is already going: a second one would send the same steps again. */
const running = new Set<string>();

/** Sends the due steps. Contacts who became eligible since the last run are enrolled first. */
export async function runSequences(brand: string, config: WhatsAppConfig, now: number): Promise<{ sent: number; failed: number }> {
  if (running.has(brand)) return { sent: 0, failed: 0 };
  running.add(brand);
  try {
    return await sendDue(brand, config, now);
  } finally {
    running.delete(brand);
  }
}

async function sendDue(brand: string, config: WhatsAppConfig, now: number): Promise<{ sent: number; failed: number }> {
  await enrollFromChanges(brand, now);
  await changeCrm(brand, (crm) => ({ crm: enrollNew(crm, now), extra: null }));
  const { file: start } = await loadWhatsAppCrm(brand);
  let sent = 0;
  let failed = 0;
  let room = bulkLeft(start, dailyCap(process.env, start.metaLimit), now);
  const delivery = await deliveries();
  for (const due of dueEnrollments(start, now)) {
    if (room <= 0) break; // the day's limit is reached: what is still due waits until tomorrow
    // Read again for every person, so a STOP or a reply that arrived during the run is obeyed.
    const { file } = await loadWhatsAppCrm(brand);
    const enrollment = dueEnrollments(file, now).find((e) => e.contactId === due.contactId && e.sequenceId === due.sequenceId);
    if (!enrollment) continue;
    const sequence = file.sequences.find((s) => s.id === enrollment.sequenceId);
    const contact = file.contacts.find((c) => c.id === enrollment.contactId);
    const step = sequence?.steps[enrollment.step];
    if (!sequence?.enabled || !contact || !step) continue;
    const check = deliveryCheck(sequence, enrollment, enrollment.lastMessageId ? delivery.get(enrollment.lastMessageId) : undefined, now);
    if (check === 'give-up') await changeCrm(brand, (crm) => ({ crm: leaveSequence(crm, enrollment, 'undelivered'), extra: null }));
    if (check !== 'go') continue;
    if (!mayReceive(file, sequence, contact) || !inSendWindow(sequence.window, timezoneOf(file), now)) continue; // waits
    const entry: SequenceSend = { sequenceId: sequence.id, contactId: contact.id, phone: contact.phone, step: enrollment.step, at: new Date(now).toISOString() };
    try {
      const template = templateById(file, step.templateId);
      if (template.status !== 'approved') continue;
      const extras = await automationExtras(config, brand, template, step, now);
      const params = fillParams(template, step.params, contact, step.fallbacks, extras, now);
      const words = `[template: ${template.name}] ${renderTemplate(template, params)}`;
      await sendAndKeep({ direction: 'out', contact: contact.phone, type: 'template', text: words, at: entry.at, phoneNumberId: config.phoneNumberId }, async () => {
        const id = await sendTemplate(config, contact.phone, template.name, template.language, params, template, extras);
        entry.messageId = id;
        return id;
      });
      sent++;
      room--;
    } catch (error) {
      if (isTokenError(error)) {
        console.error('whatsapp: sequences stopped: the access token has expired');
        break; // not advanced, so every step still due goes out once the token is replaced
      }
      console.error(`whatsapp: sequence ${sequence.id}: ${contact.phone}: ${describeError(error)}`);
      entry.error = error instanceof CrmError ? error.message : 'Meta did not accept this one';
      failed++;
    }
    // Moves on even after a failure, so one bad number does not hold the others back or get retried every minute.
    await changeCrm(brand, (crm) => ({ crm: advanceEnrollment(recordSequenceSend(crm, entry), enrollment, now, entry.messageId), extra: null }));
  }
  if (sent > 0) await changeCrm(brand, (crm) => ({ crm: addSent(crm, sent, now), extra: null }));
  if (sent + failed > 0) await changeCrm(brand, (crm) => ({ crm: compactSequenceLog(crm, delivery), extra: null }));
  return { sent, failed };
}
