/** A customer's staff and the notices sent to them. Kept apart from her contacts, so a campaign to customers can never reach the staff. Pure. */
import { randomUUID } from 'node:crypto';
import { CrmError, digitsOf } from './whatsapp-crm.js';
import { isRecord, isTime } from './whatsapp-crm-base.js';
import { isSendableNumber } from './whatsapp.js';

export interface Staff {
  id: string;
  name: string;
  /** Digits with the country code. */
  phone: string;
  /** The team or department; empty for none. */
  team: string;
  /** They said yes to getting work messages on WhatsApp. Without it nothing is sent to them. */
  agreed: boolean;
  createdAt: string;
}

export interface NoticeResult {
  phone: string;
  name: string;
  messageId?: string;
  error?: string;
}

export interface Notice {
  id: string;
  at: string;
  by: string;
  templateId: string;
  templateName: string;
  params: string[];
  /** Null for everyone. */
  team: string | null;
  status: 'sending' | 'done';
  waiting: Pick<Staff, 'name' | 'phone' | 'team'>[];
  /** The people a run is sending to right now, so no other run can send to them too. */
  claim?: { people: Pick<Staff, 'name' | 'phone' | 'team'>[]; at: string };
  results: NoticeResult[];
  /** Why it is waiting, when it could not carry on. */
  problem?: string;
}

export interface StaffFile {
  staff: Staff[];
  /** Newest first. */
  notices: Notice[];
}

export const EMPTY_STAFF: StaffFile = { staff: [], notices: [] };
export const MAX_STAFF = 1000;
const MAX_NOTICES = 20;
const MAX_NAME = 60;
const MAX_TEAM = 40;
export const NOTICE_BATCH = 20;
const CLAIM_STALE_MS = 10 * 60_000;

const line = (value: unknown, max: number): string => (typeof value === 'string' ? value.replace(/[\p{Cc}\s]+/gu, ' ').trim().slice(0, max) : '');
const person = (raw: unknown): Pick<Staff, 'name' | 'phone' | 'team'>[] => (isRecord(raw) && typeof raw['name'] === 'string' && typeof raw['phone'] === 'string' ? [{ name: raw['name'], phone: raw['phone'], team: typeof raw['team'] === 'string' ? raw['team'] : '' }] : []);
const people = (raw: unknown): Pick<Staff, 'name' | 'phone' | 'team'>[] => (Array.isArray(raw) ? raw.flatMap(person) : []);

export function parseStaffFile(raw: unknown): StaffFile {
  if (!isRecord(raw)) throw new Error('whatsapp-staff.json must be an object');
  const staff = (Array.isArray(raw['staff']) ? raw['staff'] : []).map((e, i): Staff => {
    if (!isRecord(e) || typeof e['id'] !== 'string' || typeof e['name'] !== 'string' || typeof e['phone'] !== 'string' || !isTime(e['createdAt'])) throw new Error(`whatsapp-staff.json: staff[${i}] is not valid`);
    return { id: e['id'], name: e['name'], phone: e['phone'], team: typeof e['team'] === 'string' ? e['team'] : '', agreed: e['agreed'] === true, createdAt: e['createdAt'] };
  });
  const notices = (Array.isArray(raw['notices']) ? raw['notices'] : []).map((e, i): Notice => {
    if (!isRecord(e) || typeof e['id'] !== 'string' || !isTime(e['at']) || typeof e['templateId'] !== 'string') throw new Error(`whatsapp-staff.json: notices[${i}] is not valid`);
    const claim = isRecord(e['claim']) && isTime(e['claim']['at']) ? { people: people(e['claim']['people']), at: e['claim']['at'] } : null;
    return {
      id: e['id'],
      at: e['at'],
      by: typeof e['by'] === 'string' ? e['by'] : '',
      templateId: e['templateId'],
      templateName: typeof e['templateName'] === 'string' ? e['templateName'] : '',
      params: (Array.isArray(e['params']) ? e['params'] : []).filter((p): p is string => typeof p === 'string'),
      team: typeof e['team'] === 'string' ? e['team'] : null,
      status: e['status'] === 'done' ? 'done' : 'sending',
      waiting: people(e['waiting']),
      ...(claim ? { claim } : {}),
      results: (Array.isArray(e['results']) ? e['results'] : []).flatMap((r): NoticeResult[] =>
        isRecord(r) && typeof r['phone'] === 'string' ? [{ phone: r['phone'], name: typeof r['name'] === 'string' ? r['name'] : '', ...(typeof r['messageId'] === 'string' ? { messageId: r['messageId'] } : {}), ...(typeof r['error'] === 'string' ? { error: r['error'] } : {}) }] : [],
      ),
      ...(typeof e['problem'] === 'string' ? { problem: e['problem'] } : {}),
    };
  });
  return { staff, notices };
}

/* ───────────────────────── the list ───────────────────────── */

export function addStaff(file: StaffFile, input: Record<string, unknown>, now: number): StaffFile {
  const name = line(input['name'], MAX_NAME);
  const phone = digitsOf(input['phone']);
  if (!name) throw new CrmError('Give the name of the person.');
  if (!isSendableNumber(phone)) throw new CrmError('Type the number with its country code, such as 919800000001.');
  if (file.staff.some((s) => s.phone === phone)) throw new CrmError('Someone with that number is on the list already.', 409);
  if (file.staff.length >= MAX_STAFF) throw new CrmError(`At most ${MAX_STAFF} people.`, 409);
  return { ...file, staff: [...file.staff, { id: randomUUID(), name, phone, team: line(input['team'], MAX_TEAM), agreed: input['agreed'] === true, createdAt: new Date(now).toISOString() }] };
}

/** Lines of "number, name, team". A line without a number, or for someone already listed, is counted as skipped. */
export function importStaff(file: StaffFile, input: Record<string, unknown>, now: number): { file: StaffFile; added: number; skipped: number } {
  const body = typeof input['text'] === 'string' ? input['text'] : '';
  if (!body.trim()) throw new CrmError('Paste the list first: one person per line, with number, name and team.');
  let next = file;
  let skipped = 0;
  body.split(/\r?\n/).forEach((row, index) => {
    if (!row.trim()) return;
    const [phone = '', name = '', team = ''] = row.split(/[,;\t]/);
    // A first line without any digit is the header.
    if (index === 0 && !/\d/.test(phone)) return;
    try {
      next = addStaff(next, { phone, name, team, agreed: input['agreed'] === true }, now);
    } catch (error) {
      if (!(error instanceof CrmError)) throw error;
      skipped++;
    }
  });
  return { file: next, added: next.staff.length - file.staff.length, skipped };
}

function staffById(file: StaffFile, id: unknown): Staff {
  const found = file.staff.find((s) => s.id === id);
  if (!found) throw new CrmError('That person is not on the list.', 404);
  return found;
}

export function updateStaff(file: StaffFile, input: Record<string, unknown>): StaffFile {
  const current = staffById(file, input['id']);
  const name = input['name'] === undefined ? current.name : line(input['name'], MAX_NAME);
  if (!name) throw new CrmError('Give the name of the person.');
  const next: Staff = { ...current, name, team: input['team'] === undefined ? current.team : line(input['team'], MAX_TEAM), agreed: typeof input['agreed'] === 'boolean' ? input['agreed'] : current.agreed };
  return { ...file, staff: file.staff.map((s) => (s.id === next.id ? next : s)) };
}

export function removeStaff(file: StaffFile, id: unknown): StaffFile {
  const gone = staffById(file, id);
  return { ...file, staff: file.staff.filter((s) => s.id !== gone.id) };
}

export const teamsOf = (file: StaffFile): string[] => [...new Set(file.staff.map((s) => s.team).filter(Boolean))].sort((a, b) => a.localeCompare(b));

/* ───────────────────────── notices ───────────────────────── */

const FIELDS: Readonly<Record<string, (p: Pick<Staff, 'name' | 'team'>) => string>> = { first_name: (p) => p.name.split(' ')[0] ?? p.name, name: (p) => p.name, team: (p) => p.team || 'team' };
const FIELD = /\$([a-z_]+)/g;
export const unknownStaffField = (value: string): string | undefined => [...value.matchAll(FIELD)].map((m) => m[1] as string).find((f) => !Object.hasOwn(FIELDS, f));
export const fillStaffValue = (value: string, to: Pick<Staff, 'name' | 'team'>): string =>
  value.replace(FIELD, (whole, f: string) => (Object.hasOwn(FIELDS, f) ? (FIELDS[f] as (p: Pick<Staff, 'name' | 'team'>) => string)(to) : whole));

export interface NewNotice {
  by: string;
  templateId: string;
  templateName: string;
  params: string[];
  team: string | null;
}

/** `mayGet` leaves out those who wrote STOP or are blocked. */
export function createNotice(file: StaffFile, input: NewNotice, mayGet: (phone: string) => boolean, now: number): { file: StaffFile; notice: Notice } {
  const waiting = file.staff.filter((s) => s.agreed && (input.team === null || s.team === input.team) && mayGet(s.phone)).map(({ name, phone, team }) => ({ name, phone, team }));
  if (waiting.length === 0) throw new CrmError('Nobody to send to: no one here has agreed to messages.', 409);
  const notice: Notice = { id: randomUUID(), at: new Date(now).toISOString(), ...input, status: 'sending', waiting, results: [] };
  // A notice still going out is never dropped from the list.
  const kept = file.notices.filter((n, i) => n.status === 'sending' || i < MAX_NOTICES - 1);
  return { file: { ...file, notices: [notice, ...kept] }, notice };
}

const putNotice = (file: StaffFile, next: Notice): StaffFile => ({ ...file, notices: file.notices.map((n) => (n.id === next.id ? next : n)) });

/** Takes the next people of a notice, or nobody while another run has some. A claim left behind by a stop is closed as not sent, never sent twice. */
export function claimNotice(file: StaffFile, id: string, now: number): { file: StaffFile; notice: Notice | null } {
  const found = file.notices.find((n) => n.id === id);
  if (!found || found.status === 'done') return { file, notice: null };
  if (found.claim && now - Date.parse(found.claim.at) < CLAIM_STALE_MS) return { file, notice: null };
  const { claim, problem: _old, ...rest } = found;
  const lost = (claim?.people ?? []).map((p): NoticeResult => ({ phone: p.phone, name: p.name, error: 'Sending was interrupted, so this was not sent again' }));
  const next: Notice = { ...rest, results: [...found.results, ...lost], waiting: found.waiting.slice(NOTICE_BATCH), claim: { people: found.waiting.slice(0, NOTICE_BATCH), at: new Date(now).toISOString() } };
  return { file: putNotice(file, next), notice: next };
}

/** Closes a claim: what was done is kept, and those not reached go back to the front of the line. */
export function settleNotice(file: StaffFile, id: string, results: readonly NoticeResult[], problem?: string): StaffFile {
  const found = file.notices.find((n) => n.id === id);
  if (!found) return file;
  const { claim, ...rest } = found;
  const reached = new Set(results.map((r) => r.phone));
  const waiting = [...(claim?.people ?? []).filter((p) => !reached.has(p.phone)), ...found.waiting];
  return putNotice(file, { ...rest, results: [...found.results, ...results], waiting, status: waiting.length === 0 ? 'done' : 'sending', ...(problem && waiting.length > 0 ? { problem } : {}) });
}
