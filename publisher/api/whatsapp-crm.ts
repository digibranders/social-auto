/**
 * One client's WhatsApp customer book and automation. Called only by the dashboard server (EDIT_SECRET).
 *
 * GET  /api/whatsapp-crm?brand=x   The client's contacts, groups, templates, campaigns, sequences, flows, and what is set up.
 * POST /api/whatsapp-crm           {"brand", "action", ...}; the actions are listed by domain in api/_crm/ (contacts, templates, campaigns, ...).
 *
 * Local actions only change the document. Meta actions talk to WhatsApp: submitting a template, reading the approvals, sending a
 * campaign (an approved template to the contacts who agreed, one batch per run) and sending the sequence steps that are due.
 */
import { randomBytes } from 'node:crypto';
import { allBrands } from '../lib/clients.js';
import { encrypt, parseKey } from '../lib/crypto.js';
import { describeError, isAuthorized, json } from '../lib/http.js';
import { scheduleData } from '../lib/schedule-source.js';
import { parseSchedule } from '../lib/schedule.js';
import { loadClients, loadWhatsApp, loadWhatsAppCrm, loadWhatsAppNumbers, storeConfigured } from '../lib/store.js';
import {
  addSent,
  campaignById,
  campaignExtras,
  claimBatch,
  cleanEventsUrl,
  closeCampaign,
  CrmError,
  dailyCap,
  keptRoom,
  dueCampaigns,
  fillParams,
  recordCampaign,
  recordDeliveries,
  releaseClaim,
  furthestDelivery,
  sentToday,
  templateById,
  audienceCount,
  type CampaignResult,
} from '../lib/whatsapp-crm.js';
import { mergeActions } from '../lib/merge-actions.js';
import { CAMPAIGNS_ACTIONS } from './_crm/campaigns.js';
import { changeCrm } from './_crm/change-crm.js';
import { changeContactPhone, CONTACT_META_ACTIONS } from './_crm/contact-numbers.js';
import { CONTACTS_ACTIONS } from './_crm/contacts.js';
import { EVENTS_ACTIONS } from './_crm/events.js';
import { FLOWS_ACTIONS } from './_crm/flows.js';
import { LINKS_ACTIONS } from './_crm/links.js';
import { SEQUENCES_ACTIONS } from './_crm/sequences.js';
import { runSequences } from './_crm/sequences-run.js';
import { removeTemplate, TEMPLATES_ACTIONS, TEMPLATES_META_ACTIONS } from './_crm/templates.js';
import { sampleAppId } from './_crm/template-media.js';
import type { Change, MetaAction } from './_crm/types.js';
import { FlowProblemsError } from '../lib/whatsapp-flow-edit.js';
import { activeSessionCounts } from '../lib/whatsapp-flows-run.js';
import { CONNECTOR_ACTIONS, ConnectionInUseError, connectionsForChecks, connectorAction, connectorsView, isConnectorAction } from './whatsapp-connectors.js';
import { resolveMedia } from '../lib/whatsapp-files.js';
import { keepSent } from '../lib/whatsapp-keep.js';
import { BRAND, brandConfig } from '../lib/whatsapp-numbers.js';
import { isTokenError, leadCounts, sendTemplate, TOKEN_EXPIRED_MESSAGE, WhatsAppApiError, type WhatsAppConfig } from '../lib/whatsapp.js';
import { clickBase } from '../lib/whatsapp-clicks.js';
import { renderTemplate } from '../lib/whatsapp-template-shape.js';
import { scopeMessages } from '../lib/whatsapp-numbers.js';

const MAX_BODY_BYTES = 512 * 1024;
const plannedBrands = (): string[] => parseSchedule(scheduleData).map((p) => p.brand ?? 'default');

const LOCAL_ACTIONS = mergeActions<Change>(CONTACTS_ACTIONS, TEMPLATES_ACTIONS, CAMPAIGNS_ACTIONS, SEQUENCES_ACTIONS, FLOWS_ACTIONS, LINKS_ACTIONS, EVENTS_ACTIONS);

/** Sending a campaign and running sequences stay here, because the timer calls them too. */
const SENDING_ACTIONS: Record<string, MetaAction> = {
  sendCampaign: (brand, config, body, now) => sendCampaign(brand, config, body['id'], now),
  runSequences: async (brand, config, _body, now) => ({ ...(await runSequences(brand, config, now)) }),
};
const META_ACTIONS = mergeActions<MetaAction>(TEMPLATES_META_ACTIONS, SENDING_ACTIONS, CONTACT_META_ACTIONS);
/** Every action POST /api/whatsapp-crm knows, for the product API to allow by name. */
export const CRM_ACTION_NAMES: readonly string[] = [...Object.keys(LOCAL_ACTIONS), ...Object.keys(META_ACTIONS), 'deleteTemplate', ...CONNECTOR_ACTIONS, 'setEvents', 'changeContactPhone'];

function denied(request: Request): Response | null {
  if (!isAuthorized(request, process.env['EDIT_SECRET'])) return json(401, { error: 'unauthorized' });
  if (!storeConfigured()) return json(503, { error: 'storage is not set up' });
  return null;
}

async function readBrand(value: unknown): Promise<{ brand: string } | Response> {
  if (typeof value !== 'string' || !BRAND.test(value) || value === 'unassigned') return json(400, { error: 'Pick a client first.' });
  const known = allBrands(plannedBrands(), (await loadClients()).file);
  if (!known.has(value)) return json(400, { error: `unknown client "${value}"` });
  return { brand: value };
}

export { changeCrm, runSequences };

export async function GET(request: Request): Promise<Response> {
  const refused = denied(request);
  if (refused) return refused;
  const brand = await readBrand(new URL(request.url).searchParams.get('brand'));
  if (brand instanceof Response) return brand;
  const [{ file }, { file: numbers }, { file: messages }] = await Promise.all([loadWhatsAppCrm(brand.brand), loadWhatsAppNumbers(), loadWhatsApp()]);
  const config = brandConfig(numbers, brand.brand);
  // How each campaign's messages did, from the delivery updates Meta sent for them. Meta can take a message and refuse to deliver it later.
  const state = new Map(scopeMessages(messages, numbers, brand.brand).messages.map((m) => [m.id, m.status]));
  const stats: Record<string, { delivered: number; read: number; undelivered: number }> = {};
  for (const campaign of file.campaigns) {
    const mine = campaign.results.flatMap((r) => (r.messageId ? [furthestDelivery(r.status, state.get(r.messageId))] : []));
    stats[campaign.id] = { delivered: mine.filter((x) => x === 'delivered' || x === 'read').length, read: mine.filter((x) => x === 'read').length, undelivered: mine.filter((x) => x === 'failed').length };
  }
  // How many people each campaign targets right now, by campaign id.
  const audiences = Object.fromEntries(file.campaigns.map((c) => [c.id, audienceCount(file, c)]));
  const { events, ...open } = file;
  return json(200, {
    brand: brand.brand,
    setup: { send: config !== null, waba: Boolean(config?.wabaId), templateSamples: Boolean(config?.wabaId) && sampleAppId() !== null, ...(clickBase() ? { clickCounting: true } : {}), ...(config?.wabaId ? { wabaId: config.wabaId } : {}) },
    crm: open,
    stats,
    audiences,
    ...(await connectorsView(brand.brand)),
    flowSessions: await activeSessionCounts(brand.brand, Date.now()),
    usage: { sentToday: sentToday(file, Date.now()), cap: dailyCap(process.env, file.metaLimit), kept: keptRoom(file, dailyCap(process.env, file.metaLimit)) },
    leads: leadCounts(scopeMessages(messages, numbers, brand.brand)),
    events: events ? { url: events.url } : null,
  });
}

/**
 * Sends one batch of a campaign. The batch is claimed in the book before the first send, so runs that overlap, or a restart part way
 * through, never send a person twice. The timer sends the batches that follow (runDueCampaigns).
 */
async function sendCampaign(brand: string, config: WhatsAppConfig, campaignId: unknown, now: number): Promise<Record<string, unknown>> {
  const { file } = await loadWhatsAppCrm(brand);
  const before = campaignById(file, campaignId);
  const template = templateById(file, before.templateId);
  if (template.status !== 'approved') throw new CrmError('That template is no longer approved.', 409);
  // Before anyone is claimed: a file that cannot be uploaded again stops the run with nothing marked.
  const media = await resolveMedia(config, brand, before.media ?? [], now);
  const extras = campaignExtras(before, media);
  const cap = dailyCap(process.env, file.metaLimit);
  const plan = await changeCrm(brand, (crm) => {
    const taken = claimBatch(crm, before.id, cap, now);
    return { crm: taken.crm, extra: taken };
  });
  if (plan.problem === 'busy') throw new CrmError('This campaign is already being sent.', 409);
  if (plan.problem === 'limit') throw new CrmError(`Today's limit of ${cap - keptRoom(file, cap)} messages is reached. The rest goes out tomorrow.`, 429);
  if (plan.problem === 'nobody') throw new CrmError(plan.skipped > 0 ? `Nobody to send to: ${plan.skipped} contact(s) have not agreed to receive messages.` : 'Nobody to send to: the group has no contacts.', 409);
  const results: CampaignResult[] = [];
  let tokenFailed = false;
  for (const contact of plan.recipients) {
    try {
      const params = fillParams(template, before.params, contact, before.fallbacks, extras);
      const id = await sendTemplate(config, contact.phone, template.name, template.language, params, template, extras);
      results.push({ phone: contact.phone, messageId: id });
      await keepSent({ id, direction: 'out', contact: contact.phone, type: 'template', text: `[template: ${template.name}] ${renderTemplate(template, params)}`, at: new Date(now).toISOString(), phoneNumberId: config.phoneNumberId, status: 'sent' });
    } catch (error) {
      // A token that no longer works fails every send, so stop here: nobody is marked as failed and the rest can go out once it is replaced.
      if (isTokenError(error)) {
        tokenFailed = true;
        break;
      }
      console.error(`whatsapp: campaign ${before.id}: ${contact.phone}: ${describeError(error)}`);
      // A value we could not fill says so in our own words; a refusal by Meta keeps its number so the customer can look it up.
      if (error instanceof CrmError) results.push({ phone: contact.phone, error: error.message });
      else results.push({ phone: contact.phone, error: 'Meta did not accept this one', ...(error instanceof WhatsAppApiError && error.code !== null ? { code: error.code } : {}) });
    }
  }
  const accepted = results.filter((r) => r.messageId).length;
  const left = plan.remaining + (plan.recipients.length - results.length);
  // Updates that arrived while the batch was going are in the chat's messages already.
  const { file: messages } = await loadWhatsApp();
  const arrived = messages.messages.flatMap((m) => (m.direction === 'out' && m.status ? [{ id: m.id, status: m.status, ...(m.error ? { error: m.error } : {}), ...(m.errorCode !== undefined ? { errorCode: m.errorCode } : {}) }] : []));
  await changeCrm(brand, (crm) => {
    if (tokenFailed && results.length === 0) return { crm: releaseClaim(crm, before), extra: null };
    return { crm: recordDeliveries(addSent(recordCampaign(crm, before.id, results, plan.skipped, left), accepted, now), arrived).crm, extra: null };
  });
  if (tokenFailed) throw new CrmError(TOKEN_EXPIRED_MESSAGE, 409);
  return { sent: accepted, failed: results.length - accepted, skipped: plan.skipped, remaining: plan.remaining };
}

/** Sends the next batch of every campaign that is under way or whose scheduled time has come. */
export async function runDueCampaigns(brand: string, config: WhatsAppConfig, now: number): Promise<{ campaigns: number; sent: number; failed: number }> {
  const { file } = await loadWhatsAppCrm(brand);
  let sent = 0;
  let failed = 0;
  const due = dueCampaigns(file, now);
  for (const campaign of due) {
    try {
      const done = await sendCampaign(brand, config, campaign.id, now);
      sent += Number(done['sent'] ?? 0);
      failed += Number(done['failed'] ?? 0);
    } catch (error) {
      // "Nobody to send to" is not a failure: the campaign is finished or has no agreed contacts, so it is closed rather than tried every run.
      if (error instanceof CrmError && error.message.startsWith('Nobody to send to')) await changeCrm(brand, (crm) => ({ crm: closeCampaign(crm, campaign.id), extra: null }));
      else if (error instanceof CrmError && error.message === TOKEN_EXPIRED_MESSAGE) {
        console.error(`whatsapp: scheduled campaign ${campaign.id}: the access token has expired`);
        break;
      } else if (error instanceof CrmError && error.status === 429) break; // the day's limit is reached: leave every campaign as it is, the next day's run continues
      else console.error(`whatsapp: scheduled campaign ${campaign.id}: ${describeError(error)}`);
    }
  }
  return { campaigns: due.length, sent, failed };
}

async function metaAction(brand: string, run: MetaAction, body: Record<string, unknown>, now: number): Promise<Record<string, unknown>> {
  const { file: numbers } = await loadWhatsAppNumbers();
  const config = brandConfig(numbers, brand);
  if (!config) throw new CrmError('This client has no WhatsApp number that can send yet. Add it under Settings.', 503);
  return run(brand, config, body, now);
}

export async function POST(request: Request): Promise<Response> {
  const refused = denied(request);
  if (refused) return refused;
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return json(413, { error: 'request too large' });
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return json(400, { error: 'The request is not valid.' });
  const scope = await readBrand(body['brand']);
  if (scope instanceof Response) return scope;
  const action = typeof body['action'] === 'string' ? body['action'] : '';
  const now = Date.now();
  try {
    if (action === 'setEvents') {
      const url = cleanEventsUrl(body['url']);
      let key: Buffer;
      try {
        key = parseKey(process.env['CHANNEL_KEY']);
      } catch {
        throw new CrmError('The server cannot keep a secret safely yet (its encryption key is not set).', 503);
      }
      const secret = randomBytes(24).toString('hex');
      await changeCrm(scope.brand, (crm) => ({ crm: { ...crm, events: { url, secret: encrypt(secret, key) } }, extra: null }));
      // The secret is shown once, here: the other system needs it to check our signature.
      return json(200, { ok: true, secret });
    }
    if (action === 'changeContactPhone') return json(200, { ok: true, ...(await changeContactPhone(scope.brand, body, now)) });
    if (isConnectorAction(action)) return json(200, { ok: true, ...(await connectorAction(scope.brand, action, body, now, new URL(request.url).origin)) });
    // Deleting talks to Meta only for a template Meta holds, so a draft can go with no number connected.
    if (action === 'deleteTemplate') {
      const { file: numbers } = await loadWhatsAppNumbers();
      return json(200, { ok: true, ...(await removeTemplate(scope.brand, brandConfig(numbers, scope.brand), body)) });
    }
    const meta = Object.hasOwn(META_ACTIONS, action) ? META_ACTIONS[action] : undefined;
    if (meta) return json(200, { ok: true, ...(await metaAction(scope.brand, meta, body, now)) });
    const local = Object.hasOwn(LOCAL_ACTIONS, action) ? LOCAL_ACTIONS[action] : undefined;
    if (!local) return json(400, { error: 'That action is not known.' });
    // The publish check also looks at the saved connections, which live in their own file.
    const connections = action === 'publishFlowGraph' || action === 'validateFlowGraph' ? await connectionsForChecks(scope.brand) : [];
    const extra = await changeCrm(scope.brand, (crm) => {
      const changed = local(crm, body, now, connections);
      return { crm: changed.crm, extra: changed.extra ?? {} };
    });
    return json(200, { ok: true, ...extra });
  } catch (error) {
    if (error instanceof FlowProblemsError || error instanceof ConnectionInUseError) return json(error.status, { error: error.message, problems: error.problems });
    if (error instanceof CrmError) return json(error.status, { error: error.message });
    if (isTokenError(error)) return json(409, { error: TOKEN_EXPIRED_MESSAGE });
    console.error(`whatsapp-crm: ${action} failed: ${describeError(error)}`);
    return json(500, { error: 'That could not be done.' });
  }
}
