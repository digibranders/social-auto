/** The details of a contact and the customer's own fields: what each may hold. Pure; part of the customer book (see whatsapp-crm.ts). */

import { randomUUID } from 'node:crypto';
import { CrmError, isRecord, text, strings } from './whatsapp-crm-base.js';

export const MAX_CUSTOM_FIELDS = 10;
export const MAX_FIELD_NAME = 50;
export const MAX_OPTIONS = 30;
export const MAX_TAGS = 10;
const MAX_TAG_LENGTH = 40;
const MAX_VALUE_LENGTH = 500;

export const FIELD_TYPES = ['text', 'number', 'date', 'dropdown', 'yesno', 'email', 'url'] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export interface CustomField {
  id: string;
  /** The column name in an uploaded file and the key of the value on a contact. It does not change when the field is renamed. */
  key: string;
  name: string;
  type: FieldType;
  /** The choices of a dropdown. */
  options?: string[];
  required: boolean;
}

/** The standard details of a contact, each with its longest value. */
export const DETAIL_LIMITS = { firstName: 40, lastName: 40, email: 254, company: 100, industry: 100, website: 200, address: 300 } as const;
export type DetailKey = keyof typeof DETAIL_LIMITS;
export const DETAIL_KEYS = Object.keys(DETAIL_LIMITS) as DetailKey[];

const DETAIL_WORDS: Readonly<Record<DetailKey, string>> = {
  firstName: 'first name',
  lastName: 'last name',
  email: 'email',
  company: 'company',
  industry: 'industry',
  website: 'website',
  address: 'address',
};

/** Column names a custom field may not take. */
const TAKEN_KEYS: ReadonlySet<string> = new Set(['first_name', 'last_name', 'mobile_number', 'email', 'company', 'industry', 'website', 'address', 'tags', 'opted_in', 'source', 'name', 'phone', 'phone_number', 'groups', 'created']);

const EMAIL = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>".]{2,}$/;

/** A web address with http or https and a dot in its host, or null. */
function webAddress(value: string): string | null {
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `https://${value}`;
  try {
    const url = new URL(withScheme);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname.includes('.') && !/\s/.test(value) ? withScheme : null;
  } catch {
    return null;
  }
}

/** One standard detail as it is kept. Empty text means "no value" and is returned as it is. */
export function cleanDetail(key: DetailKey, value: unknown): string {
  if (typeof value !== 'string') throw new CrmError(`The ${DETAIL_WORDS[key]} is text.`);
  const found = value.trim();
  if (found === '') return '';
  if (found.length > DETAIL_LIMITS[key]) throw new CrmError(`The ${DETAIL_WORDS[key]} can be at most ${DETAIL_LIMITS[key]} characters.`);
  if (key === 'email' && !EMAIL.test(found)) throw new CrmError('That email address is not valid.');
  if (key === 'website') {
    const address = webAddress(found);
    if (!address) throw new CrmError('That website is not a web address, such as https://example.com.');
    return address;
  }
  return found;
}

export function cleanTags(value: unknown): string[] {
  if (!Array.isArray(value)) throw new CrmError('tags is a list of words.');
  const tags = [...new Set(strings(value).map((t) => t.trim()).filter(Boolean))];
  if (tags.some((t) => t.length > MAX_TAG_LENGTH)) throw new CrmError(`A tag can be at most ${MAX_TAG_LENGTH} characters.`);
  if (tags.length > MAX_TAGS) throw new CrmError(`There can be at most ${MAX_TAGS} tags.`);
  return tags;
}

/** The value of one custom field as it is kept. Empty text means "no value". */
export function cleanValue(field: CustomField, value: unknown): string {
  if (typeof value !== 'string') throw new CrmError(`${field.name} is text.`);
  const found = value.trim();
  if (found === '') return '';
  const wrong = (what: string): CrmError => new CrmError(`${field.name} ${what}.`);
  if (found.length > MAX_VALUE_LENGTH) throw wrong(`can be at most ${MAX_VALUE_LENGTH} characters`);
  switch (field.type) {
    case 'text':
      return found;
    case 'number':
      if (!/^-?\d+(\.\d+)?$/.test(found)) throw wrong('is a number');
      return found;
    case 'date': {
      const time = /^\d{4}-\d{2}-\d{2}$/.test(found) ? Date.parse(`${found}T00:00:00Z`) : Number.NaN;
      if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== found) throw wrong('is a date, written as 2026-12-31');
      return found;
    }
    case 'dropdown': {
      const choice = (field.options ?? []).find((o) => o.toLowerCase() === found.toLowerCase());
      if (!choice) throw wrong(`is one of: ${(field.options ?? []).join(', ')}`);
      return choice;
    }
    case 'yesno': {
      const word = found.toLowerCase();
      if (word === 'yes' || word === 'true') return 'Yes';
      if (word === 'no' || word === 'false') return 'No';
      throw wrong('is Yes or No');
    }
    case 'email':
      if (!EMAIL.test(found)) throw wrong('is an email address');
      return found;
    case 'url': {
      const address = webAddress(found);
      if (!address) throw wrong('is a web address, such as https://example.com');
      return address;
    }
  }
}

/** The custom values given for a contact, checked. A key that is not one of the customer's fields is refused. Empty values stay empty, to clear. */
export function cleanCustom(fields: readonly CustomField[], value: unknown): Record<string, string> {
  if (!isRecord(value)) throw new CrmError('custom is an object of field names and values.');
  return Object.fromEntries(
    Object.entries(value).map(([key, raw]): [string, string] => {
      const field = fields.find((f) => f.key === key);
      if (!field) throw new CrmError(`There is no field "${key.slice(0, MAX_FIELD_NAME)}".`);
      return [key, cleanValue(field, raw)];
    }),
  );
}

/** Refuses when a required field has no value. */
export function checkRequired(fields: readonly CustomField[], values: Readonly<Record<string, string>>): void {
  const missing = fields.find((f) => f.required && !values[f.key]);
  if (missing) throw new CrmError(`${missing.name} is required.`);
}

const cleanFieldName = (value: unknown): string => {
  const name = text(value);
  if (!name || name.length > MAX_FIELD_NAME || !/[\p{L}\p{N}]/u.test(name)) throw new CrmError(`A field name is 1 to ${MAX_FIELD_NAME} characters.`);
  return name;
};

const keyOf = (name: string): string => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '');

function cleanOptions(value: unknown): string[] {
  const options = [...new Set(strings(value).map((o) => o.trim()).filter(Boolean))];
  if (options.length === 0) throw new CrmError('Give a dropdown at least one option.');
  if (options.length > MAX_OPTIONS) throw new CrmError(`A dropdown can have at most ${MAX_OPTIONS} options.`);
  if (options.some((o) => o.length > 100)) throw new CrmError('An option can be at most 100 characters.');
  return options;
}

const taken = (fields: readonly CustomField[], name: string, key: string, except?: string): boolean =>
  TAKEN_KEYS.has(key) || fields.some((f) => f.id !== except && (f.key === key || f.name.toLowerCase() === name.toLowerCase()));

export function newField(fields: readonly CustomField[], input: Record<string, unknown>): CustomField {
  if (fields.length >= MAX_CUSTOM_FIELDS) throw new CrmError(`At most ${MAX_CUSTOM_FIELDS} custom fields.`, 409);
  const name = cleanFieldName(input['name']);
  const type = FIELD_TYPES.find((t) => t === input['type']);
  if (!type) throw new CrmError('Choose a type for the field.');
  const key = keyOf(name);
  if (taken(fields, name, key)) throw new CrmError('A field with that name already exists.', 409);
  return { id: randomUUID(), key, name, type, ...(type === 'dropdown' ? { options: cleanOptions(input['options']) } : {}), required: input['required'] === true };
}

/** A field with a new name, options or required mark. Its key and type stay, so the values saved under it still fit. */
export function changedField(fields: readonly CustomField[], current: CustomField, input: Record<string, unknown>): CustomField {
  const name = input['name'] === undefined ? current.name : cleanFieldName(input['name']);
  if (name !== current.name && taken(fields, name, keyOf(name), current.id)) throw new CrmError('A field with that name already exists.', 409);
  return {
    ...current,
    name,
    ...(current.type === 'dropdown' && input['options'] !== undefined ? { options: cleanOptions(input['options']) } : {}),
    required: input['required'] === undefined ? current.required : input['required'] === true,
  };
}

/** The saved definitions, read back from the document. */
export function parseCustomFields(raw: unknown): { customFields?: CustomField[] } {
  if (raw === undefined) return {};
  if (!Array.isArray(raw)) throw new Error('whatsapp-crm.json: "customFields" must be an array');
  const fields = raw.map((entry, index): CustomField => {
    const e = isRecord(entry) ? entry : {};
    const id = text(e['id']);
    const key = text(e['key']);
    const name = text(e['name']);
    const type = FIELD_TYPES.find((t) => t === e['type']);
    if (!id || !key || !name || !type) throw new Error(`whatsapp-crm.json: customFields[${index}] is not valid`);
    return { id, key, name, type, ...(type === 'dropdown' ? { options: strings(e['options']) } : {}), required: e['required'] === true };
  });
  return fields.length ? { customFields: fields } : {};
}
