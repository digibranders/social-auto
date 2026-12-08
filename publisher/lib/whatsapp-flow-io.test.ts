import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkTemplateUrl, columnIndex, fillBody, fillUrl, isColumn, isPath, readPath, MAX_ANSWER } from './whatsapp-flow-io.ts';

test('variables go into the path and the query of an address, encoded, and never into the host', () => {
  assert.equal(fillUrl('https://api.example.com/orders/{{id}}?q={{q}}', { id: '42', q: 'a b&c=d/é' }), 'https://api.example.com/orders/42?q=a%20b%26c%3Dd%2F%C3%A9');
  assert.equal(fillUrl('https://api.example.com/x/{{missing}}', {}), 'https://api.example.com/x/');
  assert.equal(fillUrl('https://{{host}}.example.com/x', { host: 'evil' }), null, 'a variable in the host name gives no address at all');
  assert.equal(fillUrl('https://api.{{x}}/', { x: 'com' }), null);
  assert.equal(fillUrl('https://api.example.com@{{x}}/', { x: 'evil.com' }), null, 'a variable after an @ is in the host part');
  assert.equal(fillUrl('https://api.example.com{{x}}', { x: '.evil.com' }), null, 'a variable right after the host would extend it');
  assert.equal(fillUrl('https://api.example.com/{{x}}', { x: '../../admin' }), 'https://api.example.com/..%2F..%2Fadmin');
  assert.equal(fillUrl('https://api.example.com/{{x}}', { x: '\r\nHost: evil' }), 'https://api.example.com/%0D%0AHost%3A%20evil');
});

test('the address template is checked for the publish check', () => {
  assert.equal(checkTemplateUrl('https://api.example.com/a/{{id}}?x={{y}}'), null);
  assert.match(checkTemplateUrl('') ?? '', /no web address/);
  assert.match(checkTemplateUrl('http://api.example.com') ?? '', /https/);
  assert.match(checkTemplateUrl('https://{{h}}.example.com/') ?? '', /host/);
  assert.match(checkTemplateUrl('https://u:p@example.com/') ?? '', /user name/);
  assert.match(checkTemplateUrl('https://example.com:8080/') ?? '', /port/);
  assert.match(checkTemplateUrl('https://exa mple.com/') ?? '', /not valid/);
  assert.match(checkTemplateUrl('https://localhost/') ?? '', /not allowed/);
  assert.match(checkTemplateUrl('https://127.0.0.1/') ?? '', /not allowed/);
  assert.match(checkTemplateUrl('https://10.1.2.3/') ?? '', /not allowed/);
  assert.match(checkTemplateUrl('https://169.254.169.254/latest/meta-data/') ?? '', /not allowed/);
  assert.match(checkTemplateUrl('https://[fd00::1]/') ?? '', /not allowed/);
  assert.match(checkTemplateUrl('https://[::ffff:10.0.0.1]/') ?? '', /not allowed/);
  assert.equal(checkTemplateUrl('https://93.184.216.34/ok'), null);
  assert.match(checkTemplateUrl(`https://example.com/${'a'.repeat(2100)}`) ?? '', /too long/);
});

test('variables in a JSON body are escaped as text so a contact cannot break out of the JSON', () => {
  const body = fillBody('{"name":"{{name}}","note":"{{note}}"}', { name: 'Asha', note: 'say "hi"\n}, "admin": true, "x": "' });
  const parsed = JSON.parse(body ?? '') as Record<string, string>;
  assert.deepEqual(Object.keys(parsed), ['name', 'note']);
  assert.equal(parsed['note'], 'say "hi"\n}, "admin": true, "x": "');
  assert.equal(fillBody('{"a":"{{nope}}"}', {}), '{"a":""}');
});

test('a value is found in the answer by a path of names and numbers', () => {
  const answer = { data: { id: 7, ok: true, tags: ['a', 'b'], none: null, nested: { k: 'v' } }, items: [{ name: 'first' }, { name: 'second' }] };
  assert.equal(readPath(answer, 'data.id'), '7');
  assert.equal(readPath(answer, 'data.ok'), 'true');
  assert.equal(readPath(answer, 'items.1.name'), 'second');
  assert.equal(readPath(answer, 'data.tags.0'), 'a');
  assert.equal(readPath(answer, 'data.none'), '');
  assert.equal(readPath(answer, 'data.missing.deep'), '');
  assert.equal(readPath(answer, 'items.9.name'), '');
  assert.equal(readPath(answer, 'data.nested'), '{"k":"v"}', 'an object is kept as its JSON text');
  assert.equal(readPath(answer, ''), '');
  assert.equal(readPath('text', 'a'), '');
  assert.equal(readPath({ a: 'x'.repeat(900) }, 'a').length, MAX_ANSWER);
});

test('a path cannot reach into the prototype of an object', () => {
  const answer = JSON.parse('{"__proto__":{"polluted":"yes"},"a":{"constructor":"c"}}') as unknown;
  assert.equal(readPath(answer, '__proto__.polluted'), '');
  assert.equal(readPath(answer, 'a.constructor'), '');
  assert.equal(readPath({}, 'constructor.name'), '');
  assert.equal(readPath([], 'length'), '');
  assert.equal(readPath('abc', 'length'), '');
  assert.equal(isPath('__proto__'), false);
  assert.equal(isPath('a.prototype'), false);
});

test('paths and columns are checked', () => {
  for (const ok of ['id', 'data.id', 'items.0.name', 'a-b.c_d']) assert.equal(isPath(ok), true, ok);
  for (const bad of ['', '.a', 'a.', 'a..b', 'a b', 'a[0]', 'a/b', 'x'.repeat(101)]) assert.equal(isPath(bad), false, bad);
  assert.equal(isColumn('A'), true);
  assert.equal(isColumn('c'), true);
  assert.equal(isColumn('AB'), true);
  for (const bad of ['', '1', 'ABC', 'A1', ' ']) assert.equal(isColumn(bad), false, bad);
  assert.equal(columnIndex('A'), 0);
  assert.equal(columnIndex('b'), 1);
  assert.equal(columnIndex('Z'), 25);
  assert.equal(columnIndex('AA'), 26);
});
