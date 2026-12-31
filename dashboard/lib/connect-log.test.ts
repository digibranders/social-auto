import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { GET } from '../api/connect.ts';
import { connectLine, connectLog } from './connect-log.ts';
import { connectCookie } from './instagram-flow.ts';
import { createInvite } from './linkedin-flow.ts';

const call = (path: string, init?: RequestInit): Request => new Request(`http://localhost:4010${path}`, init);

/** Runs `run` and returns every line the connect code wrote to the log. */
async function logged(run: () => Promise<unknown> | unknown): Promise<string[]> {
  const log = mock.method(console, 'log', () => undefined);
  try {
    await run();
    return log.mock.calls.map((c) => String(c.arguments[0])).filter((line) => line.startsWith('connect '));
  } finally {
    log.mock.restore();
  }
}

test('a line carries the fields in a fixed order and leaves out the ones that are not set', () => {
  assert.equal(
    connectLine({ platform: 'instagram', step: 'callback', mode: 'facebook', brand: 'acme', result: 'failed', reason: 'state-mismatch' }),
    'connect platform=instagram step=callback mode=facebook brand=acme result=failed reason=state-mismatch',
  );
  assert.equal(connectLine({ platform: 'facebook', step: 'start' }), 'connect platform=facebook step=start');
  assert.equal(connectLine({ platform: 'instagram', step: 'callback', result: 'connected', status: 200 }), 'connect platform=instagram step=callback result=connected status=200');
});

test('a value cannot break the line, forge another one or run on without end', () => {
  const line = connectLine({ platform: 'instagram', step: 'callback', providerError: 'access_denied\nconnect platform=google step=callback result=connected "x" ' + 'a'.repeat(300) });
  assert.equal(line.includes('\n'), false);
  assert.equal(line.includes('"'), false);
  assert.ok(line.length < 260, `line too long: ${line.length}`);
  assert.equal(line.split(' ').filter((part) => part.startsWith('platform=')).length, 1);
});

test('connectLog writes the one line it is given', () => {
  const lines: string[] = [];
  connectLog({ platform: 'instagram', step: 'start', via: 'team', brand: 'acme' }, (line) => lines.push(line));
  assert.deepEqual(lines, ['connect platform=instagram step=start via=team brand=acme']);
});

test('the Instagram start page logs a start for an invite, and says why it could not when it is not set up', async () => {
  const secret = 'a-long-test-secret-a-long-test-secret';
  Object.assign(process.env, { INVITE_SECRET: secret, INSTAGRAM_APP_ID: 'old-app', FACEBOOK_APP_ID: 'new-app', INSTAGRAM_CONFIG_ID: 'cfg-1' });
  delete process.env['INSTAGRAM_LOGIN'];
  const token = createInvite(secret, 'acme-dental', Date.now());

  const started = await logged(() => GET(call(`/api/connect?step=instagram-start&invite=${encodeURIComponent(token)}`)));
  assert.deepEqual(started, ['connect platform=instagram step=start mode=instagram via=invite brand=acme-dental']);

  process.env['INSTAGRAM_LOGIN'] = 'facebook';
  const viaFacebook = await logged(() => GET(call(`/api/connect?step=instagram-start&invite=${encodeURIComponent(token)}`)));
  assert.deepEqual(viaFacebook, ['connect platform=instagram step=start mode=facebook via=invite brand=acme-dental']);

  delete process.env['INSTAGRAM_CONFIG_ID'];
  const unset = await logged(() => GET(call('/api/connect?step=instagram-start')));
  assert.deepEqual(unset, ['connect platform=instagram step=start mode=facebook result=failed reason=not-configured']);
  delete process.env['INSTAGRAM_LOGIN'];
});

test('the Instagram callback logs the reason, and never the code or the state', async () => {
  delete process.env['INSTAGRAM_LOGIN'];
  const noCookie = await logged(() => GET(call('/api/connect?step=instagram-callback&code=SECRETCODE&state=SECRETSTATE')));
  assert.deepEqual(noCookie, ['connect platform=instagram step=callback mode=instagram result=expired reason=no-cookie']);

  const state = 'a'.repeat(32);
  const other = 'b'.repeat(32);
  const cookie = connectCookie(state, 'acme-dental', null).split(';')[0] ?? '';
  const withCookie = (query: string): Request => call(`/api/connect?step=instagram-callback&${query}`, { headers: { cookie } });

  const mismatch = await logged(() => GET(withCookie(`code=SECRETCODE&state=${other}`)));
  assert.deepEqual(mismatch, ['connect platform=instagram step=callback mode=instagram brand=acme-dental result=failed reason=state-mismatch']);

  const noCode = await logged(() => GET(withCookie(`state=${state}`)));
  assert.deepEqual(noCode, ['connect platform=instagram step=callback mode=instagram brand=acme-dental result=failed reason=no-code']);

  const refused = await logged(() => GET(withCookie(`error=access_denied&error_reason=user_denied&state=${state}`)));
  assert.deepEqual(refused, ['connect platform=instagram step=callback mode=instagram brand=acme-dental result=denied reason=meta-error providerError=access_denied:user_denied']);

  for (const line of [...noCookie, ...mismatch, ...noCode, ...refused]) {
    assert.equal(line.includes('SECRET') || line.includes(state) || line.includes(other), false, line);
  }
});

test('the Facebook callback logs the same way', async () => {
  const expired = await logged(() => GET(call('/api/connect?step=facebook-callback&code=SECRETCODE&state=SECRETSTATE')));
  assert.deepEqual(expired, ['connect platform=facebook step=callback result=expired reason=no-cookie']);
});
