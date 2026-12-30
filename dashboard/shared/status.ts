/**
 * The status feed's shape, shared by the server (which validates what the publisher sends) and the
 * browser (which validates what the server sends). Keep in step with publisher/lib/schedule.ts.
 */

export type PostState = 'published' | 'scheduled' | 'due' | 'missed' | 'unknown' | 'skipped' | 'paused';
export type Platform = 'instagram' | 'facebook' | 'linkedin' | 'google';

export const POST_STATES: readonly PostState[] = ['published', 'scheduled', 'due', 'missed', 'unknown', 'skipped', 'paused'];
export const PLATFORMS: readonly Platform[] = ['instagram', 'facebook', 'linkedin', 'google'];

export interface StatusPost {
  id: string;
  brand: string;
  platform: Platform;
  /** ISO 8601 with offset. */
  date: string;
  caption: string;
  image: string | null;
  state: PostState;
  permalink: string | null;
  publishedAt: string | null;
  mediaUrl: string | null;
  /** The caption or picture was changed in the dashboard after the content job planned it. */
  edited: boolean;
  /** Still ahead of its time and not yet live, so it may be changed. */
  editable: boolean;
  /** Where the post stands on the client's other channels (Facebook Pages). */
  /** Added by hand in the dashboard rather than planned by the content job. */
  manual: boolean;
  /** Where a hand-made post goes ('instagram' and channel ids); null means every connected channel. */
  channels: string[] | null;
  /** Platforms with a caption and/or picture of their own; the main caption and picture stand for the others. */
  variants: Partial<Record<Platform, { caption?: string; image?: string }>>;
  crossposts: Crosspost[];
}

export interface Crosspost {
  platform: Platform;
  account: string;
  state: PostState;
  permalink: string | null;
}

export interface ChannelHealth {
  /** Set for channels that can be disconnected, e.g. "facebook:<page id>" or "google:<location id>". */
  id: string | null;
  platform: Platform;
  account: string | null;
  /** Profile picture link (temporary), if the platform gave one. */
  avatar: string | null;
  /** The clients whose posts go out through this channel. */
  brands: string[];
  /** Held back by a pause on this channel, on its client or on everything: posts are not sent to it. */
  paused: boolean;
  ok: boolean;
  error?: string;
  /** LinkedIn connections end on this date unless the member connects again. */
  expiresAt?: string;
}

/** What is paused: everything, whole clients, and single channels. A single post is skipped instead. */
export interface Pauses {
  all: boolean;
  brands: string[];
  channels: string[];
}

export const NO_PAUSES: Pauses = { all: false, brands: [], channels: [] };

export type CostPurpose = 'picture' | 'writing' | 'profile';
export const COST_PURPOSES: readonly CostPurpose[] = ['picture', 'writing', 'profile'];

/** What the AI cost for one client and one thing, in dollars (estimated). `post` is null for reading the website. */
export interface CostEntry {
  brand: string;
  post: string | null;
  purpose: CostPurpose;
  /** When the latest of these calls was made. */
  at: string;
  usd: number;
}

/** What to post, where and for how long, as a client carries it (see publisher/lib/clients.ts). */
export interface ClientPlanData {
  platforms: string[];
  startDate: string;
  durationDays: number;
  postsPerWeek?: number;
  weekdays?: string[];
  time: string;
  utcOffset: string;
  /** A weekly carousel: one posting day a week is a carousel instead of a single poster. */
  carousel?: true;
}

/** The days of the week a client's channels post on (mon to sun, in week order), as the publisher saves them. */
export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Weekday = (typeof WEEKDAYS)[number];
export type PostingDaysData = Partial<Record<Platform, Weekday[]>>;

/** The posting days of a client, skipping any channel or day that is not one. */
function postingDaysOf(value: unknown): PostingDaysData {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const days: PostingDaysData = {};
  for (const platform of PLATFORMS) {
    const list = (value as Record<string, unknown>)[platform];
    if (!Array.isArray(list)) continue;
    const chosen = WEEKDAYS.filter((d) => list.includes(d));
    if (chosen.length > 0) days[platform] = chosen;
  }
  return days;
}

/** What a customer chose for automatic posting: the channels, the safety window in hours, and who agreed and when (read only here: only the customer can change it). */
export interface AutoPostingData {
  channels: Platform[];
  safetyHours: number;
  consentBy: string;
  consentAt: string;
}

function autoPostingOf(value: unknown): AutoPostingData | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const a = value as Record<string, unknown>;
  const channels = PLATFORMS.filter((p) => Array.isArray(a['channels']) && a['channels'].includes(p));
  if (channels.length === 0 || typeof a['safetyHours'] !== 'number' || typeof a['consentBy'] !== 'string' || typeof a['consentAt'] !== 'string') return undefined;
  return { channels, safetyHours: a['safetyHours'], consentBy: a['consentBy'].slice(0, 80), consentAt: a['consentAt'].slice(0, 40) };
}

/** The plans of a client, skipping any entry that is not a plan. */
function plansOf(value: unknown): ClientPlanData[] {
  return Array.isArray(value) ? value.flatMap((v) => planData(v) ?? []) : [];
}

function planData(value: unknown): ClientPlanData | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const p = value as Record<string, unknown>;
  if (!Array.isArray(p['platforms']) || !p['platforms'].every((x) => typeof x === 'string') || typeof p['startDate'] !== 'string' || typeof p['durationDays'] !== 'number' || typeof p['time'] !== 'string' || typeof p['utcOffset'] !== 'string') return undefined;
  return { platforms: p['platforms'] as string[], startDate: p['startDate'], durationDays: p['durationDays'], time: p['time'], utcOffset: p['utcOffset'], ...(typeof p['postsPerWeek'] === 'number' ? { postsPerWeek: p['postsPerWeek'] } : {}), ...(Array.isArray(p['weekdays']) ? { weekdays: (p['weekdays'] as unknown[]).filter((d): d is string => typeof d === 'string') } : {}), ...(p['carousel'] === true ? { carousel: true as const } : {}) };
}

/** How many brands each customer of a product app may have: the default, one line per customer, and the latest changes (newest first). */
export interface BrandsStatus {
  defaultBrands: number;
  ceiling: number;
  /** The value that means no limit, or null from an older publisher that has none. */
  unlimited: number | null;
  customers: Array<{ product: string; group: string; name: string; brands: Array<{ name: string; archived: boolean }>; brandsAllowed: number; brandsUsed: number; brandsTotal: number; custom: boolean }>;
  log: Array<{ at: string; by: string; what: string; old: number | null; new: number | null }>;
}

export type AdAccountState = 'active' | 'disabled' | 'unsettled' | 'in-review' | 'closed' | 'other';
export type AdsSource = 'same-as-posting' | 'different-account' | 'ads-first';
export type PostingRelation = 'none' | 'same' | 'different' | 'unknown';

/** A client's paid-ads connection (never the saved login) and whether its ad account can run ads right now. Keep in step with publisher/lib/ads.ts. */
export interface AdsStatusData {
  brand: string;
  facebookUser: string;
  adAccountId: string;
  adAccountName: string;
  currency: string;
  adAccountState: AdAccountState;
  pageId: string;
  pageName: string;
  adAccounts: Array<{ id: string; name: string; currency: string; state: AdAccountState }>;
  pages: Array<{ id: string; name: string }>;
  whatsappConfirmed: boolean;
  source: AdsSource;
  connectedAt: string;
  tokenExpiresAt: string;
  /** How the ads login relates to the Facebook connected for posting right now (it can change after ads were connected). */
  posting: PostingRelation;
  ok: boolean;
  /** Whether Meta lists a payment method on the ad account; null when Meta did not say. */
  hasPaymentMethod: boolean | null;
  error?: string;
}

export type CampaignStateData = 'draft' | 'awaiting-approval' | 'approved' | 'created' | 'in-review' | 'delivering' | 'paused' | 'rejected' | 'completed' | 'error';
const CAMPAIGN_STATES_DATA: readonly CampaignStateData[] = ['draft', 'awaiting-approval', 'approved', 'created', 'in-review', 'delivering', 'paused', 'rejected', 'completed', 'error'];

/** One paid-ads campaign as the status feed shows it. Keep in step with CampaignView in publisher/lib/ads-service.ts. */
export interface CampaignData {
  id: string;
  /** Where the chats go. */
  goal: 'whatsapp' | 'messenger';
  brand: string;
  name: string;
  state: CampaignStateData;
  startDate: string;
  endDate: string;
  totalBudget: number;
  perDay: number;
  budgetNote: string | null;
  area: { name: string; radiusKm: number };
  ageMin: number;
  ageMax: number;
  ideas: Array<{ id: string; title: string; why: string }>;
  ads: Array<{ id: string; idea: string; headline: string; text: string; imageKey: string | null; imageUrl: string | null; enabled: boolean }>;
  approvedBy: string | null;
  approvedAt: string | null;
  problems: Array<{ where: string; message: string }>;
  policies: Array<{ adId: string; flags: Array<{ code: string; message: string }> }>;
  autopilot: 'starter' | 'smart';
  manualPause: boolean;
  onMeta: boolean;
  log: Array<{ at: string; by: string; what: string }>;
  results: { at: string; spend: number; chats: number; reach: number; impressions: number; perAd: Record<string, { spend: number; chats: number; clicks: number; impressions: number }> } | null;
  suggestions: Array<{ id: string; at: string; adId: string; message: string; state: 'open' | 'applied' | 'dismissed' }>;
  lastError: string | null;
}

export interface AdCampaignsData {
  campaigns: CampaignData[];
  monthlyCaps: Record<string, number>;
  pausedAll: boolean;
}

const str = (v: unknown): v is string => typeof v === 'string';
const rec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** The campaigns part of the status, read leniently: a campaign that is odd is left out and never stops the rest of the status from loading. */
function campaignsOf(raw: unknown): AdCampaignsData | null {
  if (!rec(raw)) return null;
  const campaigns = arr(raw['campaigns']).flatMap((item): CampaignData[] => {
    if (!rec(item)) return [];
    const state = CAMPAIGN_STATES_DATA.find((x) => x === item['state']);
    const area = rec(item['area']) ? item['area'] : null;
    if (!state || !area || !str(item['id']) || !str(item['brand']) || !str(item['name']) || !str(item['startDate']) || !str(item['endDate']) || typeof item['totalBudget'] !== 'number' || !str(area['name']) || typeof area['radiusKm'] !== 'number') return [];
    const results = rec(item['results']) && str(item['results']['at']) ? item['results'] : null;
    const perAd: Record<string, { spend: number; chats: number; clicks: number; impressions: number }> = {};
    if (results && rec(results['perAd'])) for (const [k, v] of Object.entries(results['perAd'])) if (rec(v)) perAd[k] = { spend: Number(v['spend']) || 0, chats: Number(v['chats']) || 0, clicks: Number(v['clicks']) || 0, impressions: Number(v['impressions']) || 0 };
    const meta = rec(item['meta']) ? item['meta'] : {};
    return [{
      id: item['id'], goal: item['goal'] === 'messenger' ? 'messenger' : 'whatsapp', brand: item['brand'], name: item['name'], state, startDate: item['startDate'], endDate: item['endDate'], totalBudget: item['totalBudget'],
      perDay: typeof item['perDay'] === 'number' ? item['perDay'] : 0, budgetNote: str(item['budgetNote']) ? item['budgetNote'] : null,
      area: { name: area['name'], radiusKm: area['radiusKm'] }, ageMin: Number(item['ageMin']) || 18, ageMax: Number(item['ageMax']) || 65,
      ideas: arr(item['ideas']).flatMap((i) => (rec(i) && str(i['id']) && str(i['title']) && str(i['why']) ? [{ id: i['id'], title: i['title'], why: i['why'] }] : [])),
      ads: arr(item['ads']).flatMap((a) => (rec(a) && str(a['id']) && str(a['idea']) && str(a['headline']) && str(a['text']) ? [{ id: a['id'], idea: a['idea'], headline: a['headline'], text: a['text'], imageKey: str(a['imageKey']) ? a['imageKey'] : null, imageUrl: str(a['imageUrl']) && a['imageUrl'] ? a['imageUrl'] : null, enabled: a['enabled'] === true }] : [])),
      approvedBy: str(item['approvedBy']) ? item['approvedBy'] : null, approvedAt: str(item['approvedAt']) ? item['approvedAt'] : null,
      problems: arr(item['problems']).flatMap((p) => (rec(p) && str(p['where']) && str(p['message']) ? [{ where: p['where'], message: p['message'] }] : [])),
      policies: arr(item['policies']).flatMap((p) => (rec(p) && str(p['adId']) ? [{ adId: p['adId'], flags: arr(p['flags']).flatMap((f) => (rec(f) && str(f['code']) && str(f['message']) ? [{ code: f['code'], message: f['message'] }] : [])) }] : [])),
      autopilot: item['autopilot'] === 'smart' ? 'smart' : 'starter', manualPause: item['manualPause'] === true, // The page reads this feed after the server already read it once, and by then `meta` is gone and only `onMeta` is left.
      onMeta: item['onMeta'] === true || str(meta['campaignId']),
      log: arr(item['log']).flatMap((l) => (rec(l) && str(l['at']) && str(l['by']) && str(l['what']) ? [{ at: l['at'], by: l['by'], what: l['what'] }] : [])).slice(-30),
      results: results ? { at: results['at'] as string, spend: Number(results['spend']) || 0, chats: Number(results['chats']) || 0, reach: Number(results['reach']) || 0, impressions: Number(results['impressions']) || 0, perAd } : null,
      suggestions: arr(item['suggestions']).flatMap((s) => (rec(s) && str(s['id']) && str(s['at']) && str(s['adId']) && str(s['message']) && (s['state'] === 'open' || s['state'] === 'applied' || s['state'] === 'dismissed') ? [{ id: s['id'], at: s['at'], adId: s['adId'], message: s['message'], state: s['state'] }] : [])),
      lastError: str(item['lastError']) && item['lastError'] ? item['lastError'] : null,
    }];
  });
  const caps: Record<string, number> = {};
  if (rec(raw['monthlyCaps'])) for (const [k, v] of Object.entries(raw['monthlyCaps'])) if (typeof v === 'number' && v > 0) caps[k] = v;
  return { campaigns, monthlyCaps: caps, pausedAll: raw['pausedAll'] === true };
}

const AD_STATES: readonly AdAccountState[] = ['active', 'disabled', 'unsettled', 'in-review', 'closed', 'other'];
const AD_SOURCES: readonly AdsSource[] = ['same-as-posting', 'different-account', 'ads-first'];

/** The ads part of the status, read leniently: an entry that is odd is left out and never stops the rest of the status from loading. */
function adsOf(raw: unknown): AdsStatusData[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): AdsStatusData[] => {
    if (typeof item !== 'object' || item === null) return [];
    const e = item as Record<string, unknown>;
    const strings = ['brand', 'facebookUser', 'adAccountId', 'adAccountName', 'currency', 'pageId', 'pageName', 'connectedAt', 'tokenExpiresAt'] as const;
    if (strings.some((k) => typeof e[k] !== 'string')) return [];
    const state = AD_STATES.find((x) => x === e['adAccountState']);
    const source = AD_SOURCES.find((x) => x === e['source']);
    if (!state || !source || !Array.isArray(e['adAccounts']) || !Array.isArray(e['pages'])) return [];
    const accounts = e['adAccounts'].flatMap((a): AdsStatusData['adAccounts'] => {
      const r = a as Record<string, unknown> | null;
      const accountState = AD_STATES.find((x) => x === r?.['state']);
      return r && typeof r['id'] === 'string' && typeof r['name'] === 'string' && typeof r['currency'] === 'string' && accountState ? [{ id: r['id'], name: r['name'], currency: r['currency'], state: accountState }] : [];
    });
    const pages = e['pages'].flatMap((p): AdsStatusData['pages'] => {
      const r = p as Record<string, unknown> | null;
      return r && typeof r['id'] === 'string' && typeof r['name'] === 'string' ? [{ id: r['id'], name: r['name'] }] : [];
    });
    return [{
      brand: e['brand'] as string, facebookUser: e['facebookUser'] as string, adAccountId: e['adAccountId'] as string, adAccountName: e['adAccountName'] as string, currency: e['currency'] as string,
      adAccountState: state, pageId: e['pageId'] as string, pageName: e['pageName'] as string, adAccounts: accounts, pages, whatsappConfirmed: e['whatsappConfirmed'] === true, source,
      connectedAt: e['connectedAt'] as string, tokenExpiresAt: e['tokenExpiresAt'] as string, ok: e['ok'] === true,
      posting: e['posting'] === 'same' || e['posting'] === 'different' || e['posting'] === 'unknown' ? e['posting'] : 'none',
      hasPaymentMethod: typeof e['hasPaymentMethod'] === 'boolean' ? e['hasPaymentMethod'] : null,
      ...(typeof e['error'] === 'string' && e['error'] ? { error: e['error'] } : {}),
    }];
  });
}

export interface StatusResponse {
  generatedAt: string;
  pauses: Pauses;
  channels: ChannelHealth[];
  posts: StatusPost[];
  /** `added`: a client added in the dashboard, with no planned posts yet; it can be removed. */
  runway: Array<{ brand: string; postsLeft: number; added?: true; name?: string; product?: string; website?: string; plans?: ClientPlanData[]; weeklyLimit?: number; requireAuthenticLogo?: true; approvalMode?: 'manual' | 'auto'; spendCapUsd?: number; postingDays?: PostingDaysData; autoPosting?: AutoPostingData }>;
  costs: CostEntry[];
  /** Missing when the publisher could not read it; the rest of the status still loads. */
  brands?: BrandsStatus;
  /** Paid-ads connections, one per client that has one. Missing or empty when there are none. */
  ads?: AdsStatusData[];
  /** Paid-ads campaigns, the monthly caps and the pause-everything switch. Missing when the publisher could not read them. */
  adCampaigns?: AdCampaignsData;
}

const wholeOrNull = (value: unknown): number | null => (typeof value === 'number' && Number.isInteger(value) ? value : null);

/** The brands part of the status, read leniently: a part that is missing or odd is left out and never stops the rest of the status from loading. */
function brandsOf(raw: unknown): BrandsStatus | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const defaultBrands = wholeOrNull(r['defaultBrands']);
  const ceiling = wholeOrNull(r['ceiling']);
  if (defaultBrands === null || ceiling === null || !Array.isArray(r['customers'])) return null;
  const customers = r['customers'].flatMap((c): BrandsStatus['customers'] => {
    if (typeof c !== 'object' || c === null) return [];
    const e = c as Record<string, unknown>;
    const allowed = wholeOrNull(e['brandsAllowed']);
    const used = wholeOrNull(e['brandsUsed']);
    const total = wholeOrNull(e['brandsTotal']);
    if (typeof e['product'] !== 'string' || typeof e['group'] !== 'string' || typeof e['name'] !== 'string' || allowed === null || used === null || total === null) return [];
    // An older publisher does not list the brands.
    const brands = (Array.isArray(e['brands']) ? e['brands'] : []).flatMap((b: unknown): Array<{ name: string; archived: boolean }> => {
      const one = b as { name?: unknown; archived?: unknown } | null;
      return typeof one?.name === 'string' ? [{ name: one.name, archived: one.archived === true }] : [];
    });
    return [{ product: e['product'], group: e['group'], name: e['name'], brands, brandsAllowed: allowed, brandsUsed: used, brandsTotal: total, custom: e['custom'] === true }];
  });
  const log = (Array.isArray(r['log']) ? r['log'] : []).flatMap((l): BrandsStatus['log'] => {
    if (typeof l !== 'object' || l === null) return [];
    const e = l as Record<string, unknown>;
    return typeof e['at'] === 'string' && typeof e['by'] === 'string' && typeof e['what'] === 'string' ? [{ at: e['at'], by: e['by'], what: e['what'], old: wholeOrNull(e['old']), new: wholeOrNull(e['new']) }] : [];
  });
  return { defaultBrands, ceiling, unlimited: wholeOrNull(r['unlimited']), customers, log };
}

export class StatusParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StatusParseError';
  }
}

function record(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new StatusParseError(`${where} must be an object`);
  }
  return value as Record<string, unknown>;
}

function text(obj: Record<string, unknown>, key: string, where: string): string {
  const value = obj[key];
  if (typeof value !== 'string') throw new StatusParseError(`${where}.${key} must be a string`);
  return value;
}

function textOrNull(obj: Record<string, unknown>, key: string, where: string): string | null {
  const value = obj[key];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new StatusParseError(`${where}.${key} must be a string or null`);
  return value;
}

function list(value: unknown, where: string): unknown[] {
  if (!Array.isArray(value)) throw new StatusParseError(`${where} must be an array`);
  return value;
}

function oneOf<T extends string>(value: string, allowed: readonly T[], where: string): T {
  const found = allowed.find((candidate) => candidate === value);
  if (!found) throw new StatusParseError(`${where} must be one of ${allowed.join(', ')}`);
  return found;
}

function variantsOf(raw: unknown): StatusPost['variants'] {
  const result: StatusPost['variants'] = {};
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return result;
  for (const platform of PLATFORMS) {
    const value = (raw as Record<string, unknown>)[platform];
    if (typeof value !== 'object' || value === null) continue;
    const { caption, image } = value as Record<string, unknown>;
    const own = { ...(typeof caption === 'string' ? { caption } : {}), ...(typeof image === 'string' ? { image } : {}) };
    if (Object.keys(own).length > 0) result[platform] = own;
  }
  return result;
}

export function parseStatus(raw: unknown): StatusResponse {
  const root = record(raw, 'status');
  const generatedAt = text(root, 'generatedAt', 'status');
  if (Number.isNaN(Date.parse(generatedAt))) throw new StatusParseError('status.generatedAt is not a date');

  const channels = list(root['channels'], 'status.channels').map((item, i): ChannelHealth => {
    const where = `channels[${i}]`;
    const channel = record(item, where);
    const error = textOrNull(channel, 'error', where);
    const expiresAt = textOrNull(channel, 'expiresAt', where);
    if (expiresAt && Number.isNaN(Date.parse(expiresAt))) throw new StatusParseError(`${where}.expiresAt is not a date`);
    return {
      id: textOrNull(channel, 'id', where),
      platform: oneOf(text(channel, 'platform', where), PLATFORMS, `${where}.platform`),
      account: textOrNull(channel, 'account', where),
      avatar: textOrNull(channel, 'avatar', where),
      brands: list(channel['brands'], `${where}.brands`).map((brand, j) => {
        if (typeof brand !== 'string') throw new StatusParseError(`${where}.brands[${j}] must be a string`);
        return brand;
      }),
      paused: channel['paused'] === true,
      ok: channel['ok'] === true,
      ...(error ? { error } : {}),
      ...(expiresAt ? { expiresAt } : {}),
    };
  });

  const posts = list(root['posts'], 'status.posts').map((item, i): StatusPost => {
    const where = `posts[${i}]`;
    const post = record(item, where);
    const date = text(post, 'date', where);
    if (Number.isNaN(Date.parse(date))) throw new StatusParseError(`${where}.date is not a date`);
    return {
      id: text(post, 'id', where),
      brand: text(post, 'brand', where),
      platform: oneOf(text(post, 'platform', where), PLATFORMS, `${where}.platform`),
      date,
      caption: text(post, 'caption', where),
      image: textOrNull(post, 'image', where),
      state: oneOf(text(post, 'state', where), POST_STATES, `${where}.state`),
      permalink: textOrNull(post, 'permalink', where),
      publishedAt: textOrNull(post, 'publishedAt', where),
      mediaUrl: textOrNull(post, 'mediaUrl', where),
      edited: post['edited'] === true,
      editable: post['editable'] === true,
      manual: post['manual'] === true,
      channels: Array.isArray(post['channels']) ? post['channels'].filter((c): c is string => typeof c === 'string') : null,
      variants: variantsOf(post['variants']),
      crossposts: list(post['crossposts'] ?? [], `${where}.crossposts`).map((entry, j): Crosspost => {
        const w = `${where}.crossposts[${j}]`;
        const c = record(entry, w);
        return {
          platform: oneOf(text(c, 'platform', w), PLATFORMS, `${w}.platform`),
          account: text(c, 'account', w),
          state: oneOf(text(c, 'state', w), POST_STATES, `${w}.state`),
          permalink: textOrNull(c, 'permalink', w),
        };
      }),
    };
  });

  const runway = list(root['runway'], 'status.runway').map((item, i) => {
    const where = `runway[${i}]`;
    const entry = record(item, where);
    const postsLeft = entry['postsLeft'];
    if (typeof postsLeft !== 'number' || !Number.isInteger(postsLeft) || postsLeft < 0) {
      throw new StatusParseError(`${where}.postsLeft must be a whole number`);
    }
    return { brand: text(entry, 'brand', where), postsLeft, ...(entry['added'] === true ? { added: true as const } : {}), ...(typeof entry['name'] === 'string' ? { name: entry['name'] } : {}), ...(typeof entry['product'] === 'string' ? { product: entry['product'] } : {}), ...(typeof entry['website'] === 'string' ? { website: entry['website'] } : {}), ...(plansOf(entry['plans']).length > 0 ? { plans: plansOf(entry['plans']) } : {}), ...(entry['requireAuthenticLogo'] === true ? { requireAuthenticLogo: true as const } : {}), ...(entry['approvalMode'] === 'auto' ? { approvalMode: 'auto' as const } : entry['approvalMode'] === 'manual' ? { approvalMode: 'manual' as const } : {}), ...(typeof entry['spendCapUsd'] === 'number' && Number.isFinite(entry['spendCapUsd']) && entry['spendCapUsd'] > 0 ? { spendCapUsd: entry['spendCapUsd'] } : {}), ...(typeof entry['weeklyLimit'] === 'number' && Number.isInteger(entry['weeklyLimit']) && entry['weeklyLimit'] >= 1 && entry['weeklyLimit'] <= 7 ? { weeklyLimit: entry['weeklyLimit'] } : {}), ...(Object.keys(postingDaysOf(entry['postingDays'])).length > 0 ? { postingDays: postingDaysOf(entry['postingDays']) } : {}), ...(autoPostingOf(entry['autoPosting']) ? { autoPosting: autoPostingOf(entry['autoPosting']) as AutoPostingData } : {}) };
  });

  const pauseRoot = root['pauses'] === undefined ? {} : record(root['pauses'], 'status.pauses');
  const names = (key: string): string[] => (Array.isArray(pauseRoot[key]) ? (pauseRoot[key] as unknown[]).filter((v): v is string => typeof v === 'string') : []);
  const pauses: Pauses = { all: pauseRoot['all'] === true, brands: names('brands'), channels: names('channels') };

  
  const costs = list(root['costs'] ?? [], 'status.costs').map((item, i): CostEntry => {
    const where = `costs[${i}]`;
    const entry = record(item, where);
    const at = text(entry, 'at', where);
    if (Number.isNaN(Date.parse(at))) throw new StatusParseError(`${where}.at is not a date`);
    const usd = entry['usd'];
    if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0) throw new StatusParseError(`${where}.usd must be zero or more`);
    return { brand: text(entry, 'brand', where), post: textOrNull(entry, 'post', where), purpose: oneOf(text(entry, 'purpose', where), COST_PURPOSES, `${where}.purpose`), at, usd };
  });

  const brands = brandsOf(root['brands']);
  const ads = adsOf(root['ads']);
  const adCampaigns = campaignsOf(root['adCampaigns']);
  return { generatedAt, pauses, channels, posts, runway, costs, ...(brands ? { brands } : {}), ...(ads.length > 0 ? { ads } : {}), ...(adCampaigns ? { adCampaigns } : {}) };
}
