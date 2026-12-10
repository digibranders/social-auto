/**
 * "Contact is added or changed" rules, shared by sequences and flows: the conditions a contact must meet, and how a change is noticed.
 * Pure. A change is noticed by comparing a short fingerprint of each contact with the one taken at the last look, so every way a contact
 * can change (the dashboard, an import, the API, a flow, a first message) is seen without any of them having to say so.
 */
import { createHash } from 'node:crypto';
import { CrmError, isRecord, text } from './whatsapp-crm-base.js';
import type { Contact } from './whatsapp-crm-contacts.js';

export const MAX_CONDITIONS = 5;
export const CONDITION_FIELDS = ['tags', 'groups', 'name', 'firstName', 'lastName', 'email', 'company', 'industry', 'website', 'address', 'phone', 'optIn'] as const;
export const MATCH_OPS = ['equals', 'notEquals', 'contains', 'isEmpty', 'isNotEmpty'] as const;
export const CHANGE_KINDS = ['create', 'update', 'both'] as const;
export type MatchOp = (typeof MATCH_OPS)[number];
export type ChangeKind = (typeof CHANGE_KINDS)[number];
const CUSTOM_FIELD = /^custom:[^\s:][^:]{0,59}$/u;

export interface ContactCondition {
  /** A name from CONDITION_FIELDS, or "custom:<key>" for the client's own field. */
  field: string;
  op: MatchOp;
  value: string;
}

/** Reads conditions as given by a screen or from the document. Throws CrmError with a plain sentence. */
export function readConditions(raw: unknown): ContactCondition[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_CONDITIONS) throw new CrmError(`Use at most ${MAX_CONDITIONS} conditions.`);
  return raw.map((entry, index): ContactCondition => {
    const where = `Condition ${index + 1}`;
    const e = isRecord(entry) ? entry : {};
    const field = typeof e['field'] === 'string' ? e['field'] : '';
    if (!(CONDITION_FIELDS as readonly string[]).includes(field) && !CUSTOM_FIELD.test(field)) throw new CrmError(`${where}: choose a field.`);
    const op = MATCH_OPS.find((o) => o === e['op']);
    if (!op) throw new CrmError(`${where}: choose a comparison.`);
    const value = (text(e['value']) ?? '').slice(0, 100);
    if (op !== 'isEmpty' && op !== 'isNotEmpty' && !value) throw new CrmError(`${where}: type a value.`);
    return { field, op, value };
  });
}

const valuesOf = (contact: Contact, field: string): string[] => {
  if (field.startsWith('custom:')) return [contact.custom?.[field.slice('custom:'.length)] ?? ''];
  const value = (contact as unknown as Record<string, unknown>)[field];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  return [typeof value === 'string' ? value : ''];
};

const norm = (value: string): string => value.trim().toLowerCase();

function matches(contact: Contact, { field, op, value }: ContactCondition): boolean {
  const values = valuesOf(contact, field).map(norm).filter(Boolean);
  const wanted = norm(value);
  switch (op) {
    case 'equals':
      return values.includes(wanted);
    case 'notEquals':
      return !values.includes(wanted);
    case 'contains':
      return values.some((v) => v.includes(wanted));
    case 'isEmpty':
      return values.length === 0;
    case 'isNotEmpty':
      return values.length > 0;
  }
}

export const matchesAll = (contact: Contact, conditions: readonly ContactCondition[]): boolean => conditions.every((c) => matches(contact, c));

export const fingerprint = (contact: Contact): string => {
  const { id: _id, createdAt: _at, source: _source, ...details } = contact;
  const ordered = Object.entries(details).sort(([a], [b]) => a.localeCompare(b));
  return createHash('sha1').update(JSON.stringify(ordered)).digest('base64url').slice(0, 10);
};

/** What was seen the last time a rule looked. `since` is when the rule was switched on, so switching it on again starts over. */
export interface Watch {
  since: string;
  seen: Record<string, string>;
}

export interface ContactEvent {
  contactId: string;
  kind: 'create' | 'update';
}

/** Who was added or changed since the last look. The first look takes only the contacts added after the rule was switched on. */
export function contactChanges(contacts: readonly Contact[], previous: Watch | undefined, since: string): { events: ContactEvent[]; watch: Watch } {
  const before = previous && previous.since === since ? previous.seen : null;
  const events: ContactEvent[] = [];
  const seen: Record<string, string> = {};
  for (const contact of contacts) {
    const print = fingerprint(contact);
    seen[contact.id] = print;
    if (before === null) {
      if (contact.createdAt >= since) events.push({ contactId: contact.id, kind: 'create' });
    } else if (!Object.hasOwn(before, contact.id)) events.push({ contactId: contact.id, kind: 'create' });
    else if (before[contact.id] !== print) events.push({ contactId: contact.id, kind: 'update' });
  }
  return { events, watch: { since, seen } };
}

export const wantsEvent = (on: ChangeKind, kind: ContactEvent['kind']): boolean => on === 'both' || on === kind;
