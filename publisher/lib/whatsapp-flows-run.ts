/**
 * The doing side of the visual flows: decides whether an incoming message belongs to a flow, runs the engine (whatsapp-flows.ts) and carries
 * out what it says (send, change the contact, assign the chat), then keeps where the person is up to and what happened
 * (whatsapp-flow-sessions.ts).
 *
 * Rules kept here: nothing is sent unless the caller says automation is on; a free-form message only inside the person's 24 hours; template
 * sends count against the day's limit; opt-in is never changed; a chat a person has been given is never answered by a flow; a flow that
 * starts without the person writing (a contact change, a web address) only starts for someone who agreed; an expired access token stops the
 * run and leaves the person's place as it was, so it is not lost and nothing is marked failed.
 */
import { automationExtras } from './whatsapp-files.js';
import { changeCrm } from '../api/whatsapp-crm.js';
import { describeError } from './http.js';
import { inTurn } from './in-turn.js';
import { EditError } from './overrides.js';
import { loadFlowSessions, loadWhatsApp, loadWhatsAppCrm, loadWhatsAppTeam, saveFlowSessions, saveWhatsAppTeam } from './store.js';
import { addSent, capLeft, CrmError, dailyCap, hasStopped, matchFlow, nameParts, setContact, templateById, type Contact, type CrmFile } from './whatsapp-crm.js';
import { contactChanges, matchesAll, wantsEvent, type ContactEvent, type Watch } from './whatsapp-flow-conditions.js';
import { countByFlow, putSession, recordRun, runId, sessionOf, stopRun, type FlowRun, type RunEntry, type SessionsFile } from './whatsapp-flow-sessions.js';
import { advance, branchPort, isExpired, matchGraph, resumeAfterIo, startRun, type FlowAction, type FlowSession, type Opening, type RunEnd, type RunResult } from './whatsapp-flows.js';
import { newRunCounts, runIo } from './whatsapp-connector-run.js';
import { sendFramedButtons, sendList, sendLocation, sendLocationRequest, sendMedia, sendPreviewText } from './whatsapp-flow-send.js';
import { NODE_TITLES, nodeById, type FlowGraph } from './whatsapp-flow-model.js';
import { sendAndKeep } from './whatsapp-keep.js';
import { assignChat, effectiveAssignee, humanHasTakenOver, type TeamFile } from './whatsapp-team.js';
import { isTokenError, sendButtons, sendTemplate, sendText, windowLeftMs, type IncomingMessage, type WhatsAppConfig } from './whatsapp.js';
import { renderTemplate } from './whatsapp-template-shape.js';

const FLOW_TURN = 'whatsapp:flows';
const TEAM_TURN = 'whatsapp:team';
/** A flow that starts without a message is not started again for the same person for this long. */
const RESTART_AFTER_MS = 24 * 3_600_000;
/** The most people a "contact added or changed" flow starts for in one check; the rest wait for the next. */
const MAX_STARTS_PER_CHECK = 100;

/** What a flow will do with one incoming message. `takes` means the flow answers it, so the older keyword flows and default replies do not. */
export interface IncomingPlan {
  takes: boolean;
  kind: 'none' | 'answer' | 'start';
  /** The flow a new run starts. */
  flowId?: string;
  /** The Start output a tapped template button leaves by. */
  startPort?: string;
}

const NONE: IncomingPlan = { takes: false, kind: 'none' };
const isTyped = (message: IncomingMessage): boolean => message.type === 'text' || message.type === 'interactive' || message.type === 'button';
const iso = (ms: number): string => new Date(ms).toISOString();

const activeFlow = (crm: CrmFile, id: string): FlowGraph | undefined => (crm.flowGraphs ?? []).find((f) => f.id === id && f.status === 'active');

/**
 * Whether flows and automatic replies must leave this person alone: their chat has been given to someone, or someone replied and the
 * inbox is set to pause the bot when a person does. `lastInboundAt` tells a resolved chat they have since written on.
 */
export async function chatIsQuiet(brand: string, contact: string, lastInboundAt: string | null = null): Promise<boolean> {
  const { file } = await loadWhatsAppTeam(brand);
  return effectiveAssignee(file, contact, lastInboundAt) !== null || humanHasTakenOver(file, contact);
}

/** Saves a change to a client's flow runs, against a save made at the same moment by another process. */
export async function changeSessions(brand: string, change: (file: SessionsFile) => SessionsFile): Promise<void> {
  await inTurn(`whatsapp:flow-sessions:${brand}`, async () => {
    for (let attempt = 1; ; attempt++) {
      const { file, etag } = await loadFlowSessions(brand);
      try {
        await saveFlowSessions(brand, change(file), etag);
        return;
      } catch (error) {
        if (error instanceof EditError && error.code === 'CONFLICT' && attempt < 4) continue;
        throw error;
      }
    }
  });
}

/** The template a tapped quick-reply button belongs to, from the message of ours it answers. */
async function repliedTemplate(crm: CrmFile, message: IncomingMessage): Promise<string | undefined> {
  if (message.type !== 'button' || !message.replyTo) return undefined;
  const { file } = await loadWhatsApp();
  const ours = file.messages.find((m) => m.id === message.replyTo);
  const name = ours?.direction === 'out' ? /^\[template: ([a-z0-9_]+)\]/.exec(ours.text)?.[1] : undefined;
  return name === undefined ? undefined : crm.templates.find((t) => t.name === name)?.id;
}

/**
 * Looks at a message that just arrived (before the sender is added as a contact). A person waiting for a reply gives THAT answer and never
 * starts another flow; a person whose flow is waiting on a Delay or a status starts nothing new; otherwise an active flow whose trigger fits
 * starts, and when none does and no keyword reply matches, the fallback flow.
 */
export async function planFlowRun(brand: string, message: IncomingMessage, now: number, enabled: boolean): Promise<IncomingPlan> {
  if (!enabled) return NONE;
  const { file: crm } = await loadWhatsAppCrm(brand);
  const flows = crm.flowGraphs ?? [];
  if (!flows.some((f) => f.status === 'active')) return NONE;
  if (await chatIsQuiet(brand, message.from, message.at)) return NONE;
  const { file: sessions } = await loadFlowSessions(brand);
  const session = sessionOf(sessions, message.from);
  if (session && !isExpired(session, now) && activeFlow(crm, session.flowId)) {
    return session.waitingFor === 'reply' ? { takes: true, kind: 'answer' } : NONE;
  }
  const opening: Opening = { text: message.text, known: crm.contacts.some((c) => c.phone === message.from), typed: isTyped(message), repliedTemplateId: await repliedTemplate(crm, message), fromAd: message.fromAd, adId: message.adId };
  const flow = matchGraph(flows, opening);
  if (flow) {
    const startPort = branchPort(flow, opening);
    return { takes: true, kind: 'start', flowId: flow.id, ...(startPort ? { startPort } : {}) };
  }
  const fallback = flows.find((f) => f.status === 'active' && f.trigger?.type === 'fallback');
  if (!fallback || !opening.typed || matchFlow(crm, message.text) || ranLately(sessions, fallback.id, message.from, now)) return NONE;
  return { takes: true, kind: 'start', flowId: fallback.id };
}

const ranLately = (file: SessionsFile, flowId: string, contact: string, now: number): boolean => (file.history ?? []).some((r) => r.flowId === flowId && r.contact === contact && now - Date.parse(r.startedAt) < RESTART_AFTER_MS);

/** A contact's saved details a flow can use as {{variables}}. */
function contactFields(contact: Contact): Record<string, string> {
  const { firstName, lastName } = nameParts(contact);
  const own = Object.fromEntries(Object.entries(contact.custom ?? {}).map(([key, value]) => [`cf_${key}`, value]));
  const fields = { ...own, first_name: firstName, last_name: lastName, email: contact.email ?? '', company: contact.company ?? '', website: contact.website ?? '', tags: contact.tags?.join(', ') ?? '' };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== ''));
}

/** What happened while a run was carried out, for its history. */
interface Journal {
  entries: RunEntry[];
  lastMessageId?: string;
}

/** Keeps a person's place (or ends it) and what happened. */
async function commit(brand: string, contact: string, session: FlowSession | null, now: number, run?: Omit<FlowRun, 'entries'> & { entries: readonly RunEntry[] }): Promise<void> {
  await changeSessions(brand, (file) => {
    const next = putSession(file, contact, session, now);
    return run ? recordRun(next, run) : next;
  });
}

/** Gives the chat to someone: the named person, or whoever of the chosen people has the fewest chats. */
async function assignTo(brand: string, contact: string, action: Extract<FlowAction, { kind: 'assign' }>, now: number): Promise<string | null> {
  if (action.mode === 'inbox') return null;
  return inTurn(`${TEAM_TURN}:${brand}`, async () => {
    for (let attempt = 1; ; attempt++) {
      const { file, etag } = await loadWhatsAppTeam(brand);
      const who = action.mode === 'roundRobin' ? leastBusy(file, action.pool ?? []) : action.assignee.trim();
      if (!who) return null;
      try {
        await saveWhatsAppTeam(brand, assignChat(file, contact, who, 'Flow', now), etag);
        return who;
      } catch (error) {
        if (error instanceof EditError && error.code === 'CONFLICT' && attempt < 4) continue;
        throw error;
      }
    }
  });
}

const leastBusy = (team: TeamFile, pool: readonly string[]): string => {
  const chats = Object.values(team.chats);
  const load = (who: string): number => chats.filter((c) => c.assignee === who).length;
  return [...pool].sort((a, b) => load(a) - load(b))[0] ?? '';
};

/** Thrown to stop a run for a reason that is not the person's fault (the day's limit, a template that is not usable). */
class RunStop extends Error {}

/** Sends one message, keeps it in the conversation and notes it in the run. */
async function deliver(config: WhatsAppConfig, contact: string, type: string, words: string, now: number, journal: Journal, send: () => Promise<string>): Promise<void> {
  let sent = '';
  try {
    await sendAndKeep({ direction: 'out', contact, type, text: words, at: iso(now), phoneNumberId: config.phoneNumberId }, async () => (sent = await send()));
  } catch (error) {
    journal.entries.push({ at: iso(now), kind: 'failed', text: words });
    throw error;
  }
  journal.lastMessageId = sent;
  journal.entries.push({ at: iso(now), kind: 'sent', text: words, messageId: sent });
}

/** Tags, a group to leave and the person's details. A value that does not fit the field is noted and the run goes on. */
async function changeDetails(brand: string, contact: string, action: Extract<FlowAction, { kind: 'details' }>, now: number, journal: Journal): Promise<void> {
  try {
    await changeCrm(brand, (crm) => {
      const found = crm.contacts.find((c) => c.phone === contact);
      if (!found) return { crm, extra: null };
      const details = action.details ?? [];
      const custom = Object.fromEntries(details.filter((d) => d.field.startsWith('custom:')).map((d) => [d.field.slice('custom:'.length), d.value]));
      const change = {
        ...Object.fromEntries(details.filter((d) => !d.field.startsWith('custom:')).map((d) => [d.field, d.value])),
        ...(Object.keys(custom).length ? { custom } : {}),
        ...(action.tags?.length ? { tags: [...(found.tags ?? []), ...action.tags] } : {}),
        ...(action.removeGroup ? { groups: found.groups.filter((g) => g !== action.removeGroup) } : {}),
      };
      return { crm: setContact(crm, found.id, change), extra: null };
    });
  } catch (error) {
    if (!(error instanceof CrmError)) throw error;
    journal.entries.push({ at: iso(now), kind: 'failed', text: `Update Contact: ${error.message}` });
  }
}

/** Carries out what the engine asked for, in order. Throws a token error as it is (the caller pauses), RunStop to end the run. */
async function perform(brand: string, config: WhatsAppConfig, contact: string, actions: readonly FlowAction[], now: number, journal: Journal): Promise<void> {
  let templatesSent = 0;
  for (const action of actions) {
    switch (action.kind) {
      case 'text':
        await deliver(config, contact, 'text', action.text, now, journal, () => (action.preview ? sendPreviewText(config, contact, action.text) : sendText(config, contact, action.text)));
        break;
      case 'buttons':
        await deliver(config, contact, 'interactive', action.text, now, journal, () => (action.header || action.footer ? sendFramedButtons(config, contact, action) : sendButtons(config, contact, action.text, action.buttons)));
        break;
      case 'list':
        await deliver(config, contact, 'interactive', action.text, now, journal, () => sendList(config, contact, action.text, action.button, action.rows));
        break;
      case 'locationRequest':
        await deliver(config, contact, 'interactive', action.text, now, journal, () => sendLocationRequest(config, contact, action.text));
        break;
      case 'media': {
        const url = action.url;
        if (url === null) throw new RunStop('the file address of a Send Media step is not a public https address once filled in');
        const words = [`[${action.mediaKind}]`, action.caption, url].filter(Boolean).join(' ');
        await deliver(config, contact, action.mediaKind, words, now, journal, () => sendMedia(config, contact, { ...action, url }));
        break;
      }
      case 'location':
        await deliver(config, contact, 'location', ['[location]', action.name, action.address].filter(Boolean).join(' '), now, journal, () => sendLocation(config, contact, action));
        break;
      case 'template': {
        const { file } = await loadWhatsAppCrm(brand);
        let template;
        try {
          template = templateById(file, action.templateId);
        } catch {
          throw new RunStop('a template of the flow no longer exists');
        }
        if (template.status !== 'approved') throw new RunStop(`the template "${template.name}" is not approved`);
        if (hasStopped(file, contact)) throw new RunStop('the person sent STOP');
        if (capLeft(file, dailyCap(process.env, file.metaLimit), now) - templatesSent < 1) throw new RunStop("today's limit of template messages is reached");
        const words = `[template: ${template.name}] ${renderTemplate(template, action.params)}`;
        await deliver(config, contact, 'template', words, now, journal, async () => sendTemplate(config, contact, template.name, template.language, action.params, template, await automationExtras(config, brand, template, action, now)));
        templatesSent++;
        await changeCrm(brand, (crm) => ({ crm: addSent(crm, 1, now), extra: null }));
        break;
      }
      case 'group':
        await changeCrm(brand, (crm) => {
          const found = crm.contacts.find((c) => c.phone === contact);
          if (!found || !crm.groups.includes(action.group)) return { crm, extra: null };
          return { crm: setContact(crm, found.id, { groups: [...found.groups, action.group] }), extra: null };
        });
        break;
      case 'name':
        await changeCrm(brand, (crm) => {
          const found = crm.contacts.find((c) => c.phone === contact);
          return { crm: found ? setContact(crm, found.id, { name: action.name }) : crm, extra: null };
        });
        break;
      case 'details':
        await changeDetails(brand, contact, action, now, journal);
        break;
      case 'assign': {
        const who = await assignTo(brand, contact, action, now);
        journal.entries.push({ at: iso(now), kind: 'step', text: who ? `Given to ${who}` : 'Left in the shared inbox' });
        break;
      }
    }
  }
}

const END_REASONS: Readonly<Record<Exclude<RunEnd, 'completed'>, string>> = {
  loop: 'The flow went round without waiting for anyone.',
  window: 'The 24 hours since their last message had passed.',
  invalid: 'The answer did not match any choice.',
  missing: 'A step or flow it needed is gone.',
  failed: 'A message could not be sent.',
};

interface Run {
  contact: string;
  flowId: string;
  startedAt: string;
  vars: Record<string, string>;
}

/**
 * Does the engine's answer, then keeps the person's place. A token error leaves the place as it was; any other failure ends the run.
 * A step that reaches outside (a web request, a sheet) is done between the messages around it; whatever happens there only chooses the
 * step's exit (runIo never throws), so it never stops the run or marks the person as failed.
 */
async function finish(brand: string, config: WhatsAppConfig, run: Run, first: RunResult, now: number, label: string, flows: readonly FlowGraph[], windowOpen: boolean, before: readonly RunEntry[] = []): Promise<void> {
  const { contact } = run;
  let result = first;
  let vars = first.session?.vars ?? first.vars ?? run.vars;
  let flowId = first.session?.flowId ?? run.flowId;
  const journal: Journal = { entries: [...before] };
  const counts = newRunCounts();
  const record = (status: FlowRun['status'], reason?: string): Omit<FlowRun, 'entries'> & { entries: readonly RunEntry[] } => ({
    id: runId(run),
    flowId,
    contact,
    startedAt: run.startedAt,
    updatedAt: iso(now),
    status,
    ...(reason ? { reason } : {}),
    vars,
    entries: journal.entries,
  });
  const noteSteps = (trail: readonly string[] = []): void => {
    const flow = flows.find((f) => f.id === flowId);
    for (const id of trail) {
      const node = flow ? nodeById(flow, id) : undefined;
      if (node) journal.entries.push({ at: iso(now), kind: 'step', text: node.label ?? NODE_TITLES[node.type] });
    }
  };
  try {
    for (;;) {
      noteSteps(result.trail);
      await perform(brand, config, contact, result.actions, now, journal);
      if (!result.io || !result.session) break;
      const io = result.io;
      let outcome: { port: string; vars: Readonly<Record<string, string>>; reason?: string };
      if (io.kind === 'send') {
        try {
          await perform(brand, config, contact, [io.action], now, journal);
          outcome = { port: 'sent', vars: {} };
        } catch (error) {
          if (isTokenError(error)) throw error;
          outcome = { port: 'failed', vars: {}, reason: describeError(error) };
        }
      } else outcome = await runIo(brand, io, counts, now);
      if (outcome.reason) console.error(`whatsapp flow: ${brand}: ${label}: a ${io.kind} step took its failed exit: ${outcome.reason}`);
      // Go to Flow may have moved the run, so the flow is the one the person is in now.
      const flow = flows.find((f) => f.id === flowId);
      if (!flow) throw new RunStop('the flow no longer exists');
      result = resumeAfterIo(result.session, io, outcome, { flow, flows, now, windowOpen });
      vars = result.session?.vars ?? result.vars ?? vars;
      flowId = result.session?.flowId ?? flowId;
    }
  } catch (error) {
    if (isTokenError(error)) {
      console.error(`whatsapp flow: ${brand}: ${label}: the access token has expired, so the run is paused where it was`);
      return;
    }
    const reason = error instanceof RunStop ? error.message : describeError(error);
    console.error(`whatsapp flow: ${brand}: ${label}: the run was stopped: ${reason}`);
    await commit(brand, contact, null, now, record('failed', error instanceof RunStop ? reason : END_REASONS.failed));
    return;
  }
  const session = result.session ? { ...result.session, ...(journal.lastMessageId ? { lastMessageId: journal.lastMessageId } : {}) } : null;
  const ended = result.ended ?? 'completed';
  await commit(brand, contact, session, now, session ? record('running') : ended === 'completed' ? record('completed') : record('failed', END_REASONS[ended]));
}

/** Runs the flow a message belongs to (see planFlowRun). Never throws for a send problem: it is logged. */
export async function executeFlowPlan(brand: string, config: WhatsAppConfig, plan: IncomingPlan, message: IncomingMessage, now: number): Promise<void> {
  if (!plan.takes) return;
  await inTurn(`${FLOW_TURN}:${brand}`, async () => {
    const { file: crm } = await loadWhatsAppCrm(brand);
    const contact = crm.contacts.find((c) => c.phone === message.from);
    const flows = crm.flowGraphs ?? [];
    const heard: RunEntry = { at: iso(now), kind: 'answer', text: message.text };
    if (plan.kind === 'answer') {
      const { file: sessions } = await loadFlowSessions(brand);
      const session = sessionOf(sessions, message.from);
      const flow = session ? activeFlow(crm, session.flowId) : undefined;
      if (!session || !flow) return;
      const input = { kind: 'text' as const, text: message.text, type: message.type, media: message.media, location: message.location };
      await finish(brand, config, session, advance(session, input, { flow, flows, now, windowOpen: true }), now, `answer from ${message.from}`, flows, true, [heard]);
      return;
    }
    const flow = plan.flowId ? activeFlow(crm, plan.flowId) : undefined;
    if (!flow) return;
    const person = { phone: message.from, name: contact?.name ?? message.name, fields: contact ? contactFields(contact) : {} };
    const run: Run = { contact: message.from, flowId: flow.id, startedAt: iso(now), vars: {} };
    await finish(brand, config, run, startRun(flow, person, now, true, flows, plan.startPort), now, `start for ${message.from}`, flows, true, [heard]);
  });
}

export type StartRefusal = 'unknown-contact' | 'not-agreed' | 'assigned' | 'busy' | 'flow-off' | 'recent';

/**
 * Starts a flow for someone who did not just write (a contact change, a web address). Only for a contact who agreed to messages, whose chat
 * no person has taken, who is not already in a flow and has not been through this one in the last day. Returns why not, or null when started.
 */
export async function startForContact(brand: string, config: WhatsAppConfig, flowId: string, phone: string, extra: Readonly<Record<string, string>>, now: number): Promise<StartRefusal | null> {
  return inTurn(`${FLOW_TURN}:${brand}`, async () => {
    const { file: crm } = await loadWhatsAppCrm(brand);
    const flow = activeFlow(crm, flowId);
    if (!flow) return 'flow-off';
    const contact = crm.contacts.find((c) => c.phone === phone);
    if (!contact) return 'unknown-contact';
    if (contact.optIn !== 'yes' || hasStopped(crm, phone)) return 'not-agreed';
    if (await chatIsQuiet(brand, phone)) return 'assigned';
    const { file: sessions } = await loadFlowSessions(brand);
    const current = sessionOf(sessions, phone);
    if (current && !isExpired(current, now)) return 'busy';
    if (ranLately(sessions, flow.id, phone, now)) return 'recent';
    const windowOpen = windowLeftMs((await loadWhatsApp()).file, phone, now) > 0;
    const flows = crm.flowGraphs ?? [];
    const person = { phone, name: contact.name, fields: { ...extra, ...contactFields(contact) } };
    const run: Run = { contact: phone, flowId: flow.id, startedAt: iso(now), vars: {} };
    await finish(brand, config, run, startRun(flow, person, now, windowOpen, flows), now, `start for ${phone}`, flows, windowOpen);
    return null;
  });
}

/** Puts back what was not dealt with, so the next check sees it again. */
export function deferEvents(watch: Watch, previous: Watch | undefined, events: readonly ContactEvent[]): Watch {
  const seen = { ...watch.seen };
  for (const event of events) {
    const before = previous?.since === watch.since ? previous.seen[event.contactId] : undefined;
    if (before === undefined) delete seen[event.contactId];
    else seen[event.contactId] = before;
  }
  return { since: watch.since, seen };
}

/** Starts the "contact added or changed" flows for what changed since the last check. */
export async function runContactTriggers(brand: string, config: WhatsAppConfig, now: number): Promise<{ started: number }> {
  const { file: crm } = await loadWhatsAppCrm(brand);
  let started = 0;
  for (const flow of crm.flowGraphs ?? []) {
    const trigger = flow.trigger;
    if (flow.status !== 'active' || trigger?.type !== 'contact' || !flow.publishedAt) continue;
    const key = `flow:${flow.id}`;
    const previous = (await loadFlowSessions(brand)).file.watch?.[key];
    const { events, watch } = contactChanges(crm.contacts, previous, flow.publishedAt);
    const byId = new Map(crm.contacts.map((c) => [c.id, c]));
    const wanted = events.filter((e) => {
      const contact = byId.get(e.contactId);
      return contact !== undefined && wantsEvent(trigger.on, e.kind) && matchesAll(contact, trigger.conditions);
    });
    // Saved before sending, so a failure part way never sends to the same people again.
    const kept = deferEvents(watch, previous, wanted.slice(MAX_STARTS_PER_CHECK));
    await changeSessions(brand, (file) => ({ ...file, watch: { ...file.watch, [key]: kept } }));
    for (const event of wanted.slice(0, MAX_STARTS_PER_CHECK)) {
      const phone = byId.get(event.contactId)?.phone;
      if (phone && (await startForContact(brand, config, flow.id, phone, {}, now)) === null) started++;
    }
  }
  return { started };
}

/** Takes a person out of whatever flow they are in, after any step already being carried out for them. */
export async function endFlowRun(brand: string, contact: string, now: number, reason = 'The person sent STOP.'): Promise<void> {
  await inTurn(`${FLOW_TURN}:${brand}`, () => changeSessions(brand, (file) => putSession(stopRun(file, contact, reason, now), contact, null, now)));
}

/**
 * The regular run: resumes every person whose Delay is due or whose awaited status has arrived. A person whose 24 hours closed meanwhile
 * gets no free-form message (the run ends), and one whose chat a person has taken gets nothing at all.
 */
export async function runDueFlowTimers(brand: string, config: WhatsAppConfig, now: number): Promise<{ resumed: number }> {
  return inTurn(`${FLOW_TURN}:${brand}`, async () => {
    const { file: crm } = await loadWhatsAppCrm(brand);
    const { file: sessions } = await loadFlowSessions(brand);
    const due = sessions.sessions.filter((s) => s.waitingFor === 'status' || (s.waitingFor === 'timer' && Date.parse(s.resumeAt ?? '') <= now));
    if (due.length === 0) return { resumed: 0 };
    const { file: messages } = await loadWhatsApp();
    const mine = { messages: messages.messages.filter((m) => m.phoneNumberId === config.phoneNumberId) };
    let resumed = 0;
    for (const session of due) {
      const flow = activeFlow(crm, session.flowId);
      const assigned = await chatIsQuiet(brand, session.contact, lastInbound(mine.messages, session.contact));
      if (!flow || assigned || isExpired(session, now)) {
        await changeSessions(brand, (file) => putSession(stopRun(file, session.contact, assigned ? 'A person took over the chat.' : 'The flow is no longer live, or the wait ran out.', now), session.contact, null, now));
        continue;
      }
      const windowOpen = windowLeftMs(mine, session.contact, now) > 0;
      const flows = crm.flowGraphs ?? [];
      const status = session.lastMessageId ? mine.messages.find((m) => m.id === session.lastMessageId)?.status : undefined;
      const result = advance(session, { kind: 'timer', status }, { flow, flows, now, windowOpen });
      if (result.session === session && result.actions.length === 0) continue;
      await finish(brand, config, session, result, now, `timer for ${session.contact}`, flows, windowOpen);
      resumed++;
    }
    return { resumed };
  });
}

const lastInbound = (messages: ReadonlyArray<{ direction: string; contact: string; at: string }>, contact: string): string | null =>
  messages.reduce<string | null>((latest, m) => (m.direction === 'in' && m.contact === contact && (latest === null || m.at > latest) ? m.at : latest), null);

/** How many people are in each flow now, for the dashboard. */
export async function activeSessionCounts(brand: string, now: number): Promise<Record<string, number>> {
  return countByFlow((await loadFlowSessions(brand)).file, now);
}
