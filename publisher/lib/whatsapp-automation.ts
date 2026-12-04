/**
 * What WhatsApp does without a person: people who write in become contacts, a message with a flow's keyword gets the flow's reply, and
 * the sequence steps that are due are sent. Nothing here may fail the webhook that calls it: errors are logged and the message is already kept.
 *
 * Replies and sequence steps are messages to customers, so they go out only while SOCIAL_PUBLISHING_ENABLED=true on the publisher too (the
 * same switch the dashboard obeys); WHATSAPP_AUTOMATION=false switches this part off on its own.
 */
import { changeCrm, runSequences } from '../api/whatsapp-crm.js';
import { describeError } from './http.js';
import { loadWhatsAppCrm, loadWhatsAppNumbers } from './store.js';
import { keepSent } from './whatsapp-keep.js';
import { addContact, matchFlow, setContact } from './whatsapp-crm.js';
import { brandConfig, brandOfNumber } from './whatsapp-numbers.js';
import { sendText, type IncomingMessage } from './whatsapp.js';

export const automationEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env['SOCIAL_PUBLISHING_ENABLED'] === 'true' && env['WHATSAPP_AUTOMATION'] !== 'false';

/** Handles messages that were just kept for the first time. */
export async function onIncoming(messages: readonly IncomingMessage[], now: number): Promise<void> {
  const { file: numbers } = await loadWhatsAppNumbers();
  for (const message of messages) {
    const brand = brandOfNumber(numbers, message.phoneNumberId);
    if (brand === null) continue;
    try {
      // The sender becomes a contact (agreement to marketing is not assumed: it stays "unknown" until someone records it).
      const keyword = message.type === 'text' ? message.text : '';
      const flow = await changeCrm(brand, (crm) => {
        let next = addContact(crm, { phone: message.from, name: message.name }, now, 'inbound');
        const match = keyword ? matchFlow(next, keyword) : null;
        if (match?.addToGroup) {
          const contact = next.contacts.find((c) => c.phone === message.from);
          if (contact) next = setContact(next, contact.id, { groups: [...contact.groups, match.addToGroup] });
        }
        return { crm: next, extra: match };
      });
      if (!flow || !automationEnabled()) continue;
      const config = brandConfig(numbers, brand);
      if (!config) continue;
      const id = await sendText(config, message.from, flow.reply);
      await keepSent({ id, direction: 'out', contact: message.from, type: 'text', text: flow.reply, at: new Date(now).toISOString(), phoneNumberId: config.phoneNumberId, status: 'sent' });
    } catch (error) {
      console.error(`whatsapp automation: ${message.id}: ${describeError(error)}`);
    }
  }
}

/** The regular run: sends the due sequence steps of every client that has a number. Returns what was done, by client. */
export async function runAllSequences(now: number): Promise<Record<string, { sent: number; failed: number }>> {
  const report: Record<string, { sent: number; failed: number }> = {};
  if (!automationEnabled()) return report;
  const { file: numbers } = await loadWhatsAppNumbers();
  for (const entry of numbers.numbers) {
    const config = brandConfig(numbers, entry.brand);
    if (!config) continue;
    const { file } = await loadWhatsAppCrm(entry.brand);
    if (!file.sequences.some((s) => s.enabled)) continue;
    try {
      report[entry.brand] = await runSequences(entry.brand, config, now);
    } catch (error) {
      console.error(`whatsapp automation: sequences of ${entry.brand}: ${describeError(error)}`);
    }
  }
  return report;
}
