/**
 * The doing side of the visual flows: decides whether an incoming message belongs to a flow, runs the engine (whatsapp-flows.ts) and carries
 * out what it says (send a text, buttons or an approved template, add to a group, set the name, assign the chat), then keeps where the
 * person is up to (whatsapp-flow-sessions.ts).
 *
 * Rules kept here: nothing is sent unless the caller says automation is on; a free-form message only inside the person's 24 hours; template
 * sends count against the day's limit; opt-in is never changed; an expired access token stops the run and leaves the person's place as it
 * was, so it is not lost and nothing is marked failed.
 */
import { changeCrm } from '../api/whatsapp-crm.js';
import { describeError } from './http.js';
import { inTurn } from './in-turn.js';
import { EditError } from './overrides.js';
import { loadFlowSessions, loadWhatsApp, loadWhatsAppCrm, loadWhatsAppTeam, saveFlowSessions, saveWhatsAppTeam } from './store.js';
import { addSent, capLeft, dailyCap, setContact, templateById, type CrmFile } from './whatsapp-crm.js';
import { countByFlow, putSession, sessionOf } from './whatsapp-flow-sessions.js';
import { advance, isExpired, matchGraph, resumeAfterIo, startRun, type FlowAction, type FlowSession, type RunResult } from './whatsapp-flows.js';
import { newRunCounts, runIo } from './whatsapp-connector-run.js';
import type { FlowGraph } from './whatsapp-flow-model.js';
import { sendAndKeep } from './whatsapp-keep.js';
import { assignChat } from './whatsapp-team.js';
import { isTokenError, sendButtons, sendTemplate, sendText, windowLeftMs, type IncomingMessage, type WhatsAppConfig } from './whatsapp.js';

const FLOW_TURN = 'whatsapp:flows';
const TEAM_TURN = 'whatsapp:team';

/** What a flow will do with one incoming message. `takes` means the flow answers it, so the older keyword flows and default replies do not. */
export interface IncomingPlan {
  takes: boolean;
  kind: 'none' | 'answer' | 'start';
  /** The flow a new run starts. */
  flowId?: string;
}

const NONE: IncomingPlan = { takes: false, kind: 'none' };
const isTyped = (message: IncomingMessage): boolean => message.type === 'text' || message.type === 'interactive' || message.type === 'button';

const activeFlow = (crm: CrmFile, id: string): FlowGraph | undefined => (crm.flowGraphs ?? []).find((f) => f.id === id && f.status === 'active');

/**
 * Looks at a message that just arrived (before the sender is added as a contact). A person waiting for a reply gives THAT answer and never
 * starts another flow; a person whose flow is waiting on a Delay starts nothing new; otherwise an active flow whose trigger fits starts.
 */
export async function planFlowRun(brand: string, message: IncomingMessage, now: number, enabled: boolean): Promise<IncomingPlan> {
  if (!enabled) return NONE;
  const { file: crm } = await loadWhatsAppCrm(brand);
  if (!(crm.flowGraphs ?? []).some((f) => f.status === 'active')) return NONE;
  const { file: sessions } = await loadFlowSessions(brand);
  const session = sessionOf(sessions, message.from);
  if (session && !isExpired(session, now) && activeFlow(crm, session.flowId)) {
    return session.waitingFor === 'reply' ? { takes: true, kind: 'answer' } : NONE;
  }
  const known = crm.contacts.some((c) => c.phone === message.from);
  const flow = matchGraph(crm.flowGraphs ?? [], { text: message.text, known, typed: isTyped(message) });
  return flow ? { takes: true, kind: 'start', flowId: flow.id } : NONE;
}

/** Keeps a person's place (or ends it), against a save made at the same moment by another process. */
async function commitSession(brand: string, contact: string, session: FlowSession | null, now: number): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const { file, etag } = await loadFlowSessions(brand);
    try {
      await saveFlowSessions(brand, putSession(file, contact, session, now), etag);
      return;
    } catch (error) {
      if (error instanceof EditError && error.code === 'CONFLICT' && attempt < 4) continue;
      throw error;
    }
  }
}

async function assignTo(brand: string, contact: string, assignee: string, now: number): Promise<void> {
  await inTurn(`${TEAM_TURN}:${brand}`, async () => {
    for (let attempt = 1; ; attempt++) {
      const { file, etag } = await loadWhatsAppTeam(brand);
      try {
        await saveWhatsAppTeam(brand, assignChat(file, contact, assignee, 'Flow', now), etag);
        return;
      } catch (error) {
        if (error instanceof EditError && error.code === 'CONFLICT' && attempt < 4) continue;
        throw error;
      }
    }
  });
}

/** Thrown to stop a run for a reason that is not the person's fault (the day's limit, a template that is not usable). */
class RunStop extends Error {}

/** Carries out what the engine asked for, in order. Throws a token error as it is (the caller pauses), RunStop to end the run. */
async function perform(brand: string, config: WhatsAppConfig, contact: string, actions: readonly FlowAction[], now: number): Promise<void> {
  let templatesSent = 0;
  for (const action of actions) {
    switch (action.kind) {
      case 'text': {
        await sendAndKeep({ direction: 'out', contact, type: 'text', text: action.text, at: new Date(now).toISOString(), phoneNumberId: config.phoneNumberId }, () => sendText(config, contact, action.text));
        break;
      }
      case 'buttons': {
        await sendAndKeep({ direction: 'out', contact, type: 'interactive', text: action.text, at: new Date(now).toISOString(), phoneNumberId: config.phoneNumberId }, () => sendButtons(config, contact, action.text, action.buttons));
        break;
      }
      case 'template': {
        const { file } = await loadWhatsAppCrm(brand);
        let template;
        try {
          template = templateById(file, action.templateId);
        } catch {
          throw new RunStop('a template of the flow no longer exists');
        }
        if (template.status !== 'approved') throw new RunStop(`the template "${template.name}" is not approved`);
        if (capLeft(file, dailyCap(process.env, file.metaLimit), now) - templatesSent < 1) throw new RunStop("today's limit of template messages is reached");
        const words = `[template: ${template.name}] ${template.body.replace(/\{\{(\d+)\}\}/g, (_m, n: string) => action.params[Number(n) - 1] ?? '')}`;
        await sendAndKeep({ direction: 'out', contact, type: 'template', text: words, at: new Date(now).toISOString(), phoneNumberId: config.phoneNumberId }, () => sendTemplate(config, contact, template.name, template.language, action.params));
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
      case 'assign':
        await assignTo(brand, contact, action.assignee, now);
        break;
    }
  }
}

/**
 * Does the engine's answer, then keeps the person's place. A token error leaves the place as it was; any other failure ends the run.
 * A step that reaches outside (a web request, a sheet) is done between the messages around it; whatever happens there only chooses the
 * step's exit (runIo never throws), so it never stops the run or marks the person as failed.
 */
async function finish(brand: string, config: WhatsAppConfig, contact: string, first: RunResult, now: number, label: string, flow: FlowGraph, windowOpen: boolean): Promise<void> {
  let result = first;
  const counts = newRunCounts();
  try {
    for (;;) {
      await perform(brand, config, contact, result.actions, now);
      if (!result.io || !result.session) break;
      const outcome = await runIo(brand, result.io, counts, now);
      if (outcome.reason) console.error(`whatsapp flow: ${brand}: ${label}: a ${result.io.kind} step took its failed exit: ${outcome.reason}`);
      result = resumeAfterIo(result.session, result.io, outcome, { flow, now, windowOpen });
    }
  } catch (error) {
    if (isTokenError(error)) {
      console.error(`whatsapp flow: ${brand}: ${label}: the access token has expired, so the run is paused where it was`);
      return;
    }
    console.error(`whatsapp flow: ${brand}: ${label}: the run was stopped: ${error instanceof RunStop ? error.message : describeError(error)}`);
    await commitSession(brand, contact, null, now);
    return;
  }
  await commitSession(brand, contact, result.session, now);
}

/** Runs the flow a message belongs to (see planFlowRun). Never throws for a send problem: it is logged. */
export async function executeFlowPlan(brand: string, config: WhatsAppConfig, plan: IncomingPlan, message: IncomingMessage, now: number): Promise<void> {
  if (!plan.takes) return;
  await inTurn(`${FLOW_TURN}:${brand}`, async () => {
    const { file: crm } = await loadWhatsAppCrm(brand);
    const contact = crm.contacts.find((c) => c.phone === message.from);
    const name = contact?.name ?? message.name;
    if (plan.kind === 'answer') {
      const { file: sessions } = await loadFlowSessions(brand);
      const session = sessionOf(sessions, message.from);
      const flow = session ? activeFlow(crm, session.flowId) : undefined;
      if (!session || !flow) return;
      await finish(brand, config, message.from, advance(session, { kind: 'text', text: message.text }, { flow, now, windowOpen: true }), now, `answer from ${message.from}`, flow, true);
      return;
    }
    const flow = plan.flowId ? activeFlow(crm, plan.flowId) : undefined;
    if (!flow) return;
    await finish(brand, config, message.from, startRun(flow, { phone: message.from, name }, now), now, `start for ${message.from}`, flow, true);
  });
}

/** Takes a person out of whatever flow they are in, after any step already being carried out for them. */
export async function endFlowRun(brand: string, contact: string, now: number): Promise<void> {
  await inTurn(`${FLOW_TURN}:${brand}`, () => commitSession(brand, contact, null, now));
}

/** The regular run: resumes every person whose Delay is due. A person whose 24 hours closed meanwhile gets no free-form message (the run ends quietly). */
export async function runDueFlowTimers(brand: string, config: WhatsAppConfig, now: number): Promise<{ resumed: number }> {
  return inTurn(`${FLOW_TURN}:${brand}`, async () => {
    const { file: crm } = await loadWhatsAppCrm(brand);
    const { file: sessions } = await loadFlowSessions(brand);
    const due = sessions.sessions.filter((s) => s.waitingFor === 'timer' && Date.parse(s.resumeAt ?? '') <= now);
    if (due.length === 0) return { resumed: 0 };
    const { file: messages } = await loadWhatsApp();
    const mine = { messages: messages.messages.filter((m) => m.phoneNumberId === config.phoneNumberId) };
    let resumed = 0;
    for (const session of due) {
      const flow = activeFlow(crm, session.flowId);
      if (!flow || isExpired(session, now)) {
        await commitSession(brand, session.contact, null, now);
        continue;
      }
      const windowOpen = windowLeftMs(mine, session.contact, now) > 0;
      const result = advance(session, { kind: 'timer' }, { flow, now, windowOpen });
      await finish(brand, config, session.contact, result, now, `timer for ${session.contact}`, flow, windowOpen);
      resumed++;
    }
    return { resumed };
  });
}

/** How many people are in each flow now, for the dashboard. */
export async function activeSessionCounts(brand: string, now: number): Promise<Record<string, number>> {
  return countByFlow((await loadFlowSessions(brand)).file, now);
}
