import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decrypt } from './crypto.ts';
import {
  brandOfNumber,
  configFor,
  EMPTY_NUMBERS,
  NumbersError,
  parseNumbersFile,
  publicNumbers,
  removeNumber,
  scopeMessages,
  setNumber,
  UNASSIGNED,
} from './whatsapp-numbers.ts';
import type { WhatsAppMessage } from './whatsapp.ts';

const key = Buffer.alloc(32, 7);
const env = { WHATSAPP_PHONE_NUMBER_ID: '1234567890', WHATSAPP_ACCESS_TOKEN: 'SERVER-TOKEN', WHATSAPP_WABA_ID: '5550001' } as NodeJS.ProcessEnv;

test('a client is given a number, and the token is kept encrypted', () => {
  const file = setNumber(EMPTY_NUMBERS, { brand: 'fynix', phoneNumberId: '111222333', token: 'EAAB-token' }, key);
  assert.equal(file.numbers.length, 1);
  const saved = file.numbers[0];
  assert.ok(saved?.token && !saved.token.includes('EAAB-token'));
  assert.equal(decrypt(saved.token, key), 'EAAB-token');
  assert.equal(brandOfNumber(file, '111222333'), 'fynix');
  assert.deepEqual(parseNumbersFile(JSON.parse(JSON.stringify(file))), file);
});

test('one number belongs to one client, and one client has one number', () => {
  const first = setNumber(EMPTY_NUMBERS, { brand: 'fynix', phoneNumberId: '111222333' }, key);
  assert.throws(() => setNumber(first, { brand: 'brandbasket', phoneNumberId: '111222333' }, key), (e) => e instanceof NumbersError && e.status === 409);
  const moved = setNumber(first, { brand: 'fynix', phoneNumberId: '999888777' }, key);
  assert.deepEqual(moved.numbers.map((n) => n.phoneNumberId), ['999888777']);
  assert.throws(() => parseNumbersFile({ numbers: [{ brand: 'a', phoneNumberId: '12345' }, { brand: 'a', phoneNumberId: '67890' }] }), /more than one number/);
  assert.throws(() => parseNumbersFile({ numbers: [{ brand: 'a', phoneNumberId: '12345' }, { brand: 'b', phoneNumberId: '12345' }] }), /more than one client/);
});

test('saving again without a token keeps the saved one for the same number, and drops it for a different number', () => {
  const first = setNumber(EMPTY_NUMBERS, { brand: 'fynix', phoneNumberId: '111222333', token: 'EAAB-token' }, key);
  const same = setNumber(first, { brand: 'fynix', phoneNumberId: '111222333' }, key);
  assert.equal(same.numbers[0]?.token, first.numbers[0]?.token);
  const other = setNumber(first, { brand: 'fynix', phoneNumberId: '999888777' }, key);
  assert.equal(other.numbers[0]?.token, undefined);
});

test('bad numbers, business ids and tokens are refused with a reason', () => {
  for (const input of [{ brand: '', phoneNumberId: '12345' }, { brand: 'Bad Name', phoneNumberId: '12345' }, { brand: 'a', phoneNumberId: 'abc' }, { brand: 'a', phoneNumberId: '12345', wabaId: 'x' }, { brand: 'a', phoneNumberId: '12345', token: 'two words' }]) {
    assert.throws(() => setNumber(EMPTY_NUMBERS, input, key), NumbersError);
  }
});

test('removing a number frees it, and removing one that is not there is a 404', () => {
  const file = setNumber(EMPTY_NUMBERS, { brand: 'fynix', phoneNumberId: '111222333' }, key);
  assert.deepEqual(removeNumber(file, 'fynix').numbers, []);
  assert.throws(() => removeNumber(file, 'nobody'), (e) => e instanceof NumbersError && e.status === 404);
});

test('a number sends with its own token, or with the server token only when it is the server\'s own number', () => {
  const own = setNumber(EMPTY_NUMBERS, { brand: 'fynix', phoneNumberId: '111222333', token: 'OWN-TOKEN' }, key).numbers[0]!;
  assert.equal(configFor(own, key, env)?.token, 'OWN-TOKEN');
  assert.equal(configFor(own, key, env)?.wabaId, '5550001');
  const test = setNumber(EMPTY_NUMBERS, { brand: 'fynix', phoneNumberId: '1234567890' }, key).numbers[0]!;
  assert.equal(configFor(test, key, env)?.token, 'SERVER-TOKEN');
  const stranger = setNumber(EMPTY_NUMBERS, { brand: 'fynix', phoneNumberId: '555666777' }, key).numbers[0]!;
  assert.equal(configFor(stranger, key, env), null);
});

test('the list for the screen never carries a token', () => {
  const file = setNumber(setNumber(EMPTY_NUMBERS, { brand: 'fynix', phoneNumberId: '111222333', token: 'OWN-TOKEN' }, key), { brand: 'brandbasket', phoneNumberId: '1234567890' }, key);
  const listed = publicNumbers(file, env);
  assert.deepEqual(listed.map((n) => [n.brand, n.source]), [['fynix', 'saved'], ['brandbasket', 'server']]);
  assert.equal(JSON.stringify(listed).includes('OWN-TOKEN'), false);
  assert.equal(JSON.stringify(listed).includes('SERVER-TOKEN'), false);
});

const message = (id: string, phoneNumberId: string): WhatsAppMessage => ({ id, direction: 'in', contact: '919800000001', type: 'text', text: id, at: '2026-12-01T10:00:00.000Z', phoneNumberId });

test('messages are split by the number they arrived on, and moving a number moves its history', () => {
  const all = { messages: [message('a', '111222333'), message('b', '999888777'), message('c', '555666777')] };
  const numbers = setNumber(setNumber(EMPTY_NUMBERS, { brand: 'fynix', phoneNumberId: '111222333' }, key), { brand: 'brandbasket', phoneNumberId: '999888777' }, key);
  assert.deepEqual(scopeMessages(all, numbers, 'fynix').messages.map((m) => m.id), ['a']);
  assert.deepEqual(scopeMessages(all, numbers, 'brandbasket').messages.map((m) => m.id), ['b']);
  assert.deepEqual(scopeMessages(all, numbers, UNASSIGNED).messages.map((m) => m.id), ['c']);
  assert.deepEqual(scopeMessages(all, numbers, 'nobody-has-one').messages, []);
  const moved = setNumber(removeNumber(numbers, 'fynix'), { brand: 'fynix', phoneNumberId: '555666777' }, key);
  assert.deepEqual(scopeMessages(all, moved, 'fynix').messages.map((m) => m.id), ['c']);
  assert.deepEqual(scopeMessages(all, moved, UNASSIGNED).messages.map((m) => m.id), ['a']);
});

test('a PIN is kept encrypted, stays when the same number is saved again, is six digits, and never shows in the list', () => {
  const first = setNumber(EMPTY_NUMBERS, { brand: 'fynix', phoneNumberId: '111222333', token: 'EAAB-token', pin: '048213' }, key);
  const saved = first.numbers[0];
  assert.ok(saved?.pin && !saved.pin.includes('048213'));
  assert.equal(decrypt(saved.pin, key), '048213');
  const again = setNumber(first, { brand: 'fynix', phoneNumberId: '111222333', token: 'EAAB-new' }, key);
  assert.equal(again.numbers[0]?.pin, saved.pin, 'the PIN stays with the same number');
  const moved = setNumber(first, { brand: 'fynix', phoneNumberId: '999888777', token: 'EAAB-new' }, key);
  assert.equal(moved.numbers[0]?.pin, undefined, 'a different number has no PIN');
  assert.throws(() => setNumber(EMPTY_NUMBERS, { brand: 'fynix', phoneNumberId: '111222333', pin: '12' }, key), /six digits/);
  assert.doesNotMatch(JSON.stringify(publicNumbers(first)), /pin|048213/i);
});
