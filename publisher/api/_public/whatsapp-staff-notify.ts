/**
 * POST /api/public/v1/staff/notify: the office system (HR, attendance, accounts) sends one approved utility template to a team or to all staff.
 *
 *   Authorization: Bearer bbwa_...
 *   {"template_name", "language"?, "team": "Sales" | "all", "body_data"?, "header_data"?, "button_data"?}
 *
 * The staff list is kept in the app; a call can only name a team of it. A value may use $first_name, $name and $team. For one person's own details
 * use messages/send.
 */
import { CrmError } from '../../lib/whatsapp-crm.js';
import { sendNotice } from '../../lib/whatsapp-staff-run.js';
import { apiCall, codeFor, isOutcome, readBody, refuse, templateFor, type Outcome } from './api-call.js';

const FIELDS = ['template_name', 'language', 'team', 'body_data', 'header_data', 'button_data'] as const;

async function notify(brand: string, request: Request, now: number): Promise<Outcome> {
  const body = await readBody(request, FIELDS);
  if (isOutcome(body)) return body;
  const team = body['team'];
  if (typeof team !== 'string' || !team.trim() || team.length > 40) return refuse(400, 'INVALID_REQUEST', 'team is the name of one team, or "all" for everyone.');
  const found = await templateFor(brand, body);
  if ('status' in found) return found;
  const about = { template: found.template.name };
  try {
    const { id, sent, failed, waiting } = await sendNotice(brand, { templateId: found.template.id, params: found.params, team: team.trim().toLowerCase() === 'all' ? null : team.trim(), by: 'api' }, now);
    return { status: 200, body: { status: 'success', notice_id: id, sent, failed, waiting, template_name: found.template.name, timestamp: new Date(now).toISOString() }, ...about };
  } catch (error) {
    if (error instanceof CrmError) return { ...refuse(error.status, codeFor(error.status), error.message), ...about };
    throw error;
  }
}

export const POST = (request: Request): Promise<Response> => apiCall(request, '/api/public/v1/staff/notify', (brand, now) => notify(brand, request, now));
