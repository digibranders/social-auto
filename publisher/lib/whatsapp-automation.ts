/**
 * What WhatsApp does without a person: people who write in become contacts, STOP and START are obeyed before anything else, a message with a
 * flow's keyword gets the flow's reply, and the sequence steps that are due are sent. Nothing here may fail the webhook that calls it: errors are logged and the message is already kept.
 *
 * Replies and sequence steps are messages to customers, so they go out only while SOCIAL_PUBLISHING_ENABLED=true on the publisher too (the
 * same switch the dashboard obeys); WHATSAPP_AUTOMATION=false switches this part off on its own.
 */
import { createHmac } from 'node:crypto';
import { changeCrm, runDueCampaigns, runSequences } from '../api/whatsapp-crm.js';
import { decrypt, parseKey } from './crypto.js';
import { describeError } from './http.js';
import { loadWhatsAppCrm, loadWhatsAppNumbers } from './store.js';
import { sendAndKeep } from './whatsapp-keep.js';
import { addContact, applyMetaStatuses, CrmError, hasStopped, matchFlow, optWordOf, pickDefaultReply, setContact, startContact, stopContact, type CrmFile, type EventsTarget, type OptWord } from './whatsapp-crm.js';
import { brandConfig, brandOfNumber, type NumbersFile } from './whatsapp-numbers.js';
import { endFlowRun, executeFlowPlan, planFlowRun, runDueFlowTimers, type IncomingPlan } from './whatsapp-flows-run.js';
import { sendButtons, sendText, type IncomingMessage, type TemplateUpdate, type WhatsAppConfig } from './whatsapp.js';

/** What is sent back: a flow's or a default reply's words and buttons. */
interface Reply {
  reply: string;
  buttons?: string[];
}

export const automationEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env['SOCIAL_PUBLISHING_ENABLED'] === 'true' && env['WHATSAPP_AUTOMATION'] !== 'false';

const OPT_REPLY: Record<OptWord, string> = {
  stop: 'You will not receive any more marketing messages from us. Reply START to receive them again.',
  start: 'You will receive our messages again. Reply STOP to stop them.',
};

/** The book with the sender on it. A full contact list must not lose their STOP, so then it stays as it was. */
function withSender(crm: CrmFile, message: IncomingMessage, now: number): CrmFile {
  try {
    return addContact(crm, { phone: message.from, name: message.name }, now, 'inbound');
  } catch (error) {
    if (error instanceof CrmError && error.status === 409) return crm;
    throw error;
  }
}

/**
 * Obeys STOP or START. It is recorded even while automatic sending is off; only the confirmation needs it on. Answers false when the message
 * is an ordinary one after all (START from someone who never stopped), so that keywords and flows can answer it.
 */
async function obeyOptWord(brand: string, config: WhatsAppConfig | null, message: IncomingMessage, word: OptWord, now: number): Promise<boolean> {
  const { handled, events } = await changeCrm(brand, (crm) => {
    if (word === 'start' && !hasStopped(crm, message.from)) return { crm, extra: { handled: false, events: null } };
    const known = withSender(crm, message, now);
    const next = word === 'stop' ? stopContact(known, message.from, now) : startContact(known, message.from);
    return { crm: next, extra: { handled: true, events: next.events ?? null } };
  });
  if (!handled) return false;
  if (events) void sendEvent(events, brand, message, now);
  if (word === 'stop') await endFlowRun(brand, message.from, now);
  if (automationEnabled() && config) {
    await sendAndKeep({ direction: 'out', contact: message.from, type: 'text', text: OPT_REPLY[word], at: new Date(now).toISOString(), phoneNumberId: config.phoneNumberId }, () => sendText(config, message.from, OPT_REPLY[word]));
  }
  return true;
}

/** Handles messages that were just kept for the first time. */
export async function onIncoming(messages: readonly IncomingMessage[], now: number): Promise<void> {
  const { file: numbers } = await loadWhatsAppNumbers();
  for (const message of messages) {
    const brand = brandOfNumber(numbers, message.phoneNumberId);
    if (brand === null) continue;
    try {
      const word = optWordOf(message.text, message.type);
      if (word && (await obeyOptWord(brand, brandConfig(numbers, brand), message, word, now))) continue;
      // The sender becomes a contact (agreement to marketing is not assumed: it stays "unknown" until someone records it).
      // A tapped button arrives as a message with the button's words, so it can start another flow like typed text does.
      // A visual flow that owns this message (its next answer, or its trigger) answers it instead of the keyword flows and default replies.
      const plan = await planFlowRun(brand, message, now, automationEnabled()).catch((error: unknown): IncomingPlan => {
        console.error(`whatsapp flows: ${brand}: could not look at the flows: ${describeError(error)}`);
        return { takes: false, kind: 'none' };
      });
      const keyword = message.type === 'text' || message.type === 'interactive' || message.type === 'button' ? message.text : '';
      const { reply, events } = await changeCrm(brand, (crm) => {
        const known = crm.contacts.some((c) => c.phone === message.from);
        let next = addContact(crm, { phone: message.from, name: message.name }, now, 'inbound');
        const match = keyword && !plan.takes ? matchFlow(next, keyword) : null;
        if (match?.addToGroup) {
          const contact = next.contacts.find((c) => c.phone === message.from);
          if (contact) next = setContact(next, contact.id, { groups: [...contact.groups, match.addToGroup] });
        }
        // A matching flow answers; otherwise a new person gets the welcome and a known one the no-match reply (once a day). Nothing is
        // recorded as sent unless automation is on, so switching it on later does not answer old messages.
        if (match) return { crm: next, extra: { reply: match as Reply, events: next.events ?? null } };
        if (!automationEnabled() || plan.takes) return { crm: next, extra: { reply: null, events: next.events ?? null } };
        const picked = pickDefaultReply(next, { phone: message.from, known, matched: false, typed: message.type === 'text' }, now);
        return { crm: picked.crm, extra: { reply: picked.reply as Reply | null, events: picked.crm.events ?? null } };
      });
      if (events) void sendEvent(events, brand, message, now);
      if (!automationEnabled()) continue;
      const config = brandConfig(numbers, brand);
      if (!config) continue;
      if (plan.takes) {
        await executeFlowPlan(brand, config, plan, message, now);
        continue;
      }
      if (!reply) continue;
      await sendAndKeep({ direction: 'out', contact: message.from, type: reply.buttons?.length ? 'interactive' : 'text', text: reply.reply, at: new Date(now).toISOString(), phoneNumberId: config.phoneNumberId }, () =>
        reply.buttons?.length ? sendButtons(config, message.from, reply.reply, reply.buttons) : sendText(config, message.from, reply.reply),
      );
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
    if (file.flowGraphs?.some((f) => f.status === 'active')) {
      try {
        const flows = await runDueFlowTimers(entry.brand, config, now);
        if (flows.resumed > 0) console.log(`whatsapp automation: ${entry.brand}: resumed ${flows.resumed} flow run(s)`);
      } catch (error) {
        console.error(`whatsapp automation: flow timers of ${entry.brand}: ${describeError(error)}`);
      }
    }
    if (!file.sequences.some((s) => s.enabled) && !file.campaigns.some((c) => c.scheduledAt !== undefined && c.status !== 'done')) continue;
    try {
      report[entry.brand] = await runSequences(entry.brand, config, now);
      const campaigns = await runDueCampaigns(entry.brand, config, now);
      if (campaigns.campaigns > 0) console.log(`whatsapp automation: ${entry.brand}: scheduled campaigns ${JSON.stringify(campaigns)}`);
    } catch (error) {
      console.error(`whatsapp automation: sequences of ${entry.brand}: ${describeError(error)}`);
    }
  }
  return report;
}


/** Tells the client's other system about a new message. Best effort and short: it never holds up or fails the webhook. The body is signed so the receiver can trust it. */
async function sendEvent(target: EventsTarget, brand: string, message: IncomingMessage, now: number): Promise<void> {
  try {
    const secret = decrypt(target.secret, parseKey(process.env['CHANNEL_KEY']));
    const body = JSON.stringify({ event: 'message.received', brand, id: message.id, from: message.from, name: message.name ?? null, type: message.type, text: message.text, at: message.at });
    const signature = createHmac('sha256', secret).update(body).digest('hex');
    const response = await fetch(target.url, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'X-Social-Signature': `sha256=${signature}`, 'X-Social-Timestamp': String(now) },
      body,
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) console.error(`whatsapp events: ${brand}: the receiver answered ${response.status}`);
  } catch (error) {
    console.error(`whatsapp events: ${brand}: ${describeError(error)}`);
  }
}

/** Applies Meta's template review results to the client whose business account they belong to. */
export async function applyTemplateUpdates(updates: readonly TemplateUpdate[], numbers: NumbersFile): Promise<void> {
  for (const entry of numbers.numbers) {
    const wabaId = entry.wabaId ?? process.env['WHATSAPP_WABA_ID']?.trim();
    const mine = updates.filter((u) => u.wabaId === wabaId);
    if (mine.length === 0) continue;
    const statuses = mine.map((u) => ({ name: u.name, language: u.language, status: u.status, ...(u.reason ? { rejectedReason: u.reason } : {}) }));
    await changeCrm(entry.brand, (crm) => {
      const done = applyMetaStatuses(crm, statuses);
      return { crm: done.crm, extra: null };
    });
  }
}
