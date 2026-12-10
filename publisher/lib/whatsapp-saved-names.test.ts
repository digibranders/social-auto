import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withSavedNames } from './whatsapp.ts';

test('a chat shows the saved contact name, else the profile name, else nothing', () => {
  const list = [
    { contact: '919800000001', name: 'asha_r' },
    { contact: '919800000002', name: 'Ravi' },
    { contact: '919800000003', name: null },
  ];
  const named = withSavedNames(list, [{ phone: '919800000001', name: 'Asha Rao' }, { phone: '919800000002' }]);
  assert.deepEqual(named.map((c) => c.name), ['Asha Rao', 'Ravi', null]);
});
