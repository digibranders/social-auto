/**
 * GET  /api/whatsapp-crm?brand=x   One client's contacts, groups, templates, campaigns, sequences and flows.
 * POST /api/whatsapp-crm           {"brand", "action", ...}   Changes them, or talks to WhatsApp (see ACTIONS).
 *
 * Signed-in people only, from this site's own pages only (writes). The publisher does the work and checks the details; this function
 * keeps out anything that is not a known action with its known fields, and reaches the publisher with a secret the browser never sees.
 * Sending a campaign, or turning on a sequence or a flow, is a message to customers, so those follow the publishing switch like every
 * other thing that goes out.
 */
import { describeError, json } from '../lib/http.js';
import { PUBLISHING_OFF_MESSAGE, publishingEnabled } from '../lib/publishing.js';
import { isSameOrigin, isSignedIn } from '../lib/security.js';
import { parseCrm } from '../shared/whatsapp-crm.js';

const TIMEOUT_MS = 120_000;
const MAX_BODY_BYTES = 512 * 1024;
const CLIENT = /^[a-z0-9][a-z0-9-]{0,40}$/;

/** Every action the page may ask for, with the fields it may carry. */
const ACTIONS: Record<string, readonly string[]> = {
  addContact: ['phone', 'name', 'groups', 'optIn'],
  importContacts: ['text', 'group', 'optIn'],
  setContact: ['id', 'optIn', 'groups', 'name'],
  deleteContact: ['id'],
  addGroup: ['name'],
  addContactsToGroup: ['group', 'phones'],
  deleteGroup: ['name'],
  createTemplate: ['name', 'language', 'category', 'body', 'examples', 'footer', 'buttons'],
  deleteTemplate: ['id'],
  submitTemplate: ['id'],
  syncTemplates: [],
  createCampaign: ['name', 'templateId', 'group', 'params', 'scheduledAt', 'phones', 'optedInOnly', 'fallbacks'],
  deleteCampaign: ['id'],
  sendCampaign: ['id'],
  createSequence: ['name', 'group', 'steps'],
  setSequenceEnabled: ['id', 'enabled'],
  deleteSequence: ['id'],
  runSequences: [],
  createFlow: ['name', 'keywords', 'reply', 'addToGroup', 'buttons'],
  setFlowEnabled: ['id', 'enabled'],
  deleteFlow: ['id'],
  createFlowGraph: ['name'],
  saveFlowGraph: ['id', 'name', 'trigger', 'nodes', 'edges'],
  validateFlowGraph: ['id'],
  publishFlowGraph: ['id'],
  unpublishFlowGraph: ['id'],
  deleteFlowGraph: ['id'],
  reorderFlowGraphs: ['ids'],
  setDefaultReply: ['kind', 'reply', 'buttons'],
  setDefaultEnabled: ['kind', 'enabled'],
  clearDefaultReply: ['kind'],
  createLink: ['name', 'phone', 'code', 'text'],
  deleteLink: ['id'],
  addHttpAuth: ['label', 'headerName', 'headerValue'],
  renameConnection: ['id', 'label'],
  removeConnection: ['id'],
  googleSheetsConnectUrl: ['connectionId'],
  createSheet: ['connectionId', 'title', 'headers'],
  setEvents: ['url'],
  clearEvents: [],
};

/** Actions that start messages to customers (directly, or by turning on something that will). */
const sends = (action: string, body: Record<string, unknown>): boolean =>
  action === 'sendCampaign' || action === 'runSequences' || action === 'publishFlowGraph' || ((action === 'setSequenceEnabled' || action === 'setFlowEnabled' || action === 'setDefaultEnabled') && body['enabled'] === true);

function publisher(): { url: URL; secret: string } | null {
  const target = process.env['EDIT_URL'];
  const secret = process.env['EDIT_SECRET'];
  return target && secret ? { url: new URL('/api/whatsapp-crm', target), secret } : null;
}

export async function GET(request: Request): Promise<Response> {
  if (!isSignedIn(request, process.env['SESSION_SECRET'], Date.now())) return json(401, { error: 'Not signed in' });
  const brand = new URL(request.url).searchParams.get('brand') ?? '';
  if (!CLIENT.test(brand) || brand === 'unassigned') return json(400, { error: 'Pick a client first.' });
  const upstream = publisher();
  if (!upstream) return json(503, { error: 'Editing is not configured' });
  upstream.url.searchParams.set('brand', brand);
  try {
    const response = await fetch(upstream.url, { headers: { Authorization: `Bearer ${upstream.secret}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) return json(502, { error: `The publisher answered ${response.status}` });
    return json(200, { ...parseCrm(await response.json().catch(() => null)) });
  } catch (error) {
    return json(502, { error: describeError(error) });
  }
}

export async function POST(request: Request): Promise<Response> {
  if (!isSignedIn(request, process.env['SESSION_SECRET'], Date.now())) return json(401, { error: 'Not signed in' });
  if (!isSameOrigin(request)) return json(403, { error: 'Request not allowed' });
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return json(413, { error: 'That is too large' });
  const raw = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const action = typeof raw?.['action'] === 'string' ? raw['action'] : '';
  const fields = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : undefined;
  if (!raw || !fields) return json(400, { error: 'That action is not known.' });
  if (typeof raw['brand'] !== 'string' || !CLIENT.test(raw['brand']) || raw['brand'] === 'unassigned') return json(400, { error: 'Pick a client first.' });
  if (sends(action, raw) && !publishingEnabled()) return json(503, { error: PUBLISHING_OFF_MESSAGE });
  const upstream = publisher();
  if (!upstream) return json(503, { error: 'Editing is not configured' });

  const forward: Record<string, unknown> = { brand: raw['brand'], action };
  for (const field of fields) if (raw[field] !== undefined) forward[field] = raw[field];
  try {
    const response = await fetch(upstream.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${upstream.secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(forward),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const answer = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (response.ok) {
      // Only the plain facts the page shows come back: counts, a status and the id of something just made.
      const keep: Record<string, unknown> = { ok: true };
      // The secret of the events address is handed back once, and only for that action.
      for (const key of ['id', 'status', 'added', 'skipped', 'sent', 'failed', 'remaining', 'changed', ...(action === 'setEvents' ? ['secret'] : []), ...(action === 'googleSheetsConnectUrl' || action === 'createSheet' ? ['url'] : []), ...(action === 'createSheet' ? ['sheet'] : [])]) {
        const value = answer?.[key];
        if (typeof value === 'string' || typeof value === 'number') keep[key] = value;
      }
      // What checking a flow found: plain sentences and the ids of the steps they are about.
      for (const key of ['problems', 'nodes']) {
        const value = answer?.[key];
        if (Array.isArray(value)) keep[key] = value.filter((v): v is string => typeof v === 'string').slice(0, 100);
      }
      return json(200, keep);
    }
    const reason = answer?.['error'];
    const known = response.status >= 400 && response.status < 500 && typeof reason === 'string';
    const problems = Array.isArray(answer?.['problems']) ? answer['problems'].filter((v): v is string => typeof v === 'string').slice(0, 100) : undefined;
    return json(known ? response.status : 502, { error: known ? reason : `The publisher answered ${response.status}`, ...(known && problems ? { problems } : {}) });
  } catch (error) {
    return json(502, { error: describeError(error) });
  }
}
