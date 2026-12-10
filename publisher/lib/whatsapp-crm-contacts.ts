/** Contacts, groups, importing, and STOP / START. Part of the customer book (see whatsapp-crm.ts); pure, sends nothing. */

import { randomUUID } from 'node:crypto';
import { isSendableNumber } from './whatsapp.js';
import { PHONE_DIGITS, CrmError, isRecord, isTime, text, strings, need, when, cleanGroup } from './whatsapp-crm-base.js';
import { changedField, checkRequired, cleanCustom, cleanDetail, cleanTags, newField, DETAIL_KEYS, type CustomField, type DetailKey } from './whatsapp-crm-fields.js';
import type { CrmFile } from './whatsapp-crm.js';

export const MAX_CONTACTS = 10_000;
export const MAX_GROUPS = 50;

export * from './whatsapp-crm-fields.js';

export type OptIn = 'yes' | 'no' | 'unknown';

export interface Contact {
  id: string;
  /** Digits only with the country code. */
  phone: string;
  /** The whole name, which messages and conversations use. */
  name?: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  company?: string;
  industry?: string;
  website?: string;
  address?: string;
  tags?: string[];
  /** The customer's own fields, by field key. */
  custom?: Record<string, string>;
  groups: string[];
  optIn: OptIn;
  source: 'manual' | 'import' | 'inbound' | 'ad';
  createdAt: string;
}

export function readContact(e: Record<string, unknown>, w: string): Contact {
  const phone = need(e['phone'], w, 'phone');
  if (!isSendableNumber(phone)) throw new Error(`whatsapp-crm.json: ${w}.phone is not a number`);
  const optIn = e['optIn'] === 'yes' || e['optIn'] === 'no' ? e['optIn'] : 'unknown';
  const source = e['source'] === 'import' || e['source'] === 'inbound' || e['source'] === 'ad' ? e['source'] : 'manual';
  const name = text(e['name']);
  const details = Object.fromEntries(DETAIL_KEYS.flatMap((key): [DetailKey, string][] => (text(e[key]) ? [[key, text(e[key]) as string]] : [])));
  const tags = strings(e['tags']);
  const custom = isRecord(e['custom']) ? Object.fromEntries(Object.entries(e['custom']).flatMap(([key, value]): [string, string][] => (text(value) ? [[key, text(value) as string]] : []))) : {};
  return { id: need(e['id'], w, 'id'), phone, ...(name ? { name } : {}), ...details, ...(tags.length ? { tags } : {}), ...(Object.keys(custom).length ? { custom } : {}), groups: strings(e['groups']), optIn, source, createdAt: when(e['createdAt'], w, 'createdAt') };
}

/** Phone numbers are typed many ways ("+91 98000-00001"); only the digits are kept. */
export const digitsOf = (value: unknown): string => (typeof value === 'string' ? value.replace(/[^\d]/g, '') : '');

/** First and last name joined, as the whole name. */
export const fullName = (firstName = '', lastName = ''): string => [firstName, lastName].filter(Boolean).join(' ');

/** The two halves of a name: as saved, else the first word and the rest of the whole name. */
export function nameParts(contact: { name?: string; firstName?: string; lastName?: string }): { firstName: string; lastName: string } {
  if (contact.firstName || contact.lastName) return { firstName: contact.firstName ?? '', lastName: contact.lastName ?? '' };
  const [firstName = '', ...rest] = (contact.name ?? '').split(/\s+/).filter(Boolean);
  return { firstName, lastName: rest.join(' ') };
}

export const withGroups = (crm: CrmFile, names: string[]): string[] => {
  const all = [...new Set([...crm.groups, ...names])];
  if (all.length > MAX_GROUPS) throw new CrmError(`At most ${MAX_GROUPS} groups.`, 409);
  return all;
};

export interface ContactInput {
  phone: unknown;
  name?: unknown;
  groups?: unknown;
  optIn?: unknown;
  firstName?: unknown;
  lastName?: unknown;
  email?: unknown;
  company?: unknown;
  industry?: unknown;
  website?: unknown;
  address?: unknown;
  tags?: unknown;
  custom?: unknown;
  source?: unknown;
  /** For a number already here: what was typed replaces what is saved, instead of only filling the gaps. */
  update?: unknown;
}

const SOURCES = ['manual', 'import', 'inbound', 'ad'] as const;

/** The source that was sent, or null when none was. */
function cleanSource(value: unknown): Contact['source'] | null {
  if (value === undefined) return null;
  const found = SOURCES.find((s) => s === value);
  if (!found) throw new CrmError('The source is manual, import, inbound or ad.');
  return found;
}

type Details = Pick<Contact, 'name' | 'firstName' | 'lastName' | 'email' | 'company' | 'industry' | 'website' | 'address' | 'tags' | 'custom'>;

/** What was sent about a person, checked. A key is present only when it was sent; an empty value means "clear it". */
function readDetails(crm: CrmFile, input: Omit<ContactInput, 'phone'>): Partial<Details> {
  const sent: Partial<Details> = {};
  for (const key of DETAIL_KEYS) if (input[key] !== undefined) sent[key] = cleanDetail(key, input[key]);
  if (input.tags !== undefined) sent.tags = cleanTags(input.tags);
  if (input.custom !== undefined) sent.custom = cleanCustom(crm.customFields ?? [], input.custom);
  return sent;
}

/** Drops the values that are empty, so a cleared detail is absent from the document. */
function tidy(contact: Contact): Contact {
  const kept = Object.fromEntries(
    Object.entries(contact).filter(([key, value]) => {
      if (value === undefined || value === '') return false;
      if (key === 'tags') return (value as string[]).length > 0;
      return true;
    }),
  ) as unknown as Contact;
  if (!kept.custom) return kept;
  const { custom, ...rest } = kept;
  const values = Object.fromEntries(Object.entries(custom).filter(([, value]) => value !== ''));
  return Object.keys(values).length ? { ...rest, custom: values } : rest;
}

/** Adds a person. A number already here is not added again: only what is missing is filled in, and groups and tags are joined. */
export function addContact(crm: CrmFile, input: ContactInput, now: number, source: Contact['source'] = 'manual'): CrmFile {
  const phone = digitsOf(input.phone);
  if (!isSendableNumber(phone)) throw new CrmError('The number must include the country code, such as 919800000001.');
  const sent = readDetails(crm, input);
  const name = (fullName(sent.firstName, sent.lastName) || text(input.name))?.slice(0, 80);
  const groups = strings(input.groups).map(cleanGroup);
  const stopped = hasStopped(crm, phone);
  const answer = input.optIn === 'yes' || input.optIn === 'no' ? input.optIn : null;
  const optIn: OptIn = stopped ? 'no' : (answer ?? 'unknown');
  const chosenSource = cleanSource(input.source);
  const existing = crm.contacts.find((c) => c.phone === phone);
  if (existing) {
    const update = input.update === true;
    const kept = DETAIL_KEYS.flatMap((key) => (sent[key] && (update || !existing[key]) ? [[key, sent[key]]] : []));
    const changes = Object.fromEntries(kept) as Partial<Details>;
    const renamed = update && (changes.firstName !== undefined || changes.lastName !== undefined);
    const parts = renamed ? { ...nameParts(existing), ...changes } : null;
    const nextName = parts ? fullName(parts.firstName, parts.lastName).slice(0, 80) : name && (update || !existing.name) ? name : null;
    const typed = Object.fromEntries(Object.entries(sent.custom ?? {}).filter(([, value]) => value !== ''));
    const merged = tidy({
      ...existing,
      ...changes,
      ...(parts ? { firstName: parts.firstName, lastName: parts.lastName } : {}),
      ...(nextName ? { name: nextName } : {}),
      ...(update && chosenSource ? { source: chosenSource } : {}),
      tags: cleanTags([...(existing.tags ?? []), ...(sent.tags ?? [])]),
      custom: update ? { ...existing.custom, ...typed } : { ...sent.custom, ...existing.custom },
      groups: [...new Set([...existing.groups, ...groups])],
      // "Not recorded" is no answer, so it never replaces one.
      optIn: stopped ? 'no' : (answer ?? existing.optIn),
    });
    return { ...crm, groups: withGroups(crm, groups), contacts: crm.contacts.map((c) => (c.id === existing.id ? merged : c)) };
  }
  // Only a form sends `custom`; someone who writes in, or a number typed for a campaign, is not asked for the required fields.
  if (input.custom !== undefined) checkRequired(crm.customFields ?? [], sent.custom ?? {});
  if (crm.contacts.length >= MAX_CONTACTS) throw new CrmError(`At most ${MAX_CONTACTS} contacts.`, 409);
  const contact = tidy({ ...sent, id: randomUUID(), phone, ...(name ? { name } : {}), groups: [...new Set(groups)], optIn, source: chosenSource ?? source, createdAt: new Date(now).toISOString() });
  return { ...crm, groups: withGroups(crm, groups), contacts: [...crm.contacts, contact] };
}

export interface ImportResult {
  crm: CrmFile;
  added: number;
  skipped: number;
}

/** Imports lines of "phone, name" (a header line, commas, semicolons or tabs are fine). Lines that are not numbers are skipped. */
export function importContacts(crm: CrmFile, raw: unknown, group: unknown, optIn: unknown, now: number): ImportResult {
  const body = typeof raw === 'string' ? raw : '';
  if (!body.trim()) throw new CrmError('Paste some contacts first: one per line, the number then the name.');
  const groupName = group === undefined || group === null || group === '' ? null : cleanGroup(group);
  let next = crm;
  let added = 0;
  let skipped = 0;
  for (const line of body.split(/\r?\n/).slice(0, MAX_CONTACTS)) {
    if (!line.trim()) continue;
    const [first = '', ...rest] = line.split(/[,;\t]/);
    const phone = digitsOf(first);
    if (!isSendableNumber(phone)) {
      skipped++;
      continue;
    }
    const known = next.contacts.some((c) => c.phone === phone);
    try {
      next = addContact(next, { phone, name: rest.join(' ').trim(), groups: groupName ? [groupName] : [], optIn }, now, 'import');
      if (!known) added++;
    } catch (error) {
      if (error instanceof CrmError && error.status === 409) break;
      throw error;
    }
  }
  return { crm: next, added, skipped };
}

const contactIndex = (crm: CrmFile, id: unknown): number => {
  const index = typeof id === 'string' ? crm.contacts.findIndex((c) => c.id === id) : -1;
  if (index < 0) throw new CrmError('That contact does not exist.', 404);
  return index;
};

export function setContact(crm: CrmFile, id: unknown, change: Omit<ContactInput, 'phone'>): CrmFile {
  const index = contactIndex(crm, id);
  const current = crm.contacts[index] as Contact;
  const groups = change.groups === undefined ? current.groups : strings(change.groups).map(cleanGroup);
  const asked: OptIn = change.optIn === 'yes' || change.optIn === 'no' || change.optIn === 'unknown' ? change.optIn : current.optIn;
  const stopped = hasStopped(crm, current.phone);
  if (stopped && change.optIn !== undefined && asked !== 'no') throw new CrmError('This person sent STOP. Only they can undo it, by sending START.', 409);
  const optIn: OptIn = stopped ? 'no' : asked;
  const sent = readDetails(crm, change);
  let updated: Contact = { ...current, ...sent, custom: { ...current.custom, ...sent.custom }, groups: [...new Set(groups)], optIn, source: cleanSource(change.source) ?? current.source };
  if (sent.firstName !== undefined || sent.lastName !== undefined) {
    const parts = { ...nameParts(current), ...sent };
    updated = { ...updated, firstName: parts.firstName ?? '', lastName: parts.lastName ?? '', name: fullName(parts.firstName, parts.lastName).slice(0, 80) };
  } else if (change.name !== undefined) {
    // A new whole name (a flow's "update contact") replaces both halves.
    updated = { ...updated, firstName: '', lastName: '', name: text(change.name)?.slice(0, 80) ?? '' };
  }
  return { ...crm, groups: withGroups(crm, groups), contacts: crm.contacts.map((c, i) => (i === index ? tidy(updated) : c)) };
}

export type OptWord = 'stop' | 'start';

/** "stop promotions" is the words of Meta's own opt-out button on marketing messages. */
export const DEFAULT_OPT_OUT_WORDS: readonly string[] = ['stop', 'unsubscribe', 'opt out', 'optout', 'stop promotions'];

/**
 * Whether a message asks to stop or restart marketing. Only the whole message counts, typed or tapped on a template's button; a button the
 * team drew in its own flow ("interactive") keeps the meaning the team gave it.
 */
export function optWordOf(message: string, type: string, optOut: readonly string[] = DEFAULT_OPT_OUT_WORDS): OptWord | null {
  if (type !== 'text' && type !== 'button') return null;
  const words = message.trim().toLowerCase().replace(/[.!]+$/, '').trim();
  // STOP always counts, whatever words the workspace chose: our own confirmation tells people to send it.
  if (words === 'stop' || optOut.some((w) => w.trim().toLowerCase() === words)) return 'stop';
  return words === 'start' ? 'start' : null;
}

export const hasStopped = (crm: CrmFile, phone: string): boolean => Object.hasOwn(crm.stopped ?? {}, phone);

/** Opts a person out: listed as stopped, their contact no longer agreed, and the sequences they were in are finished, not paused. */
export function stopContact(crm: CrmFile, phone: string, now: number): CrmFile {
  const ids = new Set(crm.contacts.filter((c) => c.phone === phone).map((c) => c.id));
  const stepsOf = (id: string): number => crm.sequences.find((s) => s.id === id)?.steps.length ?? 0;
  return {
    ...crm,
    stopped: { ...crm.stopped, [phone]: crm.stopped?.[phone] ?? new Date(now).toISOString() },
    contacts: crm.contacts.map((c) => (ids.has(c.id) ? { ...c, optIn: 'no' } : c)),
    enrollments: crm.enrollments.map((e) =>
      ids.has(e.contactId) ? { ...e, step: Math.max(e.step, stepsOf(e.sequenceId)), ...(!e.exit && e.step < stepsOf(e.sequenceId) ? { exit: { why: 'stopped' as const, step: e.step } } : {}) } : e,
    ),
  };
}

/** Brings back a person who had stopped: they asked for the messages again, so their contact is agreed. */
export function startContact(crm: CrmFile, phone: string): CrmFile {
  const { [phone]: _gone, ...stopped } = crm.stopped ?? {};
  return { ...crm, stopped, contacts: crm.contacts.map((c) => (c.phone === phone ? { ...c, optIn: 'yes' } : c)) };
}

export function deleteContact(crm: CrmFile, id: unknown): CrmFile {
  const index = contactIndex(crm, id);
  const gone = (crm.contacts[index] as Contact).id;
  return { ...crm, contacts: crm.contacts.filter((c) => c.id !== gone), enrollments: crm.enrollments.filter((e) => e.contactId !== gone) };
}

/** Deletes the contacts with these ids; an id that is not there is passed over. */
export function deleteContacts(crm: CrmFile, ids: unknown): { crm: CrmFile; deleted: number } {
  const wanted = new Set(strings(ids));
  if (wanted.size === 0) throw new CrmError('Choose at least one contact.');
  const contacts = crm.contacts.filter((c) => !wanted.has(c.id));
  return { crm: { ...crm, contacts, enrollments: crm.enrollments.filter((e) => !wanted.has(e.contactId)) }, deleted: crm.contacts.length - contacts.length };
}

/**
 * Records that the chosen people agreed to marketing. Someone who sent STOP is left as they are, since only they can undo it;
 * an id that is not there is passed over. Says how many were marked and how many had sent STOP.
 */
export function markContactsAgreed(crm: CrmFile, ids: unknown): { crm: CrmFile; marked: number; stopped: number } {
  const wanted = new Set(strings(ids));
  if (wanted.size === 0) throw new CrmError('Choose at least one contact.');
  let marked = 0;
  let stopped = 0;
  const contacts = crm.contacts.map((c) => {
    if (!wanted.has(c.id)) return c;
    if (hasStopped(crm, c.phone)) {
      stopped++;
      return c;
    }
    marked++;
    return { ...c, optIn: 'yes' as const };
  });
  return { crm: { ...crm, contacts }, marked, stopped };
}

/** Takes the given numbers out of a group; they stay in the contacts. */
export function removeContactsFromGroup(crm: CrmFile, name: unknown, phones: unknown): { crm: CrmFile; removed: number } {
  const group = cleanGroup(name);
  const wanted = new Set(cleanPhones(phones));
  let removed = 0;
  const contacts = crm.contacts.map((c) => {
    if (!wanted.has(c.phone) || !c.groups.includes(group)) return c;
    removed++;
    return { ...c, groups: c.groups.filter((g) => g !== group) };
  });
  return { crm: { ...crm, contacts }, removed };
}

const fieldById = (crm: CrmFile, id: unknown): CustomField => {
  const found = (crm.customFields ?? []).find((f) => f.id === id);
  if (!found) throw new CrmError('That field does not exist.', 404);
  return found;
};

export function addCustomField(crm: CrmFile, input: Record<string, unknown>): { crm: CrmFile; field: CustomField } {
  const field = newField(crm.customFields ?? [], input);
  return { crm: { ...crm, customFields: [...(crm.customFields ?? []), field] }, field };
}

export function updateCustomField(crm: CrmFile, id: unknown, input: Record<string, unknown>): CrmFile {
  const current = fieldById(crm, id);
  const next = changedField(crm.customFields ?? [], current, input);
  return { ...crm, customFields: (crm.customFields ?? []).map((f) => (f.id === current.id ? next : f)) };
}

/** Removes a field and every value saved under it, so a later field with the same name starts empty. */
export function deleteCustomField(crm: CrmFile, id: unknown): CrmFile {
  const gone = fieldById(crm, id);
  const contacts = crm.contacts.map((c) => (c.custom?.[gone.key] === undefined ? c : tidy({ ...c, custom: { ...c.custom, [gone.key]: '' } })));
  return { ...crm, contacts, customFields: (crm.customFields ?? []).filter((f) => f.id !== gone.id) };
}

export const MAX_GROUP_DESCRIPTION = 300;

/** What a group has beside its name. Groups made before this was kept have none. */
export interface GroupDetail {
  createdAt?: string;
  description?: string;
  tags?: string[];
}

export interface GroupInput {
  description?: unknown;
  tags?: unknown;
}

/** The details with what was sent put over them; an empty description or no tags removes them. */
function changedGroup(current: GroupDetail, input: GroupInput): GroupDetail {
  const next: GroupDetail = { ...current };
  if (input.description !== undefined) {
    if (typeof input.description !== 'string') throw new CrmError('A description is text.');
    const description = input.description.trim();
    if (description.length > MAX_GROUP_DESCRIPTION) throw new CrmError(`The description can be at most ${MAX_GROUP_DESCRIPTION} characters.`);
    if (description) next.description = description;
    else delete next.description;
  }
  if (input.tags !== undefined) {
    const tags = cleanTags(input.tags);
    if (tags.length) next.tags = tags;
    else delete next.tags;
  }
  return next;
}

/** The record of a group that is being made now. */
const newGroup = (crm: CrmFile, group: string, input: GroupInput, now: number): Pick<CrmFile, 'groupDetails'> | Record<string, never> =>
  crm.groups.includes(group) ? {} : { groupDetails: { ...crm.groupDetails, [group]: changedGroup({ createdAt: new Date(now).toISOString() }, input) } };

export function parseGroupDetails(raw: unknown): { groupDetails?: Record<string, GroupDetail> } {
  if (!isRecord(raw)) return {};
  const kept = Object.entries(raw).flatMap(([name, value]): [string, GroupDetail][] => {
    if (!isRecord(value)) return [];
    const description = text(value['description']);
    const tags = strings(value['tags']);
    return [[name, { ...(isTime(value['createdAt']) ? { createdAt: value['createdAt'] } : {}), ...(description ? { description } : {}), ...(tags.length ? { tags } : {}) }]];
  });
  return kept.length ? { groupDetails: Object.fromEntries(kept) } : {};
}

export function addGroup(crm: CrmFile, name: unknown, input: GroupInput = {}, now: number = Date.now()): CrmFile {
  const group = cleanGroup(name);
  return { ...crm, groups: withGroups(crm, [group]), ...newGroup(crm, group, input, now) };
}

export function updateGroup(crm: CrmFile, name: unknown, input: GroupInput): CrmFile {
  const group = cleanGroup(name);
  if (!crm.groups.includes(group)) throw new CrmError('That group does not exist.', 404);
  return { ...crm, groupDetails: { ...crm.groupDetails, [group]: changedGroup(crm.groupDetails?.[group] ?? {}, input) } };
}

/**
 * Puts the given numbers that are contacts into a group, making the group first when it is new. Numbers that are not contacts are skipped. Asking twice changes
 * nothing more. `added` counts the numbers in the group afterwards, `already` the ones of those that were in it before.
 */
export function addContactsToGroup(crm: CrmFile, name: unknown, phones: unknown, input: GroupInput = {}, now: number = Date.now()): { crm: CrmFile; added: number; already: number; skipped: number } {
  const group = cleanGroup(name);
  const wanted = cleanPhones(phones);
  if (wanted.length === 0) throw new CrmError('Give at least one phone.');
  const groups = withGroups(crm, [group]);
  const known = new Set(crm.contacts.map((c) => c.phone));
  const matched = new Set(wanted.filter((p) => known.has(p)));
  const already = crm.contacts.filter((c) => matched.has(c.phone) && c.groups.includes(group)).length;
  const contacts = crm.contacts.map((c) => (matched.has(c.phone) && !c.groups.includes(group) ? { ...c, groups: [...c.groups, group] } : c));
  return { crm: { ...crm, groups, contacts, ...newGroup(crm, group, input, now) }, added: matched.size, already, skipped: wanted.length - matched.size };
}

/** Gives a group a new name everywhere it is used: contacts, messages, sequences and automatic replies. */
export function renameGroup(crm: CrmFile, from: unknown, to: unknown): CrmFile {
  const old = cleanGroup(from);
  const next = cleanGroup(to);
  if (!crm.groups.includes(old)) throw new CrmError('That group does not exist.', 404);
  if (next === old) return crm;
  if (crm.groups.includes(next)) throw new CrmError('You already have a group with that name.', 409);
  const swap = (name: string): string => (name === old ? next : name);
  const { [old]: moved, ...others } = crm.groupDetails ?? {};
  return {
    ...crm,
    ...(moved ? { groupDetails: { ...others, [next]: moved } } : {}),
    groups: crm.groups.map(swap),
    contacts: crm.contacts.map((c) => (c.groups.includes(old) ? { ...c, groups: [...new Set(c.groups.map(swap))] } : c)),
    campaigns: crm.campaigns.map((c) => (c.group === old ? { ...c, group: next } : c)),
    sequences: crm.sequences.map((s) => (s.group === old ? { ...s, group: next } : s)),
    flows: crm.flows.map((f) => (f.addToGroup === old ? { ...f, addToGroup: next } : f)),
    ...(crm.flowGraphs
      ? { flowGraphs: crm.flowGraphs.map((g) => ({ ...g, nodes: g.nodes.map((n) => (n.config['addToGroup'] === old ? { ...n, config: { ...n.config, addToGroup: next } } : n)) })) }
      : {}),
  };
}

/** Everyone who has the tag, with it changed by `change`; a tag nobody has is refused. */
function onTag(crm: CrmFile, tag: unknown, change: (tags: string[], old: string) => string[]): CrmFile {
  const old = typeof tag === 'string' ? tag.trim() : '';
  if (!crm.contacts.some((c) => c.tags?.includes(old))) throw new CrmError('Nobody has that tag.', 404);
  return { ...crm, contacts: crm.contacts.map((c) => (c.tags?.includes(old) ? tidy({ ...c, tags: change(c.tags, old) }) : c)) };
}

export function renameTag(crm: CrmFile, from: unknown, to: unknown): CrmFile {
  const [next] = cleanTags([typeof to === 'string' ? to : '']);
  if (!next) throw new CrmError('Type the new name of the tag.');
  return onTag(crm, from, (tags, old) => [...new Set(tags.map((t) => (t === old ? next : t)))]);
}

export function deleteTag(crm: CrmFile, tag: unknown): CrmFile {
  return onTag(crm, tag, (tags, old) => tags.filter((t) => t !== old));
}

export function deleteGroup(crm: CrmFile, name: unknown): CrmFile {
  const group = cleanGroup(name);
  if (!crm.groups.includes(group)) throw new CrmError('That group does not exist.', 404);
  if (crm.sequences.some((s) => s.group === group)) throw new CrmError('A sequence uses that group. Delete or change the sequence first.', 409);
  const { [group]: _gone, ...groupDetails } = crm.groupDetails ?? {};
  return { ...crm, ...(crm.groupDetails ? { groupDetails } : {}), groups: crm.groups.filter((g) => g !== group), contacts: crm.contacts.map((c) => ({ ...c, groups: c.groups.filter((g) => g !== group) })) };
}

/** A list of phones for a campaign or a group: each digits only, 7 to 15 of them, kept once and in order. Nothing given is an empty list. */
export function cleanPhones(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new CrmError('phones is a list of numbers, digits only with the country code.');
  const phones = value.map((p) => {
    if (typeof p !== 'string' || !PHONE_DIGITS.test(p) || !isSendableNumber(p)) throw new CrmError('Each phone is digits only with the country code, 7 to 15 digits, such as 919800000001.');
    return p;
  });
  const unique = [...new Set(phones)];
  if (unique.length > MAX_CONTACTS) throw new CrmError(`At most ${MAX_CONTACTS} phones.`);
  return unique;
}
