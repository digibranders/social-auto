/**
 * One client's WhatsApp customer book and automation. Called only by the dashboard server (EDIT_SECRET).
 *
 * GET  /api/whatsapp-crm?brand=x   The client's contacts, groups, templates, campaigns, sequences, flows, and what is set up.
 * POST /api/whatsapp-crm           {"brand", "action", ...}; the actions are listed in LOCAL_ACTIONS and META_ACTIONS below.
 *
 * Local actions only change the document. Meta actions talk to WhatsApp: submitting a template, reading the approvals, sending a
 * campaign (an approved template to the contacts who agreed, at most one batch at a time) and sending the sequence steps that are due.
 */
import { randomBytes } from 'node:crypto';
import { allBrands } from '../lib/clients.js';
import { encrypt, parseKey } from '../lib/crypto.js';
import { describeError, isAuthorized, json } from '../lib/http.js';
import { inTurn } from '../lib/in-turn.js';
import { EditError } from '../lib/overrides.js';
import { scheduleData } from '../lib/schedule-source.js';
import { parseSchedule } from '../lib/schedule.js';
import { loadClients, loadWhatsApp, loadWhatsAppCrm, loadWhatsAppNumbers, saveWhatsAppCrm, storeConfigured } from '../lib/store.js';
import {
  addContact,
  addGroup,
  advanceEnrollment,
  applyMetaStatuses,
  addSent,
  campaignById,
  capLeft,
  cleanEventsUrl,
  closeCampaign,
  createCampaign,
  createLink,
  deleteLink,
  dueCampaigns,
  clearDefaultReply,
  createFlow,
  dailyCap,
  importMetaTemplates,
  limitOfTier,
  createSequence,
  createTemplate,
  CrmError,
  deleteCampaign,
  deleteContact,
  deleteFlow,
  deleteGroup,
  deleteSequence,
  deleteTemplate,
  dueEnrollments,
  enrollNew,
  fillParams,
  importContacts,
  nextRecipients,
  recordCampaign,
  setContact,
  setDefaultEnabled,
  setDefaultReply,
  sentToday,
  setFlowEnabled,
  setSequenceEnabled,
  setTemplateStatus,
  templateById,
  type CampaignResult,
  type CrmFile,
} from '../lib/whatsapp-crm.js';
import { createFlowGraph, deleteFlowGraph, FlowProblemsError, publishFlowGraph, reorderFlowGraphs, saveFlowGraph, unpublishFlowGraph, validateFlowGraph } from '../lib/whatsapp-flow-edit.js';
import { activeSessionCounts } from '../lib/whatsapp-flows-run.js';
import { CONNECTOR_ACTIONS, ConnectionInUseError, connectionsForChecks, connectorAction, connectorsView, isConnectorAction } from './whatsapp-connectors.js';
import { keepSent, sendAndKeep } from '../lib/whatsapp-keep.js';
import { BRAND, brandConfig } from '../lib/whatsapp-numbers.js';
import { describeNumber, fetchTemplates, isTokenError, leadCounts, sendTemplate, submitTemplate, TOKEN_EXPIRED_MESSAGE, type WhatsAppConfig } from '../lib/whatsapp.js';
import { scopeMessages } from '../lib/whatsapp-numbers.js';

const MAX_BODY_BYTES = 512 * 1024;
const CRM_TURN = 'whatsapp:crm';
const plannedBrands = (): string[] => parseSchedule(scheduleData).map((p) => p.brand ?? 'default');

type Connections = Awaited<ReturnType<typeof connectionsForChecks>>;
type Change = (crm: CrmFile, body: Record<string, unknown>, now: number, connections: Connections) => { crm: CrmFile; extra?: Record<string, unknown> };

const LOCAL_ACTIONS: Record<string, Change> = {
  addContact: (crm, b, now) => ({ crm: addContact(crm, { phone: b['phone'], name: b['name'], groups: b['groups'], optIn: b['optIn'] }, now) }),
  importContacts: (crm, b, now) => {
    const done = importContacts(crm, b['text'], b['group'], b['optIn'], now);
    return { crm: done.crm, extra: { added: done.added, skipped: done.skipped } };
  },
  setContact: (crm, b) => ({ crm: setContact(crm, b['id'], { optIn: b['optIn'], groups: b['groups'], name: b['name'] }) }),
  deleteContact: (crm, b) => ({ crm: deleteContact(crm, b['id']) }),
  addGroup: (crm, b) => ({ crm: addGroup(crm, b['name']) }),
  deleteGroup: (crm, b) => ({ crm: deleteGroup(crm, b['name']) }),
  createTemplate: (crm, b, now) => {
    const made = createTemplate(crm, { name: b['name'], language: b['language'], category: b['category'], body: b['body'], examples: b['examples'], footer: b['footer'], buttons: b['buttons'] }, now);
    return { crm: made.crm, extra: { id: made.template.id } };
  },
  deleteTemplate: (crm, b) => ({ crm: deleteTemplate(crm, b['id']) }),
  createCampaign: (crm, b, now) => {
    const made = createCampaign(crm, { name: b['name'], templateId: b['templateId'], group: b['group'], params: b['params'], scheduledAt: b['scheduledAt'] }, now);
    return { crm: made.crm, extra: { id: made.campaign.id } };
  },
  deleteCampaign: (crm, b) => ({ crm: deleteCampaign(crm, b['id']) }),
  createSequence: (crm, b) => {
    const made = createSequence(crm, { name: b['name'], group: b['group'], steps: b['steps'] });
    return { crm: made.crm, extra: { id: made.sequence.id } };
  },
  setSequenceEnabled: (crm, b, now) => ({ crm: b['enabled'] === true ? enrollNew(setSequenceEnabled(crm, b['id'], true), now) : setSequenceEnabled(crm, b['id'], false) }),
  deleteSequence: (crm, b) => ({ crm: deleteSequence(crm, b['id']) }),
  createFlow: (crm, b) => {
    const made = createFlow(crm, { name: b['name'], keywords: b['keywords'], reply: b['reply'], addToGroup: b['addToGroup'], buttons: b['buttons'] });
    return { crm: made.crm, extra: { id: made.flow.id } };
  },
  setFlowEnabled: (crm, b) => ({ crm: setFlowEnabled(crm, b['id'], b['enabled']) }),
  deleteFlow: (crm, b) => ({ crm: deleteFlow(crm, b['id']) }),
  createFlowGraph: (crm, b) => {
    const made = createFlowGraph(crm, { name: b['name'] });
    return { crm: made.crm, extra: { id: made.flow.id } };
  },
  saveFlowGraph: (crm, b) => ({ crm: saveFlowGraph(crm, { id: b['id'], name: b['name'], trigger: b['trigger'], nodes: b['nodes'], edges: b['edges'] }).crm }),
  validateFlowGraph: (crm, b, _now, connections) => ({ crm, extra: { ...validateFlowGraph(crm, b['id'], connections) } }),
  publishFlowGraph: (crm, b, _now, connections) => ({ crm: publishFlowGraph(crm, b['id'], connections) }),
  unpublishFlowGraph: (crm, b) => ({ crm: unpublishFlowGraph(crm, b['id']) }),
  deleteFlowGraph: (crm, b) => ({ crm: deleteFlowGraph(crm, b['id']) }),
  reorderFlowGraphs: (crm, b) => ({ crm: reorderFlowGraphs(crm, b['ids']) }),
  setDefaultReply: (crm, b) => ({ crm: setDefaultReply(crm, { kind: b['kind'], reply: b['reply'], buttons: b['buttons'] }) }),
  setDefaultEnabled: (crm, b) => ({ crm: setDefaultEnabled(crm, b['kind'], b['enabled']) }),
  clearDefaultReply: (crm, b) => ({ crm: clearDefaultReply(crm, b['kind']) }),
  createLink: (crm, b, now) => {
    const made = createLink(crm, { name: b['name'], phone: b['phone'], code: b['code'], text: b['text'] }, now);
    return { crm: made.crm, extra: { id: made.link.id } };
  },
  deleteLink: (crm, b) => ({ crm: deleteLink(crm, b['id']) }),
  clearEvents: (crm) => {
    const { events: _gone, ...rest } = crm;
    return { crm: rest };
  },
};

const META_ACTIONS = ['submitTemplate', 'syncTemplates', 'sendCampaign', 'runSequences'] as const;
/** Every action POST /api/whatsapp-crm knows, for the product API to allow by name. */
export const CRM_ACTION_NAMES: readonly string[] = [...Object.keys(LOCAL_ACTIONS), ...META_ACTIONS, ...CONNECTOR_ACTIONS, 'setEvents'];
type MetaAction = (typeof META_ACTIONS)[number];
const isMetaAction = (value: string): value is MetaAction => (META_ACTIONS as readonly string[]).includes(value);

/** Reads, changes and saves the document, waiting for its turn and retrying against a save made at the same moment. */
export async function changeCrm<T>(brand: string, change: (crm: CrmFile) => { crm: CrmFile; extra: T }): Promise<T> {
  return inTurn(`${CRM_TURN}:${brand}`, async () => {
    for (let attempt = 1; ; attempt++) {
      const { file, etag } = await loadWhatsAppCrm(brand);
      const changed = change(file);
      try {
        await saveWhatsAppCrm(brand, changed.crm, etag);
        return changed.extra;
      } catch (error) {
        if (error instanceof EditError && error.code === 'CONFLICT' && attempt < 4) continue;
        throw error;
      }
    }
  });
}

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
    const mine = campaign.results.flatMap((r) => (r.messageId ? [state.get(r.messageId)] : []));
    stats[campaign.id] = { delivered: mine.filter((x) => x === 'delivered' || x === 'read').length, read: mine.filter((x) => x === 'read').length, undelivered: mine.filter((x) => x === 'failed').length };
  }
  const { events, ...open } = file;
  return json(200, {
    brand: brand.brand,
    setup: { send: config !== null, waba: Boolean(config?.wabaId) },
    crm: open,
    stats,
    ...(await connectorsView(brand.brand)),
    flowSessions: await activeSessionCounts(brand.brand, Date.now()),
    usage: { sentToday: sentToday(file, Date.now()), cap: dailyCap(process.env, file.metaLimit) },
    leads: leadCounts(scopeMessages(messages, numbers, brand.brand)),
    events: events ? { url: events.url } : null,
  });
}

/** Sends the next batch of a campaign. The campaign is looked at again after the sends, so a change made meanwhile is not lost. */
const sending = new Set<string>();
async function sendCampaign(brand: string, config: WhatsAppConfig, campaignId: unknown, now: number): Promise<Record<string, unknown>> {
  const { file } = await loadWhatsAppCrm(brand);
  const campaign = campaignById(file, campaignId);
  const template = templateById(file, campaign.templateId);
  if (template.status !== 'approved') throw new CrmError('That template is no longer approved.', 409);
  if (sending.has(campaign.id)) throw new CrmError('This campaign is already being sent.', 409);
  const cap = dailyCap(process.env, file.metaLimit);
  const room = capLeft(file, cap, now);
  const plan = nextRecipients(file, campaign, room);
  if (plan.recipients.length === 0 && room === 0 && (plan.remaining > 0 || nextRecipients(file, campaign).recipients.length > 0)) {
    throw new CrmError(`Today's limit of ${cap} messages is reached. The rest goes out tomorrow.`, 429);
  }
  if (plan.recipients.length === 0) throw new CrmError(plan.skipped > 0 ? `Nobody to send to: ${plan.skipped} contact(s) have not agreed to receive messages.` : 'Nobody to send to: the group has no contacts.', 409);
  sending.add(campaign.id);
  const results: CampaignResult[] = [];
  let tokenFailed = false;
  try {
    for (const contact of plan.recipients) {
      try {
        const params = fillParams(template, campaign.params, contact);
        const id = await sendTemplate(config, contact.phone, template.name, template.language, params);
        results.push({ phone: contact.phone, messageId: id });
        await keepSent({ id, direction: 'out', contact: contact.phone, type: 'template', text: `[template: ${template.name}] ${template.body.replace(/\{\{(\d+)\}\}/g, (_m, n: string) => params[Number(n) - 1] ?? '')}`, at: new Date(now).toISOString(), phoneNumberId: config.phoneNumberId, status: 'sent' });
      } catch (error) {
        // A token that no longer works fails every send, so stop here: nobody is marked as failed and the rest can go out once it is replaced.
        if (isTokenError(error)) {
          tokenFailed = true;
          break;
        }
        console.error(`whatsapp: campaign ${campaign.id}: ${contact.phone}: ${describeError(error)}`);
        results.push({ phone: contact.phone, error: 'Meta did not accept this one' });
      }
    }
  } finally {
    sending.delete(campaign.id);
  }
  const accepted = results.filter((r) => r.messageId).length;
  if (!(tokenFailed && results.length === 0)) {
    const left = plan.remaining + (plan.recipients.length - results.length);
    await changeCrm(brand, (crm) => ({ crm: addSent(recordCampaign(crm, campaign.id, results, plan.skipped, left), accepted, now), extra: null }));
  }
  if (tokenFailed) throw new CrmError(TOKEN_EXPIRED_MESSAGE, 409);
  return { sent: results.filter((r) => r.messageId).length, failed: results.filter((r) => r.error).length, skipped: plan.skipped, remaining: plan.remaining };
}

/** Sends the next batch of every scheduled campaign whose time has come. */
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

/** Sends the sequence steps that are due. Contacts who joined a group since the last run are enrolled first. */
export async function runSequences(brand: string, config: WhatsAppConfig, now: number): Promise<{ sent: number; failed: number }> {
  await changeCrm(brand, (crm) => ({ crm: enrollNew(crm, now), extra: null }));
  const { file } = await loadWhatsAppCrm(brand);
  let sent = 0;
  let failed = 0;
  let room = capLeft(file, dailyCap(process.env, file.metaLimit), now);
  for (const enrollment of dueEnrollments(file, now)) {
    if (room <= 0) break; // the day's limit is reached: what is still due waits until tomorrow
    const sequence = file.sequences.find((s) => s.id === enrollment.sequenceId);
    const contact = file.contacts.find((c) => c.id === enrollment.contactId);
    const step = sequence?.steps[enrollment.step];
    if (!sequence?.enabled || !contact || !step) continue;
    if (contact.optIn !== 'yes') continue;
    try {
      const template = templateById(file, step.templateId);
      if (template.status !== 'approved') continue;
      const params = fillParams(template, step.params, contact);
      const words = `[template: ${template.name}] ${template.body.replace(/\{\{(\d+)\}\}/g, (_m, n: string) => params[Number(n) - 1] ?? '')}`;
      await sendAndKeep({ direction: 'out', contact: contact.phone, type: 'template', text: words, at: new Date(now).toISOString(), phoneNumberId: config.phoneNumberId }, () => sendTemplate(config, contact.phone, template.name, template.language, params));
      sent++;
      room--;
    } catch (error) {
      if (isTokenError(error)) {
        console.error('whatsapp: sequences stopped: the access token has expired');
        break; // not advanced, so every step still due goes out once the token is replaced
      }
      console.error(`whatsapp: sequence ${sequence.id}: ${contact.phone}: ${describeError(error)}`);
      failed++;
    }
    // Moves on even after a failure, so one bad number does not hold the others back or get retried every minute.
    await changeCrm(brand, (crm) => ({ crm: advanceEnrollment(crm, enrollment, now), extra: null }));
  }
  if (sent > 0) await changeCrm(brand, (crm) => ({ crm: addSent(crm, sent, now), extra: null }));
  return { sent, failed };
}

async function metaAction(brand: string, action: MetaAction, body: Record<string, unknown>, now: number): Promise<Record<string, unknown>> {
  const { file: numbers } = await loadWhatsAppNumbers();
  const config = brandConfig(numbers, brand);
  if (!config) throw new CrmError('This client has no WhatsApp number that can send yet. Add it under Settings.', 503);
  switch (action) {
    case 'submitTemplate': {
      const { file } = await loadWhatsAppCrm(brand);
      const template = templateById(file, body['id']);
      if (template.status !== 'draft' && template.status !== 'rejected') throw new CrmError('That template was already submitted.', 409);
      if (!config.wabaId) throw new CrmError('The business account id is not set for this client. Add it under Settings.', 409);
      let status: string;
      try {
        status = await submitTemplate(config, template);
      } catch (error) {
        if (isTokenError(error)) throw new CrmError(TOKEN_EXPIRED_MESSAGE, 409);
        console.error(`whatsapp: submit template ${template.name}: ${describeError(error)}`);
        throw new CrmError('Meta refused the template. Check the name, the text and the examples.', 502);
      }
      await changeCrm(brand, (crm) => ({ crm: setTemplateStatus(crm, template.id, status === 'APPROVED' ? 'approved' : 'pending'), extra: null }));
      return { status };
    }
    case 'syncTemplates': {
      if (!config.wabaId) throw new CrmError('The business account id is not set for this client. Add it under Settings.', 409);
      let statuses;
      try {
        statuses = await fetchTemplates(config);
      } catch (error) {
        if (isTokenError(error)) throw new CrmError(TOKEN_EXPIRED_MESSAGE, 409);
        console.error(`whatsapp: read templates: ${describeError(error)}`);
        throw new CrmError('Meta did not answer for the templates. Check the business account id and the access token.', 502);
      }
      // The number's limit comes along. It is extra: without it the templates are still brought up to date.
      const limit = await describeNumber(config).then((n) => limitOfTier(n.messagingLimit), (error: unknown) => {
        console.error(`whatsapp: read the number's limit: ${describeError(error)}`);
        return null;
      });
      return changeCrm(brand, (crm) => {
        const updated = applyMetaStatuses(crm, statuses);
        const brought = importMetaTemplates(updated.crm, statuses, now);
        return { crm: limit === null ? brought.crm : { ...brought.crm, metaLimit: limit }, extra: { changed: updated.changed, added: brought.added } };
      });
    }
    case 'sendCampaign':
      return sendCampaign(brand, config, body['id'], now);
    case 'runSequences':
      return { ...(await runSequences(brand, config, now)) };
  }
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
    if (isConnectorAction(action)) return json(200, { ok: true, ...(await connectorAction(scope.brand, action, body, now, new URL(request.url).origin)) });
    if (isMetaAction(action)) return json(200, { ok: true, ...(await metaAction(scope.brand, action, body, now)) });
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
