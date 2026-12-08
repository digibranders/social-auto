/**
 * A customer's WhatsApp, for a product's server to call with its own key; a product only reaches workspaces it created.
 *
 * GET  /api/v1/whatsapp?externalId=...                    the overview: whether a number is connected, today's sending against the daily limit, and the customer's contacts, groups,
 *                                                          templates, campaigns, sequences, flows, links and default replies
 * GET  /api/v1/whatsapp?externalId=...&view=chats         the conversations (newest first) with the 24-hour reply window of each, and the lead counts of the links
 * GET  /api/v1/whatsapp?externalId=...&view=chat&contact=919800000001   one conversation's messages
 * GET  /api/v1/whatsapp?externalId=...&view=signup        what the Meta popup needs on the product's page (app id, configuration id)
 * POST /api/v1/whatsapp {"externalId", "action", ...}      one of the actions listed in docs/product-api.md; `connect` and `disconnect` give the customer her number or take it away,
 *                                                          `reply` answers a conversation. Every POST needs X-Social-Actor.
 *
 * This is a thin layer over the same code the team's dashboard uses, so a customer gets exactly the same rules (the opt-in check, the daily limit, the reply window). It only ever
 * passes a customer's own data through: the list of other customers and every secret stay behind.
 */
import { actorOf } from '../../lib/actor.js';
import { apiError, errorResponse, type ErrorCode } from '../../lib/api-error.js';
import { isExternalId } from '../../lib/clients.js';
import { archivedAnswer, workspaceFor } from '../../lib/product-workspace.js';
import { completeSignup, SignupError, signupSettings } from '../../lib/whatsapp-signup.js';
import { isTokenError, TOKEN_EXPIRED_MESSAGE } from '../../lib/whatsapp.js';
import { CRM_ACTION_NAMES, GET as crmGet, POST as crmPost } from '../whatsapp-crm.js';
import { GET as chatGet, POST as chatPost } from '../whatsapp.js';

const MAX_BODY_BYTES = 512 * 1024;
const CONTACT = /^\d{7,15}$/;

/** What each action may carry, so nothing else reaches the code behind it. Anything that is not listed here is refused. */
const FIELDS: Record<string, readonly string[]> = {
  addContact: ['phone', 'name', 'groups', 'optIn'],
  importContacts: ['text', 'group', 'optIn'],
  setContact: ['id', 'optIn', 'groups', 'name'],
  deleteContact: ['id'],
  addGroup: ['name'],
  deleteGroup: ['name'],
  createTemplate: ['name', 'language', 'category', 'body', 'examples', 'footer', 'buttons'],
  deleteTemplate: ['id'],
  submitTemplate: ['id'],
  syncTemplates: [],
  createCampaign: ['name', 'templateId', 'group', 'params', 'scheduledAt'],
  deleteCampaign: ['id'],
  sendCampaign: ['id'],
  createSequence: ['name', 'group', 'steps'],
  setSequenceEnabled: ['id', 'enabled'],
  deleteSequence: ['id'],
  runSequences: [],
  createFlow: ['name', 'keywords', 'reply', 'addToGroup', 'buttons'],
  setFlowEnabled: ['id', 'enabled'],
  deleteFlow: ['id'],
  setDefaultReply: ['kind', 'reply', 'buttons'],
  setDefaultEnabled: ['kind', 'enabled'],
  clearDefaultReply: ['kind'],
  createLink: ['name', 'phone', 'code', 'text'],
  deleteLink: ['id'],
  setEvents: ['url'],
  clearEvents: [],
  addHttpAuth: ['label', 'headerName', 'headerValue'],
  renameConnection: ['id', 'label'],
  removeConnection: ['id'],
  googleSheetsConnectUrl: ['connectionId'],
  createSheet: ['connectionId', 'title', 'headers'],
  resolve: ['contact'],
  reopen: ['contact'],
  assign: ['contact', 'assignee'],
  reply: ['to', 'text'],
};
const TEAM_ACTIONS = new Set(['resolve', 'reopen', 'assign']);

/** Actions that start a message to a customer's customer, directly or by switching something on that will. They wait for the publishing switch, like the team's dashboard. */
const sends = (action: string, body: Record<string, unknown>): boolean =>
  action === 'sendCampaign' || action === 'runSequences' || action === 'reply' || ((action === 'setSequenceEnabled' || action === 'setFlowEnabled' || action === 'setDefaultEnabled') && body['enabled'] === true);

const internalHeaders = (): Record<string, string> => ({ authorization: `Bearer ${process.env['EDIT_SECRET'] ?? ''}`, 'content-type': 'application/json' });
const internalGet = (path: string): Request => new Request(`http://internal${path}`, { headers: internalHeaders() });
const internalPost = (path: string, body: Record<string, unknown>): Request => new Request(`http://internal${path}`, { method: 'POST', headers: internalHeaders(), body: JSON.stringify(body) });

/** An error answer from the code behind, in the product API's words. */
async function refusal(response: Response): Promise<Response> {
  const body = (await response.json().catch(() => ({}))) as { error?: unknown; code?: unknown };
  const message = typeof body.error === 'string' ? body.error : 'That could not be done.';
  const code: ErrorCode =
    body.code === 'WINDOW_CLOSED'
      ? 'WHATSAPP_WINDOW_CLOSED'
      : message === TOKEN_EXPIRED_MESSAGE
        ? 'WHATSAPP_TOKEN_EXPIRED'
        : response.status === 429
          ? 'WHATSAPP_DAILY_LIMIT'
          : /no WhatsApp number|not set up for this client|number or access token is missing/i.test(message)
            ? 'WHATSAPP_NOT_CONNECTED'
            : response.status === 400
              ? 'INVALID_REQUEST'
              : response.status === 404
                ? 'NOT_FOUND'
                : response.status === 409
                  ? 'CONFLICT'
                  : 'INTERNAL';
  const status = code === 'WHATSAPP_NOT_CONNECTED' ? 409 : code === 'INTERNAL' ? 500 : response.status;
  return apiError(status, code, message);
}

export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const found = await workspaceFor(request, params.get('externalId'));
  if (found instanceof Response) return found;
  if (!process.env['EDIT_SECRET']) return apiError(503, 'SERVICE_NOT_CONFIGURED', 'the service is not configured correctly');
  const brand = found.workspace.brand;
  const view = params.get('view') ?? 'overview';
  try {
    if (view === 'signup') {
      const settings = signupSettings();
      return settings ? Response.json(settings) : apiError(503, 'SERVICE_UNAVAILABLE', 'Connecting a WhatsApp number is not set up on this server yet.');
    }
    if (view === 'overview') {
      const answer = await crmGet(internalGet(`/api/whatsapp-crm?brand=${encodeURIComponent(brand)}`));
      if (!answer.ok) return await refusal(answer);
      const data = (await answer.json()) as { setup: unknown; crm: Record<string, unknown>; stats: unknown; leads: unknown; usage: unknown; events: unknown; connections?: unknown; connectors?: unknown };
      const { enrollments: _enrollments, usage: _crmUsage, links, ...crm } = data.crm;
      // Each link also says where to open it and where its QR picture is: both are public addresses (the link is meant to be printed or posted), so the product need not know how they are built.
      const origin = (process.env['PUBLIC_ORIGIN'] ?? new URL(request.url).origin).replace(/\/$/, '');
      const part = (id: unknown): string => `b=${encodeURIComponent(brand)}&l=${encodeURIComponent(String(id))}`;
      const withAddresses = (Array.isArray(links) ? links : []).map((l: Record<string, unknown>) => ({ ...l, address: `${origin}/api/whatsapp-link?${part(l['id'])}`, qr: { svg: `${origin}/api/whatsapp-qr?${part(l['id'])}`, png: `${origin}/api/whatsapp-qr?${part(l['id'])}&format=png` } }));
      return Response.json({ connected: (data.setup as { send?: boolean }).send === true, setup: data.setup, usage: data.usage, ...crm, links: withAddresses, stats: data.stats, leads: data.leads, events: data.events, connections: data.connections ?? [], connectors: data.connectors ?? { googleSheets: false } });
    }
    if (view === 'chats' || view === 'chat') {
      const answer = await chatGet(internalGet(`/api/whatsapp?brand=${encodeURIComponent(brand)}${params.get('check') === '1' ? '&check=1' : ''}`));
      if (!answer.ok) return await refusal(answer);
      const data = (await answer.json()) as { setup: unknown; number: unknown; conversations: unknown; quickReplies: unknown; messages: Array<{ contact: string }>; leads: unknown };
      if (view === 'chats') return Response.json({ setup: data.setup, number: data.number, conversations: data.conversations, quickReplies: data.quickReplies, leads: data.leads });
      const contact = params.get('contact') ?? '';
      if (!CONTACT.test(contact)) return apiError(400, 'INVALID_REQUEST', 'contact is the number of the person, digits only with the country code');
      return Response.json({ contact, messages: data.messages.filter((m) => m.contact === contact) });
    }
    return apiError(400, 'INVALID_REQUEST', 'view is overview, chats, chat or signup');
  } catch (error) {
    return errorResponse(error, 'read WhatsApp');
  }
}

export async function POST(request: Request): Promise<Response> {
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return apiError(413, 'REQUEST_TOO_LARGE', 'request too large');
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return apiError(400, 'INVALID_REQUEST', 'send JSON');
  if (!isExternalId(body['externalId'])) return apiError(400, 'INVALID_EXTERNAL_ID', 'externalId is required');
  const action = typeof body['action'] === 'string' ? body['action'] : '';
  const known = action === 'connect' || action === 'disconnect' || Object.hasOwn(FIELDS, action);
  if (!known) return apiError(400, 'INVALID_REQUEST', 'action is not known');
  const found = await workspaceFor(request, body['externalId']);
  if (found instanceof Response) return found;
  if (!process.env['EDIT_SECRET']) return apiError(503, 'SERVICE_NOT_CONFIGURED', 'the service is not configured correctly');
  try {
    const actor = actorOf(request);
    const away = archivedAnswer(found.workspace);
    if (away && (action === 'connect' || sends(action, body))) return away;
    if (sends(action, body) && process.env['SOCIAL_PUBLISHING_ENABLED'] !== 'true') return apiError(503, 'PUBLISHING_OFF', 'Sending is switched off on this server, so no message can go out now.');
    const brand = found.workspace.brand;

    if (action === 'connect') {
      const settings = signupSettings();
      if (!settings) return apiError(503, 'SERVICE_UNAVAILABLE', 'Connecting a WhatsApp number is not set up on this server yet.');
      let done;
      try {
        done = await completeSignup({ code: body['code'], phoneNumberId: body['phoneNumberId'], wabaId: body['wabaId'], pin: body['pin'] });
      } catch (error) {
        if (error instanceof SignupError) return apiError(error.status, error.status === 503 ? 'SERVICE_UNAVAILABLE' : error.status === 502 ? 'WHATSAPP_CONNECT_FAILED' : 'INVALID_REQUEST', error.message);
        console.error(`whatsapp connect failed for ${brand}: ${error instanceof Error ? error.message : String(error)}`);
        return apiError(502, 'WHATSAPP_CONNECT_FAILED', 'Meta did not complete the connection. Ask her to start it again.');
      }
      const saved = await chatPost(internalPost('/api/whatsapp', { action: 'setNumber', brand, phoneNumberId: done.phoneNumberId, wabaId: done.wabaId, token: done.token }));
      return saved.ok ? Response.json({ connected: true }) : await refusal(saved);
    }
    if (action === 'disconnect') {
      const answer = await chatPost(internalPost('/api/whatsapp', { action: 'removeNumber', brand }));
      return answer.ok ? Response.json({ connected: false }) : await refusal(answer);
    }

    const forward: Record<string, unknown> = { brand };
    for (const field of FIELDS[action] ?? []) if (body[field] !== undefined) forward[field] = body[field];
    if (action === 'reply') {
      const answer = await chatPost(internalPost('/api/whatsapp', { ...forward, action: 'send' }));
      if (!answer.ok) return await refusal(answer);
      const sent = (await answer.json()) as { id?: unknown };
      return Response.json({ ok: true, ...(typeof sent.id === 'string' ? { id: sent.id } : {}) });
    }
    if (TEAM_ACTIONS.has(action)) {
      const contact = forward['contact'];
      if (typeof contact !== 'string' || !CONTACT.test(contact)) return apiError(400, 'INVALID_REQUEST', 'contact is the number of the person, digits only with the country code');
      const answer = await chatPost(internalPost('/api/whatsapp', { ...forward, action, by: actor }));
      return answer.ok ? Response.json({ ok: true }) : await refusal(answer);
    }
    if (!CRM_ACTION_NAMES.includes(action)) return apiError(400, 'INVALID_REQUEST', 'action is not known');
    const answer = await crmPost(internalPost('/api/whatsapp-crm', { ...forward, action }));
    return answer.ok ? Response.json(await answer.json()) : await refusal(answer);
  } catch (error) {
    if (isTokenError(error)) return apiError(409, 'WHATSAPP_TOKEN_EXPIRED', TOKEN_EXPIRED_MESSAGE);
    return errorResponse(error, 'do that');
  }
}
