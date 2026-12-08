import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CrmConnection } from '../shared/whatsapp-crm.ts';
import { accountRows, cardsOf, cleanColumn, connectionOptions, headerProblem, NOTICE_TEXT, safeRedirect, splitHeaders, usedByMessage } from './connectors-logic.ts';
import { CONNECT_NOTICES } from './route.ts';

const at = '2026-12-04T09:00:00.000Z';
const sheets: CrmConnection = { id: 'g1', kind: 'googleSheets', label: 'Main', status: 'ok', meta: { email: 'a@b.com' }, createdAt: at };
const broken: CrmConnection = { ...sheets, id: 'g2', status: 'needsReconnect' };
const header: CrmConnection = { id: 'h1', kind: 'httpAuth', label: 'CRM', status: 'ok', meta: { headerName: 'X-Api-Key' }, createdAt: at };

test('every notice the Google page can send back has plain words', () => {
  for (const key of CONNECT_NOTICES) assert.ok(NOTICE_TEXT[key].text.length > 10, key);
  assert.equal(NOTICE_TEXT.connected.good, true);
  assert.equal(NOTICE_TEXT.denied.good, false);
});

test('the cards count the connected accounts of each app, and Google says when the server is not set up', () => {
  const cards = cardsOf({ connections: [sheets, broken, header], connectors: { googleSheets: false } });
  assert.deepEqual(cards.map((c) => [c.name, c.connected, c.available]), [['Google Sheets', 2, false], ['Web Request', 1, true]]);
  assert.equal(cards[0]?.unavailable, 'Not set up on this server yet');
});

test('the accounts list shows who, what and whether it works', () => {
  const rows = accountRows([sheets, broken, header]);
  assert.deepEqual(rows.map((r) => [r.account, r.statusLabel, r.canReconnect]), [['a@b.com', 'Connected', true], ['a@b.com', 'Needs reconnect', true], ['X-Api-Key', 'Connected', false]]);
});

test('Google is followed only on a secure address, or this computer for local tests', () => {
  assert.ok(safeRedirect('https://accounts.google.com/o/oauth2/v2/auth?x=1'));
  assert.ok(safeRedirect('http://127.0.0.1:4050/o/oauth2/v2/auth'));
  assert.ok(safeRedirect('http://localhost:4050/auth'));
  for (const bad of ['http://evil.example/auth', 'javascript:alert(1)', 'data:text/html,x', '/relative', '', null, 5]) assert.equal(safeRedirect(bad), null, String(bad));
});

test('a saved header is checked in plain words before it is sent', () => {
  const ok = { label: 'CRM', headerName: 'Authorization', headerValue: 'Bearer abc' };
  assert.equal(headerProblem(ok), null);
  assert.match(headerProblem({ ...ok, label: ' ' }) ?? '', /name/);
  assert.match(headerProblem({ ...ok, headerName: 'Bad Name:' }) ?? '', /header name/);
  assert.match(headerProblem({ ...ok, headerValue: '' }) ?? '', /value/);
});

test('flow choices list only the right kind, mark the ones that need reconnecting, and never show a value', () => {
  assert.deepEqual(connectionOptions([sheets, broken, header], 'googleSheets'), [['g1', 'Main (a@b.com)'], ['g2', 'Main (a@b.com) - needs reconnect']]);
  assert.deepEqual(connectionOptions([sheets, header], 'httpAuth'), [['h1', 'CRM (X-Api-Key)']]);
});

test('small helpers: a refusal names the flows, a column is one letter, header names split on commas', () => {
  assert.equal(usedByMessage(['Order', 'Lead']), 'Used by: Order, Lead. Take it out of those flows first.');
  assert.equal(cleanColumn(' b2 '), 'B');
  assert.equal(cleanColumn('7'), '');
  assert.deepEqual(splitHeaders('Name, Phone ,, Email'), ['Name', 'Phone', 'Email']);
});
