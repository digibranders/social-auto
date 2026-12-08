import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MAX_CONNECTIONS,
  addConnection,
  addPending,
  cleanHeaderName,
  cleanHeaderValue,
  cleanLabel,
  findConnection,
  flowsUsing,
  markNeedsReconnect,
  parseConnectorsFile,
  publicConnection,
  removeConnection,
  renameConnection,
  replaceSecret,
  takePending,
  type ConnectorsFile,
} from './whatsapp-connectors.ts';
import { CrmError } from './whatsapp-crm.ts';
import type { FlowGraph } from './whatsapp-flow-model.ts';

const EMPTY: ConnectorsFile = { connections: [], pending: [] };
const NOW = Date.parse('2026-12-04T10:00:00Z');

test('a connection is added with an id, a status and only the secret we were given', () => {
  const made = addConnection(EMPTY, { kind: 'httpAuth', label: ' Orders API ', secret: 'v1.x.y.z', meta: { headerName: 'X-Api-Key' } }, NOW);
  assert.equal(made.file.connections.length, 1);
  assert.equal(made.connection.label, 'Orders API');
  assert.equal(made.connection.status, 'ok');
  assert.equal(made.connection.createdAt, new Date(NOW).toISOString());
  assert.match(made.connection.id, /^[0-9a-f-]{36}$/);
});

test('what a listing shows never has the secret', () => {
  const made = addConnection(EMPTY, { kind: 'googleSheets', label: 'a@b.co', secret: 'SECRET-REFRESH', meta: { email: 'a@b.co' } }, NOW);
  const shown = publicConnection(made.connection);
  assert.deepEqual(Object.keys(shown).sort(), ['createdAt', 'id', 'kind', 'label', 'meta', 'status']);
  assert.ok(!JSON.stringify(shown).includes('SECRET'));
});

test('at most twenty connections, and a label is needed', () => {
  let file = EMPTY;
  for (let i = 0; i < MAX_CONNECTIONS; i++) file = addConnection(file, { kind: 'httpAuth', label: `k${i}`, secret: 's', meta: { headerName: 'X-Key' } }, NOW).file;
  assert.throws(() => addConnection(file, { kind: 'httpAuth', label: 'one more', secret: 's', meta: { headerName: 'X-Key' } }, NOW), (e: unknown) => e instanceof CrmError && e.status === 409);
  assert.throws(() => cleanLabel('   '), CrmError);
  assert.equal(cleanLabel('x'.repeat(200)).length, 60);
});

test('rename, remove and find work on one connection and say so when it is not there', () => {
  const made = addConnection(EMPTY, { kind: 'httpAuth', label: 'one', secret: 's', meta: { headerName: 'X-Key' } }, NOW);
  const id = made.connection.id;
  assert.equal(findConnection(renameConnection(made.file, id, 'two'), id)?.label, 'two');
  assert.equal(findConnection(made.file, id, 'googleSheets'), undefined, 'a connection of another kind is not found');
  assert.throws(() => renameConnection(made.file, 'nope', 'x'), (e: unknown) => e instanceof CrmError && e.status === 404);
  assert.equal(removeConnection(made.file, id).connections.length, 0);
  assert.throws(() => removeConnection(made.file, 'nope'), (e: unknown) => e instanceof CrmError && e.status === 404);
});

test('needs-reconnect is marked, and a new secret brings it back to ok', () => {
  const made = addConnection(EMPTY, { kind: 'googleSheets', label: 'g', secret: 'old', meta: { email: 'a@b.co' } }, NOW);
  const bad = markNeedsReconnect(made.file, made.connection.id);
  assert.equal(findConnection(bad, made.connection.id)?.status, 'needsReconnect');
  const fixed = replaceSecret(bad, made.connection.id, 'new', { email: 'c@d.co' });
  const found = findConnection(fixed, made.connection.id);
  assert.equal(found?.status, 'ok');
  assert.equal(found?.secret, 'new');
  assert.equal(found?.meta['email'], 'c@d.co');
  assert.equal(markNeedsReconnect(made.file, 'unknown'), made.file, 'an unknown id changes nothing');
});

test('header names and values are checked', () => {
  assert.equal(cleanHeaderName(' X-Api-Key '), 'X-Api-Key');
  assert.equal(cleanHeaderName('Authorization'), 'Authorization');
  for (const bad of ['', 'Has Space', 'a:b', 'Host', 'content-length', 'Transfer-Encoding', 'Connection', 'x\r\ny', 'é', 'x'.repeat(60)]) assert.throws(() => cleanHeaderName(bad), CrmError, bad);
  assert.equal(cleanHeaderValue('Bearer abc'), 'Bearer abc');
  for (const bad of ['', 'a\nb', 'a\rb', 'x'.repeat(600), 'tab\there\u0000']) assert.throws(() => cleanHeaderValue(bad), CrmError, JSON.stringify(bad));
});

test('the file is read strictly: bad entries are dropped, a secret that is not text is ignored, the list is capped', () => {
  const file = parseConnectorsFile({
    connections: [
      { id: 'a', kind: 'httpAuth', label: 'ok', createdAt: '2026-12-04T10:00:00.000Z', status: 'ok', secret: 'v1.a.b.c', meta: { headerName: 'X-Key', extra: 5 } },
      { id: 'b', kind: 'unknown', label: 'x', createdAt: '2026-12-04T10:00:00.000Z', status: 'ok', meta: {} },
      { id: 'a', kind: 'httpAuth', label: 'dup', createdAt: '2026-12-04T10:00:00.000Z', status: 'ok', meta: {} },
      { id: 'c', kind: 'googleSheets', label: 'g', createdAt: 'not a date', status: 'ok', meta: {} },
      { id: 'd', kind: 'googleSheets', label: 'g', createdAt: '2026-12-04T10:00:00.000Z', status: 'weird', secret: 42, meta: { email: 'a@b.co' } },
      'junk',
    ],
  });
  assert.deepEqual(file.connections.map((c) => c.id), ['a', 'd']);
  assert.deepEqual(file.connections[0]?.meta, { headerName: 'X-Key' });
  assert.equal(file.connections[1]?.status, 'ok');
  assert.equal(file.connections[1]?.secret, undefined);
  assert.throws(() => parseConnectorsFile('nope'), /object/);
  assert.deepEqual(parseConnectorsFile({}), EMPTY);
});

test('a pending sign-in is used once and only before it runs out', () => {
  const first = addPending(EMPTY, { nonce: 'n1', verifier: 'enc', connectionId: undefined }, NOW);
  assert.equal(first.pending.length, 1);
  const taken = takePending(first, 'n1', NOW + 60_000);
  assert.equal(taken.found?.nonce, 'n1');
  assert.equal(taken.file.pending.length, 0, 'taking it removes it, so a second use finds nothing');
  assert.equal(takePending(taken.file, 'n1', NOW + 60_000).found, undefined);
  const late = takePending(first, 'n1', NOW + 11 * 60_000);
  assert.equal(late.found, undefined, 'after ten minutes it is gone');
  assert.equal(late.file.pending.length, 0, 'and it is cleaned away');
});

test('only a few pending sign-ins are kept, the oldest go first', () => {
  let file = EMPTY;
  for (let i = 0; i < 12; i++) file = addPending(file, { nonce: `n${i}`, verifier: 'v' }, NOW + i);
  assert.ok(file.pending.length <= 10);
  assert.equal(file.pending.at(-1)?.nonce, 'n11');
});

const flow = (id: string, name: string, nodes: Array<{ type: string; config: Record<string, unknown> }>): FlowGraph => ({
  id,
  name,
  status: 'draft',
  trigger: null,
  priority: 0,
  edges: [],
  nodes: nodes.map((n, i) => ({ id: `n${i}`, type: n.type as never, x: 0, y: 0, config: n.config })),
});

test('the flows that use a connection are found by name, whatever their status', () => {
  const flows = [
    flow('1', 'Orders', [{ type: 'httpRequest', config: { connectionId: 'c1' } }]),
    flow('2', 'Leads', [{ type: 'sheetsAddRow', config: { connectionId: 'c1' } }, { type: 'sendText', config: { text: 'c1' } }]),
    flow('3', 'Other', [{ type: 'sheetsLookup', config: { connectionId: 'c2' } }]),
  ];
  assert.deepEqual(flowsUsing(flows, 'c1'), ['Orders', 'Leads']);
  assert.deepEqual(flowsUsing(flows, 'zzz'), []);
});
