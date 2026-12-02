import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseStatus } from '../shared/status.ts';
import { relationSentence, renewBy } from './ads-card.ts';
import { summarizeClients } from './clients.ts';

const ADS = {
  brand: 'acme', facebookUser: 'Steve J', adAccountId: 'act_2203087027276104', adAccountName: 'Steve J', currency: 'INR', adAccountState: 'active', pageId: '1', pageName: 'Brandbs',
  adAccounts: [{ id: 'act_2203087027276104', name: 'Steve J', currency: 'INR', state: 'active' }], pages: [{ id: '1', name: 'Brandbs' }], whatsappConfirmed: false, source: 'same-as-posting',
  connectedAt: '2026-12-03T08:00:00.000Z', tokenExpiresAt: '2027-02-01T08:00:00.000Z', posting: 'same', ok: true, hasPaymentMethod: true,
};
const feed = (ads: unknown) => ({ generatedAt: '2026-12-03T08:00:00Z', channels: [], posts: [], runway: [{ brand: 'acme', postsLeft: 0, added: true }], costs: [], ...(ads === undefined ? {} : { ads }) });

test('the ads part of the status is read, tolerates odd entries, and may be missing', () => {
  assert.equal(parseStatus(feed([ADS])).ads?.[0]?.adAccountName, 'Steve J');
  assert.equal(parseStatus(feed(undefined)).ads, undefined);
  assert.equal(parseStatus(feed('nonsense')).ads, undefined);
  const odd = parseStatus(feed([{ brand: 'acme' }, { ...ADS, source: 'unknown' }, { ...ADS, adAccountState: 'sleeping' }, ADS]));
  assert.equal(odd.ads?.length, 1);
  const noPay = parseStatus(feed([{ ...ADS, hasPaymentMethod: undefined, error: 'The ad account is disabled.' }])).ads?.[0];
  assert.equal(noPay?.hasPaymentMethod, null);
  assert.equal(noPay?.error, 'The ad account is disabled.');
});

test('a client carries its own ads connection, and a client without one has none', () => {
  const data = parseStatus({ ...feed([ADS]), runway: [{ brand: 'acme', postsLeft: 0, added: true }, { brand: 'beta', postsLeft: 0, added: true }] });
  const clients = summarizeClients(data, Date.parse('2026-12-04T00:00:00Z'));
  assert.equal(clients.find((c) => c.brand === 'acme')?.ads?.pageName, 'Brandbs');
  assert.equal(clients.find((c) => c.brand === 'beta')?.ads, null);
});

test('the words say how ads relate to posting, and the renewal date is a plain date', () => {
  assert.match(relationSentence('same'), /same Facebook account/);
  assert.match(relationSentence('different'), /different Facebook account/);
  assert.match(relationSentence('none'), /not connected for posting/);
  assert.match(relationSentence('unknown'), /cannot compare/);
  assert.equal(parseStatus(feed([{ ...ADS, posting: 'different' }])).ads?.[0]?.posting, 'different');
  assert.equal(parseStatus(feed([{ ...ADS, posting: 'weird' }])).ads?.[0]?.posting, 'none');
  assert.equal(renewBy('2027-02-01T08:00:00.000Z'), '1 Feb 2027');
});
