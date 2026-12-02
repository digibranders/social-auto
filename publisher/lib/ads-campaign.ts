import { createHash, randomBytes } from 'node:crypto';
import type { AdsConnection } from './ads.js';
import { MAX_HEADLINE, MAX_TEXT, policyFlags, type PolicyFlag } from './ads-policy.js';

/**
 * A paid-ads campaign for one client, from draft to finished. Everything here is plain data and pure rules: nothing
 * talks to Meta (lib/ads-meta.ts does) and nothing spends money by itself. A campaign only reaches Meta after a person
 * approved the exact version that is sent; any change after that clears the approval.
 */

export type CampaignState =
  | 'draft' // being written
  | 'awaiting-approval' // checked and waiting for a person
  | 'approved' // a person approved this exact version
  | 'created' // made on Meta, paused
  | 'in-review' // set live; Meta is checking the ads
  | 'delivering' // Meta is showing the ads
  | 'paused' // paused by a person, the pause-everything switch, or a safety rule
  | 'rejected' // Meta rejected the ads
  | 'completed' // the end date passed or the total was spent
  | 'error'; // something failed; see lastError

export const CAMPAIGN_STATES: readonly CampaignState[] = ['draft', 'awaiting-approval', 'approved', 'created', 'in-review', 'delivering', 'paused', 'rejected', 'completed', 'error'];

/** States in which the campaign counts against the client's monthly cap: money may be, or may soon be, spent. */
export const COUNTS_AGAINST_CAP: readonly CampaignState[] = ['approved', 'created', 'in-review', 'delivering', 'paused', 'rejected', 'completed'];

/** States in which something exists on Meta that could deliver. */
export const LIVE_ON_META: readonly CampaignState[] = ['in-review', 'delivering'];

export interface AdIdea {
  id: string;
  title: string;
  /** Why this idea fits the business, from what the website says. */
  why: string;
}

export interface AdCreative {
  id: string;
  /** The idea it tests. */
  idea: string;
  headline: string;
  text: string;
  /** The picture in the store (a 1:1 JPG), served from /api/edited-image?k=<key>; null until one is chosen. */
  imageKey: string | null;
  enabled: boolean;
}

export interface CampaignArea {
  /** The place as the person typed it, e.g. "Pune". */
  name: string;
  /** Meta's key for that city, found when the plan is made; null until then. */
  metaKey: string | null;
  radiusKm: number;
}

export interface MetaIds {
  campaignId?: string;
  adSetId?: string;
  /** Our ad id to Meta's. */
  creatives: Record<string, string>;
  ads: Record<string, string>;
}

export interface CampaignLogEntry {
  at: string;
  by: string;
  what: string;
}

/** What the system noticed and proposes. With autopilot "starter" a person decides; with "smart" a clear case may be applied by itself. */
export interface Suggestion {
  id: string;
  at: string;
  kind: 'pause-ad';
  adId: string;
  message: string;
  state: 'open' | 'applied' | 'dismissed';
}

/** The latest numbers read from Meta for the campaign's dates. */
export interface Results {
  at: string;
  spend: number;
  chats: number;
  reach: number;
  impressions: number;
  perAd: Record<string, { spend: number; chats: number; clicks: number; impressions: number }>;
}

export type AdGoal = 'whatsapp' | 'messenger';
export const AD_GOALS: readonly AdGoal[] = ['whatsapp', 'messenger'];

export interface Campaign {
  id: string;
  brand: string;
  name: string;
  /** Only WhatsApp chats for now. */
  /** Where the chats go: a WhatsApp chat (the Page needs a linked WhatsApp Business account) or a Messenger chat (the Page is enough). */
  goal: AdGoal;
  state: CampaignState;
  createdAt: string;
  updatedAt: string;
  area: CampaignArea;
  ageMin: number;
  ageMax: number;
  /** The most this campaign may spend in total, in rupees. Sent to Meta as a lifetime budget with an end date, so it is a real ceiling. */
  totalBudget: number;
  /** YYYY-MM-DD in India time; the campaign runs from the start of this day to the end of the end day. */
  startDate: string;
  endDate: string;
  ideas: AdIdea[];
  ads: AdCreative[];
  approval: { at: string; by: string; fingerprint: string } | null;
  meta: MetaIds;
  /** starter: the system only suggests changes. smart: it may also pause clearly losing ads on its own. */
  autopilot: 'starter' | 'smart';
  /** Set when a person paused it by hand: nothing may switch it on again except a person. */
  manualPause: boolean;
  log: CampaignLogEntry[];
  results?: Results;
  suggestions: Suggestion[];
  /** Alerts already sent for this campaign (kind:detail), so one problem is reported once. */
  alerted: string[];
  lastError?: string;
}

export interface AdsCampaignFile {
  campaigns: Campaign[];
  /** Per client: the most all campaigns together may spend in a calendar month, in rupees. Nothing can be approved until it is set. */
  monthlyCaps: Record<string, number>;
  /** The pause-everything switch: while true nothing is created, switched on, or raised. */
  pausedAll: boolean;
}

export const EMPTY_ADS_CAMPAIGNS: AdsCampaignFile = { campaigns: [], monthlyCaps: {}, pausedAll: false };

export class CampaignError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status = 400, code = 'INVALID_REQUEST') {
    super(message);
    this.name = 'CampaignError';
    this.status = status;
    this.code = code;
  }
}

export const MIN_TOTAL_BUDGET = 500;
export const MAX_DAYS = 31;
export const MAX_ADS = 6;
/** Meta's limits for a city: 10 to 50 miles. A smaller radius is refused when the ad set is made. */
export const MIN_RADIUS_KM = 17;
export const MAX_RADIUS_KM = 80;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const IST_MS = 5.5 * 3_600_000;

/** Today's date in India. */
export const istDay = (now: number): string => new Date(now + IST_MS).toISOString().slice(0, 10);

const dayNumber = (day: string): number => Date.parse(`${day}T00:00:00Z`) / DAY_MS;
/** Whole days from `from` to `to` (both YYYY-MM-DD). */
export const daysBetween = (from: string, to: string): number => Math.round(dayNumber(to) - dayNumber(from));

/** The start and end of the campaign as Meta wants them: from the first moment of the start day to the last of the end day, India time. */
export const toIsoWindow = (startDate: string, endDate: string): { start: string; end: string } => ({ start: `${startDate}T00:00:00+05:30`, end: `${endDate}T23:59:59+05:30` });

export const newCampaignId = (): string => `cmp-${randomBytes(6).toString('hex')}`;
export const newAdId = (): string => `ad-${randomBytes(4).toString('hex')}`;

export function parseCampaignFile(raw: unknown): AdsCampaignFile {
  if (typeof raw !== 'object' || raw === null || !Array.isArray((raw as { campaigns?: unknown }).campaigns)) throw new Error('ads campaigns file must contain a "campaigns" array');
  const o = raw as { campaigns: Array<Record<string, unknown>>; monthlyCaps?: unknown; pausedAll?: unknown };
  const campaigns = o.campaigns.map((c, i): Campaign => {
    for (const key of ['id', 'brand', 'name', 'state', 'createdAt', 'updatedAt', 'startDate', 'endDate', 'autopilot'] as const) {
      if (typeof c[key] !== 'string' || !c[key]) throw new Error(`campaigns[${i}].${key} must be a non-empty string`);
    }
    if (!(CAMPAIGN_STATES as readonly string[]).includes(c['state'] as string)) throw new Error(`campaigns[${i}].state is not known`);
    if (typeof c['totalBudget'] !== 'number' || !Number.isFinite(c['totalBudget'])) throw new Error(`campaigns[${i}].totalBudget must be a number`);
    if (!Array.isArray(c['ads']) || !Array.isArray(c['ideas']) || !Array.isArray(c['log'])) throw new Error(`campaigns[${i}] needs ads, ideas and log lists`);
    if (typeof c['area'] !== 'object' || c['area'] === null || typeof c['meta'] !== 'object' || c['meta'] === null) throw new Error(`campaigns[${i}] needs area and meta`);
    return { ...c, suggestions: Array.isArray(c['suggestions']) ? c['suggestions'] : [], alerted: Array.isArray(c['alerted']) ? c['alerted'] : [] } as unknown as Campaign;
  });
  const caps = typeof o.monthlyCaps === 'object' && o.monthlyCaps !== null && !Array.isArray(o.monthlyCaps) ? (o.monthlyCaps as Record<string, unknown>) : {};
  const monthlyCaps = Object.fromEntries(Object.entries(caps).flatMap(([k, v]) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? [[k, v]] : [])));
  return { campaigns, monthlyCaps, pausedAll: o.pausedAll === true };
}

export const campaignOf = (file: AdsCampaignFile, brand: string, id: string): Campaign | undefined => file.campaigns.find((c) => c.brand === brand && c.id === id);

export const withCampaign = (file: AdsCampaignFile, next: Campaign): AdsCampaignFile => ({ ...file, campaigns: file.campaigns.map((c) => (c.id === next.id ? next : c)) });

export const logged = (campaign: Campaign, by: string, what: string, now: number): Campaign => ({ ...campaign, updatedAt: new Date(now).toISOString(), log: [...campaign.log, { at: new Date(now).toISOString(), by, what }].slice(-200) });

// ---- Money --------------------------------------------------------------------------------------------------

const monthOf = (day: string): string => day.slice(0, 7);

/** What the client's campaigns together may still spend in the month of `day`, given the cap; ignores the campaign being checked. */
export function capLeft(file: AdsCampaignFile, brand: string, day: string, exceptId?: string): { cap: number; committed: number; left: number } {
  const cap = file.monthlyCaps[brand] ?? 0;
  const committed = file.campaigns.filter((c) => c.brand === brand && c.id !== exceptId && COUNTS_AGAINST_CAP.includes(c.state) && monthOf(c.startDate) === monthOf(day)).reduce((sum, c) => sum + c.totalBudget, 0);
  return { cap, committed, left: Math.max(0, cap - committed) };
}

/** Roughly what the campaign spends a day, and a plain note when that is too little for Meta to learn from. */
export function budgetNote(totalBudget: number, startDate: string, endDate: string): { perDay: number; note: string | null } {
  const days = Math.max(1, daysBetween(startDate, endDate) + 1);
  const perDay = Math.round(totalBudget / days);
  return { perDay, note: perDay < 300 ? `About ₹${perDay} a day is little for Meta to learn from. Chats will cost more and results will be uneven. Aim for ₹300 a day or more.` : null };
}

// ---- Checking -----------------------------------------------------------------------------------------------

export interface Problem {
  /** Where it is wrong, e.g. "budget" or "ad ad-1234". */
  where: string;
  message: string;
}

export interface AdPolicy {
  adId: string;
  flags: PolicyFlag[];
}

/** The ad words checked against the policy list: only enabled ads matter for sending. */
export const adPolicies = (campaign: Campaign): AdPolicy[] => campaign.ads.map((ad) => ({ adId: ad.id, flags: policyFlags(ad.headline, ad.text) }));

/**
 * Everything that must be true before a campaign may be approved or sent. A list of plain problems; empty means ready.
 * `connection` is the client's ads connection; `file` is read for the monthly cap.
 */
export function problemsOf(campaign: Campaign, context: { connection: AdsConnection | undefined; file: AdsCampaignFile; now: number }): Problem[] {
  const out: Problem[] = [];
  const { connection, file, now } = context;
  if (!campaign.name.trim()) out.push({ where: 'name', message: 'Give the campaign a name.' });
  if (!campaign.area.name.trim()) out.push({ where: 'area', message: 'Say where the ads should be shown.' });
  if (!(campaign.area.radiusKm >= MIN_RADIUS_KM && campaign.area.radiusKm <= MAX_RADIUS_KM)) out.push({ where: 'area', message: `The radius must be between ${MIN_RADIUS_KM} and ${MAX_RADIUS_KM} km.` });
  if (!(Number.isInteger(campaign.ageMin) && Number.isInteger(campaign.ageMax) && campaign.ageMin >= 18 && campaign.ageMax <= 65 && campaign.ageMin <= campaign.ageMax)) out.push({ where: 'ages', message: 'Ages must be whole numbers from 18 to 65, the first not above the second.' });
  if (!DAY.test(campaign.startDate) || !DAY.test(campaign.endDate)) {
    out.push({ where: 'dates', message: 'Choose the start and end day.' });
  } else {
    const length = daysBetween(campaign.startDate, campaign.endDate) + 1;
    if (campaign.startDate < istDay(now)) out.push({ where: 'dates', message: 'The start day has already passed.' });
    if (length < 1) out.push({ where: 'dates', message: 'The end day is before the start day.' });
    if (length > MAX_DAYS) out.push({ where: 'dates', message: `A campaign runs at most ${MAX_DAYS} days. Make a new one to continue.` });
  }
  if (!(campaign.totalBudget >= MIN_TOTAL_BUDGET)) out.push({ where: 'budget', message: `The total budget must be at least ₹${MIN_TOTAL_BUDGET}.` });
  else if (DAY.test(campaign.startDate)) {
    const money = capLeft(file, campaign.brand, campaign.startDate, campaign.id);
    if (money.cap <= 0) out.push({ where: 'budget', message: 'Set this client\'s monthly spending cap first. Nothing can be approved without one.' });
    else if (campaign.totalBudget > money.left) out.push({ where: 'budget', message: `This would pass the monthly cap: ₹${money.cap} cap, ₹${money.committed} already planned, ₹${money.left} left.` });
  }
  const enabled = campaign.ads.filter((a) => a.enabled);
  if (enabled.length === 0) out.push({ where: 'ads', message: 'Switch on at least one ad.' });
  if (enabled.length > MAX_ADS) out.push({ where: 'ads', message: `At most ${MAX_ADS} ads.` });
  for (const ad of enabled) {
    if (!ad.imageKey) out.push({ where: `ad ${ad.id}`, message: 'This ad has no picture.' });
    for (const flag of policyFlags(ad.headline, ad.text)) out.push({ where: `ad ${ad.id}`, message: flag.message });
  }
  if (!connection) {
    out.push({ where: 'connection', message: 'Connect the client\'s paid ads first.' });
  } else {
    const account = connection.adAccounts.find((a) => a.id === connection.adAccountId);
    if (!account || account.state !== 'active') out.push({ where: 'connection', message: 'The ad account is not active.' });
    if (account && account.currency !== 'INR') out.push({ where: 'connection', message: 'Only ad accounts in rupees (INR) are supported for now.' });
    if (campaign.goal === 'whatsapp' && !connection.whatsappConfirmed) out.push({ where: 'connection', message: 'Confirm that the WhatsApp number is linked to the Page.' });
  }
  if (file.pausedAll) out.push({ where: 'switch', message: 'Everything is paused, so nothing can be approved or sent.' });
  return out;
}

// ---- Approval -------------------------------------------------------------------------------------------------

/**
 * A fingerprint of exactly what would be sent to Meta: where, who, how much, when, and each switched-on ad's words and picture, plus the
 * ad account and Page it would go to. Approval is for this fingerprint only; change anything and it no longer matches.
 */
export function fingerprintOf(campaign: Campaign, connection: Pick<AdsConnection, 'adAccountId' | 'pageId'> | undefined): string {
  const sent = {
    name: campaign.name,
    area: { name: campaign.area.name, key: campaign.area.metaKey, km: campaign.area.radiusKm },
    ages: [campaign.ageMin, campaign.ageMax],
    goal: campaign.goal,
    budget: campaign.totalBudget,
    dates: [campaign.startDate, campaign.endDate],
    account: connection?.adAccountId ?? null,
    page: connection?.pageId ?? null,
    ads: campaign.ads.filter((a) => a.enabled).map((a) => [a.id, a.headline, a.text, a.imageKey]),
  };
  return createHash('sha256').update(JSON.stringify(sent)).digest('hex');
}

/** Whether the approval still covers what would be sent now. */
export const approvalHolds = (campaign: Campaign, connection: Pick<AdsConnection, 'adAccountId' | 'pageId'> | undefined): boolean =>
  campaign.approval !== null && campaign.approval.fingerprint === fingerprintOf(campaign, connection);

/** Approves the campaign as it is now. Refused while any problem remains, so an approval always means "ready to send". */
export function approve(campaign: Campaign, by: string, context: { connection: AdsConnection | undefined; file: AdsCampaignFile; now: number }): Campaign {
  if (campaign.state !== 'draft' && campaign.state !== 'awaiting-approval') throw new CampaignError('Only a campaign that has not been sent can be approved.', 409, 'CONFLICT');
  const problems = problemsOf(campaign, context);
  if (problems.length > 0) throw new CampaignError(`It is not ready: ${problems[0]?.message}`, 422, 'NOT_READY');
  const at = new Date(context.now).toISOString();
  return logged({ ...campaign, state: 'approved', approval: { at, by, fingerprint: fingerprintOf(campaign, context.connection) } }, by, 'Approved to be sent to Meta, paused first', context.now);
}

/** Takes an approval back (or lets an edit do it): the campaign goes back to a draft. */
export function withdraw(campaign: Campaign, by: string, now: number, why: string): Campaign {
  if (!['approved', 'awaiting-approval'].includes(campaign.state)) return campaign;
  return logged({ ...campaign, state: 'draft', approval: null }, by, why, now);
}

export const TEXT_LIMITS = { headline: MAX_HEADLINE, text: MAX_TEXT } as const;
