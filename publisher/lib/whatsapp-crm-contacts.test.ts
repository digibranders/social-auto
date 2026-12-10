import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addContact,
  addCustomField,
  CrmError,
  deleteContacts,
  markContactsAgreed,
  deleteCustomField,
  EMPTY_CRM,
  parseCrmFile,
  removeContactsFromGroup,
  setContact,
  stopContact,
  updateCustomField,
  uploadContacts,
  addContactsToGroup,
  deleteTag,
  fillFields,
  fillParams,
  importContacts,
  optWordOf,
  renameGroup,
  renameTag,
  MAX_CUSTOM_FIELDS,
  UPLOAD_MAX_ROWS,
  type CrmFile,
} from './whatsapp-crm.ts';
import { FIELDS, sends } from '../api/_v1/whatsapp-actions/index.ts';
import { CONTACTS_ACTIONS } from '../api/_crm/contacts.ts';

const NOW = Date.parse('2026-12-10T10:00:00.000Z');
const refused = (fn: () => unknown, words?: RegExp) => assert.throws(fn, (e) => e instanceof CrmError && (words === undefined || words.test(e.message)));
const reread = (crm: CrmFile): CrmFile => parseCrmFile(JSON.parse(JSON.stringify(crm)));
const withField = (type: string, name = 'City', more: Record<string, unknown> = {}): CrmFile => addCustomField(EMPTY_CRM, { name, type, ...more }).crm;

test('every detail of a contact survives being written and read again', () => {
  let crm = withField('text');
  crm = addContact(crm, { phone: '919800000001', firstName: 'Asha', lastName: 'Rao', email: 'asha@example.com', company: 'ABC', industry: 'Food', website: 'abc.com', address: '4 Hill Road', tags: ['vip', 'vip', ' new '], custom: { city: 'Pune' }, optIn: 'yes' }, NOW);
  const saved = reread(crm).contacts[0];
  assert.deepEqual(saved, crm.contacts[0]);
  assert.equal(saved?.name, 'Asha Rao');
  assert.equal(saved?.website, 'https://abc.com');
  assert.deepEqual(saved?.tags, ['vip', 'new']);
  assert.deepEqual(saved?.custom, { city: 'Pune' });
  assert.deepEqual(reread(crm).customFields, crm.customFields);
});

test('an old contact with only a name still reads', () => {
  const crm = parseCrmFile({ contacts: [{ id: 'c1', phone: '919800000001', name: 'Asha', groups: [], optIn: 'yes', source: 'manual', createdAt: new Date(NOW).toISOString() }] });
  assert.equal(crm.contacts[0]?.name, 'Asha');
  assert.equal(crm.contacts[0]?.tags, undefined);
  assert.equal(crm.customFields, undefined);
});

test('editing keeps what was not sent, clears what was sent empty, and keeps the name in step', () => {
  let crm = addContact(EMPTY_CRM, { phone: '919800000001', name: 'Asha Rao', email: 'a@example.com', company: 'ABC' }, NOW);
  const id = crm.contacts[0]!.id;
  crm = setContact(crm, id, { lastName: 'Shah', email: '' });
  assert.deepEqual([crm.contacts[0]?.name, crm.contacts[0]?.email, crm.contacts[0]?.company], ['Asha Shah', undefined, 'ABC']);
  crm = setContact(crm, id, { name: 'Meera' });
  assert.deepEqual([crm.contacts[0]?.name, crm.contacts[0]?.firstName, crm.contacts[0]?.lastName], ['Meera', undefined, undefined]);
  refused(() => setContact(crm, id, { email: 'nope' }), /email/i);
  refused(() => setContact(crm, id, { website: 'not a site' }), /web/i);
  refused(() => setContact(crm, id, { tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }), /tags/i);
});

test('custom fields: at most ten, a name used once, a type we know, and a dropdown needs options', () => {
  let crm = EMPTY_CRM;
  for (let i = 0; i < MAX_CUSTOM_FIELDS; i++) crm = addCustomField(crm, { name: `Field ${i}`, type: 'text' }).crm;
  refused(() => addCustomField(crm, { name: 'One more', type: 'text' }), /10/);
  const one = withField('text', 'Renewal Date');
  assert.equal(one.customFields?.[0]?.key, 'renewal_date');
  refused(() => addCustomField(one, { name: 'renewal date', type: 'text' }), /already/);
  refused(() => addCustomField(EMPTY_CRM, { name: 'Email', type: 'text' }), /already/);
  refused(() => addCustomField(EMPTY_CRM, { name: 'X', type: 'color' }), /type/i);
  refused(() => addCustomField(EMPTY_CRM, { name: 'Size', type: 'dropdown', options: [] }), /option/i);
});

test('each type of custom field checks its value', () => {
  const cases: ReadonlyArray<readonly [string, string, string | null, Record<string, unknown>?]> = [
    ['number', ' 42 ', '42'], ['number', 'many', null],
    ['date', '2026-12-31', '2026-12-31'], ['date', '2026-02-30', null],
    ['dropdown', 'small', 'Small', { options: ['Small', 'Big'] }], ['dropdown', 'huge', null, { options: ['Small', 'Big'] }],
    ['yesno', 'TRUE', 'Yes'], ['yesno', 'maybe', null],
    ['email', 'a@b.co', 'a@b.co'], ['email', 'a@b', null],
    ['url', 'https://x.in/a', 'https://x.in/a'], ['url', 'javascript:alert(1)', null],
  ];
  for (const [type, given, kept, more] of cases) {
    const crm = withField(type, 'City', more);
    const add = () => addContact(crm, { phone: '919800000001', custom: { city: given } }, NOW);
    if (kept === null) refused(add, /City/);
    else assert.equal(add().contacts[0]?.custom?.['city'], kept, `${type} ${given}`);
  }
  refused(() => addContact(EMPTY_CRM, { phone: '919800000001', custom: { nothing: 'x' } }, NOW), /nothing/);
});

test('a required field is asked of a new contact from the form, never of one who writes in or of an edit', () => {
  const crm = withField('text', 'City', { required: true });
  refused(() => addContact(crm, { phone: '919800000001', custom: {} }, NOW), /City/);
  const inbound = addContact(crm, { phone: '919800000001', name: 'Asha' }, NOW, 'inbound');
  assert.equal(inbound.contacts.length, 1);
  assert.equal(setContact(inbound, inbound.contacts[0]!.id, { company: 'ABC' }).contacts[0]?.company, 'ABC');
});

test('a field can be renamed keeping its values, and deleting it removes them', () => {
  let crm = withField('text');
  crm = addContact(crm, { phone: '919800000001', custom: { city: 'Pune' } }, NOW);
  const id = crm.customFields![0]!.id;
  crm = updateCustomField(crm, id, { name: 'Town', required: true });
  assert.deepEqual([crm.customFields![0]!.name, crm.customFields![0]!.key, crm.customFields![0]!.required], ['Town', 'city', true]);
  crm = deleteCustomField(crm, id);
  assert.equal(crm.customFields?.length ?? 0, 0);
  assert.equal(crm.contacts[0]?.custom, undefined);
});

test('several contacts are deleted or taken out of a group at once', () => {
  let crm = addContact(EMPTY_CRM, { phone: '919800000001', groups: ['vip'] }, NOW);
  crm = addContact(crm, { phone: '919800000002', groups: ['vip'] }, NOW);
  const out = removeContactsFromGroup(crm, 'vip', ['919800000001', '919800000009']);
  assert.equal(out.removed, 1);
  assert.deepEqual(out.crm.contacts[0]?.groups, []);
  const gone = deleteContacts(crm, [crm.contacts[0]!.id, 'unknown']);
  assert.equal(gone.deleted, 1);
  assert.equal(gone.crm.contacts.length, 1);
  refused(() => deleteContacts(crm, []));
});

test('an upload adds, updates, and says what is wrong with each bad row', () => {
  let crm = withField('number', 'Score');
  crm = addContact(crm, { phone: '919800000001', name: 'Old Name', company: 'Keep', tags: ['a'], optIn: 'yes' }, NOW);
  const csv = [
    '﻿first_name,last_name,mobile_number,email,tags,opted_in,source,score,shoe',
    'Asha,"Rao, Jr",+919800000001,asha@example.com,"vip,b",,ad,7,9',
    'Ravi,,919800000002,,,TRUE,,,',
    ',,919800000003,,,,,,',
    'Meera,,12,,,,,,',
    'Meera,,919800000004,bad,,,,,',
    'Meera,,9.19877E+11,,,,,,',
    'Meera,,919800000005,,,perhaps,,,',
    '',
  ].join('\r\n');
  const done = uploadContacts(crm, csv, 'spring', NOW);
  assert.deepEqual([done.added, done.updated, done.failed], [1, 1, 5]);
  assert.deepEqual(done.errors.map((e) => e.row), [4, 5, 6, 7, 8]);
  assert.match(done.errors[0]!.message, /first_name/);
  assert.match(done.errors[3]!.message, /number/i);
  assert.deepEqual(done.ignored, ['shoe']);
  const [asha, ravi] = done.crm.contacts;
  assert.deepEqual([asha?.name, asha?.company, asha?.optIn, asha?.source, asha?.custom?.['score']], ['Asha Rao, Jr', 'Keep', 'yes', 'ad', '7']);
  assert.deepEqual(asha?.tags, ['a', 'vip', 'b']);
  assert.deepEqual([ravi?.optIn, ravi?.source, ravi?.groups], ['yes', 'import', ['spring']]);
});

test('an upload never brings back someone who sent STOP', () => {
  const crm = stopContact(addContact(EMPTY_CRM, { phone: '919800000001' }, NOW), '919800000001', NOW);
  const done = uploadContacts(crm, 'first_name,mobile_number,opted_in\nAsha,919800000001,true', null, NOW);
  assert.equal(done.crm.contacts[0]?.optIn, 'no');
});

test('an upload needs its two columns and at most 2000 rows', () => {
  refused(() => uploadContacts(EMPTY_CRM, '', null, NOW));
  refused(() => uploadContacts(EMPTY_CRM, 'name,phone\nA,919800000001', null, NOW), /first_name/);
  const rows = Array.from({ length: UPLOAD_MAX_ROWS + 1 }, (_, i) => `A,${919800000000 + i}`).join('\n');
  refused(() => uploadContacts(EMPTY_CRM, `first_name,mobile_number\n${rows}`, null, NOW), /2000/);
});

test('the product API allows the new contact actions and fields, and none of them sends', () => {
  const wanted = ['uploadContacts', 'deleteContacts', 'removeContactsFromGroup', 'addCustomField', 'updateCustomField', 'deleteCustomField'];
  for (const action of wanted) {
    assert.ok(FIELDS[action], action);
    assert.ok(CONTACTS_ACTIONS[action], action);
    assert.equal(sends(action, { enabled: true }), false);
  }
  for (const action of ['addContact', 'setContact']) {
    for (const field of ['firstName', 'lastName', 'email', 'company', 'industry', 'website', 'address', 'tags', 'custom']) assert.ok(FIELDS[action]?.includes(field), `${action} ${field}`);
  }
});

test('adding a number again never wipes what was recorded about agreeing', () => {
  for (const answer of ['yes', 'no'] as const) {
    const crm = addContact(EMPTY_CRM, { phone: '919800000001', optIn: answer }, NOW);
    assert.equal(addContact(crm, { phone: '919800000001', optIn: 'unknown' }, NOW).contacts[0]?.optIn, answer);
    assert.equal(importContacts(crm, '919800000001, Asha', null, 'unknown', NOW).crm.contacts[0]?.optIn, answer);
  }
});

test('an add from the form that asks to update replaces what was typed and keeps the rest', () => {
  let crm = withField('text');
  crm = addContact(crm, { phone: '919800000001', firstName: 'Old', lastName: 'Rao', email: 'old@example.com', company: 'Keep', custom: { city: 'Pune' }, tags: ['a'], optIn: 'yes' }, NOW);
  const typed = { phone: '919800000001', firstName: 'New', email: 'new@example.com', custom: { city: 'Delhi' }, tags: ['b'], optIn: 'unknown' };
  assert.equal(addContact(crm, typed, NOW).contacts[0]?.email, 'old@example.com', 'without update only gaps are filled');
  const saved = addContact(crm, { ...typed, update: true }, NOW).contacts[0];
  assert.deepEqual([saved?.name, saved?.email, saved?.company, saved?.custom?.['city'], saved?.tags, saved?.optIn], ['New Rao', 'new@example.com', 'Keep', 'Delhi', ['a', 'b'], 'yes']);
});

test('the source of a contact can be chosen, and only one we know', () => {
  const crm = addContact(EMPTY_CRM, { phone: '919800000001', source: 'import' }, NOW);
  assert.equal(crm.contacts[0]?.source, 'import');
  assert.equal(setContact(crm, crm.contacts[0]!.id, { source: 'inbound' }).contacts[0]?.source, 'inbound');
  assert.equal(setContact(crm, crm.contacts[0]!.id, { company: 'A' }).contacts[0]?.source, 'import');
  refused(() => setContact(crm, crm.contacts[0]!.id, { source: 'billboard' }), /source/i);
});

test('an upload reads the source column, and a word we do not know changes nothing', () => {
  const csv = 'first_name,mobile_number,source\nA,919800000001,Incoming\nB,919800000002,\nC,919800000003,ad\nD,919800000004,imported\nE,919800000005,manual';
  const done = uploadContacts(EMPTY_CRM, csv, null, NOW);
  assert.deepEqual(done.crm.contacts.map((c) => c.source), ['inbound', 'import', 'ad', 'import', 'manual']);
  assert.equal(done.failed, 0);
});

test('putting people in a group says how many were already there', () => {
  let crm = addContact(EMPTY_CRM, { phone: '919800000001', groups: ['vip'] }, NOW);
  crm = addContact(crm, { phone: '919800000002' }, NOW);
  const done = addContactsToGroup(crm, 'vip', ['919800000001', '919800000002', '919800000009']);
  assert.deepEqual([done.added, done.already, done.skipped], [2, 1, 1]);
});

test('renaming a group renames it everywhere it is used', () => {
  let crm = addContact(EMPTY_CRM, { phone: '919800000001', groups: ['vip', 'other'] }, NOW);
  crm = {
    ...crm,
    campaigns: [{ group: 'vip' }, { group: null }] as unknown as CrmFile['campaigns'],
    sequences: [{ group: 'vip' }] as unknown as CrmFile['sequences'],
    flows: [{ addToGroup: 'vip' }, {}] as unknown as CrmFile['flows'],
    flowGraphs: [{ nodes: [{ config: { type: 'updateContact', addToGroup: 'vip' } }, { config: { type: 'end' } }] }] as unknown as CrmFile['flowGraphs'],
  };
  const next = renameGroup(crm, 'vip', ' Gold ');
  assert.deepEqual(next.groups, ['Gold', 'other']);
  assert.deepEqual(next.contacts[0]?.groups, ['Gold', 'other']);
  assert.deepEqual([next.campaigns[0]?.group, next.campaigns[1]?.group, next.sequences[0]?.group, next.flows[0]?.addToGroup], ['Gold', null, 'Gold', 'Gold']);
  assert.equal(next.flowGraphs?.[0]?.nodes[0]?.config['addToGroup'], 'Gold');
  refused(() => renameGroup(crm, 'vip', 'other'), /already/);
  refused(() => renameGroup(crm, 'nobody', 'x'), /exist/);
});

test('a tag is renamed or removed on everyone who has it', () => {
  let crm = addContact(EMPTY_CRM, { phone: '919800000001', tags: ['vip', 'gold'] }, NOW);
  crm = addContact(crm, { phone: '919800000002', tags: ['vip'] }, NOW);
  assert.deepEqual(renameTag(crm, 'vip', 'gold').contacts.map((c) => c.tags), [['gold'], ['gold']]);
  assert.deepEqual(deleteTag(crm, 'vip').contacts.map((c) => c.tags), [['gold'], undefined]);
  refused(() => renameTag(crm, 'vip', ' '), /tag/i);
  refused(() => deleteTag(crm, 'nothing'), /tag/i);
});

test('message values come from the saved names, the details and the customer fields', () => {
  let crm = withField('text');
  crm = addContact(crm, { phone: '919800000001', firstName: 'Mary Jane', lastName: 'Watson', email: 'mj@example.com', company: 'ABC', tags: ['vip', 'new'], custom: { city: 'Pune' } }, NOW);
  const filled = fillFields('$first_name|$last_name|$email|$company|$tags|$cf_city', crm.contacts[0]!);
  assert.deepEqual(filled, { text: 'Mary Jane|Watson|mj@example.com|ABC|vip, new|Pune', missing: [] });
  const bare = { phone: '919800000002' };
  assert.deepEqual(fillFields('$email $cf_city', bare, { cf_city: 'your city' }), { text: 'your city', missing: ['email'] });
  assert.equal(fillFields('$emails $cf_', bare).text, '$emails $cf_');
});

test('the check made when a message is saved does not refuse a detail some people have', () => {
  const template = { id: 't', name: 'n', language: 'en', category: 'MARKETING', body: 'Hi {{1}}', examples: ['a'], status: 'approved', createdAt: '' } as unknown as Parameters<typeof fillParams>[0];
  const probe = { id: 'probe', phone: '10000000000', name: 'Probe Person', groups: [], optIn: 'yes' as const, source: 'manual' as const, createdAt: '' };
  assert.doesNotThrow(() => fillParams(template, ['$email at $cf_city'], probe));
});

test('STOP and the usual ways of saying it opt a person out', () => {
  for (const word of ['stop', 'Unsubscribe', 'OPT OUT', 'optout', 'Stop promotions']) assert.equal(optWordOf(word, 'text'), 'stop', word);
});

test('the new contact actions are allowed on the product API and send nothing', () => {
  for (const action of ['renameGroup', 'renameTag', 'deleteTag']) {
    assert.ok(FIELDS[action], action);
    assert.ok(CONTACTS_ACTIONS[action], action);
    assert.equal(sends(action, { enabled: true }), false);
  }
  for (const action of ['addContact', 'setContact']) assert.ok(FIELDS[action]?.includes('source'), action);
  assert.ok(FIELDS['addContact']?.includes('update'));
});

test('marking people as agreed skips anyone who sent STOP', () => {
  let crm = addContact(EMPTY_CRM, { phone: '919800000001' }, NOW);
  crm = addContact(crm, { phone: '919800000002' }, NOW);
  crm = stopContact(crm, '919800000002', NOW);
  const out = markContactsAgreed(crm, [...crm.contacts.map((c) => c.id), 'unknown']);
  assert.deepEqual([out.marked, out.stopped], [1, 1]);
  assert.deepEqual(out.crm.contacts.map((c) => c.optIn), ['yes', 'no']);
  refused(() => markContactsAgreed(crm, []));
});
