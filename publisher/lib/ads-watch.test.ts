import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Campaign } from './ads-campaign.ts';
import type { AdInsight, MetaObjectState } from './ads-meta.ts';
import { clearLosers, summarize, watch } from './ads-watch.ts';

const START = Date.parse('2026-12-05T00:00:00+05:30');
const DAY = 86_400_000;

function live(overrides: Partial<Campaign> = {}): Campaign {
  return {
    id: 'cmp-1', brand: 'acme', name: 'Diwali offer', goal: 'whatsapp', state: 'delivering', createdAt: 'x', updatedAt: 'x',
    area: { name: 'Pune', metaKey: '1', radiusKm: 20 }, ageMin: 24, ageMax: 55, totalBudget: 5000, startDate: '2026-12-05', endDate: '2026-12-14',
    ideas: [],
    ads: ['ad-1', 'ad-2', 'ad-3'].map((id) => ({ id, idea: 'A', headline: `Headline ${id}`, text: 't', imageKey: 'a'.repeat(32), enabled: true })),
    approval: { at: 'x', by: 'staff', fingerprint: 'f' }, meta: { campaignId: 'C', adSetId: 'S', creatives: {}, ads: { 'ad-1': 'M1', 'ad-2': 'M2', 'ad-3': 'M3' } },
    autopilot: 'starter', manualPause: false, log: [], suggestions: [], alerted: [], ...overrides,
  };
}

const state = (id: string, effectiveStatus: string): MetaObjectState => ({ id, status: effectiveStatus === 'PAUSED' ? 'PAUSED' : 'ACTIVE', effectiveStatus, lifetimeBudget: 500000, endTime: 'x' });
const ok = [state('C', 'ACTIVE'), state('S', 'ACTIVE'), state('M1', 'ACTIVE'), state('M2', 'ACTIVE'), state('M3', 'ACTIVE')];
const row = (adId: string, spend: number, chats: number): AdInsight => ({ adId, spend, impressions: spend * 10, reach: spend * 8, clicks: chats * 3, chats });

test('results are summed per our ad and in total', () => {
  const r = summarize([row('M1', 1000, 30), row('M2', 500, 10), row('UNKNOWN', 99, 9)], live(), START);
  assert.equal(r.spend, 1500);
  assert.equal(r.chats, 40);
  assert.deepEqual(Object.keys(r.perAd).sort(), ['ad-1', 'ad-2']);
});

test('clear losers: no chats after real spend, or a cost per chat three times the best; never the last ad, never on thin evidence', () => {
  const c = live();
  const losers = (rows: AdInsight[]) => clearLosers(c, summarize(rows, c, START)).map((l) => l.adId);
  assert.deepEqual(losers([row('M1', 1000, 40), row('M2', 400, 0), row('M3', 900, 30)]), ['ad-2']);
  assert.deepEqual(losers([row('M1', 800, 40), row('M2', 1200, 10), row('M3', 900, 30)]), ['ad-2']);
  assert.deepEqual(losers([row('M1', 800, 40), row('M2', 200, 0), row('M3', 900, 30)]), [], 'under ₹300 with no chats is not enough');
  assert.deepEqual(losers([row('M1', 800, 40), row('M2', 600, 5), row('M3', 900, 30)]), [], 'five chats are too few to compare');
  assert.deepEqual(losers([row('M1', 500, 0), row('M2', 500, 0), row('M3', 500, 0)]), ['ad-2', 'ad-3'], 'if every ad would go, one stays running')
  const one = live({ ads: [live().ads[0]!] });
  assert.deepEqual(clearLosers(one, summarize([row('M1', 900, 0)], one, START)), [], 'the only ad is never a loser');
});

test('nothing is suggested in the first days; after them a suggestion is made once, and only autopilot "smart" pauses on its own', () => {
  const rows = [row('M1', 1000, 40), row('M2', 400, 0), row('M3', 900, 30)];
  assert.deepEqual(watch(live(), ok, rows, START + 2 * DAY).campaign.suggestions, []);
  const first = watch(live(), ok, rows, START + 4 * DAY);
  assert.equal(first.campaign.suggestions.length, 1);
  assert.equal(first.campaign.suggestions[0]?.adId, 'ad-2');
  assert.deepEqual(first.pauseNow, []);
  assert.equal(first.alerts.length, 1, 'starter: a person is told');
  const again = watch(first.campaign, ok, rows, START + 5 * DAY);
  assert.equal(again.campaign.suggestions.length, 1);
  assert.equal(again.alerts.length, 0, 'told once');
  const smart = watch(live({ autopilot: 'smart' }), ok, rows, START + 4 * DAY);
  assert.deepEqual(smart.pauseNow, ['ad-2']);
});

test('Meta statuses: approval starts delivery, a rejected ad is reported once, all rejected is a rejected campaign, an outside pause stays paused', () => {
  const pending = live({ state: 'in-review' });
  assert.equal(watch(pending, [state('C', 'PENDING_REVIEW'), state('S', 'ACTIVE'), state('M1', 'PENDING_REVIEW')], [], START + DAY).campaign.state, 'in-review');
  assert.equal(watch(pending, ok, [], START + DAY).campaign.state, 'delivering');
  const oneRejected = watch(live(), [...ok.slice(0, 4), state('M3', 'DISAPPROVED')], [], START + DAY);
  assert.equal(oneRejected.alerts.map((a) => a.key).join(), 'rejected:ad-3');
  assert.equal(oneRejected.campaign.state, 'delivering');
  assert.equal(watch(oneRejected.campaign, [...ok.slice(0, 4), state('M3', 'DISAPPROVED')], [], START + 2 * DAY).alerts.length, 0);
  const all = watch(live(), [state('C', 'ACTIVE'), state('S', 'ACTIVE'), state('M1', 'DISAPPROVED'), state('M2', 'DISAPPROVED'), state('M3', 'WITH_ISSUES')], [], START + DAY);
  assert.equal(all.campaign.state, 'rejected');
  const outside = watch(live(), [state('C', 'PAUSED'), state('S', 'ACTIVE')], [], START + DAY);
  assert.equal(outside.campaign.state, 'paused');
  assert.equal(outside.campaign.manualPause, true, 'the system never switches it on again');
  assert.equal(outside.alerts[0]?.priority, 'high');
});

test('the end date or the total budget completes a campaign once; near the total is a warning; stopped campaigns are left alone', () => {
  const late = watch(live(), ok, [row('M1', 3000, 90)], Date.parse('2026-12-15T10:00:00+05:30'));
  assert.equal(late.campaign.state, 'completed');
  assert.match(late.alerts[0]?.message ?? '', /brought 90 chats/);
  const spent = watch(live(), ok, [row('M1', 4990, 150)], START + 3 * DAY);
  assert.equal(spent.campaign.state, 'completed');
  const near = watch(live(), ok, [row('M1', 4600, 150)], START + 3 * DAY);
  assert.equal(near.campaign.state, 'delivering');
  assert.equal(near.alerts.map((a) => a.key).join(), 'cap90');
  assert.equal(watch(near.campaign, ok, [row('M1', 4600, 150)], START + 4 * DAY).alerts.length, 0);
  for (const stopped of ['draft', 'approved', 'error', 'completed'] as const) assert.deepEqual(watch(live({ state: stopped }), ok, [row('M1', 1, 1)], START).alerts, []);
});
