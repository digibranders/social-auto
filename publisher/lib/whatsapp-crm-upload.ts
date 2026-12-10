/** Contacts from an uploaded CSV file with named columns: new numbers are added, known ones updated, bad rows reported. Pure; sends nothing. */

import { randomUUID } from 'node:crypto';
import { isSendableNumber } from './whatsapp.js';
import { CrmError, cleanGroup } from './whatsapp-crm-base.js';
import { checkRequired, cleanDetail, cleanTags, cleanValue, type DetailKey } from './whatsapp-crm-fields.js';
import { digitsOf, hasStopped, fullName, nameParts, withGroups, MAX_CONTACTS, type Contact, type OptIn } from './whatsapp-crm-contacts.js';
import type { CrmFile } from './whatsapp-crm.js';

export const UPLOAD_MAX_ROWS = 2000;
const MAX_REPORTED_ERRORS = 100;

const COLUMNS: Readonly<Record<string, DetailKey>> = { first_name: 'firstName', last_name: 'lastName', email: 'email', company: 'company', industry: 'industry', website: 'website', address: 'address' };
/** The columns read on their own, outside the standard details. */
const OTHER_COLUMNS: ReadonlySet<string> = new Set(['mobile_number', 'tags', 'opted_in', 'source']);

export interface RowError {
  /** The line as a spreadsheet numbers it: the headers are row 1. */
  row: number;
  message: string;
}

export interface UploadResult {
  crm: CrmFile;
  added: number;
  updated: number;
  failed: number;
  /** The first of the bad rows, each with what is wrong with it. */
  errors: RowError[];
  /** Column names that matched nothing. */
  ignored: string[];
}

/** The cells of a CSV text: quoted cells may hold the separator, new lines and doubled quotes. The separator is the one the header line uses. */
function parseCsv(body: string): string[][] {
  const head = body.slice(0, body.indexOf('\n') < 0 ? body.length : body.indexOf('\n'));
  const separator = head.includes(',') ? ',' : head.includes(';') ? ';' : head.includes('\t') ? '\t' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i] as string;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (body[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === separator) {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && body[i + 1] === '\n') i++;
      rows.push([...row, cell]);
      row = [];
      cell = '';
    } else cell += c;
    if (rows.length > UPLOAD_MAX_ROWS + 1_000) break;
  }
  if (cell !== '' || row.length > 0) rows.push([...row, cell]);
  return rows;
}

/** Our own export puts a quote before a cell a spreadsheet would run as a formula; it comes off again here. */
const plain = (cell: string): string => cell.trim().replace(/^'(?=[=+\-@])/, '');

const SOURCE_WORDS: Readonly<Record<string, Contact['source']>> = { manual: 'manual', import: 'import', imported: 'import', inbound: 'inbound', incoming: 'inbound', ad: 'ad' };

/** The source a cell names. Another tool's word (such as "referral") changes nothing, and is not a reason to refuse the person. */
const sourceOf = (cell: string): Contact['source'] | null => {
  const word = cell.toLowerCase();
  return Object.hasOwn(SOURCE_WORDS, word) ? (SOURCE_WORDS[word] as Contact['source']) : null;
};

const optInOf = (cell: string): OptIn | null => {
  const word = cell.toLowerCase();
  if (word === '') return null;
  if (word === 'true' || word === 'yes') return 'yes';
  if (word === 'false' || word === 'no') return 'no';
  throw new CrmError('opted_in is true or false, or left empty.');
};

export function uploadContacts(crm: CrmFile, raw: unknown, group: unknown, now: number): UploadResult {
  const body = typeof raw === 'string' ? raw.replace(/^﻿/, '') : '';
  if (!body.trim()) throw new CrmError('That file is empty.');
  const groupName = group === undefined || group === null || group === '' ? null : cleanGroup(group);
  const [header = [], ...lines] = parseCsv(body);
  const names = header.map((h) => h.trim().toLowerCase());
  const missing = ['first_name', 'mobile_number'].filter((c) => !names.includes(c));
  if (missing.length) throw new CrmError(`The first row must hold the column names. Missing: ${missing.join(', ')}.`);
  const rows = lines.map((cells, i) => ({ cells, row: i + 2 })).filter(({ cells }) => cells.some((c) => c.trim() !== ''));
  if (rows.length === 0) throw new CrmError('That file has column names but no contacts.');
  if (rows.length > UPLOAD_MAX_ROWS) throw new CrmError(`At most ${UPLOAD_MAX_ROWS} contacts in one file. Split it into smaller files.`);

  const fields = crm.customFields ?? [];
  const ignored = names.filter((n) => n !== '' && !Object.hasOwn(COLUMNS, n) && !OTHER_COLUMNS.has(n) && !fields.some((f) => f.key === n));
  const groups = withGroups(crm, groupName ? [groupName] : []);
  const contacts = [...crm.contacts];
  const at = new Map(contacts.map((c, i) => [c.phone, i]));
  const addedPhones = new Set<string>();
  const updatedPhones = new Set<string>();
  const errors: RowError[] = [];
  let failed = 0;

  for (const { cells, row } of rows) {
    const cell = (column: string): string => {
      const index = names.indexOf(column);
      return index < 0 ? '' : plain(cells[index] ?? '');
    };
    try {
      const typed = cell('mobile_number');
      if (/e\+/i.test(typed)) throw new CrmError('mobile_number was shortened by the spreadsheet. Format that column as text and save again.');
      const phone = digitsOf(typed);
      if (!isSendableNumber(phone)) throw new CrmError('mobile_number must be the number with its country code, such as 919800000001.');
      const index = at.get(phone);
      const existing = index === undefined ? undefined : (contacts[index] as Contact);
      if (!existing && !cell('first_name')) throw new CrmError('first_name is empty.');

      // Only the cells that hold something change anything, so a short file never wipes what is known.
      const details: Partial<Record<DetailKey, string>> = {};
      for (const [column, key] of Object.entries(COLUMNS)) if (cell(column)) details[key] = cleanDetail(key, cell(column));
      const custom = { ...existing?.custom };
      for (const field of fields) if (cell(field.key)) custom[field.key] = cleanValue(field, cell(field.key));
      if (!existing) checkRequired(fields, custom);
      const tags = cleanTags([...(existing?.tags ?? []), ...cell('tags').split(',')]);
      const asked = optInOf(cell('opted_in'));
      const source = sourceOf(cell('source'));
      const optIn: OptIn = hasStopped(crm, phone) ? 'no' : (asked ?? existing?.optIn ?? 'unknown');

      const named = details.firstName !== undefined || details.lastName !== undefined;
      const parts = { ...(existing ? nameParts(existing) : { firstName: '', lastName: '' }), ...details };
      const name = named ? fullName(parts.firstName, parts.lastName) : existing?.name;
      const merged: Contact = {
        ...(existing ?? { id: randomUUID(), phone, groups: [], source: 'import', createdAt: new Date(now).toISOString() }),
        ...details,
        ...(source ? { source } : {}),
        ...(named ? { firstName: parts.firstName, lastName: parts.lastName } : {}),
        ...(name ? { name } : {}),
        groups: [...new Set([...(existing?.groups ?? []), ...(groupName ? [groupName] : [])])],
        optIn,
        ...(tags.length ? { tags } : {}),
        ...(Object.keys(custom).length ? { custom } : {}),
      };
      if (!merged.lastName) delete merged.lastName;
      if (!merged.firstName) delete merged.firstName;
      if (index === undefined) {
        if (contacts.length >= MAX_CONTACTS) throw new CrmError(`At most ${MAX_CONTACTS} contacts.`, 409);
        at.set(phone, contacts.push(merged) - 1);
        addedPhones.add(phone);
      } else {
        contacts[index] = merged;
        if (!addedPhones.has(phone)) updatedPhones.add(phone);
      }
    } catch (error) {
      if (!(error instanceof CrmError)) throw error;
      failed++;
      if (errors.length < MAX_REPORTED_ERRORS) errors.push({ row, message: error.message });
    }
  }
  const used = addedPhones.size + updatedPhones.size > 0;
  return { crm: used ? { ...crm, groups, contacts } : crm, added: addedPhones.size, updated: updatedPhones.size, failed, errors, ignored };
}
