import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import { POST as campaignsPost } from '../api/_connect/ads-campaigns.ts';
import { POST as picturePost } from '../api/_connect/ads-picture.ts';
import { GET as collectGet } from '../api/ads-collect.ts';
import { GET as statusGet } from '../api/status.ts';
import { FakeMarketing } from '../dev/fake-marketing.ts';
import { call, CHANNEL_KEY, withProducts, type Answer } from '../dev/product-test-kit.ts';
import { saveAdsConnection } from './ads.ts';
import { addClient } from './clients.ts';
import { parseKey } from './crypto.ts';
import { istDay } from './ads-campaign.ts';
import { runAdsCheck } from './ads-service.ts';
import { loadAds, loadAdsCampaigns, saveAds, saveAdsCampaigns, saveClients } from './store.ts';

const EDIT = 'edit-secret-0123456789';
const TOKEN = 'long-steve';
const KEY = parseKey(CHANNEL_KEY);
const NOW = Date.now();
const day = (ahead: number): string => istDay(NOW + ahead * 86_400_000);
const ENV = ['EDIT_SECRET', 'CRON_SECRET', 'STATUS_SECRET', 'ADS_LLM_KEY'] as const;

let fake: FakeMarketing;

function pretendMeta(): void {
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
}

function jpeg(size: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(23);
  bytes.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, size >> 8, size & 255, size >> 8, size & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9]);
  return bytes;
}

async function withAds(run: () => Promise<void>): Promise<void> {
  await withProducts(async () => {
    const before = Object.fromEntries(ENV.map((n) => [n, process.env[n]]));
    process.env['EDIT_SECRET'] = EDIT;
    process.env['CRON_SECRET'] = 'cron-secret-0123456789';
    process.env['STATUS_SECRET'] = 'status-secret-0123456789';
    delete process.env['ADS_LLM_KEY'];
    const clients = addClient({ clients: [] }, 'Acme Dental', new Set(), NOW);
    await saveClients(clients.file, null);
    const loaded = await loadAds();
    await saveAds(
      saveAdsConnection(loaded.file, { brand: 'acme-dental', login: { id: '1001', name: 'Steve J' }, userToken: TOKEN, adAccounts: [{ id: 'act_2203087027276104', name: 'Steve J', currency: 'INR', state: 'active' }], pages: [{ id: '111222333', name: 'Brandbs' }], adAccountId: 'act_2203087027276104', pageId: '111222333', source: 'ads-first' }, KEY, NOW),
      loaded.etag,
    );
    pretendMeta();
    try {
      await run();
    } finally {
      mock.restoreAll();
      for (const n of ENV) {
        if (before[n] === undefined) delete process.env[n];
        else process.env[n] = before[n];
      }
    }
  });
}

afterEach(() => mock.restoreAll());

const act = (json: Record<string, unknown>, key: string | null = EDIT): Promise<Answer> => call(campaignsPost, '/api/ads-campaigns', { key, json });
const NEW = { action: 'create', brand: 'acme-dental', name: 'Diwali offer', areaName: 'Pune', radiusKm: 20, ageMin: 24, ageMax: 55, totalBudget: 5000, brief: { business: 'Acme Dental', offer: 'Teeth cleaning from ₹499', audience: 'families', area: 'Pune' } };
const create = (extra: Record<string, unknown> = {}): Promise<Answer> => act({ ...NEW, startDate: day(1), endDate: day(10), ...extra });
const campaignOf = (a: Answer): Record<string, any> => a.body['campaign'] as Record<string, any>;

async function addPictures(id: string): Promise<void> {
  const { file } = await loadAdsCampaigns();
  for (const ad of file.campaigns.find((c) => c.id === id)!.ads) {
    const request = new Request(`https://x.test/api/ads-picture?brand=acme-dental&id=${id}&ad=${ad.id}`, { method: 'POST', headers: { authorization: `Bearer ${EDIT}`, 'content-type': 'image/jpeg' }, body: new Blob([jpeg(1080)]) });
    assert.equal((await picturePost(request)).status, 200);
  }
}

test('the staff endpoint needs the secret, a known action and valid input, and changes nothing for a refusal', async () => {
  await withAds(async () => {
    assert.equal((await act({ action: 'create' }, null)).status, 401);
    assert.equal((await act({ action: 'dance' })).status, 400);
    assert.equal((await act({ action: 'create', brand: 'acme-dental' })).status, 400);
    assert.equal((await create({ radiusKm: 500 })).status, 400);
    // Meta refuses a city radius under 10 miles (17 km): it is refused here, before anything is sent.
    assert.equal((await create({ radiusKm: 8 })).status, 400);
    assert.equal((await create({ brief: { business: 'x' } })).status, 400);
    assert.equal((await create({ goal: 'carrier-pigeon' })).status, 400);
    assert.equal((await create({ startDate: 'tomorrow' })).status, 400);
    const unknownCity = await create({ areaName: 'Atlantis' });
    assert.equal(unknownCity.status, 422);
    assert.deepEqual((await loadAdsCampaigns()).file.campaigns, []);
    assert.equal(fake.calls.filter((c) => c.startsWith('POST')).length, 0);
    const noConnection = await act({ ...NEW, brand: 'other-client', startDate: day(1), endDate: day(10) });
    assert.equal(noConnection.body['code'], 'NO_ADS_CONNECTION');
  });
});

test('a campaign goes draft, edited, approved, sent paused, switched on: and every edit after approval takes the approval back', async () => {
  await withAds(async () => {
    const made = await create();
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const c = campaignOf(made);
    assert.equal(c['state'], 'draft');
    assert.equal(c['area'].metaKey, '2316659');
    assert.equal(c['ads'].length, 6);
    assert.match(c['problems'].map((p: { message: string }) => p.message).join(' '), /monthly spending cap/);
    assert.equal(JSON.stringify(made.body).includes(TOKEN), false);

    // can not approve: no cap, no pictures, no WhatsApp tick
    assert.equal((await act({ action: 'approve', brand: 'acme-dental', id: c['id'] })).status, 422);
    assert.equal((await act({ action: 'cap', brand: 'acme-dental', monthlyCap: 15000 })).status, 200);
    await addPictures(c['id']);
    const loaded = await loadAds();
    await saveAds({ connections: loaded.file.connections.map((x) => ({ ...x, whatsappConfirmed: true })) }, loaded.etag);

    const ready = campaignOf(await act({ action: 'edit', brand: 'acme-dental', id: c['id'], patch: { totalBudget: 5200 } }));
    assert.deepEqual(ready['problems'], []);
    const approved = await act({ action: 'approve', brand: 'acme-dental', id: c['id'] });
    assert.equal(campaignOf(approved)['state'], 'approved');
    assert.equal(campaignOf(approved)['approvedBy'], 'staff');
    assert.equal(fake.calls.filter((x) => x.startsWith('POST')).length, 0, 'approving sends nothing to Meta');

    // an edit takes the approval back
    const edited = campaignOf(await act({ action: 'edit', brand: 'acme-dental', id: c['id'], patch: { ads: [{ id: c['ads'][0].id, headline: 'A calmer headline' }] } }));
    assert.equal(edited['state'], 'draft');
    assert.equal(edited['approvedBy'], null);
    assert.equal((await act({ action: 'send', brand: 'acme-dental', id: c['id'] })).status, 409, 'a draft cannot be sent');
    await act({ action: 'approve', brand: 'acme-dental', id: c['id'] });

    const sent = await act({ action: 'send', brand: 'acme-dental', id: c['id'] });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(campaignOf(sent)['state'], 'created');
    assert.ok([...fake.objects.values()].every((o) => o.status === 'PAUSED'), 'everything on Meta is paused');
    assert.equal(fake.all('adset')[0]?.fields['lifetime_budget'], '520000');

    const live = await act({ action: 'send', brand: 'acme-dental', id: c['id'], live: true });
    assert.equal(campaignOf(live)['state'], 'in-review');
    assert.equal(fake.all('campaign').length, 1, 'switching on made no second campaign');
    assert.ok([...fake.objects.values()].filter((o) => o.kind !== 'creative').every((o) => o.status === 'ACTIVE'));
    // a sent campaign can no longer be edited or deleted
    assert.equal((await act({ action: 'edit', brand: 'acme-dental', id: c['id'], patch: { name: 'x' } })).status, 409);
    assert.equal((await act({ action: 'delete', brand: 'acme-dental', id: c['id'] })).status, 409);
  });
});

test('the picture endpoint takes only a square JPG for an unsent campaign, and leaves nothing behind for a refusal', async () => {
  await withAds(async () => {
    const c = campaignOf(await create());
    const post = (body: Uint8Array<ArrayBuffer> | string, query = `brand=acme-dental&id=${c['id']}&ad=${c['ads'][0].id}`, key = EDIT) =>
      picturePost(new Request(`https://x.test/api/ads-picture?${query}`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'image/jpeg' }, body: new Blob([body]) }));
    assert.equal((await post(jpeg(1080), undefined, 'wrong-secret-0123456789')).status, 401);
    assert.equal((await post('not a picture')).status, 400);
    assert.equal((await post(jpeg(1080), `brand=acme-dental&id=${c['id']}`)).status, 400);
    assert.equal((await post(jpeg(1080), `brand=acme-dental&id=${c['id']}&ad=ad-nope`)).status, 404);
    const ok = await post(jpeg(1080));
    assert.equal(ok.status, 200);
    const key = ((await ok.json()) as { imageKey: string }).imageKey;
    assert.match(key, /^[0-9a-f]{32}$/);
    assert.equal((await loadAdsCampaigns()).file.campaigns[0]?.ads[0]?.imageKey, key);
  });
});

test('the pause-everything switch pauses what is live on Meta for every client, blocks new sends, and a person must switch campaigns on again', async () => {
  await withAds(async () => {
    const c = campaignOf(await create());
    await act({ action: 'cap', brand: 'acme-dental', monthlyCap: 15000 });
    await addPictures(c['id']);
    const loaded = await loadAds();
    await saveAds({ connections: loaded.file.connections.map((x) => ({ ...x, whatsappConfirmed: true })) }, loaded.etag);
    await act({ action: 'approve', brand: 'acme-dental', id: c['id'] });
    await act({ action: 'send', brand: 'acme-dental', id: c['id'], live: true });

    const switched = await act({ action: 'pauseAll', on: true });
    assert.equal(switched.status, 200);
    assert.equal((switched.body['paused'] as string[]).length, 1);
    assert.ok([...fake.objects.values()].every((o) => o.status === 'PAUSED'));
    assert.equal((await loadAdsCampaigns()).file.pausedAll, true);
    assert.equal((await act({ action: 'resume', brand: 'acme-dental', id: c['id'] })).status, 409, 'nothing is switched on while everything is paused');

    await act({ action: 'pauseAll', on: false });
    const back = await act({ action: 'resume', brand: 'acme-dental', id: c['id'] });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.equal(campaignOf(back)['state'], 'in-review');
    const paused = await act({ action: 'pause', brand: 'acme-dental', id: c['id'] });
    assert.equal(campaignOf(paused)['manualPause'], true);
  });
});

test('the regular check updates results, sends alerts once, and only pauses ads on its own for autopilot "smart"', async () => {
  await withAds(async () => {
    // build a live campaign that started 5 days ago, directly in the store, so the quiet days have passed
    const made = campaignOf(await create());
    await act({ action: 'cap', brand: 'acme-dental', monthlyCap: 15000 });
    await addPictures(made['id']);
    const loaded = await loadAds();
    await saveAds({ connections: loaded.file.connections.map((x) => ({ ...x, whatsappConfirmed: true })) }, loaded.etag);
    await act({ action: 'approve', brand: 'acme-dental', id: made['id'] });
    await act({ action: 'send', brand: 'acme-dental', id: made['id'], live: true });
    const { file, etag } = await loadAdsCampaigns();
    await saveAdsCampaigns({ ...file, campaigns: file.campaigns.map((x) => ({ ...x, startDate: istDay(NOW - 5 * 86_400_000), state: 'delivering', autopilot: 'starter' })) }, etag);

    const ids = Object.values((await loadAdsCampaigns()).file.campaigns[0]!.meta.ads);
    ids.forEach((id, i) => fake.insights.set(id, i === 0 ? { spend: 1000, impressions: 9000, reach: 7000, clicks: 300, chats: 40 } : i === 1 ? { spend: 400, impressions: 3000, reach: 2500, clicks: 5, chats: 0 } : { spend: 300, impressions: 2000, reach: 1800, clicks: 90, chats: 20 }));

    const alerts: string[] = [];
    const first = await runAdsCheck(NOW, async (a) => void alerts.push(a.key));
    assert.deepEqual(first, { checked: 1, alerts: 1, failed: 0 });
    assert.match(alerts[0] ?? '', /suggest:/);
    const stored = (await loadAdsCampaigns()).file.campaigns[0]!;
    assert.equal(stored.results?.chats, 120);
    assert.equal(stored.suggestions.length, 1);
    assert.equal(stored.suggestions[0]?.state, 'open');
    assert.ok([...fake.objects.values()].filter((o) => o.kind === 'ad').every((o) => o.status === 'ACTIVE'), 'starter: nothing was paused by itself');
    assert.equal((await runAdsCheck(NOW, async (a) => void alerts.push(a.key))).alerts, 0, 'told once');

    // the person applies the suggestion: that ad is paused on Meta
    const sg = stored.suggestions[0]!;
    const applied = await act({ action: 'suggestion', brand: 'acme-dental', id: stored.id, suggestionId: sg.id, apply: true });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.equal(fake.objects.get(stored.meta.ads[sg.adId]!)?.status, 'PAUSED');
    assert.equal((await act({ action: 'suggestion', brand: 'acme-dental', id: stored.id, suggestionId: sg.id, apply: false })).status, 409);

    // a campaign in "smart" mode pauses a clear loser by itself
    const again = await loadAdsCampaigns();
    await saveAdsCampaigns({ ...again.file, campaigns: again.file.campaigns.map((x) => ({ ...x, autopilot: 'smart', suggestions: [] })) }, again.etag);
    fake.objects.get(stored.meta.ads[sg.adId]!)!.status = 'ACTIVE';
    await runAdsCheck(NOW, async () => undefined);
    assert.equal(fake.objects.get(stored.meta.ads[sg.adId]!)?.status, 'PAUSED');
    assert.match((await loadAdsCampaigns()).file.campaigns[0]!.log.at(-1)?.what ?? '', /on its own/);
  });
});

test('the timer endpoint needs its secret, and the status feed lists campaigns without any login', async () => {
  await withAds(async () => {
    assert.equal((await call(collectGet, '/api/ads-collect', { key: null })).status, 401);
    const ran = await call(collectGet, '/api/ads-collect', { key: 'cron-secret-0123456789' });
    assert.deepEqual(ran.body, { checked: 0, alerts: 0, failed: 0 });
    const made = await create();
    const status = await call(statusGet, '/api/status', { key: 'status-secret-0123456789' });
    const feed = status.body['adCampaigns'] as { campaigns: Array<{ id: string; state: string }>; pausedAll: boolean };
    assert.equal(feed.campaigns[0]?.id, campaignOf(made)['id']);
    assert.equal(feed.pausedAll, false);
    assert.equal(JSON.stringify(status.body).includes(TOKEN), false);
  });
});
