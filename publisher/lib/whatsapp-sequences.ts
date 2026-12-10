/**
 * Sequences: a series of approved templates sent one after another. Part of the customer book (see whatsapp-crm.ts); pure, sends nothing.
 * The sending is in api/_crm/sequences-run.ts, which the timer calls every 15 minutes, so no delay is more exact than that.
 */

import { randomUUID } from 'node:crypto';
import { CrmError, isRecord, text, isTime, strings, need, when, cleanGroup } from './whatsapp-crm-base.js';
import { addContact, cleanPhones, hasStopped, type Contact } from './whatsapp-crm-contacts.js';
import { CHANGE_KINDS, matchesAll, readConditions, wantsEvent, type ChangeKind, type ContactCondition, type ContactEvent } from './whatsapp-flow-conditions.js';
import { fillParams, templateById } from './whatsapp-crm-templates.js';
import { FILE_ID } from './whatsapp-files.js';
import { automationProblem, MAX_OFFER_HOURS, probeExtras, type MediaChoice } from './whatsapp-template-shape.js';
import type { CrmFile } from './whatsapp-crm.js';
import { cleanFallbacks } from './whatsapp-fallbacks.js';

export const MAX_SEQUENCES = 30;
/** The most steps a new sequence may have. One saved earlier with more keeps them. */
export const MAX_SEQUENCE_STEPS = 7;
const MAX_DELAY_HOURS = 24 * 30;
const MAX_DESCRIPTION = 500;
/** A step waiting for Meta to confirm the one before is given up after this long. */
export const DELIVERY_WAIT_MS = 48 * 3_600_000;
/** The newest sends kept for the detail page; older ones are added up on their sequence. */
export const MAX_SEQUENCE_LOG = 2000;
const MIN_WINDOW_MINUTES = 30;

export interface SequenceStep {
  /** Hours after the previous step (or after joining, for the first); a part of an hour is allowed. */
  delayHours: number;
  templateId: string;
  params: string[];
  /** The text to use for a field when a contact has no value for it. */
  fallbacks?: Record<string, string>;
  /** Files to send instead of the ones saved with the template. */
  media?: MediaChoice[];
  /** For a limited-time offer: how many hours after sending it ends. */
  offerHours?: number;
}

/** The days (0 is Sunday) and clock times, in the workspace time zone, in which a step may go out. */
export interface SendWindow {
  days: number[];
  from: string;
  to: string;
}

/** Who joins: the members of a group, contacts added after it was switched on, or a list chosen when it was made. */
export type SequenceTrigger = 'group' | 'newContact' | 'list';

export interface Sequence {
  id: string;
  name: string;
  enabled: boolean;
  /** Contacts who join this group start the sequence; empty for the other triggers. */
  group: string;
  steps: SequenceStep[];
  description?: string;
  /** Missing means the group. */
  trigger?: SequenceTrigger;
  /** The numbers of a fixed list. */
  phones?: string[];
  /** Missing means only people who agreed. */
  optedInOnly?: boolean;
  stopOnReply?: boolean;
  /** Missing means any time. */
  window?: SendWindow;
  createdAt?: string;
  /** When it was first switched on. */
  launchedAt?: string;
  /** When it was last switched on, so a "contact changed" rule starts over. */
  enabledAt?: string;
  /** For the "contact" rule: added, changed or both. Missing means added. */
  on?: ChangeKind;
  /** All must match for a contact to join by the "contact" rule. */
  conditions?: ContactCondition[];
  /** Send the next step only after Meta confirms the one before was delivered. */
  waitForDelivery?: boolean;
  /** The numbers of sends too old to be kept one by one, by step. */
  tally?: StepTally[];
}

export interface StepTally {
  sent: number;
  failed: number;
  delivered: number;
  read: number;
}

export interface Enrollment {
  contactId: string;
  sequenceId: string;
  /** The step to send next. */
  step: number;
  nextAt: string;
  enrolledAt?: string;
  lastSentAt?: string;
  /** The message of the step before, which "wait for delivery" looks at. */
  lastMessageId?: string;
  /** Why and where someone left before the end. */
  exit?: { why: ExitReason; step: number };
}

export const EXIT_REASONS = ['replied', 'stopped', 'removed', 'undelivered'] as const;
export type ExitReason = (typeof EXIT_REASONS)[number];

export interface SequencePlace {
  name: string;
  /** The step they are on, counted from 1. */
  step: number;
}

/** The sequence each number is in now, by phone. In more than one, the newest joined is shown. */
export function sequencePlaces(crm: Pick<CrmFile, 'contacts' | 'sequences' | 'enrollments'>): Map<string, SequencePlace> {
  const phones = new Map(crm.contacts.map((c) => [c.id, c.phone]));
  const sequences = new Map(crm.sequences.map((s) => [s.id, s]));
  const places = new Map<string, SequencePlace>();
  const oldestFirst = [...crm.enrollments].sort((a, b) => (a.enrolledAt ?? '').localeCompare(b.enrolledAt ?? ''));
  for (const enrollment of oldestFirst) {
    const sequence = sequences.get(enrollment.sequenceId);
    const phone = phones.get(enrollment.contactId);
    if (!sequence || !phone || enrollment.exit || enrollment.step >= sequence.steps.length) continue;
    places.set(phone, { name: sequence.name, step: enrollment.step + 1 });
  }
  return places;
}

/** One message tried, for the detail page. */
export interface SequenceSend {
  sequenceId: string;
  contactId: string;
  phone: string;
  step: number;
  at: string;
  messageId?: string;
  error?: string;
}

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
const minutesOf = (clock: string): number => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));

function readWindow(raw: unknown): SendWindow | null {
  if (!isRecord(raw)) return null;
  const days = Array.isArray(raw['days']) ? [...new Set(raw['days'].filter((d): d is number => typeof d === 'number' && Number.isInteger(d) && d >= 0 && d <= 6))].sort() : [];
  const from = raw['from'];
  const to = raw['to'];
  if (days.length === 0 || typeof from !== 'string' || typeof to !== 'string' || !CLOCK.test(from) || !CLOCK.test(to)) return null;
  return { days, from, to };
}

export function readSequence(e: Record<string, unknown>, w: string): Sequence {
  const trigger = e['trigger'] === 'newContact' || e['trigger'] === 'list' || e['trigger'] === 'group' ? e['trigger'] : undefined;
  const group = trigger === 'newContact' || trigger === 'list' ? (text(e['group']) ?? '') : need(e['group'], w, 'group');
  const description = text(e['description']);
  const phones = strings(e['phones']);
  const window = readWindow(e['window']);
  const on = CHANGE_KINDS.find((k) => k === e['on']);
  const conditions = Array.isArray(e['conditions']) && e['conditions'].length ? readConditions(e['conditions']) : [];
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  const tally = (Array.isArray(e['tally']) ? e['tally'] : []).map((t): StepTally => (isRecord(t) ? { sent: num(t['sent']), failed: num(t['failed']), delivered: num(t['delivered']), read: num(t['read']) } : { sent: 0, failed: 0, delivered: 0, read: 0 }));
  return {
    id: need(e['id'], w, 'id'),
    name: need(e['name'], w, 'name'),
    enabled: e['enabled'] === true,
    group,
    steps: (Array.isArray(e['steps']) ? e['steps'] : []).flatMap((s): SequenceStep[] => {
      if (!isRecord(s) || typeof s['delayHours'] !== 'number' || !(s['delayHours'] >= 0) || !text(s['templateId'])) return [];
      const fallbacks = isRecord(s['fallbacks']) ? Object.fromEntries(Object.entries(s['fallbacks']).flatMap(([key, value]) => (text(value) ? [[key, text(value) as string]] : []))) : {};
      return [{ delayHours: s['delayHours'], templateId: text(s['templateId']) as string, params: strings(s['params']), ...(Object.keys(fallbacks).length ? { fallbacks } : {}), ...readStepExtras(s) }];
    }),
    ...(description ? { description } : {}),
    ...(trigger ? { trigger } : {}),
    ...(phones.length ? { phones } : {}),
    ...(e['optedInOnly'] === false ? { optedInOnly: false } : {}),
    ...(e['stopOnReply'] === true ? { stopOnReply: true } : {}),
    ...(window ? { window } : {}),
    ...(isTime(e['createdAt']) ? { createdAt: e['createdAt'] } : {}),
    ...(isTime(e['launchedAt']) ? { launchedAt: e['launchedAt'] } : {}),
    ...(isTime(e['enabledAt']) ? { enabledAt: e['enabledAt'] } : {}),
    ...(on ? { on } : {}),
    ...(conditions.length ? { conditions } : {}),
    ...(e['waitForDelivery'] === true ? { waitForDelivery: true } : {}),
    ...(tally.length ? { tally } : {}),
  };
}

export function readEnrollment(e: Record<string, unknown>, w: string): Enrollment {
  const exit = isRecord(e['exit']) ? e['exit'] : null;
  const why = exit?.['why'];
  return {
    contactId: need(e['contactId'], w, 'contactId'),
    sequenceId: need(e['sequenceId'], w, 'sequenceId'),
    step: typeof e['step'] === 'number' && e['step'] >= 0 ? e['step'] : 0,
    nextAt: when(e['nextAt'], w, 'nextAt'),
    ...(isTime(e['enrolledAt']) ? { enrolledAt: e['enrolledAt'] } : {}),
    ...(isTime(e['lastSentAt']) ? { lastSentAt: e['lastSentAt'] } : {}),
    ...(text(e['lastMessageId']) ? { lastMessageId: text(e['lastMessageId']) as string } : {}),
    ...(EXIT_REASONS.includes(why as ExitReason) ? { exit: { why: why as ExitReason, step: typeof exit?.['step'] === 'number' && exit['step'] >= 0 ? exit['step'] : 0 } } : {}),
  };
}

export function readSequenceSend(e: Record<string, unknown>, w: string): SequenceSend {
  const messageId = text(e['messageId']);
  const error = text(e['error']);
  return {
    sequenceId: need(e['sequenceId'], w, 'sequenceId'),
    contactId: need(e['contactId'], w, 'contactId'),
    phone: need(e['phone'], w, 'phone'),
    step: typeof e['step'] === 'number' && e['step'] >= 0 ? e['step'] : 0,
    at: when(e['at'], w, 'at'),
    ...(messageId ? { messageId } : {}),
    ...(error ? { error } : {}),
  };
}

function cleanWindow(value: unknown): SendWindow | null {
  if (value === undefined || value === null) return null;
  const window = readWindow(value);
  if (!window) throw new CrmError('The send window needs at least one day, and a start and end time such as 09:00 and 21:00.');
  if (minutesOf(window.to) - minutesOf(window.from) < MIN_WINDOW_MINUTES) throw new CrmError(`The send window must end at least ${MIN_WINDOW_MINUTES} minutes after it starts.`);
  return window;
}

/** A step's own files and offer length, as sent or as saved; anything else is dropped. */
export function readStepExtras(step: Record<string, unknown>): Pick<SequenceStep, 'media' | 'offerHours'> {
  const media = (Array.isArray(step['media']) ? step['media'].slice(0, 10) : []).flatMap((raw): MediaChoice[] => {
    const fileId = isRecord(raw) ? text(raw['fileId']) : null;
    return fileId && FILE_ID.test(fileId) ? [{ fileId }] : [];
  });
  const hours = Number(step['offerHours']);
  return { ...(media.length ? { media } : {}), ...(Number.isInteger(hours) && hours >= 1 && hours <= MAX_OFFER_HOURS ? { offerHours: hours } : {}) };
}

function cleanStep(crm: CrmFile, raw: unknown, index: number): SequenceStep {
  const step = isRecord(raw) ? raw : {};
  const where = `Step ${index + 1}`;
  const minutes = step['delayMinutes'];
  const delay = minutes === undefined ? Number(step['delayHours']) : Number.isInteger(minutes) ? (minutes as number) / 60 : NaN;
  if (!Number.isFinite(delay) || delay < 0 || delay > MAX_DELAY_HOURS) throw new CrmError(`${where}: the wait is from nothing up to 30 days.`);
  const template = templateById(crm, step['templateId']);
  if (template.status !== 'approved') throw new CrmError(`${where}: only an approved template can be sent.`, 409);
  if (template.unsendable) throw new CrmError(`${where}: that template cannot be sent from here. ${template.unsendable}`, 409);
  const params = strings(step['params']);
  const fallbacks = cleanFallbacks(step['fallbacks']);
  // The probe has every field, so only the number of values is checked here; a contact lacking a field is found when it is sent to.
  const extras = readStepExtras(step);
  const problem = automationProblem(template, extras);
  if (problem) throw new CrmError(`${where}: ${problem}`);
  fillParams(template, params, { id: 'probe', phone: '10000000000', name: 'Probe Person', groups: [], optIn: 'yes', source: 'manual', createdAt: new Date(0).toISOString() }, fallbacks, probeExtras(template, extras), 0);
  return { delayHours: delay, templateId: template.id, params, ...(Object.keys(fallbacks).length ? { fallbacks } : {}), ...extras };
}

export interface SequenceInput {
  name: unknown;
  group?: unknown;
  steps: unknown;
  description?: unknown;
  trigger?: unknown;
  phones?: unknown;
  optedInOnly?: unknown;
  stopOnReply?: unknown;
  window?: unknown;
  on?: unknown;
  conditions?: unknown;
  waitForDelivery?: unknown;
}

const cleanSteps = (crm: CrmFile, raw: unknown): SequenceStep[] => {
  const steps = Array.isArray(raw) ? raw : [];
  if (steps.length === 0 || steps.length > MAX_SEQUENCE_STEPS) throw new CrmError(`A sequence has 1 to ${MAX_SEQUENCE_STEPS} steps.`);
  return steps.map((s, i) => cleanStep(crm, s, i));
};

/** The settings a sequence can be given when it is made and changed later. */
function settingsOf(input: SequenceInput, trigger: SequenceTrigger): Pick<Sequence, 'name' | 'description' | 'optedInOnly' | 'stopOnReply' | 'window' | 'waitForDelivery' | 'on' | 'conditions'> {
  const name = text(input.name)?.slice(0, 80);
  if (!name) throw new CrmError('Give the sequence a name.');
  const description = text(input.description);
  if (description && description.length > MAX_DESCRIPTION) throw new CrmError(`The description can be at most ${MAX_DESCRIPTION} characters.`);
  const window = cleanWindow(input.window);
  let on: ChangeKind | undefined;
  let conditions: ContactCondition[] = [];
  if (trigger === 'newContact') {
    if (input.on !== undefined && input.on !== null) {
      on = CHANGE_KINDS.find((k) => k === input.on);
      if (!on) throw new CrmError('A contact joins when added, when changed, or both.');
    }
    conditions = readConditions(input.conditions);
  }
  return {
    name,
    ...(description ? { description } : {}),
    ...(input.optedInOnly === false ? { optedInOnly: false } : {}),
    ...(input.stopOnReply === true ? { stopOnReply: true } : {}),
    ...(window ? { window } : {}),
    ...(input.waitForDelivery === true ? { waitForDelivery: true } : {}),
    ...(on && on !== 'create' ? { on } : {}),
    ...(conditions.length ? { conditions } : {}),
  };
}

export function createSequence(crm: CrmFile, input: SequenceInput, now: number = Date.now()): { crm: CrmFile; sequence: Sequence } {
  const phones = cleanPhones(input.phones);
  const trigger = input.trigger === undefined || input.trigger === null ? (phones.length ? 'list' : 'group') : input.trigger;
  if (trigger !== 'group' && trigger !== 'newContact' && trigger !== 'list') throw new CrmError('A sequence starts from a group, from new contacts or from a list.');
  const settings = settingsOf(input, trigger);
  const group = trigger === 'group' ? cleanGroup(input.group) : '';
  if (trigger === 'group' && !crm.groups.includes(group)) throw new CrmError('That group does not exist.', 404);
  if (trigger === 'list' && phones.length === 0) throw new CrmError('Choose at least one person.');
  const steps = cleanSteps(crm, input.steps);
  if (crm.sequences.length >= MAX_SEQUENCES) throw new CrmError(`At most ${MAX_SEQUENCES} sequences.`, 409);
  // Numbers that are not contacts yet become contacts whose answer is unknown; the ones already there are left as they are.
  let next = crm;
  if (trigger === 'list') for (const phone of phones) if (!next.contacts.some((c) => c.phone === phone)) next = addContact(next, { phone, optIn: 'unknown' }, now);
  const sequence: Sequence = {
    id: randomUUID(),
    enabled: false,
    group,
    steps,
    createdAt: new Date(now).toISOString(),
    ...settings,
    ...(trigger === 'group' ? {} : { trigger }),
    ...(trigger === 'list' ? { phones } : {}),
  };
  return { crm: { ...next, sequences: [...next.sequences, sequence] }, sequence };
}

const sequenceById = (crm: CrmFile, id: unknown): Sequence => {
  const found = typeof id === 'string' ? crm.sequences.find((s) => s.id === id) : undefined;
  if (!found) throw new CrmError('That sequence does not exist.', 404);
  return found;
};

/**
 * Changes a sequence that is switched off. Who it is for (the kind of rule, the group, the list) stays; people already in it keep their
 * place by step number.
 */
export function updateSequence(crm: CrmFile, id: unknown, input: SequenceInput): CrmFile {
  const found = sequenceById(crm, id);
  if (found.enabled) throw new CrmError('Pause the sequence before changing it.', 409);
  const trigger = found.trigger ?? 'group';
  const steps = cleanSteps(crm, input.steps);
  const { description: _d, optedInOnly: _o, stopOnReply: _s, window: _w, waitForDelivery: _v, on: _on, conditions: _c, ...kept } = found;
  const next: Sequence = { ...kept, ...settingsOf(input, trigger), steps };
  return { ...crm, sequences: crm.sequences.map((s) => (s.id === found.id ? next : s)) };
}

/** Takes one person out of a sequence. They are not put back in. */
export function removeFromSequence(crm: CrmFile, id: unknown, phone: unknown): CrmFile {
  const sequence = sequenceById(crm, id);
  const ids = new Set(crm.contacts.filter((c) => c.phone === phone).map((c) => c.id));
  const mine = (e: Enrollment): boolean => e.sequenceId === sequence.id && ids.has(e.contactId);
  if (!crm.enrollments.some(mine)) throw new CrmError('That person is not in this sequence.', 404);
  return { ...crm, enrollments: crm.enrollments.map((e) => (mine(e) ? { ...e, exit: { why: 'removed', step: e.exit?.step ?? e.step } } : e)) };
}

export function setSequenceEnabled(crm: CrmFile, id: unknown, enabled: unknown, now: number = Date.now()): CrmFile {
  const found = typeof id === 'string' ? crm.sequences.find((s) => s.id === id) : undefined;
  if (!found) throw new CrmError('That sequence does not exist.', 404);
  const on = enabled === true;
  const at = new Date(now).toISOString();
  const next: Sequence = { ...found, enabled: on, ...(on && !found.enabled ? { enabledAt: at } : {}), ...(on && !found.launchedAt ? { launchedAt: at } : {}) };
  return { ...crm, sequences: crm.sequences.map((s) => (s.id === found.id ? next : s)) };
}

export function deleteSequence(crm: CrmFile, id: unknown): CrmFile {
  const found = typeof id === 'string' ? crm.sequences.find((s) => s.id === id) : undefined;
  if (!found) throw new CrmError('That sequence does not exist.', 404);
  const log = crm.sequenceLog?.filter((l) => l.sequenceId !== found.id);
  return {
    ...crm,
    sequences: crm.sequences.filter((s) => s.id !== found.id),
    enrollments: crm.enrollments.filter((e) => e.sequenceId !== found.id),
    ...(log ? { sequenceLog: log } : {}),
  };
}

/** Whether this sequence may message this person: they agreed, or (when it allows it) have not answered. Someone who said no or wrote STOP never. */
export const mayReceive = (crm: CrmFile, sequence: Sequence, contact: Contact): boolean =>
  !hasStopped(crm, contact.phone) && contact.optIn !== 'no' && (sequence.optedInOnly === false || contact.optIn === 'yes');

function joins(sequence: Sequence): (contact: Contact) => boolean {
  if (sequence.trigger === 'list') {
    const phones = new Set(sequence.phones);
    return (c) => phones.has(c.phone);
  }
  if (sequence.trigger === 'newContact') {
    const since = sequence.launchedAt ? Date.parse(sequence.launchedAt) : Number.POSITIVE_INFINITY;
    return (c) => Date.parse(c.createdAt) >= since;
  }
  return (c) => c.groups.includes(sequence.group);
}

/** Whether people join by what changed since the last look (the runner's job) rather than by who is there now. */
export const watchesContacts = (sequence: Sequence): boolean => sequence.trigger === 'newContact' && (sequence.on !== undefined || (sequence.conditions?.length ?? 0) > 0);

const enrollment = (sequence: Sequence, contactId: string, now: number): Enrollment => ({ contactId, sequenceId: sequence.id, step: 0, nextAt: new Date(now + (sequence.steps[0]?.delayHours ?? 0) * 3_600_000).toISOString(), enrolledAt: new Date(now).toISOString() });

/** Puts in the people who were just added or changed and match the rule. Each person joins once. */
export function enrollChanged(crm: CrmFile, sequenceId: string, events: readonly ContactEvent[], now: number): CrmFile {
  const sequence = crm.sequences.find((s) => s.id === sequenceId);
  if (!sequence?.enabled || sequence.steps.length === 0) return crm;
  const there = new Set(crm.enrollments.flatMap((e) => (e.sequenceId === sequence.id ? [e.contactId] : [])));
  const contacts = new Map(crm.contacts.map((c) => [c.id, c]));
  const added = events.flatMap((event): Enrollment[] => {
    const contact = contacts.get(event.contactId);
    if (!contact || there.has(contact.id) || !wantsEvent(sequence.on ?? 'create', event.kind)) return [];
    if (!matchesAll(contact, sequence.conditions ?? []) || !mayReceive(crm, sequence, contact)) return [];
    there.add(contact.id);
    return [enrollment(sequence, contact.id, now)];
  });
  return added.length ? { ...crm, enrollments: [...crm.enrollments, ...added] } : crm;
}

/** Starts every enabled sequence for the contacts it is for who may receive it and have not been in it before. A finished enrolment stays (past its last step), so nobody is put through a sequence twice. */
export function enrollNew(crm: CrmFile, now: number): CrmFile {
  const added: Enrollment[] = [];
  for (const sequence of crm.sequences) {
    if (!sequence.enabled || sequence.steps.length === 0 || watchesContacts(sequence)) continue;
    const isForThem = joins(sequence);
    const there = new Set(crm.enrollments.flatMap((e) => (e.sequenceId === sequence.id ? [e.contactId] : [])));
    for (const contact of crm.contacts) {
      if (there.has(contact.id) || !isForThem(contact) || !mayReceive(crm, sequence, contact)) continue;
      added.push(enrollment(sequence, contact.id, now));
    }
  }
  return added.length ? { ...crm, enrollments: [...crm.enrollments, ...added] } : crm;
}

export const dueEnrollments = (crm: CrmFile, now: number): Enrollment[] =>
  crm.enrollments.filter((e) => !e.exit && Date.parse(e.nextAt) <= now && e.step < (crm.sequences.find((s) => s.id === e.sequenceId)?.steps.length ?? 0));

const sameEnrollment = (a: Enrollment, b: Enrollment): boolean => a.contactId === b.contactId && a.sequenceId === b.sequenceId;

export type DeliveryCheck = 'go' | 'wait' | 'give-up';

/** Whether the next step may go, for a sequence that waits for the one before to be delivered. `state` is what Meta last said of it. */
export function deliveryCheck(sequence: Sequence, enrollment: Enrollment, state: string | undefined, now: number): DeliveryCheck {
  if (!sequence.waitForDelivery || enrollment.step === 0 || !enrollment.lastMessageId) return 'go';
  if (state === 'delivered' || state === 'read') return 'go';
  if (state === 'failed' || now - Date.parse(enrollment.lastSentAt ?? '') >= DELIVERY_WAIT_MS) return 'give-up';
  return 'wait';
}

export const leaveSequence = (crm: CrmFile, enrollment: Enrollment, why: ExitReason): CrmFile => ({
  ...crm,
  enrollments: crm.enrollments.map((e) => (sameEnrollment(e, enrollment) && !e.exit ? { ...e, exit: { why, step: e.step } } : e)),
});

export function advanceEnrollment(crm: CrmFile, enrollment: Enrollment, now: number, messageId?: string): CrmFile {
  const sequence = crm.sequences.find((s) => s.id === enrollment.sequenceId);
  const next = enrollment.step + 1;
  const step = sequence?.steps[next];
  const nextAt = new Date(now + (step?.delayHours ?? 0) * 3_600_000).toISOString();
  // Someone who left while the message was on its way stays gone.
  const sent = (e: Enrollment): Enrollment => {
    const { lastMessageId: _before, ...rest } = e;
    return { ...rest, step: next, nextAt, lastSentAt: new Date(now).toISOString(), ...(messageId ? { lastMessageId: messageId } : {}) };
  };
  return { ...crm, enrollments: crm.enrollments.map((e) => (sameEnrollment(e, enrollment) && !e.exit ? sent(e) : e)) };
}

/** Takes a person who wrote back out of the sequences that stop on a reply and have already sent them something. */
export function exitOnReply(crm: CrmFile, phone: string): CrmFile {
  const ids = new Set(crm.contacts.filter((c) => c.phone === phone).map((c) => c.id));
  let changed = false;
  const enrollments = crm.enrollments.map((e): Enrollment => {
    const sequence = crm.sequences.find((s) => s.id === e.sequenceId);
    if (!ids.has(e.contactId) || !sequence?.stopOnReply || e.exit || e.step === 0 || e.step >= sequence.steps.length) return e;
    changed = true;
    return { ...e, exit: { why: 'replied', step: e.step } };
  });
  return changed ? { ...crm, enrollments } : crm;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Whether a step may go out at this moment. */
export function inSendWindow(window: SendWindow | undefined, zone: string, now: number): boolean {
  if (!window) return true;
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now));
  const part = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  const clock = `${part('hour')}:${part('minute')}`;
  return window.days.includes(WEEKDAYS.indexOf(part('weekday'))) && clock >= window.from && clock < window.to;
}

// A run may go over the kept number until compactSequenceLog adds the oldest up; this only bounds a document nobody compacts.
export const recordSequenceSend = (crm: CrmFile, send: SequenceSend): CrmFile => ({ ...crm, sequenceLog: [...(crm.sequenceLog ?? []), send].slice(-MAX_SEQUENCE_LOG * 2) });

type SendState = 'sent' | 'delivered' | 'read' | 'failed';

function sendState(send: SequenceSend, delivery: ReadonlyMap<string, string>): SendState {
  const later = send.messageId ? delivery.get(send.messageId) : undefined;
  if (send.error || later === 'failed') return 'failed';
  return later === 'delivered' || later === 'read' ? later : 'sent';
}

const counted = (tally: StepTally, state: SendState): StepTally => ({
  sent: tally.sent + (state === 'failed' ? 0 : 1),
  failed: tally.failed + (state === 'failed' ? 1 : 0),
  delivered: tally.delivered + (state === 'delivered' || state === 'read' ? 1 : 0),
  read: tally.read + (state === 'read' ? 1 : 0),
});

const NO_SENDS: StepTally = { sent: 0, failed: 0, delivered: 0, read: 0 };

/** Adds the oldest kept sends up on their sequences, so the step numbers stay right however many were sent. */
export function compactSequenceLog(crm: CrmFile, delivery: ReadonlyMap<string, string>, keep: number = MAX_SEQUENCE_LOG): CrmFile {
  const log = crm.sequenceLog ?? [];
  if (log.length <= keep) return crm;
  const old = log.slice(0, log.length - keep);
  const sequences = crm.sequences.map((sequence) => {
    const mine = old.filter((l) => l.sequenceId === sequence.id);
    if (!mine.length) return sequence;
    const tally = Array.from({ length: Math.max(sequence.steps.length, sequence.tally?.length ?? 0) }, (_, step) => mine.filter((l) => l.step === step).reduce((sum, l) => counted(sum, sendState(l, delivery)), sequence.tally?.[step] ?? NO_SENDS));
    return { ...sequence, tally };
  });
  return { ...crm, sequences, sequenceLog: log.slice(-keep) };
}

export type PersonState = 'active' | 'completed' | ExitReason;

/** A message from a contact, as far as the report needs it. */
export interface InboundMessage {
  contact: string;
  at: string;
  type: string;
  replyTo?: string | undefined;
}

export interface SeriesPoint {
  /** The start of the hour. */
  at: string;
  sent: number;
  delivered: number;
  read: number;
  replied: number;
  clicked: number;
  failed: number;
}

export interface SequenceReport {
  id: string;
  enrolled: number;
  active: number;
  completed: number;
  replied: number;
  stopped: number;
  removed: number;
  undelivered: number;
  /**
   * For each step: waiting for it now, what the sends say, who left at it, and, of the sends still kept one by one, who wrote back after it
   * and who tapped one of its quick-reply buttons or opened its tracked website link.
   */
  steps: { waiting: number; sent: number; failed: number; delivered: number; read: number; replied: number; clicked: number; exited: number }[];
  people: { phone: string; name: string | null; status: PersonState; step: number; nextAt: string | null; enrolledAt: string | null; lastSentAt: string | null; sends: { step: number; at: string; status: SendState; error: string | null; replied: boolean; clicked: boolean }[] }[];
  /** Newest first. */
  activity: { phone: string; name: string | null; step: number; at: string; status: SendState; error: string | null }[];
  /** By hour, oldest first. Delivered and read are counted in the hour the message was sent. */
  series: SeriesPoint[];
}

const REPORT_PEOPLE = 500;
const REPORT_ACTIVITY = 200;
const REPORT_HOURS = 168;
const HOUR_MS = 3_600_000;

/**
 * Everything the detail page shows. `delivery` is what Meta later said about each message, by its id; `inbound` is what people wrote;
 * `linkClicks` is when each message's tracked link was first opened.
 */
export function sequenceReport(crm: CrmFile, id: unknown, delivery: ReadonlyMap<string, string>, inbound: readonly InboundMessage[] = [], linkClicks: ReadonlyMap<string, string> = new Map()): SequenceReport {
  const sequence = sequenceById(crm, id);
  const contacts = new Map(crm.contacts.map((c) => [c.id, c]));
  const mine = crm.enrollments.filter((e) => e.sequenceId === sequence.id);
  const stateOf = (e: Enrollment): PersonState => e.exit?.why ?? (e.step >= sequence.steps.length ? 'completed' : 'active');
  const count = (state: PersonState): number => mine.filter((e) => stateOf(e) === state).length;
  const log = (crm.sequenceLog ?? []).filter((l) => l.sequenceId === sequence.id);
  const written = new Map<string, InboundMessage[]>();
  for (const message of inbound) written.set(message.contact, [...(written.get(message.contact) ?? []), message]);
  // What came back for one send: anything written before the next send to the same person, and a tap on one of its own buttons (a quick reply or its tracked link).
  const answers = (send: SequenceSend): { reply: InboundMessage | undefined; clickedAt: string | undefined } => {
    const until = log.find((l) => l.contactId === send.contactId && l.at > send.at)?.at;
    const theirs = send.error ? [] : (written.get(send.phone) ?? []);
    const tap = theirs.find((m) => m.type === 'button' && send.messageId !== undefined && m.replyTo === send.messageId);
    return { reply: theirs.find((m) => m.at > send.at && (until === undefined || m.at <= until)), clickedAt: tap?.at ?? (send.messageId === undefined ? undefined : linkClicks.get(send.messageId)) };
  };
  const looked = log.map((send) => ({ send, status: sendState(send, delivery), ...answers(send) }));
  const steps = sequence.steps.map((_, index) => {
    const sends = looked.filter((l) => l.send.step === index);
    const total = sends.reduce((sum, l) => counted(sum, l.status), sequence.tally?.[index] ?? NO_SENDS);
    return {
      waiting: mine.filter((e) => stateOf(e) === 'active' && e.step === index).length,
      ...total,
      replied: sends.filter((l) => l.reply).length,
      clicked: sends.filter((l) => l.clickedAt).length,
      exited: mine.filter((e) => e.exit?.step === index).length,
    };
  });
  const hours = new Map<number, SeriesPoint>();
  const point = (at: string): SeriesPoint => {
    const hour = Math.floor(Date.parse(at) / HOUR_MS) * HOUR_MS;
    const found = hours.get(hour) ?? { at: new Date(hour).toISOString(), sent: 0, delivered: 0, read: 0, replied: 0, clicked: 0, failed: 0 };
    hours.set(hour, found);
    return found;
  };
  for (const { send, status, reply, clickedAt } of looked) {
    const sentAt = point(send.at);
    const total = counted(NO_SENDS, status);
    sentAt.sent += total.sent;
    sentAt.delivered += total.delivered;
    sentAt.read += total.read;
    sentAt.failed += total.failed;
    if (reply) point(reply.at).replied++;
    if (clickedAt) point(clickedAt).clicked++;
  }
  return {
    id: sequence.id,
    enrolled: mine.length,
    active: count('active'),
    completed: count('completed'),
    replied: count('replied'),
    stopped: count('stopped'),
    removed: count('removed'),
    undelivered: count('undelivered'),
    steps,
    people: mine.slice(-REPORT_PEOPLE).reverse().map((e) => {
      const contact = contacts.get(e.contactId);
      const status = stateOf(e);
      const sends = looked.filter((l) => l.send.contactId === e.contactId).map((l) => ({ step: l.send.step, at: l.send.at, status: l.status, error: l.send.error ?? null, replied: l.reply !== undefined, clicked: l.clickedAt !== undefined }));
      return { phone: contact?.phone ?? '', name: contact?.name ?? null, status, step: e.exit?.step ?? Math.min(e.step, sequence.steps.length), nextAt: status === 'active' ? e.nextAt : null, enrolledAt: e.enrolledAt ?? null, lastSentAt: e.lastSentAt ?? null, sends };
    }),
    activity: looked.slice(-REPORT_ACTIVITY).reverse().map(({ send, status }) => ({ phone: send.phone, name: contacts.get(send.contactId)?.name ?? null, step: send.step, at: send.at, status, error: send.error ?? null })),
    series: [...hours.entries()].sort((a, b) => a[0] - b[0]).slice(-REPORT_HOURS).map(([, value]) => value),
  };
}
