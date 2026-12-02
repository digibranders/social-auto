import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import { FakeMarketing } from '../dev/fake-marketing.ts';
import { saveAdsConnection, type AdsConnection } from './ads.ts';
import {
  adPolicies,
  approvalHolds,
  approve,
  budgetNote,
  capLeft,
  CampaignError,
  fingerprintOf,
  istDay,
  parseCampaignFile,
  problemsOf,
  withdraw,
  type AdsCampaignFile,
  type Campaign,
} from './ads-campaign.ts';
import { createOnMeta, discardOnMeta, pauseOnMeta, switchOn, type LaunchContext } from './ads-launch.ts';
import { readInsights, readStates, searchCity } from './ads-meta.ts';
import { policyFlags } from './ads-policy.ts';
import { parseKey } from './crypto.ts';

const KEY = parseKey('11'.repeat(32));
const NOW = Date.parse('2026-12-04T05:00:00Z'); // 10:30 in India on 4 Dec 2026
const TOKEN = 'long-steve';

function connection(overrides: Partial<AdsConnection> = {}): AdsConnection {
  const file = saveAdsConnection(
    { connections: [] },
    { brand: 'acme', login: { id: '1001', name: 'Steve J' }, userToken: TOKEN, adAccounts: [{ id: 'act_2203087027276104', name: 'Steve J', currency: 'INR', state: 'active' }], pages: [{ id: '111222333', name: 'Brandbs' }], adAccountId: 'act_2203087027276104', pageId: '111222333', source: 'ads-first' },
    KEY,
    NOW,
  );
  return { ...file.connections[0]!, whatsappConfirmed: true, ...overrides };
}

function campaign(overrides: Partial<Campaign> = {}): Campaign {
  return {
    id: 'cmp-1', brand: 'acme', name: 'Diwali offer', goal: 'whatsapp', state: 'draft', createdAt: '2026-12-04T05:00:00.000Z', updatedAt: '2026-12-04T05:00:00.000Z',
    area: { name: 'Pune', metaKey: '2316659', radiusKm: 20 }, ageMin: 24, ageMax: 55, totalBudget: 5000, startDate: '2026-12-05', endDate: '2026-12-14',
    ideas: [{ id: 'A', title: 'Own site', why: 'x' }],
    ads: [
      { id: 'ad-1', idea: 'A', headline: 'Your own site', text: 'No listing fees. Set up for ₹0.', imageKey: 'a'.repeat(32), enabled: true },
      { id: 'ad-2', idea: 'A', headline: 'Live in 7 days', text: 'A live website in 7 working days.', imageKey: 'b'.repeat(32), enabled: true },
      { id: 'ad-3', idea: 'A', headline: 'Off', text: 'Not used.', imageKey: null, enabled: false },
    ],
    approval: null, meta: { creatives: {}, ads: {} }, autopilot: 'starter', manualPause: false, log: [], suggestions: [], alerted: [], ...overrides,
  };
}

const fileWithCap = (cap = 15000, extra: Partial<AdsCampaignFile> = {}): AdsCampaignFile => ({ campaigns: [], monthlyCaps: { acme: cap }, pausedAll: false, ...extra });

let fake: FakeMarketing;
function pretendMeta(): FakeMarketing {
  fake = new FakeMarketing('2203087027276104', TOKEN);
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const fields: Record<string, string> = Object.fromEntries(url.searchParams);
    let image: number | undefined;
    const body = init?.body;
    if (body instanceof URLSearchParams) Object.assign(fields, Object.fromEntries(body));
    else if (body instanceof FormData) {
      body.forEach((v, k) => {
        if (typeof v === 'string') fields[k] = v;
        else image = v.size;
      });
    }
    const [status, answer] = fake.handle(init?.method ?? 'GET', url.pathname.replace(/^\/v[\d.]+/, ''), fields, image);
    return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } });
  });
  return fake;
}

afterEach(() => mock.restoreAll());

function context(c: Campaign, file: AdsCampaignFile, saved: Campaign[] = [], conn = connection()): LaunchContext {
  return { token: TOKEN, connection: conn, file, readImage: async () => new Uint8Array([0xff, 0xd8, 1, 2, 3]), save: async (next) => void saved.push(next), by: 'staff', now: NOW };
}

const approved = (c: Campaign, file: AdsCampaignFile, conn = connection()): Campaign => approve(c, 'staff', { connection: conn, file, now: NOW });

test('the policy check flags guarantees, personal wording, shouting and long text, and lets plain words through', () => {
  assert.deepEqual(policyFlags('Your own site', 'No listing fees. Set up for ₹0.'), []);
  assert.equal(policyFlags('We guarantee 1,000 customers', 'x').some((f) => f.code === 'guarantee'), true);
  assert.equal(policyFlags('Are you struggling with debt?', 'x').some((f) => f.code === 'personal'), true);
  assert.equal(policyFlags('Lose 10 kg fast', 'x').some((f) => f.code === 'health'), true);
  assert.equal(policyFlags('THE BEST OFFER IN TOWN TODAY', 'BUY NOW').some((f) => f.code === 'shouting'), true);
  assert.equal(policyFlags('x'.repeat(41), 'y').some((f) => f.code === 'length'), true);
  assert.equal(policyFlags('', 'y').some((f) => f.code === 'length'), true);
  assert.equal(adPolicies(campaign({ ads: [{ id: 'a', idea: 'A', headline: 'Guaranteed results', text: 'x', imageKey: null, enabled: true }] }))[0]?.flags.length, 1);
});

test('the money rules: a cap must be set, the total must fit under it, and a thin daily spend gets a note', () => {
  const none: AdsCampaignFile = { campaigns: [], monthlyCaps: {}, pausedAll: false };
  const conn = connection();
  assert.match(problemsOf(campaign(), { connection: conn, file: none, now: NOW }).map((p) => p.message).join(' '), /monthly spending cap/);
  assert.deepEqual(problemsOf(campaign(), { connection: conn, file: fileWithCap(), now: NOW }), []);
  assert.match(problemsOf(campaign({ totalBudget: 20000 }), { connection: conn, file: fileWithCap(), now: NOW }).map((p) => p.message).join(' '), /pass the monthly cap/);
  assert.match(problemsOf(campaign({ totalBudget: 100 }), { connection: conn, file: fileWithCap(), now: NOW }).map((p) => p.message).join(' '), /at least ₹500/);
  const other = campaign({ id: 'cmp-2', state: 'delivering', totalBudget: 12000 });
  assert.deepEqual(capLeft({ ...fileWithCap(), campaigns: [other] }, 'acme', '2026-12-10', 'cmp-1'), { cap: 15000, committed: 12000, left: 3000 });
  assert.equal(capLeft({ ...fileWithCap(), campaigns: [{ ...other, startDate: '2027-01-02' }] }, 'acme', '2026-12-10').committed, 0);
  assert.equal(capLeft({ ...fileWithCap(), campaigns: [{ ...other, state: 'draft' }] }, 'acme', '2026-12-10').committed, 0);
  assert.equal(budgetNote(5000, '2026-12-05', '2026-12-14').note, null);
  assert.match(budgetNote(1000, '2026-12-05', '2026-12-14').note ?? '', /little for Meta to learn from/);
});

test('a campaign with a problem cannot be approved: bad dates, no picture, a flagged ad, an inactive or non-rupee account, no WhatsApp tick, or everything paused', () => {
  const file = fileWithCap();
  const conn = connection();
  const bad = (c: Campaign, k = conn, f = file) => problemsOf(c, { connection: k, file: f, now: NOW }).map((p) => p.message).join(' | ');
  assert.match(bad(campaign({ startDate: '2026-12-03' })), /already passed/);
  assert.match(bad(campaign({ endDate: '2027-02-01' })), /at most 31 days/);
  assert.match(bad(campaign({ ads: [{ ...campaign().ads[0]!, imageKey: null }] })), /no picture/);
  assert.match(bad(campaign({ ads: [{ ...campaign().ads[0]!, headline: 'We guarantee it' }] })), /guarantee/);
  assert.match(bad(campaign({ ads: campaign().ads.map((a) => ({ ...a, enabled: false })) })), /at least one ad/);
  assert.match(bad(campaign({ ageMin: 10 })), /Ages/);
  assert.match(bad(campaign({ area: { name: 'Pune', metaKey: '1', radiusKm: 99 } })), /radius/);
  assert.match(bad(campaign(), connection({ whatsappConfirmed: false })), /WhatsApp/);
  assert.match(bad(campaign(), { ...conn, adAccounts: [{ id: conn.adAccountId, name: 'x', currency: 'USD', state: 'active' }] }), /rupees/);
  assert.match(bad(campaign(), { ...conn, adAccounts: [{ id: conn.adAccountId, name: 'x', currency: 'INR', state: 'disabled' }] }), /not active/);
  assert.match(bad(campaign(), conn, { ...file, pausedAll: true }), /Everything is paused/);
  assert.match(problemsOf(campaign(), { connection: undefined, file, now: NOW }).map((p) => p.message).join(' '), /Connect the client/);
  assert.throws(() => approved(campaign({ startDate: '2026-12-03' }), file), (e: unknown) => e instanceof CampaignError && e.code === 'NOT_READY');
});

test('approval covers exactly what would be sent: any change to words, picture, money, dates, place or account clears it', () => {
  const file = fileWithCap();
  const conn = connection();
  const done = approved(campaign(), file);
  assert.equal(done.state, 'approved');
  assert.equal(approvalHolds(done, conn), true);
  const changes: Array<(c: Campaign) => Campaign> = [
    (c) => ({ ...c, totalBudget: c.totalBudget + 1 }),
    (c) => ({ ...c, endDate: '2026-12-15' }),
    (c) => ({ ...c, area: { ...c.area, radiusKm: 21 } }),
    (c) => ({ ...c, ads: c.ads.map((a, i) => (i === 0 ? { ...a, text: a.text + '!' } : a)) }),
    (c) => ({ ...c, ads: c.ads.map((a, i) => (i === 0 ? { ...a, imageKey: 'c'.repeat(32) } : a)) }),
    (c) => ({ ...c, ads: c.ads.map((a, i) => (i === 2 ? { ...a, enabled: true, imageKey: 'd'.repeat(32) } : a)) }),
  ];
  for (const change of changes) assert.equal(approvalHolds(change(done), conn), false);
  assert.equal(approvalHolds(done, { adAccountId: 'act_999', pageId: conn.pageId }), false);
  // an ad that is switched off, or the way the campaign is described to people, does not matter to what is sent
  assert.equal(approvalHolds({ ...done, ads: done.ads.map((a, i) => (i === 2 ? { ...a, headline: 'Still off' } : a)) }, conn), true);
  assert.notEqual(fingerprintOf(done, conn), fingerprintOf({ ...done, name: 'Other' }, conn));
  assert.equal(withdraw(done, 'staff', NOW, 'Edited').state, 'draft');
  assert.equal(withdraw(done, 'staff', NOW, 'Edited').approval, null);
  assert.throws(() => approve({ ...done }, 'staff', { connection: conn, file, now: NOW }), /Only a campaign that has not been sent/);
});

test('the file round-trips and rejects a damaged one', () => {
  const file = fileWithCap(15000, { campaigns: [campaign()] });
  assert.deepEqual(parseCampaignFile(JSON.parse(JSON.stringify(file))), file);
  assert.throws(() => parseCampaignFile({}), /campaigns/);
  assert.throws(() => parseCampaignFile({ campaigns: [{ ...campaign(), state: 'flying' }] }), /state is not known/);
  assert.equal(istDay(Date.parse('2026-12-04T20:00:00Z')), '2026-12-05');
});

test('sending to Meta makes everything paused, in order, with a lifetime budget in paise, then reads it back', async () => {
  pretendMeta();
  const file = fileWithCap();
  const saved: Campaign[] = [];
  const result = await createOnMeta(approved(campaign(), file), context(campaign(), file, saved));
  assert.equal(result.state, 'created');
  assert.ok(result.meta.campaignId && result.meta.adSetId);
  assert.deepEqual(Object.keys(result.meta.ads).sort(), ['ad-1', 'ad-2']);
  assert.deepEqual(fake.all('campaign').map((o) => o.status), ['PAUSED']);
  const [adSet] = fake.all('adset');
  assert.equal(adSet?.fields['lifetime_budget'], '500000');
  assert.equal(adSet?.fields['end_time'], '2026-12-14T23:59:59+05:30');
  assert.equal(adSet?.fields['destination_type'], 'WHATSAPP');
  assert.ok(fake.all('ad').every((o) => o.status === 'PAUSED'));
  assert.equal(fake.images.size, 2);
  assert.ok(saved.length >= 6, 'every step is saved as it is done');
  assert.equal(JSON.stringify(saved).includes(TOKEN), false);
});

test('a failure part-way is saved, and trying again continues without making a second campaign', async () => {
  pretendMeta();
  fake.failing.add('adcreatives');
  const file = fileWithCap();
  const saved: Campaign[] = [];
  const first = approved(campaign(), file);
  await assert.rejects(createOnMeta(first, context(first, file, saved)), (e: unknown) => e instanceof CampaignError && e.code === 'META_FAILED');
  const failed = saved.at(-1)!;
  assert.equal(failed.state, 'error');
  assert.match(failed.lastError ?? '', /ad creative failed/);
  assert.ok(failed.meta.campaignId && failed.meta.adSetId, 'what was made is remembered');
  fake.failing.delete('adcreatives');
  const again = await createOnMeta(failed, context(failed, file, saved));
  assert.equal(again.state, 'created');
  assert.equal(fake.all('campaign').length, 1);
  assert.equal(fake.all('adset').length, 1);
  assert.equal(fake.all('ad').length, 2);
});

test('starting a failed send over removes what it made on Meta, drops it from the saved ids and makes a draft; it refuses if anything is not paused', async () => {
  pretendMeta();
  fake.failing.add('adsets');
  const file = fileWithCap();
  const saved: Campaign[] = [];
  const first = approved(campaign(), file);
  await assert.rejects(createOnMeta(first, context(first, file, saved)));
  const failed = saved.at(-1)!;
  assert.equal(failed.state, 'error');
  assert.ok(failed.meta.campaignId && !failed.meta.adSetId);
  // Something running on Meta: nothing is removed.
  fake.objects.get(failed.meta.campaignId)!.status = 'ACTIVE';
  await assert.rejects(discardOnMeta(failed, context(failed, file, saved)), (e: unknown) => e instanceof CampaignError && e.code === 'NOT_PAUSED');
  assert.equal(fake.objects.get(failed.meta.campaignId)!.status, 'ACTIVE');
  fake.objects.get(failed.meta.campaignId)!.status = 'PAUSED';
  const fresh = await discardOnMeta(failed, context(failed, file, saved));
  assert.equal(fresh.state, 'draft');
  assert.equal(fresh.approval, null);
  assert.equal(fresh.meta.campaignId, undefined);
  assert.deepEqual(fresh.meta.ads, {});
  assert.equal(fake.all('campaign')[0]!.status, 'DELETED');
  assert.equal(fresh.lastError, undefined);
  // A draft that was never sent cannot be started over.
  await assert.rejects(discardOnMeta(fresh, context(fresh, file, saved)), (e: unknown) => e instanceof CampaignError && e.code === 'CONFLICT');
});

test('a start over that stops part-way keeps what is still on Meta, and the next try carries on', async () => {
  pretendMeta();
  const file = fileWithCap();
  const saved: Campaign[] = [];
  const first = approved(campaign(), file);
  const made = await createOnMeta(first, context(first, file, saved));
  assert.equal(made.state, 'created');
  const failed: Campaign = { ...made, state: 'error', lastError: 'x' };
  fake.failing.add(`status:adset`);
  await assert.rejects(discardOnMeta(failed, context(failed, file, saved)), (e: unknown) => e instanceof CampaignError && e.code === 'META_FAILED');
  const left = saved.at(-1)!;
  assert.deepEqual(left.meta.ads, {}, 'the ads that were removed are forgotten');
  assert.ok(left.meta.adSetId, 'the ad set is still known');
  assert.equal(left.state, 'error');
  fake.failing.delete('status:adset');
  const fresh = await discardOnMeta(left, context(left, file, saved));
  assert.equal(fresh.state, 'draft');
  assert.ok(fake.all('ad').every((o) => o.status === 'DELETED'));
  assert.equal(fake.all('adset')[0]!.status, 'DELETED');
  assert.equal(fake.all('campaign')[0]!.status, 'DELETED');
});

test('a Messenger campaign needs no WhatsApp number, sends a Messenger ad set and button, and its approval is tied to that choice', async () => {
  pretendMeta();
  const file = fileWithCap();
  const noNumber = connection({ whatsappConfirmed: false });
  const wa = campaign();
  const bad = (c: Campaign) => problemsOf(c, { connection: noNumber, file, now: NOW }).map((p) => p.message).join(' | ');
  assert.match(bad(wa), /WhatsApp number is linked/);
  const messenger = campaign({ goal: 'messenger' });
  assert.doesNotMatch(bad(messenger), /WhatsApp/);
  // Changing where the chats go changes what would be sent, so the approval no longer holds.
  const ok = approve(messenger, 'staff', { connection: noNumber, file, now: NOW });
  assert.equal(approvalHolds(ok, noNumber), true);
  assert.equal(approvalHolds({ ...ok, goal: 'whatsapp' }, noNumber), false);
  const made = await createOnMeta(ok, context(ok, file, [], noNumber));
  assert.equal(made.state, 'created');
  assert.equal(fake.all('adset')[0]!.fields['destination_type'], 'MESSENGER');
  assert.match(fake.all('creative')[0]!.fields['object_story_spec']!, /MESSAGE_PAGE/);
  assert.doesNotMatch(fake.all('creative')[0]!.fields['object_story_spec']!, /WHATSAPP/);
});

test('nothing is sent when the approval no longer holds, the cap is passed, everything is paused, or the city is not chosen', async () => {
  pretendMeta();
  const file = fileWithCap();
  const done = approved(campaign(), file);
  const edited = { ...done, totalBudget: 6000 };
  await assert.rejects(createOnMeta(edited, context(edited, file)), (e: unknown) => e instanceof CampaignError && e.code === 'NOT_APPROVED');
  await assert.rejects(createOnMeta(done, context(done, { ...file, pausedAll: true })), (e: unknown) => e instanceof CampaignError && e.code === 'PAUSED_ALL');
  await assert.rejects(createOnMeta(done, context(done, fileWithCap(4000))), (e: unknown) => e instanceof CampaignError && e.code === 'NOT_READY');
  const noCity = approved(campaign({ area: { name: 'Pune', metaKey: null, radiusKm: 20 } }), file);
  await assert.rejects(createOnMeta(noCity, context(noCity, file)), /Choose the city/);
  await assert.rejects(createOnMeta(campaign(), context(campaign(), file)), (e: unknown) => e instanceof CampaignError && e.code === 'CONFLICT');
  assert.equal(fake.calls.filter((c) => c.startsWith('POST')).length, 0, 'not one call that changes anything reached Meta');
});

test('switching on goes ads, ad set, then campaign last, only after a read-back; a mismatch on Meta stops it with nothing on', async () => {
  pretendMeta();
  const file = fileWithCap();
  const made = await createOnMeta(approved(campaign(), file), context(campaign(), file));
  const callsBefore = fake.calls.length;
  const live = await switchOn(made, context(made, file));
  assert.equal(live.state, 'in-review');
  const order = fake.calls.slice(callsBefore).filter((c) => c.startsWith('POST /')).map((c) => fake.objects.get(c.slice(6))?.kind);
  assert.deepEqual(order, ['ad', 'ad', 'adset', 'campaign']);
  assert.ok([...fake.objects.values()].filter((o) => o.kind !== 'creative').every((o) => o.status === 'ACTIVE'));

  pretendMeta();
  const made2 = await createOnMeta(approved(campaign(), file), context(campaign(), file));
  fake.objects.get(made2.meta.adSetId!)!.fields['lifetime_budget'] = '900000';
  const saved: Campaign[] = [];
  await assert.rejects(switchOn(made2, context(made2, file, saved)), (e: unknown) => e instanceof CampaignError && e.code === 'MISMATCH');
  assert.equal(saved.at(-1)?.state, 'error');
  assert.ok([...fake.objects.values()].every((o) => o.status === 'PAUSED'), 'nothing was switched on');
});

test('pausing stops the campaign first; a person\'s pause cannot be undone by the system, and only a campaign that was made can be switched on', async () => {
  pretendMeta();
  const file = fileWithCap();
  const made = await createOnMeta(approved(campaign(), file), context(campaign(), file));
  const live = await switchOn(made, context(made, file));
  const saved: Campaign[] = [];
  const callsBefore = fake.calls.length;
  const paused = await pauseOnMeta(live, context(live, file, saved), true, 'paused by staff');
  assert.equal(paused.state, 'paused');
  assert.equal(paused.manualPause, true);
  assert.equal(fake.calls.slice(callsBefore)[0], `POST /${live.meta.campaignId}`);
  assert.ok([...fake.objects.values()].every((o) => o.status === 'PAUSED'));
  await assert.rejects(switchOn(paused, context(paused, file)), (e: unknown) => e instanceof CampaignError && e.code === 'MANUALLY_PAUSED');
  const system = await pauseOnMeta({ ...live, manualPause: false, state: 'delivering' }, context(live, file), false, 'the cap was reached');
  assert.equal(system.manualPause, false);
  await assert.rejects(switchOn(campaign({ state: 'draft' }), context(campaign(), file)), /made on Meta/);
  await assert.rejects(pauseOnMeta(campaign(), context(campaign(), file), true, 'x'), /never sent/);
});

test('Meta calls read back states, city keys and results per ad, counting WhatsApp chats', async () => {
  pretendMeta();
  const file = fileWithCap();
  const made = await createOnMeta(approved(campaign(), file), context(campaign(), file));
  const ids = [made.meta.campaignId!, made.meta.adSetId!];
  const states = await readStates(TOKEN, ids, made.meta.adSetId);
  assert.deepEqual(states.map((s) => s.status), ['PAUSED', 'PAUSED']);
  // The budget and the end time are read from the ad set only; asking an ad or a campaign for them is refused by Meta (and by the pretend Meta).
  assert.equal(states[1]?.lifetimeBudget, 500000);
  assert.ok(states[1]?.endTime);
  assert.equal(states[0]?.lifetimeBudget, null);
  assert.equal((await readStates(TOKEN, [made.meta.campaignId!]))[0]?.lifetimeBudget, null);
  assert.equal(fake.handle('GET', `/${Object.values(made.meta.ads)[0]!}`, { access_token: TOKEN, fields: 'status,end_time' })[0], 400);
  // Meta (v26 and later) refuses the several-ids form altogether.
  assert.equal(fake.handle('GET', '/', { access_token: TOKEN, ids: made.meta.campaignId!, fields: 'status' })[0], 400);
  fake.effective.set(made.meta.campaignId!, 'WITH_ISSUES');
  assert.equal((await readStates(TOKEN, [made.meta.campaignId!]))[0]?.effectiveStatus, 'WITH_ISSUES');
  const [first, second] = Object.values(made.meta.ads);
  fake.insights.set(first!, { spend: 1120, impressions: 9000, reach: 7000, clicks: 300, chats: 41 });
  fake.insights.set(second!, { spend: 760, impressions: 5000, reach: 4000, clicks: 120, chats: 19 });
  const rows = await readInsights(TOKEN, 'act_2203087027276104', { since: '2026-12-05', until: '2026-12-14' }, made.meta.campaignId!);
  assert.deepEqual(rows.map((r) => [r.spend, r.chats]).sort(), [[1120, 41], [760, 19]]);
  assert.deepEqual((await searchCity(TOKEN, 'Pune')).map((c) => c.key), ['2316659']);
  assert.deepEqual(await searchCity(TOKEN, 'Atlantis'), []);
  await assert.rejects(readStates('wrong-token', ids), /Meta read status failed/);
});
