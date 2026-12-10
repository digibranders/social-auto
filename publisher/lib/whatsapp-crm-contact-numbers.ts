/** A contact's new mobile number, the blocked list and the export history. Part of the customer book (see whatsapp-crm.ts); pure, sends nothing. */

import { isSendableNumber } from './whatsapp.js';
import { CrmError, isRecord, isTime, text } from './whatsapp-crm-base.js';
import { digitsOf, hasStopped, stopContact } from './whatsapp-crm-contacts.js';
import type { TeamFile } from './whatsapp-team.js';
import type { CrmFile } from './whatsapp-crm.js';

export const MAX_EXPORTS = 200;
/** A claim older than this belongs to a run that died (the same limit as in whatsapp-crm.ts). */
const CLAIM_LIVE_MS = 30 * 60_000;
const MAX_CHAT_HISTORY = 50;

export interface Block {
  at: string;
  by?: string;
}

export interface ExportEntry {
  at: string;
  by: string;
  count: number;
}

export interface ContactLists {
  /** Numbers blocked on WhatsApp (phone to when and who). Nothing is sent to them. */
  blocked?: Record<string, Block>;
  /** The contact files that were downloaded, oldest first. */
  exports?: ExportEntry[];
}

export function parseContactLists(raw: Record<string, unknown>): ContactLists {
  const blocked = isRecord(raw['blocked'])
    ? Object.entries(raw['blocked']).flatMap(([phone, value]): [string, Block][] => {
        if (!isSendableNumber(phone) || !isRecord(value) || !isTime(value['at'])) return [];
        const by = text(value['by']);
        return [[phone, { at: value['at'], ...(by ? { by } : {}) }]];
      })
    : [];
  const exports = Array.isArray(raw['exports'])
    ? raw['exports'].flatMap((value): ExportEntry[] => {
        if (!isRecord(value) || !isTime(value['at']) || typeof value['count'] !== 'number') return [];
        return [{ at: value['at'], by: text(value['by']) ?? '', count: value['count'] }];
      })
    : [];
  return { ...(blocked.length ? { blocked: Object.fromEntries(blocked) } : {}), ...(exports.length ? { exports } : {}) };
}

export const isBlocked = (crm: CrmFile, phone: string): boolean => Object.hasOwn(crm.blocked ?? {}, phone);

/** Lists the number as blocked and takes the person out of the sequences they were in. */
export function blockNumber(crm: CrmFile, phone: string, by: unknown, now: number): CrmFile {
  const ids = new Set(crm.contacts.filter((c) => c.phone === phone).map((c) => c.id));
  const stepsOf = (id: string): number => crm.sequences.find((s) => s.id === id)?.steps.length ?? 0;
  const who = text(by);
  return {
    ...crm,
    blocked: { ...crm.blocked, [phone]: { at: new Date(now).toISOString(), ...(who ? { by: who } : {}) } },
    enrollments: crm.enrollments.map((e) =>
      ids.has(e.contactId) && !e.exit && e.step < stepsOf(e.sequenceId) ? { ...e, step: stepsOf(e.sequenceId), exit: { why: 'removed' as const, step: e.step } } : e,
    ),
  };
}

export function unblockNumber(crm: CrmFile, phone: string): CrmFile {
  const { [phone]: _gone, ...blocked } = crm.blocked ?? {};
  return { ...crm, blocked };
}

export function noteExport(crm: CrmFile, count: unknown, by: unknown, now: number): CrmFile {
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 100_000) throw new CrmError('Say how many contacts were downloaded.');
  const entry: ExportEntry = { at: new Date(now).toISOString(), by: text(by)?.slice(0, 80) ?? '', count };
  return { ...crm, exports: [...(crm.exports ?? []), entry].slice(-MAX_EXPORTS) };
}

/**
 * Gives a contact a new mobile number. Groups, tags and agreement stay with the person, every list that names the old number is moved,
 * and a STOP follows to the new number while staying on the old one, so it is never lost.
 */
export function changeContactNumber(crm: CrmFile, id: unknown, typed: unknown, now: number): { crm: CrmFile; from: string; to: string } {
  const contact = crm.contacts.find((c) => c.id === id);
  if (!contact) throw new CrmError('That contact does not exist.', 404);
  const from = contact.phone;
  const to = digitsOf(typed);
  if (!isSendableNumber(to)) throw new CrmError('The number must include the country code, such as 919800000001.');
  if (to === from) throw new CrmError('That is already their number.');
  const other = crm.contacts.find((c) => c.phone === to);
  if (other) throw new CrmError(`${other.name ?? 'Another contact'} already has that number.`, 409);
  if (isBlocked(crm, from)) throw new CrmError('This number is blocked. Unblock it first, then change it.', 409);
  if (crm.campaigns.some((c) => c.claim && now - Date.parse(c.claim.at) < CLAIM_LIVE_MS && c.claim.phones.includes(from))) {
    throw new CrmError('A message is being sent to this person right now. Try again in a few minutes.', 409);
  }

  const swap = (phone: string): string => (phone === from ? to : phone);
  const list = (phones: readonly string[]): string[] => [...new Set(phones.map(swap))];
  const { [from]: fallbackAt, ...others } = crm.defaults?.fallbackAt ?? {};
  let next: CrmFile = {
    ...crm,
    contacts: crm.contacts.map((c) => (c.id === contact.id ? { ...c, phone: to } : c)),
    campaigns: crm.campaigns.map((c) => ({
      ...c,
      ...(c.phones ? { phones: list(c.phones) } : {}),
      ...(c.claim ? { claim: { ...c.claim, phones: list(c.claim.phones) } } : {}),
      results: c.results.map((r) => (r.phone === from ? { ...r, phone: to } : r)),
    })),
    sequences: crm.sequences.map((s) => (s.phones ? { ...s, phones: list(s.phones) } : s)),
    ...(crm.sequenceLog ? { sequenceLog: crm.sequenceLog.map((l) => (l.phone === from ? { ...l, phone: to } : l)) } : {}),
    ...(fallbackAt ? { defaults: { ...crm.defaults, fallbackAt: { ...others, [to]: fallbackAt } } } : {}),
  };

  const stops = [crm.stopped?.[from], crm.stopped?.[to]].filter((at): at is string => at !== undefined).sort();
  if (hasStopped(crm, from) || hasStopped(crm, to)) {
    next = stopContact({ ...next, stopped: { ...next.stopped, [to]: stops[0] as string } }, to, now);
  }
  return { crm: next, from, to };
}

/** Moves what the team did about a conversation (who has it, resolved, history) to the new number; anything already there wins. */
export function moveChatState(team: TeamFile, from: string, to: string): TeamFile {
  const old = team.chats[from];
  if (!old) return team;
  const current = team.chats[to];
  const events = [...(old.events ?? []), ...(current?.events ?? [])].sort((a, b) => a.at.localeCompare(b.at)).slice(-MAX_CHAT_HISTORY);
  const { [from]: _gone, ...chats } = team.chats;
  return { ...team, chats: { ...chats, [to]: { ...old, ...current, ...(events.length ? { events } : {}) } } };
}
