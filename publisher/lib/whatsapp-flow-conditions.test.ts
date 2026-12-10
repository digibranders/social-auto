import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contactChanges, matchesAll, readConditions, wantsEvent } from './whatsapp-flow-conditions.ts';
import type { Contact } from './whatsapp-crm-contacts.ts';

const SINCE = '2026-12-10T10:00:00.000Z';
const person = (id: string, more: Partial<Contact> = {}): Contact => ({ id, phone: `9198000000${id}`, groups: [], optIn: 'yes', source: 'manual', createdAt: '2026-12-01T00:00:00.000Z', ...more });

test('all conditions must match, ignoring capitals, over lists and the client own fields', () => {
  const asha = person('01', { tags: ['New-Signup'], company: 'Acme', custom: { plan: 'Pro' } });
  assert.ok(matchesAll(asha, readConditions([{ field: 'tags', op: 'contains', value: 'signup' }, { field: 'custom:plan', op: 'equals', value: 'pro' }])));
  assert.ok(!matchesAll(asha, readConditions([{ field: 'company', op: 'equals', value: 'other' }])));
  assert.ok(matchesAll(asha, readConditions([{ field: 'email', op: 'isEmpty' }])));
  assert.throws(() => readConditions([{ field: 'password', op: 'equals', value: 'x' }]));
  assert.throws(() => readConditions([{ field: 'tags', op: 'equals' }]));
});

test('the first look takes only contacts added after the switch on, later looks see additions and changes', () => {
  const old = person('01');
  const fresh = person('02', { createdAt: '2026-12-10T10:05:00.000Z' });
  const first = contactChanges([old, fresh], undefined, SINCE);
  assert.deepEqual(first.events, [{ contactId: '02', kind: 'create' }]);
  const next = contactChanges([{ ...old, tags: ['vip'] }, fresh, person('03')], first.watch, SINCE);
  assert.deepEqual(next.events, [{ contactId: '01', kind: 'update' }, { contactId: '03', kind: 'create' }]);
  assert.deepEqual(contactChanges([old], next.watch, '2026-12-11T00:00:00.000Z').events, [], 'switching on again starts over');
  assert.ok(wantsEvent('both', 'update') && !wantsEvent('create', 'update'));
});
