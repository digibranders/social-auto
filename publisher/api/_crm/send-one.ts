/**
 * One approved template to one person, for what the server sends by itself: a customer's own system, her online store and her staff notices. It is
 * the chat screen's own `sendTemplate`, so STOP, blocked numbers, approval and the daily limit hold exactly as there.
 */
import { inTurn } from '../../lib/in-turn.js';
import { POST as chatPost } from '../whatsapp.js';

export type SendResult = { ok: true; id: string | null } | { ok: false; status: number; error: string };

export async function sendOne(brand: string, message: { to: string; templateId: string; params: readonly string[]; contactName?: string }): Promise<SendResult> {
  // One at a time for each business, so sends made together cannot all pass the daily limit before any of them is counted.
  const response = await inTurn(`whatsapp:api-send:${brand}`, () =>
    chatPost(
      new Request('http://internal/api/whatsapp', {
        method: 'POST',
        headers: { authorization: `Bearer ${process.env['EDIT_SECRET'] ?? ''}`, 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'sendTemplate', brand, ...message }),
      }),
    ),
  );
  const done = (await response.json().catch(() => ({}))) as { id?: unknown; error?: unknown };
  if (response.ok) return { ok: true, id: typeof done.id === 'string' ? done.id : null };
  return { ok: false, status: response.status, error: typeof done.error === 'string' ? done.error : 'The message could not be sent.' };
}
