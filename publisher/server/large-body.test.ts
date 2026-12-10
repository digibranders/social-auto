import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchRoute } from './routes.ts';

const large = (path: string, headers: Record<string, string>) => {
  const match = matchRoute('POST', path);
  return match.kind === 'ok' && match.route.mayBeLarge?.(new Headers(headers)) === true;
};

test('only a caller who shows a valid key may send a large body', () => {
  process.env['EDIT_SECRET'] = 'an-internal-secret-of-enough-length';
  assert.equal(large('/api/whatsapp', {}), false);
  assert.equal(large('/api/whatsapp', { authorization: 'Bearer wrong' }), false);
  assert.equal(large('/api/whatsapp', { authorization: 'Bearer an-internal-secret-of-enough-length' }), true);
  assert.equal(large('/api/v1/whatsapp', {}), false);
  assert.equal(large('/api/v1/whatsapp', { authorization: 'Bearer wrong' }), false);
});
