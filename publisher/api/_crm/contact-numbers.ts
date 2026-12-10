/** Changing a contact's number, and blocking and unblocking. These touch more than the customer book, or talk to WhatsApp. */
import { endFlowRun } from '../../lib/whatsapp-flows-run.js';
import { describeError } from '../../lib/http.js';
import { inTurn } from '../../lib/in-turn.js';
import { EditError } from '../../lib/overrides.js';
import { loadWhatsApp, loadWhatsAppNumbers, saveWhatsApp } from '../../lib/store.js';
import { changeWhatsAppBlock } from '../../lib/whatsapp-block.js';
import { scopeMessages } from '../../lib/whatsapp-numbers.js';
import { blockNumber, changeContactNumber, CrmError, moveChatState, unblockNumber } from '../../lib/whatsapp-crm.js';
import { isSendableNumber, WHATSAPP_TURN } from '../../lib/whatsapp.js';
import { changeTeamFile } from '../whatsapp.js';
import { changeCrm } from './change-crm.js';
import type { MetaAction } from './types.js';

/** Moves this client's kept messages with one person to their new number. */
async function moveMessages(brand: string, from: string, to: string): Promise<void> {
  const { file: numbers } = await loadWhatsAppNumbers();
  await inTurn(WHATSAPP_TURN, async () => {
    for (let attempt = 1; ; attempt++) {
      const { file, etag } = await loadWhatsApp();
      const mine = new Set(scopeMessages(file, numbers, brand).messages.filter((m) => m.contact === from).map((m) => m.id));
      if (mine.size === 0) return;
      try {
        await saveWhatsApp({ ...file, messages: file.messages.map((m) => (mine.has(m.id) && m.contact === from ? { ...m, contact: to } : m)) }, etag);
        return;
      } catch (error) {
        if (error instanceof EditError && error.code === 'CONFLICT' && attempt < 4) continue;
        throw error;
      }
    }
  });
}

/**
 * The customer book is changed first, in one write that also carries any STOP. The chat then follows; if that fails, the number is
 * still changed and `chatMoved` says the old chat stayed behind.
 */
export async function changeContactPhone(brand: string, body: Record<string, unknown>, now: number): Promise<{ chatMoved: boolean }> {
  const { from, to } = await changeCrm(brand, (crm) => {
    const done = changeContactNumber(crm, body['id'], body['phone'], now);
    return { crm: done.crm, extra: { from: done.from, to: done.to } };
  });
  try {
    await endFlowRun(brand, from, now, 'The mobile number was changed.');
    await moveMessages(brand, from, to);
    await changeTeamFile(brand, (team) => ({ team: moveChatState(team, from, to), extra: null }));
    return { chatMoved: true };
  } catch (error) {
    console.error(`whatsapp: could not move the chat of a changed number of ${brand}: ${describeError(error)}`);
    return { chatMoved: false };
  }
}

const phoneOf = (value: unknown): string => {
  if (typeof value !== 'string' || !isSendableNumber(value)) throw new CrmError('The number must include the country code, such as 919800000001.');
  return value;
};

export const CONTACT_META_ACTIONS: Record<string, MetaAction> = {
  blockContact: async (brand, config, body, now) => {
    const phone = phoneOf(body['phone']);
    await changeWhatsAppBlock(config, phone, true);
    await changeCrm(brand, (crm) => ({ crm: blockNumber(crm, phone, body['by'], now), extra: null }));
    await endFlowRun(brand, phone, now, 'The number was blocked.');
    return {};
  },
  unblockContact: async (brand, config, body) => {
    const phone = phoneOf(body['phone']);
    await changeWhatsAppBlock(config, phone, false);
    await changeCrm(brand, (crm) => ({ crm: unblockNumber(crm, phone), extra: null }));
    return {};
  },
};
