/** Keeps the messages we send in the conversation record, including the ones that could not be sent. */
import { randomUUID } from 'node:crypto';
import { describeError } from './http.js';
import { inTurn } from './in-turn.js';
import { EditError } from './overrides.js';
import { loadWhatsApp, saveWhatsApp } from './store.js';
import { addFailed, addSent, sendFailureReason, WHATSAPP_TURN, type WhatsAppFile, type WhatsAppMessage } from './whatsapp.js';

/** Saves a change to the kept messages. A failure to keep is only logged: what happened on WhatsApp is not undone by it. */
async function keep(change: (file: WhatsAppFile) => WhatsAppFile, what: string): Promise<void> {
  try {
    await inTurn(WHATSAPP_TURN, async () => {
      for (let attempt = 1; ; attempt++) {
        const current = await loadWhatsApp();
        try {
          await saveWhatsApp(change(current.file), current.etag);
          return;
        } catch (error) {
          if (error instanceof EditError && error.code === 'CONFLICT' && attempt < 4) continue;
          throw error;
        }
      }
    });
  } catch (error) {
    console.error(`whatsapp: ${what} but could not keep it: ${describeError(error)}`);
  }
}

/** Keeps a message WhatsApp accepted. A failure to keep it is logged and never undoes the send. */
export async function keepSent(message: WhatsAppMessage): Promise<void> {
  await keep((file) => addSent(file, message), `sent ${message.id}`);
}

/**
 * Sends an automatic message and keeps what happened: as sent with Meta's id, or as not delivered with the reason, so the chat
 * shows that the person was not answered. The send error is thrown on, for the caller to decide what to do next.
 */
export async function sendAndKeep(message: Omit<WhatsAppMessage, 'id' | 'status' | 'error'>, send: () => Promise<string>): Promise<void> {
  let id: string;
  try {
    id = await send();
  } catch (error) {
    await keep((file) => addFailed(file, { ...message, id: `failed-${randomUUID()}`, status: 'failed', error: sendFailureReason(error) }), `could not send to ${message.contact}`);
    throw error;
  }
  await keepSent({ ...message, id, status: 'sent' });
}
