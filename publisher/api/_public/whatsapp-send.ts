/**
 * POST /api/public/v1/messages/send: a business's own system sends one approved template with an API key made in its Developers area.
 *
 *   Authorization: Bearer bbwa_...
 *   {"template_name", "language"?, "contact_phone", "body_data"?, "header_data"?, "button_data"?}
 *
 * This is a public address. The key decides the business (nothing in the body does), and the message goes through the same `sendTemplate` path as
 * the chat screen, so STOP, consent, approval and the daily limit hold exactly as there. A login code also reaches someone who wrote STOP: they
 * have just asked for it.
 */
import { maskPhone } from '../../lib/whatsapp-api-log.js';
import { isSendableNumber } from '../../lib/whatsapp.js';
import { sendOne } from '../_crm/send-one.js';
import { apiCall, codeFor, isOutcome, readBody, refuse, takeCode, templateFor, type Outcome } from './api-call.js';

export { resetPublicLimits } from './api-call.js';

const FIELDS = ['template_name', 'language', 'contact_phone', 'body_data', 'header_data', 'button_data'] as const;

async function sendFor(brand: string, request: Request, now: number): Promise<Outcome> {
  const body = await readBody(request, FIELDS);
  if (isOutcome(body)) return body;
  const phone = typeof body['contact_phone'] === 'string' ? body['contact_phone'].replace(/^\+/, '') : '';
  if (!isSendableNumber(phone)) return refuse(400, 'INVALID_REQUEST', 'contact_phone is one number with its country code, digits only.');
  const found = await templateFor(brand, body);
  if ('status' in found) return found;
  const { template, params } = found;
  const about = { template: template.name, to: maskPhone(phone) };
  if (template.auth && !takeCode(brand, phone, now)) return { ...refuse(429, 'TOO_MANY_CODES', 'This number already got 5 login codes in 10 minutes. Wait a little before sending another.'), ...about };
  const done = await sendOne(brand, { to: phone, templateId: template.id, params });
  if (!done.ok) return { ...refuse(done.status, codeFor(done.status), done.error), ...about };
  return { status: 200, body: { status: 'success', message_id: done.id, template_name: template.name, timestamp: new Date(now).toISOString() }, ...about };
}

export const POST = (request: Request): Promise<Response> => apiCall(request, '/api/public/v1/messages/send', (brand, now) => sendFor(brand, request, now));
