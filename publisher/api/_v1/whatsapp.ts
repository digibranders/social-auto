/**
 * A customer's WhatsApp, for a product's server to call with its own key; a product only reaches workspaces it created.
 *
 * GET  /api/v1/whatsapp?externalId=...                    the overview: whether a number is connected, today's sending against the daily limit, and the customer's contacts, groups,
 *                                                          templates, campaigns, sequences, flows, links and default replies
 * GET  /api/v1/whatsapp?externalId=...&view=chats         the conversations (newest first) with the 24-hour reply window of each, and the lead counts of the links
 * GET  /api/v1/whatsapp?externalId=...&view=chat&contact=919800000001   one conversation's messages
 * GET  /api/v1/whatsapp?externalId=...&view=campaign&id=...   who a campaign went to, how each message did and who has written since
 * GET  /api/v1/whatsapp?externalId=...&view=sequence&id=...   one sequence's numbers per step, who is where and the recent sends
 * GET  /api/v1/whatsapp?externalId=...&view=file&id=...   the picture, video or document kept with a template
 * GET  /api/v1/whatsapp?externalId=...&view=ai            what the AI that answers the chats was told, whether it is on, and how many answers it made this month
 * GET  /api/v1/whatsapp?externalId=...&view=store         the online store that sends order updates: how it is connected, its order steps and the last messages
 * GET  /api/v1/whatsapp?externalId=...&view=staff         the staff list, its teams and the last notices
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
import { isReturnUrl } from '../../lib/products.js';
import { productOf } from '../../lib/product-request.js';
import { archivedAnswer, workspaceFor } from '../../lib/product-workspace.js';
import { MAX_VIDEO_BYTES, readStoredFile } from '../../lib/whatsapp-files.js';
import { loadFlowSessions, loadWhatsApp, loadWhatsAppCrm, loadWhatsAppNumbers } from '../../lib/store.js';
import { NODE_TITLES } from '../../lib/whatsapp-flow-model.js';
import { describeRuns } from '../../lib/whatsapp-flow-sessions.js';
import { scopeMessages } from '../../lib/whatsapp-numbers.js';
import { CrmError, DEFAULT_TIMEZONE, optOutWordsOf, sequenceReport, type WorkspaceSettings, furthestDelivery, waitingFor } from '../../lib/whatsapp-crm.js';
import { linkClicks } from '../../lib/whatsapp-click-store.js';
import { trackedButtons } from '../../lib/whatsapp-template-shape.js';
import { ApiKeyError, createApiKey, developersView, revokeApiKey } from '../../lib/whatsapp-developers.js';
import { completeSignup, requestHistorySync, SignupError, signupSettings } from '../../lib/whatsapp-signup.js';
import { isTokenError, TOKEN_EXPIRED_MESSAGE, type WhatsAppMessage } from '../../lib/whatsapp.js';
import { uploadTemplateFile, type TemplateFileUse } from '../_crm/template-media.js';
import { CRM_ACTION_NAMES, GET as crmGet, POST as crmPost } from '../whatsapp-crm.js';
import { GET as mediaGet } from '../whatsapp-media.js';
import { GET as chatGet, POST as chatPost } from '../whatsapp.js';
import { AiError } from '../../lib/whatsapp-ai.js';
import { aiChatView, aiView } from '../../lib/whatsapp-ai-run.js';
import { isAiAction, runAiAction } from './whatsapp-actions/ai.js';
import { isStaffAction } from './whatsapp-actions/staff.js';
import { isStoreAction } from './whatsapp-actions/store.js';
import { staffAction, staffView } from '../../lib/whatsapp-staff-run.js';
import { storeAction, storeView } from '../../lib/whatsapp-store-run.js';
import { CHAT_ACTIONS, FIELDS, REPLY_ACTIONS, sends } from './whatsapp-actions/index.js';

const MAX_BODY_BYTES = 512 * 1024;
/** A 16 MB video (the largest file taken) and its form around it. */
const MAX_FILE_BODY_BYTES = MAX_VIDEO_BYTES + 64 * 1024;
/** A phone number, or the id (country code, a dot, then the id) WhatsApp gives a person whose number is hidden. */
const CONTACT = /^(\d{7,15}|[A-Z]{2}\.[A-Za-z0-9._:-]{1,61})$/;

const internalHeaders = (): Record<string, string> => ({ authorization: `Bearer ${process.env['EDIT_SECRET'] ?? ''}`, 'content-type': 'application/json' });
const internalGet = (path: string): Request => new Request(`http://internal${path}`, { headers: internalHeaders() });
const internalPost = (path: string, body: Record<string, unknown>): Request => new Request(`http://internal${path}`, { method: 'POST', headers: internalHeaders(), body: JSON.stringify(body) });
function internalFile(fields: Record<string, unknown>, file: File): Request {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, String(value));
  form.set('file', file);
  return new Request('http://internal/api/whatsapp', { method: 'POST', headers: { authorization: `Bearer ${process.env['EDIT_SECRET'] ?? ''}` }, body: form });
}

/** The actions that come as a multipart form with one file. */
const TEMPLATE_UPLOADS: Readonly<Record<string, TemplateFileUse>> = { uploadTemplateSample: 'sample', uploadTemplateMedia: 'send' };
const FILE_ACTIONS: ReadonlySet<string> = new Set(['sendFile', ...Object.keys(TEMPLATE_UPLOADS)]);

/** A campaign as the customer's app sees it: the list of numbers it was given is only counted, and how many people it targets right now is added. */
function campaignView(campaign: Record<string, unknown>, audiences: Record<string, unknown>): Record<string, unknown> {
  const { phones, claim: _claim, ...rest } = campaign;
  const contactCount = audiences[String(campaign['id'])];
  return { ...rest, phoneCount: Array.isArray(phones) ? phones.length : 0, contactCount: typeof contactCount === 'number' ? contactCount : 0 };
}

/**
 * Everyone a campaign was sent to, in the order they were sent: the name she has for them, how the message did, why it failed (our words and Meta's number when it
 * gave one), whether they wrote after it was made, and whether they tapped a quick-reply button of the message. A tap is known only from a button reply that says which
 * of our messages it answers, and a website link only when the button counts clicks; `clickedTracked` says whether this campaign's template has either,
 * so a screen can show "not tracked" instead of zero.
 */
async function recipientsOf(brand: string, id: string): Promise<Response> {
  const [{ file: crm }, { file: messages }, { file: numbers }, links] = await Promise.all([loadWhatsAppCrm(brand), loadWhatsApp(), loadWhatsAppNumbers(), linkClicks(brand)]);
  const campaign = crm.campaigns.find((c) => c.id === id);
  if (!campaign) return apiError(404, 'NOT_FOUND', 'That campaign does not exist.');
  const mine = scopeMessages(messages, numbers, brand).messages;
  const byId = new Map(mine.map((m) => [m.id, m]));
  const since = Date.parse(campaign.createdAt);
  const wrote = new Set(mine.filter((m) => m.direction === 'in' && Date.parse(m.at) >= since).map((m) => m.contact));
  const sentIds = new Set(campaign.results.flatMap((r) => (r.messageId ? [r.messageId] : [])));
  const tapped = new Set(mine.filter((m) => m.direction === 'in' && m.type === 'button' && m.replyTo !== undefined && sentIds.has(m.replyTo)).map((m) => m.replyTo as string));
  const names = new Map(crm.contacts.map((c) => [c.phone, c.name]));
  const template = crm.templates.find((t) => t.id === campaign.templateId);
  return Response.json({
    id: campaign.id,
    // Apart from `recipients`, so a screen that does not know about them reads the answer as before.
    waiting: waitingFor(crm, campaign).map((c) => ({ phone: c.phone, name: c.name ?? null })),
    clickedTracked: template !== undefined && ((template.buttons?.length ?? 0) > 0 || trackedButtons(template).length > 0),
    recipients: campaign.results.map((r) => {
      const message = r.messageId ? byId.get(r.messageId) : undefined;
      const delivery = furthestDelivery(r.status, message?.status);
      const failed = Boolean(r.error) || delivery === 'failed';
      return {
        phone: r.phone,
        name: names.get(r.phone) ?? null,
        status: r.error ? 'failed' : delivery,
        replied: wrote.has(r.phone),
        error: failed ? (r.error ?? r.deliveryError ?? message?.error ?? null) : null,
        code: failed ? (r.code ?? message?.errorCode ?? null) : null,
        clicked: r.messageId !== undefined && (tapped.has(r.messageId) || links.has(r.messageId)),
      };
    }),
  });
}

/** One sequence's numbers, people and recent sends. */
async function sequenceOf(brand: string, id: string): Promise<Response> {
  const [{ file: crm }, { file: messages }, { file: numbers }] = await Promise.all([loadWhatsAppCrm(brand), loadWhatsApp(), loadWhatsAppNumbers()]);
  const delivery = new Map(scopeMessages(messages, numbers, brand).messages.flatMap((m): [string, string][] => (m.status ? [[m.id, m.status]] : [])));
  const inbound = scopeMessages(messages, numbers, brand).messages.filter((m) => m.direction === 'in').map((m) => ({ contact: m.contact, at: m.at, type: m.type, replyTo: m.replyTo }));
  try {
    return Response.json(sequenceReport(crm, id, delivery, inbound, await linkClicks(brand)));
  } catch (error) {
    if (error instanceof CrmError) return apiError(404, 'NOT_FOUND', error.message);
    throw error;
  }
}

/** The sequences as the customer's app sees them (a list's numbers are only counted), how many joined each, and the settings in force. */
function sequenceViews(crm: Record<string, unknown>, enrollments: unknown): Record<string, unknown> {
  const joined = Array.isArray(enrollments) ? (enrollments as Array<{ sequenceId: string }>) : [];
  const sequences = Array.isArray(crm['sequences']) ? (crm['sequences'] as Array<Record<string, unknown>>) : [];
  const settings = (crm['settings'] ?? {}) as WorkspaceSettings;
  return {
    sequences: sequences.map(({ phones, ...rest }) => ({ ...rest, phoneCount: Array.isArray(phones) ? phones.length : 0, enrolled: joined.filter((e) => e.sequenceId === rest['id']).length })),
    settings: { timezone: settings.timezone ?? DEFAULT_TIMEZONE, optOutWords: optOutWordsOf({ settings } as Parameters<typeof optOutWordsOf>[0]) },
  };
}

/** An error answer from the code behind, in the product API's words. */
async function refusal(response: Response): Promise<Response> {
  const body = (await response.json().catch(() => ({}))) as { error?: unknown; code?: unknown; problems?: unknown };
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
              : response.status === 404 || response.status === 410
                ? 'NOT_FOUND'
                : response.status === 413
                  ? 'REQUEST_TOO_LARGE'
                  : response.status === 409
                    ? 'CONFLICT'
                    : 'INTERNAL';
  const status = code === 'WHATSAPP_NOT_CONNECTED' ? 409 : code === 'INTERNAL' ? 500 : response.status;
  return apiError(status, code, message, Array.isArray(body.problems) ? { problems: body.problems } : {});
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
    if (view === 'ai') return Response.json(await aiView(brand, Date.now()));
    if (view === 'media') {
      const id = params.get('id') ?? '';
      if (!/^[A-Za-z0-9._:=+/-]{1,200}$/.test(id)) return apiError(400, 'INVALID_REQUEST', 'id is the id of a message');
      const answer = await mediaGet(internalGet(`/api/whatsapp-media?brand=${encodeURIComponent(brand)}&id=${encodeURIComponent(id)}`));
      if (!answer.ok) return await refusal(answer);
      return new Response(answer.body, { headers: answer.headers });
    }
    if (view === 'file') {
      const kept = await readStoredFile(brand, params.get('id') ?? '');
      if (!kept) return apiError(404, 'NOT_FOUND', 'That file is not here.');
      const shown = kept.info.mime.startsWith('image/') || kept.info.mime.startsWith('video/') ? 'inline' : 'attachment';
      return new Response(Buffer.from(kept.bytes), {
        headers: {
          'content-type': kept.info.mime,
          'content-length': String(kept.bytes.length),
          'content-disposition': `${shown}; filename*=UTF-8''${encodeURIComponent(kept.info.name)}`,
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; sandbox",
          'cache-control': 'private, max-age=3600',
        },
      });
    }
    if (view === 'developers') {
      const origin = (process.env['PUBLIC_ORIGIN'] ?? new URL(request.url).origin).replace(/\/$/, '');
      return Response.json({ ...(await developersView(brand)), sendUrl: `${origin}/api/public/v1/messages/send` });
    }
    if (view === 'store') return Response.json(await storeView(brand, (process.env['PUBLIC_ORIGIN'] ?? new URL(request.url).origin).replace(/\/$/, '')));
    if (view === 'staff') return Response.json(await staffView(brand));
    if (view === 'campaign') return await recipientsOf(brand, params.get('id') ?? '');
    if (view === 'sequence') return await sequenceOf(brand, params.get('id') ?? '');
    if (view === 'flowRuns') {
      const id = params.get('id') ?? '';
      const [{ file: crm }, { file: sessions }] = await Promise.all([loadWhatsAppCrm(brand), loadFlowSessions(brand)]);
      if (!crm.flowGraphs?.some((f) => f.id === id)) return apiError(404, 'NOT_FOUND', 'That flow does not exist.');
      const names = new Map(crm.contacts.map((c) => [c.phone, c.name]));
      const [{ file: messages }, { file: numbers }] = await Promise.all([loadWhatsApp(), loadWhatsAppNumbers()]);
      const flow = crm.flowGraphs.find((f) => f.id === id);
      // Newest first.
      const runs = describeRuns((sessions.history ?? []).filter((r) => r.flowId === id).reverse(), {
        sessions: sessions.sessions,
        titles: new Map((flow?.nodes ?? []).map((node) => [node.id, node.label ?? NODE_TITLES[node.type]])),
        status: new Map(scopeMessages(messages, numbers, brand).messages.flatMap((m): [string, string][] => (m.status ? [[m.id, m.status]] : []))),
        now: Date.now(),
      }).map((run) => ({ ...run, name: names.get(run.contact) ?? null }));
      return Response.json({ id, runs });
    }
    if (view === 'overview') {
      const answer = await crmGet(internalGet(`/api/whatsapp-crm?brand=${encodeURIComponent(brand)}`));
      if (!answer.ok) return await refusal(answer);
      const data = (await answer.json()) as { setup: unknown; crm: Record<string, unknown>; stats: unknown; leads: unknown; usage: unknown; events: unknown; connections?: unknown; connectors?: unknown; flowSessions: unknown; audiences?: Record<string, unknown> };
      const { enrollments, sequenceLog: _log, usage: _crmUsage, links, campaigns, ...crm } = data.crm;
      const shownCampaigns = (Array.isArray(campaigns) ? (campaigns as Array<Record<string, unknown>>) : []).map((c) => campaignView(c, data.audiences ?? {}));
      // Each link also says where to open it and where its QR picture is: both are public addresses (the link is meant to be printed or posted), so the product need not know how they are built.
      const origin = (process.env['PUBLIC_ORIGIN'] ?? new URL(request.url).origin).replace(/\/$/, '');
      const part = (id: unknown): string => `b=${encodeURIComponent(brand)}&l=${encodeURIComponent(String(id))}`;
      const withAddresses = (Array.isArray(links) ? links : []).map((l: Record<string, unknown>) => ({ ...l, address: `${origin}/api/whatsapp-link?${part(l['id'])}`, qr: { svg: `${origin}/api/whatsapp-qr?${part(l['id'])}`, png: `${origin}/api/whatsapp-qr?${part(l['id'])}&format=png` } }));
      // Where a template is sent from another system, for the example shown beside it.
      const setup = { ...(data.setup as Record<string, unknown>), sendUrl: `${origin}/api/public/v1/messages/send` };
      return Response.json({ connected: (data.setup as { send?: boolean }).send === true, setup, usage: data.usage, ...crm, ...sequenceViews(crm, enrollments), campaigns: shownCampaigns, links: withAddresses, stats: data.stats, leads: data.leads, events: data.events, flowSessions: data.flowSessions, connections: data.connections ?? [], connectors: data.connectors ?? { googleSheets: false } });
    }
    if (view === 'chats' || view === 'chat') {
      const answer = await chatGet(internalGet(`/api/whatsapp?brand=${encodeURIComponent(brand)}${params.get('check') === '1' ? '&check=1' : ''}${view === 'chat' ? `&contact=${encodeURIComponent(params.get('contact') ?? '')}` : ''}`));
      if (!answer.ok) return await refusal(answer);
      const data = (await answer.json()) as { setup: unknown; number: unknown; conversations: unknown; quickReplies: unknown; inbox: unknown; messages: WhatsAppMessage[]; leads: unknown };
      if (view === 'chats') return Response.json({ setup: data.setup, number: data.number, conversations: data.conversations, quickReplies: data.quickReplies, inbox: data.inbox, leads: data.leads });
      const contact = params.get('contact') ?? '';
      if (!CONTACT.test(contact)) return apiError(400, 'INVALID_REQUEST', 'contact is the number of the person, digits only with the country code');
      const messages = data.messages.filter((m) => m.contact === contact);
      return Response.json({ contact, messages, ai: await aiChatView(brand, contact, messages) });
    }
    return apiError(400, 'INVALID_REQUEST', 'view is overview, chats, chat, campaign, sequence, flowRuns, media, file, signup, ai, store, staff or developers');
  } catch (error) {
    return errorResponse(error, 'read WhatsApp');
  }
}

/** The body of a POST: JSON, or for a file a multipart form whose text fields are read the same way. */
async function readBody(request: Request): Promise<{ body: Record<string, unknown> | null; file: File | null } | Response> {
  const form = request.headers.get('content-type')?.startsWith('multipart/form-data') === true;
  if (Number(request.headers.get('content-length') ?? 0) > (form ? MAX_FILE_BODY_BYTES : MAX_BODY_BYTES)) return apiError(413, 'REQUEST_TOO_LARGE', 'request too large');
  if (!form) {
    // The declared length can be missing, so what actually arrived is measured too.
    const text = await request.text().catch(() => '');
    if (Buffer.byteLength(text) > MAX_BODY_BYTES) return apiError(413, 'REQUEST_TOO_LARGE', 'request too large');
    try {
      return { body: JSON.parse(text) as Record<string, unknown> | null, file: null };
    } catch {
      return { body: null, file: null };
    }
  }
  const data = await request.formData().catch(() => null);
  const file = data?.get('file');
  // Only sending a file and uploading a template's file are forms.
  if (!data || !FILE_ACTIONS.has(String(data.get('action'))) || !(file instanceof File)) return { body: null, file: null };
  const body: Record<string, unknown> = {};
  data.forEach((value, name) => {
    if (typeof value === 'string') body[name] = value;
  });
  return { body, file };
}

export async function POST(request: Request): Promise<Response> {
  const read = await readBody(request);
  if (read instanceof Response) return read;
  const { body, file } = read;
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

    if (action === 'googleSheetsConnectUrl' && body['returnUrl'] !== undefined) {
      const product = productOf(request);
      if (product instanceof Response) return product;
      if (typeof body['returnUrl'] !== 'string' || !isReturnUrl(product, body['returnUrl'])) return apiError(400, 'RETURN_URL_NOT_REGISTERED', 'returnUrl is not one of the addresses registered for this product');
    }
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
      const saved = await chatPost(internalPost('/api/whatsapp', { action: 'setNumber', brand, phoneNumberId: done.phoneNumberId, wabaId: done.wabaId, token: done.token, ...(done.pin ? { pin: done.pin } : {}) }));
      if (!saved.ok) return await refusal(saved);
      // A WhatsApp Business app number: ask Meta for the history the owner chose to share. Meta allows it once, within 24 hours; the answer arrives as webhooks.
      const historyRequested = done.onBizApp ? await requestHistorySync(done.token, done.phoneNumberId) : false;
      return Response.json({ connected: true, ...(done.onBizApp ? { historyRequested } : {}) });
    }
    if (action === 'disconnect') {
      const answer = await chatPost(internalPost('/api/whatsapp', { action: 'removeNumber', brand }));
      return answer.ok ? Response.json({ connected: false }) : await refusal(answer);
    }

    // API keys are the customer's own: made and revoked here, never through the dashboard's code. Who may do it (the owner) is checked by the product.
    if (action === 'createApiKey') {
      if (away) return away;
      return Response.json({ ok: true, ...(await createApiKey({ product: found.product.id, externalId: body['externalId'], brand }, body['name'], Date.now())) });
    }
    if (action === 'revokeApiKey') {
      await revokeApiKey(brand, body['id']);
      return Response.json({ ok: true });
    }

    if (isAiAction(action)) {
      if (away && action !== 'discardAiDraft') return away;
      return Response.json({ ok: true, ...(await runAiAction(action, brand, Object.fromEntries((FIELDS[action] ?? []).map((field) => [field, body[field]])), Date.now())) });
    }

    if (isStoreAction(action) || isStaffAction(action)) {
      if (away) return away;
      const given = Object.fromEntries((FIELDS[action] ?? []).flatMap((field) => (body[field] === undefined ? [] : [[field, body[field]]])));
      return Response.json({ ok: true, ...(await (isStoreAction(action) ? storeAction(brand, action, given, Date.now()) : staffAction(brand, action, given, actor, Date.now()))) });
    }

    const upload = Object.hasOwn(TEMPLATE_UPLOADS, action) ? TEMPLATE_UPLOADS[action] : undefined;
    if (upload) {
      if (away) return away;
      if (!file) return apiError(400, 'INVALID_REQUEST', 'send the file as a multipart form');
      try {
        return Response.json({ ok: true, ...(await uploadTemplateFile(brand, upload, file)) });
      } catch (error) {
        if (error instanceof CrmError) return await refusal(Response.json({ error: error.message }, { status: error.status }));
        throw error;
      }
    }

    const forward: Record<string, unknown> = { brand };
    for (const field of FIELDS[action] ?? []) if (body[field] !== undefined) forward[field] = body[field];
    // Who did it is kept for these, taken from the signed-in person and never from the body.
    if (action === 'blockContact' || action === 'noteExport') forward['by'] = actor;
    if (action === 'reply' || action === 'sendTemplate' || action === 'sendFile') {
      // `by` says a person sent it from the inbox, which pauses the bot and gives them an unassigned conversation.
      if (action === 'sendFile' && !file) return apiError(400, 'INVALID_REQUEST', 'send the file as a multipart form');
      const answer = await chatPost(action === 'sendFile' ? internalFile({ ...forward, by: actor }, file as File) : internalPost('/api/whatsapp', { ...forward, by: actor, action: action === 'reply' ? 'send' : action }));
      if (!answer.ok) return await refusal(answer);
      const sent = (await answer.json()) as { id?: unknown };
      return Response.json({ ok: true, ...(typeof sent.id === 'string' ? { id: sent.id } : {}) });
    }
    if (REPLY_ACTIONS.has(action)) {
      const answer = await chatPost(internalPost('/api/whatsapp', { ...forward, action, by: actor }));
      return answer.ok ? Response.json(await answer.json()) : await refusal(answer);
    }
    if (CHAT_ACTIONS.has(action)) {
      const contact = forward['contact'];
      if (typeof contact !== 'string' || !CONTACT.test(contact)) return apiError(400, 'INVALID_REQUEST', 'contact is the number of the person, digits only with the country code');
      const answer = await chatPost(internalPost('/api/whatsapp', { ...forward, action, by: actor }));
      return answer.ok ? Response.json({ ok: true }) : await refusal(answer);
    }
    if (!CRM_ACTION_NAMES.includes(action)) return apiError(400, 'INVALID_REQUEST', 'action is not known');
    const answer = await crmPost(internalPost('/api/whatsapp-crm', { ...forward, action }));
    if (!answer.ok) return await refusal(answer);
    const data = (await answer.json()) as Record<string, unknown>;
    // The address a new token is used with, so the product need not know how it is built.
    if (action === 'createFlowWebhook') {
      const origin = (process.env['PUBLIC_ORIGIN'] ?? new URL(request.url).origin).replace(/\/$/, '');
      data['url'] = `${origin}/api/public/v1/flows/hook?brand=${encodeURIComponent(brand)}&flow=${encodeURIComponent(String(body['id']))}`;
    }
    return Response.json(data);
  } catch (error) {
    if (error instanceof ApiKeyError) return apiError(error.status, error.status === 404 ? 'NOT_FOUND' : error.status === 409 ? 'OVER_LIMIT' : 'INVALID_REQUEST', error.message);
    if (error instanceof AiError) return apiError(error.status, error.status === 400 ? 'INVALID_REQUEST' : error.status === 502 ? 'SERVICE_UNAVAILABLE' : 'CONFLICT', error.message);
    if (error instanceof CrmError) return apiError(error.status, error.status === 400 ? 'INVALID_REQUEST' : 'CONFLICT', error.message);
    if (isTokenError(error)) return apiError(409, 'WHATSAPP_TOKEN_EXPIRED', TOKEN_EXPIRED_MESSAGE);
    return errorResponse(error, 'do that');
  }
}
