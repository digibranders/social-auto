/**
 * The Marketing API calls for a click-to-WhatsApp campaign. Every object is created PAUSED; switching one on is a separate,
 * explicit call. Nothing here decides anything: lib/ads-launch.ts decides when to call, and only for an approved campaign.
 *
 * The request shapes follow Meta's "Ads that click to WhatsApp" guide (campaign objective OUTCOME_ENGAGEMENT, ad set destination_type WHATSAPP
 * with promoted_object.page_id and optimisation CONVERSATIONS, creative call to action WHATSAPP_MESSAGE). They are tested against our pretend
 * Meta only: the first real campaign must be checked against Meta itself (see docs/product-api.md).
 */
import { AdsApiError } from './ads.js';
import type { AdGoal } from './ads-campaign.js';

/** Overridable only so local tests can talk to dev/fake-meta-ads.ts. */
const GRAPH = process.env['FACEBOOK_GRAPH_URL'] ?? 'https://graph.facebook.com/v23.0';

/** INR amounts go to Meta in paise. */
export const toPaise = (rupees: number): number => Math.round(rupees * 100);

async function graph(step: string, path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetch(`${GRAPH}${path}`, { ...init, signal: AbortSignal.timeout(60_000) });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || body['error']) throw new AdsApiError(step, JSON.stringify(body['error'] ?? body));
  return body;
}

const idOf = (body: Record<string, unknown>, step: string): string => {
  const id = body['id'];
  if (typeof id !== 'string' || !id) throw new AdsApiError(step, 'no "id" in the answer');
  return id;
}

const post = (step: string, path: string, token: string, fields: Record<string, string | number | boolean>): Promise<Record<string, unknown>> =>
  graph(step, path, { method: 'POST', body: new URLSearchParams({ ...Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, String(v)])), access_token: token }) });

export interface CityMatch {
  key: string;
  name: string;
  region: string;
}

/** Meta's key for a city in India, by name. */
export async function searchCity(token: string, query: string): Promise<CityMatch[]> {
  const params = new URLSearchParams({ type: 'adgeolocation', location_types: JSON.stringify(['city']), q: query, country_code: 'IN', limit: '5', access_token: token });
  const body = await graph('city search', `/search?${params}`);
  const data = Array.isArray(body['data']) ? (body['data'] as Array<Record<string, unknown>>) : [];
  return data.flatMap((c) => (typeof c['key'] === 'string' && typeof c['name'] === 'string' ? [{ key: c['key'], name: c['name'], region: typeof c['region'] === 'string' ? c['region'] : '' }] : []));
}

/** Uploads a picture to the ad account; answers the hash an ad creative refers to it by. */
export async function uploadAdImage(token: string, adAccountId: string, bytes: Uint8Array, filename: string): Promise<string> {
  const form = new FormData();
  form.set('access_token', token);
  form.set('filename', new Blob([Buffer.from(bytes)], { type: 'image/jpeg' }), filename);
  const body = await graph('picture upload', `/${adAccountId}/adimages`, { method: 'POST', body: form });
  const images = body['images'];
  const first = typeof images === 'object' && images !== null ? Object.values(images as Record<string, { hash?: unknown }>)[0] : undefined;
  if (typeof first?.hash !== 'string' || !first.hash) throw new AdsApiError('picture upload', 'no picture hash in the answer');
  return first.hash;
}

/** Meta refuses a campaign that does not say whether its ad sets share one budget. The budget is set on the ad set (a lifetime total), so nothing is shared. */
export const createCampaign = async (token: string, adAccountId: string, name: string): Promise<string> =>
  idOf(await post('create campaign', `/${adAccountId}/campaigns`, token, { name, objective: 'OUTCOME_ENGAGEMENT', status: 'PAUSED', special_ad_categories: '[]', is_adset_budget_sharing_enabled: false }), 'create campaign');

export interface AdSetInput {
  name: string;
  campaignId: string;
  pageId: string;
  cityKey: string;
  radiusKm: number;
  ageMin: number;
  ageMax: number;
  /** In rupees: the lifetime ceiling. */
  totalBudget: number;
  /** ISO 8601 with offset. */
  startTime: string;
  endTime: string;
  goal: AdGoal;
}

export const createAdSet = async (token: string, adAccountId: string, input: AdSetInput): Promise<string> =>
  idOf(
    await post('create ad set', `/${adAccountId}/adsets`, token, {
      name: input.name,
      campaign_id: input.campaignId,
      optimization_goal: 'CONVERSATIONS',
      billing_event: 'IMPRESSIONS',
      bid_strategy: 'LOWEST_COST_WITHOUT_CAP',
      destination_type: input.goal === 'messenger' ? 'MESSENGER' : 'WHATSAPP',
      lifetime_budget: toPaise(input.totalBudget),
      start_time: input.startTime,
      end_time: input.endTime,
      promoted_object: JSON.stringify({ page_id: input.pageId }),
      targeting: JSON.stringify({
        geo_locations: { cities: [{ key: input.cityKey, radius: input.radiusKm, distance_unit: 'kilometer' }] },
        age_min: input.ageMin,
        age_max: input.ageMax,
        publisher_platforms: ['facebook', 'instagram'],
        // Meta refuses an ad set that does not say whether Advantage audience may widen the targeting. It is off: the place and ages are the ones approved.
        targeting_automation: { advantage_audience: 0 },
      }),
      status: 'PAUSED',
    }),
    'create ad set',
  );

export const createAdCreative = async (token: string, adAccountId: string, input: { name: string; pageId: string; imageHash: string; headline: string; text: string; goal: AdGoal }): Promise<string> =>
  idOf(
    await post('create ad creative', `/${adAccountId}/adcreatives`, token, {
      name: input.name,
      object_story_spec: JSON.stringify({
        page_id: input.pageId,
        link_data: {
          image_hash: input.imageHash,
          message: input.text,
          name: input.headline,
          link: input.goal === 'messenger' ? 'https://fb.com/messenger_doc/' : 'https://api.whatsapp.com/send',
          call_to_action: input.goal === 'messenger' ? { type: 'MESSAGE_PAGE', value: { app_destination: 'MESSENGER' } } : { type: 'WHATSAPP_MESSAGE', value: { app_destination: 'WHATSAPP' } },
        },
      }),
    }),
    'create ad creative',
  );

export const createAd = async (token: string, adAccountId: string, input: { name: string; adSetId: string; creativeId: string }): Promise<string> =>
  idOf(await post('create ad', `/${adAccountId}/ads`, token, { name: input.name, adset_id: input.adSetId, creative: JSON.stringify({ creative_id: input.creativeId }), status: 'PAUSED' }), 'create ad');

export type MetaStatus = 'ACTIVE' | 'PAUSED' | 'DELETED';

/** Switches a campaign, ad set or ad on or off. */
export async function setStatus(token: string, objectId: string, status: MetaStatus): Promise<void> {
  const body = await post('change status', `/${objectId}`, token, { status });
  if (body['success'] !== true) throw new AdsApiError('change status', JSON.stringify(body));
}

export interface MetaObjectState {
  id: string;
  status: string;
  effectiveStatus: string;
  lifetimeBudget: number | null;
  endTime: string | null;
}

/** What Meta says about each object now: the status we set and the effective one (which shows review and delivery problems). */
/**
 * The status of each object. Meta (v26 and later) no longer answers several ids in one call, so each object is read on its own, all at the same
 * time. Only `status` and `effective_status` are asked for: they exist on a campaign, an ad set and an ad, while Meta refuses a field an object
 * does not have (an ad has no end_time). The ad set's budget and end time come from `adSetId`, a second read of that one object, when it is given.
 */
export async function readStates(token: string, ids: readonly string[], adSetId?: string): Promise<MetaObjectState[]> {
  const read = (id: string, fields: string): Promise<Record<string, unknown>> => graph('read status', `/${encodeURIComponent(id)}?${new URLSearchParams({ fields, access_token: token })}`);
  const [bodies, money] = await Promise.all([Promise.all(ids.map((id) => read(id, 'status,effective_status'))), adSetId ? read(adSetId, 'lifetime_budget,end_time') : Promise.resolve(null)]);
  return ids.map((id, index) => {
    const r = bodies[index] as Record<string, unknown>;
    const m = id === adSetId && money ? money : {};
    const budget = Number(m['lifetime_budget']);
    return { id, status: String(r['status'] ?? ''), effectiveStatus: String(r['effective_status'] ?? r['status'] ?? ''), lifetimeBudget: Number.isFinite(budget) && m['lifetime_budget'] !== undefined ? budget : null, endTime: typeof m['end_time'] === 'string' ? m['end_time'] : null };
  });
}

export interface AdInsight {
  adId: string;
  spend: number;
  impressions: number;
  reach: number;
  clicks: number;
  /** WhatsApp conversations started that Meta attributes to the ad. */
  chats: number;
}

const CHAT_ACTION = 'onsite_conversion.messaging_conversation_started_7d';

/** Spend and results per ad over the campaign's dates. */
export async function readInsights(token: string, adAccountId: string, range: { since: string; until: string }, campaignId: string): Promise<AdInsight[]> {
  const params = new URLSearchParams({
    level: 'ad',
    fields: 'ad_id,spend,impressions,reach,clicks,actions',
    time_range: JSON.stringify(range),
    filtering: JSON.stringify([{ field: 'campaign.id', operator: 'EQUAL', value: campaignId }]),
    limit: '100',
    access_token: token,
  });
  const body = await graph('read results', `/${adAccountId}/insights?${params}`);
  const data = Array.isArray(body['data']) ? (body['data'] as Array<Record<string, unknown>>) : [];
  const n = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return data.flatMap((row) => {
    if (typeof row['ad_id'] !== 'string') return [];
    const actions = Array.isArray(row['actions']) ? (row['actions'] as Array<Record<string, unknown>>) : [];
    const chats = actions.filter((a) => a['action_type'] === CHAT_ACTION).reduce((sum, a) => sum + n(a['value']), 0);
    return [{ adId: row['ad_id'], spend: n(row['spend']), impressions: n(row['impressions']), reach: n(row['reach']), clicks: n(row['clicks']), chats }];
  });
}
