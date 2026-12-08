import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseRoute, routeHash, WA_SECTIONS } from './route.ts';

test('addresses map to screens, with safe fallbacks', () => {
  assert.deepEqual(parseRoute(''), { page: 'clients' });
  assert.deepEqual(parseRoute('#/calendar'), { page: 'calendar' });
  assert.deepEqual(parseRoute('#/client/brandbasket'), { page: 'client', brand: 'brandbasket', tab: 'channels' });
  assert.deepEqual(parseRoute('#/client/brandbasket/posts'), { page: 'client', brand: 'brandbasket', tab: 'posts' });
  assert.deepEqual(parseRoute('#/client/brandbasket/cost'), { page: 'client', brand: 'brandbasket', tab: 'cost' });
  assert.deepEqual(parseRoute('#/client/brandbasket/analytics'), { page: 'client', brand: 'brandbasket', tab: 'analytics' });
  assert.deepEqual(parseRoute('#/inbox'), { page: 'inbox', brand: null });
  assert.deepEqual(parseRoute('#/inbox/acme'), { page: 'inbox', brand: 'acme' });
  assert.deepEqual(parseRoute('#/inbox/NOT OK'), { page: 'inbox', brand: null });
  assert.deepEqual(parseRoute('#/whatsapp'), { page: 'whatsapp', section: 'dashboard', brand: null });
  assert.deepEqual(parseRoute('#/whatsapp/chat'), { page: 'whatsapp', section: 'chat', brand: null });
  assert.deepEqual(parseRoute('#/whatsapp/templates'), { page: 'whatsapp', section: 'templates', brand: null });
  assert.deepEqual(parseRoute('#/whatsapp/anything'), { page: 'whatsapp', section: 'dashboard', brand: null });
  assert.deepEqual(parseRoute('#/whatsapp/chat/fynix'), { page: 'whatsapp', section: 'chat', brand: 'fynix' });
  assert.deepEqual(parseRoute('#/whatsapp/chat/unassigned'), { page: 'whatsapp', section: 'chat', brand: 'unassigned' });
  assert.deepEqual(parseRoute('#/whatsapp/chat/NOT OK'), { page: 'whatsapp', section: 'chat', brand: null });
  assert.deepEqual(parseRoute('#/whatsapp/flows/fynix/builder/3f2a-bc'), { page: 'whatsapp', section: 'flows', brand: 'fynix', flowId: '3f2a-bc' });
  assert.deepEqual(parseRoute('#/whatsapp/flows/fynix/builder/bad id'), { page: 'whatsapp', section: 'flows', brand: 'fynix' });
  assert.deepEqual(parseRoute('#/whatsapp/flows/fynix/builder'), { page: 'whatsapp', section: 'flows', brand: 'fynix' });
  assert.deepEqual(parseRoute('#/whatsapp/connectors/fynix'), { page: 'whatsapp', section: 'connectors', brand: 'fynix' });
  assert.deepEqual(parseRoute('#/whatsapp/connectors/fynix/connected'), { page: 'whatsapp', section: 'connectors', brand: 'fynix', notice: 'connected' });
  assert.deepEqual(parseRoute('#/whatsapp/connectors/fynix/nonsense'), { page: 'whatsapp', section: 'connectors', brand: 'fynix' });
  assert.deepEqual(parseRoute('#/whatsapp/chat/fynix/connected'), { page: 'whatsapp', section: 'chat', brand: 'fynix' }, 'a notice belongs only to the connectors section');
  assert.deepEqual(parseRoute('#/help/linkedin'), { page: 'help', channel: 'linkedin' });
  assert.deepEqual(parseRoute('#/help/nonsense'), { page: 'help', channel: 'facebook' });
  assert.deepEqual(parseRoute('#/client/../etc'), { page: 'clients' });
  assert.deepEqual(parseRoute('#/unknown'), { page: 'clients' });
});

test('every screen turns into an address and back', () => {
  for (const route of [
    { page: 'whatsapp', section: 'flows', brand: 'fynix', flowId: 'abc-123' },
    { page: 'clients' },
    { page: 'calendar' },
    { page: 'client', brand: 'a-b', tab: 'posts' },
    { page: 'client', brand: 'a-b', tab: 'cost' },
    { page: 'client', brand: 'a-b', tab: 'analytics' },
    { page: 'inbox', brand: null },
    { page: 'inbox', brand: 'a-b' },
    { page: 'whatsapp', section: 'dashboard', brand: null },
    { page: 'whatsapp', section: 'chat', brand: 'fynix' },
    { page: 'whatsapp', section: 'developers', brand: null },
    { page: 'whatsapp', section: 'connectors', brand: 'fynix', notice: 'scope' },
    { page: 'help', channel: 'google' },
  ] as const) assert.deepEqual(parseRoute(routeHash(route)), route);
});

test('every WhatsApp menu entry has its own address', () => {
  for (const section of WA_SECTIONS) for (const brand of [null, 'fynix'])
      assert.deepEqual(parseRoute(routeHash({ page: 'whatsapp', section, brand })), { page: 'whatsapp', section, brand });
  assert.equal(new Set(WA_SECTIONS).size, WA_SECTIONS.length);
});
