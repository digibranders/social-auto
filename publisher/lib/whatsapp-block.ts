/** Meta's block users API: POST or DELETE /{phone-number-id}/block_users. Meta answers number by number, also inside an error. */

import { CrmError, isRecord } from './whatsapp-crm-base.js';
import { WhatsAppApiError, whatsappGraph, type WhatsAppConfig } from './whatsapp.js';

const REFUSALS: Readonly<Record<number, string>> = {
  131047: 'WhatsApp only lets you block someone who has messaged you in the last 24 hours.',
  131021: 'You cannot block your own number.',
  139101: 'Your blocked list on WhatsApp is full.',
  130429: 'WhatsApp is busy. Try again in a few minutes.',
};

const codeOf = (error: unknown): number | null => (isRecord(error) && typeof error['code'] === 'number' ? error['code'] : null);

export async function changeWhatsAppBlock(config: WhatsAppConfig, phone: string, block: boolean): Promise<void> {
  const response = await fetch(`${whatsappGraph()}/${config.phoneNumberId}/block_users`, {
    method: block ? 'POST' : 'DELETE',
    headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', block_users: [{ user: phone }] }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  const result = isRecord(body['block_users']) ? body['block_users'] : {};
  const failed = Array.isArray(result['failed_users']) ? result['failed_users'] : [];
  if (response.ok && !body['error'] && failed.length === 0) return;

  const first = failed.find(isRecord);
  const reasons = first && Array.isArray(first['errors']) ? first['errors'] : [];
  const code = codeOf(reasons[0]) ?? codeOf(body['error']);
  // An expired token is told apart by its code, the same way as for a send.
  if (code === 190) throw new WhatsAppApiError('block', JSON.stringify(body['error']).split(config.token).join('[token]'));
  throw new CrmError((code !== null ? REFUSALS[code] : undefined) ?? `WhatsApp could not ${block ? 'block' : 'unblock'} this number. Try again.`, 409);
}
