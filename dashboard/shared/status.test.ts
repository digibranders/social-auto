import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseStatus, StatusParseError } from './status.ts';

const valid = {
  generatedAt: '2026-12-10T05:00:00.000Z',
  channels: [{ platform: 'instagram', account: 'dai23_sy', avatar: null, brands: ['brandbasket'], ok: true }],
  posts: [
    {
      id: 'brandbasket-w01-d1',
      brand: 'brandbasket',
      platform: 'instagram',
      date: '2026-10-29T10:00:00+05:30',
      caption: 'Caption',
      image: null,
      state: 'published',
      permalink: 'https://www.instagram.com/p/abc/',
      publishedAt: '2026-10-29T04:48:28+0000',
      mediaUrl: null,
    },
  ],
  runway: [{ brand: 'brandbasket', postsLeft: 12 }],
};

test('parseStatus accepts a valid feed and fills optional channel errors', () => {
  const parsed = parseStatus(valid);
  assert.equal(parsed.posts[0]?.state, 'published');
  assert.equal(parsed.channels[0]?.error, undefined);
  const withError = parseStatus({ ...valid, channels: [{ platform: 'instagram', account: null, avatar: null, brands: [], ok: false, error: 'Token expired' }] });
  assert.deepEqual(withError.channels[0], { id: null, platform: 'instagram', account: null, avatar: null, brands: [], paused: false, ok: false, error: 'Token expired' });
});

test('parseStatus keeps a channel id and the Facebook line of a post, and defaults them when absent', () => {
  const parsed = parseStatus({
    ...valid,
    channels: [{ id: 'facebook:1499238236597230', platform: 'facebook', account: 'Page', avatar: null, brands: ['brandbasket'], ok: true }],
    posts: [{ ...valid.posts[0], crossposts: [{ platform: 'facebook', account: 'Page', state: 'published', permalink: 'https://www.facebook.com/x' }] }],
  });
  assert.equal(parsed.channels[0]?.id, 'facebook:1499238236597230');
  assert.deepEqual(parsed.posts[0]?.crossposts, [{ platform: 'facebook', account: 'Page', state: 'published', permalink: 'https://www.facebook.com/x' }]);
  assert.deepEqual(parseStatus(valid).posts[0]?.crossposts, []);
  assert.throws(() => parseStatus({ ...valid, posts: [{ ...valid.posts[0], crossposts: [{ platform: 'facebook', account: 'P', state: 'x', permalink: null }] }] }), /state must be one of/);
});

test('parseStatus rejects malformed feeds with a clear message', () => {
  assert.throws(() => parseStatus(null), StatusParseError);
  assert.throws(() => parseStatus({ ...valid, posts: 'nope' }), /status\.posts must be an array/);
  assert.throws(() => parseStatus({ ...valid, posts: [{ ...valid.posts[0], state: 'weird' }] }), /state must be one of/);
  assert.throws(() => parseStatus({ ...valid, posts: [{ ...valid.posts[0], date: 'yesterday' }] }), /not a date/);
  assert.throws(() => parseStatus({ ...valid, runway: [{ brand: 'b', postsLeft: -1 }] }), /whole number/);
  assert.throws(() => parseStatus({ ...valid, channels: [{ platform: 'myspace', account: null, avatar: null, brands: [], ok: true }] }), /platform must be one of/);
  assert.throws(() => parseStatus({ ...valid, channels: [{ platform: 'instagram', account: null, avatar: null, brands: [1], ok: true }] }), /brands\[0\] must be a string/);
});

test('parseStatus drops fields it does not know, so nothing unexpected reaches the browser', () => {
  const parsed = parseStatus({ ...valid, secret: 'x', posts: [{ ...valid.posts[0], extra: 'y' }] });
  assert.ok(!('secret' in parsed));
  assert.ok(!('extra' in (parsed.posts[0] ?? {})));
});

test('a client added in the dashboard can carry its website', () => {
  const parsed = parseStatus({ ...valid, runway: [{ brand: 'acme', postsLeft: 0, added: true, website: 'https://acme.com' }, { brand: 'b', postsLeft: 3 }] });
  assert.equal(parsed.runway[0]?.website, 'https://acme.com');
  assert.equal(parsed.runway[1]?.website, undefined);
});

test('parseStatus reads what is paused, and a paused channel, and defaults to nothing paused', () => {
  assert.deepEqual(parseStatus(valid).pauses, { all: false, brands: [], channels: [] });
  const parsed = parseStatus({
    ...valid,
    pauses: { all: false, brands: ['acme', 7], channels: ['facebook:1'] },
    channels: [{ id: 'facebook:1', platform: 'facebook', account: 'Page', avatar: null, brands: ['acme'], paused: true, ok: true }],
    posts: [{ ...valid.posts[0], state: 'skipped' }, { ...valid.posts[0], id: 'p2', state: 'paused' }],
  });
  assert.deepEqual(parsed.pauses, { all: false, brands: ['acme'], channels: ['facebook:1'] });
  assert.equal(parsed.channels[0]?.paused, true);
  assert.deepEqual(parsed.posts.map((p) => p.state), ['skipped', 'paused']);
  assert.throws(() => parseStatus({ ...valid, pauses: 'yes' }), /status\.pauses must be an object/);
});

test('a post carries the captions and pictures platforms have of their own, and nothing else', () => {
  const parsed = parseStatus({
    ...valid,
    posts: [{ ...valid.posts[0], variants: { linkedin: { caption: 'Long', image: 'https://x.test/wide.jpg', secret: 1 }, fax: { caption: 'no' }, google: 'bad' } }],
  });
  assert.deepEqual(parsed.posts[0]?.variants, { linkedin: { caption: 'Long', image: 'https://x.test/wide.jpg' } });
  assert.deepEqual(parseStatus(valid).posts[0]?.variants, {});
});

test('parseStatus keeps the AI cost entries, defaults to none, and rejects a negative or unknown one', () => {
  assert.deepEqual(parseStatus(valid).costs, []);
  const entry = { brand: 'brandbasket', post: 'brandbasket-w01-d1', purpose: 'picture', at: '2026-11-04T05:00:00.000Z', usd: 0.0138 };
  assert.deepEqual(parseStatus({ ...valid, costs: [entry, { ...entry, post: null, purpose: 'profile' }] }).costs, [entry, { ...entry, post: null, purpose: 'profile' }]);
  assert.throws(() => parseStatus({ ...valid, costs: [{ ...entry, usd: -1 }] }), StatusParseError);
  assert.throws(() => parseStatus({ ...valid, costs: [{ ...entry, purpose: 'lunch' }] }), StatusParseError);
  assert.throws(() => parseStatus({ ...valid, costs: [{ ...entry, at: 'soon' }] }), StatusParseError);
});

test('a client keeps every plan it has, each with its own platforms, and an entry that is not a plan is skipped', () => {
  const plan = (platforms: string[], postsPerWeek: number) => ({ platforms, startDate: '2026-11-06', durationDays: 31, postsPerWeek, time: '10:00', utcOffset: '+05:30' });
  const parsed = parseStatus({ ...valid, runway: [{ brand: 'acme', postsLeft: 0, added: true, website: 'https://acme.com', plans: [plan(['instagram'], 3), 'nonsense', plan(['linkedin'], 1)] }] });
  assert.deepEqual(parsed.runway[0]?.plans?.map((p) => [p.platforms, p.postsPerWeek]), [[['instagram'], 3], [['linkedin'], 1]]);
  assert.equal(parseStatus({ ...valid, runway: [{ brand: 'acme', postsLeft: 0 }] }).runway[0]?.plans, undefined);
});

test('a client that requires the real logo says so, and one that does not says nothing', () => {
  const parsed = parseStatus({ ...valid, runway: [{ brand: 'a', postsLeft: 0, added: true, requireAuthenticLogo: true }, { brand: 'b', postsLeft: 0, added: true, requireAuthenticLogo: 'yes' }, { brand: 'c', postsLeft: 0, added: true }] });
  assert.deepEqual(parsed.runway.map((r) => r.requireAuthenticLogo), [true, undefined, undefined]);
});


test('the approval mode is read when it is manual or auto, and anything else is left out', () => {
  const parsed = parseStatus({ ...valid, runway: [{ brand: 'a', postsLeft: 0, approvalMode: 'auto' }, { brand: 'b', postsLeft: 0, approvalMode: 'manual' }, { brand: 'c', postsLeft: 0, approvalMode: 'maybe' }, { brand: 'd', postsLeft: 0 }] });
  assert.deepEqual(parsed.runway.map((r) => r.approvalMode), ['auto', 'manual', undefined, undefined]);
});

test('a monthly spend limit is read when it is a positive number, and anything else is left out', () => {
  const parsed = parseStatus({ ...valid, runway: [{ brand: 'a', postsLeft: 0, spendCapUsd: 3.5 }, { brand: 'b', postsLeft: 0, spendCapUsd: 0 }, { brand: 'c', postsLeft: 0, spendCapUsd: '5' }, { brand: 'd', postsLeft: 0 }] });
  assert.deepEqual(parsed.runway.map((r) => r.spendCapUsd), [3.5, undefined, undefined, undefined]);
});

test('posting days are read per channel, in week order, and anything that is not a channel or a day is left out', () => {
  const parsed = parseStatus({ ...valid, runway: [
    { brand: 'a', postsLeft: 0, postingDays: { instagram: ['sat', 'mon', 'tue', 'mon'], facebook: ['wed', 'fri'], tiktok: ['mon'], linkedin: ['someday'], google: 'mon' } },
    { brand: 'b', postsLeft: 0, postingDays: ['mon'] },
    { brand: 'c', postsLeft: 0 },
  ] });
  assert.deepEqual(parsed.runway.map((r) => r.postingDays), [{ instagram: ['mon', 'tue', 'sat'], facebook: ['wed', 'fri'] }, undefined, undefined]);
});

test('automatic posting is read when it has channels, a window and who agreed, and anything else is left out', () => {
  const ok = { channels: ['facebook', 'instagram', 'tiktok'], safetyHours: 24, consentBy: 'brandbasket:u1', consentAt: '2026-11-14T04:00:00.000Z' };
  const parsed = parseStatus({ ...valid, runway: [{ brand: 'a', postsLeft: 0, autoPosting: ok }, { brand: 'b', postsLeft: 0, autoPosting: { ...ok, channels: [] } }, { brand: 'c', postsLeft: 0, autoPosting: { ...ok, safetyHours: '24' } }, { brand: 'd', postsLeft: 0, autoPosting: 'on' }, { brand: 'e', postsLeft: 0 }] });
  assert.deepEqual(parsed.runway.map((r) => r.autoPosting), [{ channels: ['instagram', 'facebook'], safetyHours: 24, consentBy: 'brandbasket:u1', consentAt: '2026-11-14T04:00:00.000Z' }, undefined, undefined, undefined, undefined]);
});

test('a plan keeps its weekly carousel through the feed, and a carousel flag that is not true is dropped', () => {
  const plan = (carousel: unknown) => ({ platforms: ['instagram'], startDate: '2026-11-09', durationDays: 14, postsPerWeek: 3, time: '10:00', utcOffset: '+05:30', carousel });
  const parsed = parseStatus({ ...valid, runway: [{ brand: 'acme', postsLeft: 0, added: true, website: 'https://acme.com', plans: [plan(true), plan('yes'), plan(undefined)] }] });
  assert.deepEqual(parsed.runway[0]?.plans?.map((p) => p.carousel), [true, undefined, undefined]);
});

test('parseStatus reads how many brands each product customer may have, and leaves out a part it cannot read without failing the rest', () => {
  const brands = {
    defaultBrands: 1,
    ceiling: 4,
    customers: [{ product: 'brandbasket', group: 'biz-1', name: 'Om Sweets', brands: [{ name: 'Om Cafe', archived: true }, 'odd', null], brandsAllowed: 2, brandsUsed: 1, brandsTotal: 2, custom: true }, { product: 'brandbasket', group: 'biz-2' }, 'odd'],
    log: [{ at: '2026-11-20T10:00:00.000Z', by: 'owner', what: 'default', old: 1, new: 2 }, { at: 5 }],
  };
  const parsed = parseStatus({ ...valid, brands });
  assert.deepEqual(parsed.brands?.customers, [{ product: 'brandbasket', group: 'biz-1', name: 'Om Sweets', brands: [{ name: 'Om Cafe', archived: true }], brandsAllowed: 2, brandsUsed: 1, brandsTotal: 2, custom: true }]);
  assert.deepEqual(parsed.brands?.log, [{ at: '2026-11-20T10:00:00.000Z', by: 'owner', what: 'default', old: 1, new: 2 }]);
  assert.deepEqual([parsed.brands?.defaultBrands, parsed.brands?.ceiling, parsed.brands?.unlimited], [1, 4, null]);
  assert.equal(parseStatus({ ...valid, brands: { ...brands, unlimited: 1_000_000 } }).brands?.unlimited, 1_000_000);
  assert.equal(parseStatus(valid).brands, undefined, 'older publishers say nothing about brands');
  assert.equal(parseStatus({ ...valid, brands: { defaultBrands: 'many' } }).brands, undefined);
  assert.equal(parseStatus({ ...valid, brands: null }).brands, undefined);
});

test('parseStatus reads ad campaigns leniently: an odd campaign is left out and never fails the feed', () => {
  const good = {
    id: 'cmp-1', brand: 'brandbasket', name: 'Diwali', state: 'approved', startDate: '2026-12-10', endDate: '2026-12-20', totalBudget: 5000, perDay: 454,
    area: { name: 'Pune', radiusKm: 8 }, ageMin: 24, ageMax: 55, approvedBy: 'staff',
    ads: [{ id: 'a1', idea: 'A', headline: 'Hi', text: 'Text', imageKey: null, imageUrl: 'https://x.test/api/edited-image?k=1', enabled: true }, { id: 'bad' }],
    meta: { campaignId: '123' }, results: { at: '2026-12-12T00:00:00Z', spend: 10, chats: 2, reach: 50, impressions: 80, perAd: { a1: { spend: 10, chats: 2 } } },
  };
  const parsed = parseStatus({ ...valid, adCampaigns: { campaigns: [good, { id: 'odd' }, 'nope'], monthlyCaps: { brandbasket: 15000, bad: -1 }, pausedAll: true } });
  const feed = parsed.adCampaigns;
  assert.ok(feed);
  assert.equal(feed.campaigns.length, 1);
  assert.equal(feed.campaigns[0]?.ads.length, 1);
  assert.equal(feed.campaigns[0]?.ads[0]?.imageUrl, 'https://x.test/api/edited-image?k=1');
  assert.equal(feed.campaigns[0]?.onMeta, true);
  assert.equal(feed.campaigns[0]?.goal, 'whatsapp', 'a campaign without a goal is a WhatsApp one');
  // The page reads a feed the server has already read once; what says the campaign is on Meta must survive the second read.
  assert.equal(parseStatus(JSON.parse(JSON.stringify(parsed))).adCampaigns?.campaigns[0]?.onMeta, true);
  const messenger = parseStatus({ ...valid, adCampaigns: { campaigns: [{ ...good, goal: 'messenger' }], monthlyCaps: {}, pausedAll: false } });
  assert.equal(messenger.adCampaigns?.campaigns[0]?.goal, 'messenger');
  assert.equal(feed.campaigns[0]?.results?.perAd['a1']?.chats, 2);
  assert.deepEqual(feed.monthlyCaps, { brandbasket: 15000 });
  assert.equal(feed.pausedAll, true);
  assert.equal(parseStatus(valid).adCampaigns, undefined);
});
