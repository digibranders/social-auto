/** Keeps a message we sent in the conversation record. A failure to keep it is logged and never undoes the send. */
import { describeError } from './http.js';
import { inTurn } from './in-turn.js';
import { EditError } from './overrides.js';
import { loadWhatsApp, saveWhatsApp } from './store.js';
import { addSent, WHATSAPP_TURN, type WhatsAppMessage } from './whatsapp.js';

export async function keepSent(message: WhatsAppMessage): Promise<void> {
  try {
    await inTurn(WHATSAPP_TURN, async () => {
      for (let attempt = 1; ; attempt++) {
        const current = await loadWhatsApp();
        try {
          await saveWhatsApp(addSent(current.file, message), current.etag);
          return;
        } catch (error) {
          if (error instanceof EditError && error.code === 'CONFLICT' && attempt < 4) continue;
          throw error;
        }
      }
    });
  } catch (error) {
    console.error(`whatsapp: sent ${message.id} but could not keep it: ${describeError(error)}`);
  }
}
