import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { adsAuthorizeLink, adsCallbackUrl, adsCookie, adsModeCookie, adsModeOf, ADS_SCOPES, isAdsMode, parseAdsCookie } from './ads-flow.ts';

test('the ads link asks for ads permissions, or uses the configuration, and can force a fresh login', () => {
  const plain = new URL(adsAuthorizeLink({ appId: '1', redirectUri: 'https://x/api/ads-callback', state: 's' }));
  assert.equal(plain.searchParams.get('scope'), ADS_SCOPES.join(','));
  assert.equal(plain.searchParams.get('auth_type'), null);
  const business = new URL(adsAuthorizeLink({ appId: '1', redirectUri: 'https://x/cb', state: 's', configId: '77', reauthenticate: true }));
  assert.equal(business.searchParams.get('config_id'), '77');
  assert.equal(business.searchParams.get('scope'), null);
  assert.equal(business.searchParams.get('auth_type'), 'reauthenticate');
});

test('the scopes asked for here are the ones the publisher knows (kept in step by this test)', () => {
  const publisher = readFileSync(new URL('../../publisher/lib/ads.ts', import.meta.url), 'utf8');
  const listed = /ADS_SCOPES = \[([^\]]+)\]/.exec(publisher)?.[1]?.match(/'([a-z_]+)'/g)?.map((x) => x.replaceAll("'", ''));
  assert.deepEqual(listed, [...ADS_SCOPES]);
});

test('the state cookie round-trips and the choice of account is read back, with anything odd meaning "any"', () => {
  const cookie = adsCookie('a'.repeat(32), 'acme', true);
  assert.match(cookie, /^ads_connect=.*HttpOnly; Secure; SameSite=Lax; Path=\/api/);
  assert.deepEqual(parseAdsCookie(cookie.split(';')[0]!.split('=')[1]), { state: 'a'.repeat(32), brand: 'acme', returnUrl: null });
  const withMode = (value: string) => new Request('https://x/api/ads-callback', { headers: { cookie: `a=b; ads_mode=${value}` } });
  assert.equal(adsModeOf(withMode('same')), 'same');
  assert.equal(adsModeOf(withMode('different')), 'different');
  assert.equal(adsModeOf(withMode('whatever')), 'any');
  assert.equal(adsModeOf(new Request('https://x/api/ads-callback')), 'any');
  assert.match(adsModeCookie('same', true), /^ads_mode=same; HttpOnly; Secure/);
  assert.equal(isAdsMode('same') && isAdsMode('different') && isAdsMode('any'), true);
  assert.equal(isAdsMode('x') || isAdsMode(null), false);
});

test('the return address follows the address the request came to, also behind a proxy', () => {
  assert.equal(adsCallbackUrl(new Request('http://internal/api/x', { headers: { 'x-forwarded-host': 'social.example', 'x-forwarded-proto': 'https' } })), 'https://social.example/api/ads-callback');
  assert.equal(adsCallbackUrl(new Request('http://localhost:4010/api/ads-start', { headers: { host: 'localhost:4010' } })), 'http://localhost:4010/api/ads-callback');
});
