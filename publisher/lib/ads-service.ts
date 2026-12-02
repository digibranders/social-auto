import { imagePathFor } from './overrides.js';
import { adsFor, adsToken, type AdsConnection } from './ads.js';
import {
  approve,
  budgetNote,
  CampaignError,
  campaignOf,
  istDay,
  logged,
  newAdId,
  newCampaignId,
  problemsOf,
  withCampaign,
  withdraw,
  type AdsCampaignFile,
  type Campaign,
  type Problem,
  type AdGoal,
} from './ads-campaign.js';
import { createOnMeta, discardOnMeta, pauseOnMeta, switchOn, type LaunchContext } from './ads-launch.js';
import * as meta from './ads-meta.js';
import { makeDraft, type Brief } from './ads-plan.js';
import { policyFlags, type PolicyFlag } from './ads-policy.js';
import { watch, type Alert } from './ads-watch.js';
import { parseKey } from './crypto.js';
import { loadAds, loadAdsCampaigns, loadImage, saveAdsCampaigns } from './store.js';

/**
 * What staff do with paid-ads campaigns, one function per action. Each loads what it needs, checks the rules in lib/ads-campaign.ts, calls
 * Meta only through lib/ads-launch.ts or lib/ads-meta.ts, and saves. Called by the dashboard's server (api/_connect/ads-campaigns.ts) and by the timer.
 */

const BY = 'staff';

async function bytesOf(key: string): Promise<Uint8Array | null> {
  const stream = await loadImage(key);
  return stream ? new Uint8Array(await new Response(stream).arrayBuffer()) : null;
}

async function connectionOf(brand: string): Promise<{ connection: AdsConnection; token: string }> {
  const { file } = await loadAds();
  const connection = adsFor(file, brand);
  if (!connection) throw new CampaignError('Connect the client\'s paid ads first.', 409, 'NO_ADS_CONNECTION');
  return { connection, token: adsToken(connection, parseKey(process.env['CHANNEL_KEY'])) };
}

/** Changes one campaign under the latest file, retrying once if someone else saved in between. */
async function mutate(brand: string, id: string, change: (campaign: Campaign, file: AdsCampaignFile) => Campaign | Promise<Campaign>): Promise<Campaign> {
  for (let attempt = 0; ; attempt += 1) {
    const { file, etag } = await loadAdsCampaigns();
    const current = campaignOf(file, brand, id);
    if (!current) throw new CampaignError('No such campaign.', 404, 'NOT_FOUND');
    const next = await change(current, file);
    try {
      await saveAdsCampaigns(withCampaign(file, next), etag);
      return next;
    } catch (error) {
      if (attempt >= 1 || !(error instanceof Error && /same moment/.test(error.message))) throw error;
    }
  }
}

/** Saves a campaign as it is, whatever else changed meanwhile (used between the many steps of one launch). */
async function saveNow(next: Campaign): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    const { file, etag } = await loadAdsCampaigns();
    try {
      await saveAdsCampaigns(file.campaigns.some((c) => c.id === next.id) ? withCampaign(file, next) : { ...file, campaigns: [...file.campaigns, next] }, etag);
      return;
    } catch (error) {
      if (attempt >= 3 || !(error instanceof Error && /same moment/.test(error.message))) throw error;
    }
  }
}

export interface NewCampaign {
  brand: string;
  name: string;
  areaName: string;
  radiusKm: number;
  ageMin: number;
  ageMax: number;
  totalBudget: number;
  startDate: string;
  endDate: string;
  /** Where the chats go; WhatsApp when not given. */
  goal?: AdGoal;
  brief: Brief;
}

/** Makes a draft: finds the city on Meta, has the ideas and ads written, and saves it for a person to review. */
export async function createDraft(input: NewCampaign, now: number): Promise<{ campaign: Campaign; note: string | null }> {
  const { token } = await connectionOf(input.brand);
  const cities = await meta.searchCity(token, input.areaName);
  const city = cities[0];
  if (!city) throw new CampaignError(`Meta does not know a city called "${input.areaName}". Try the city's usual name.`, 422, 'NOT_FOUND');
  const goal: AdGoal = input.goal ?? 'whatsapp';
  const written = await makeDraft({ ...input.brief, goal });
  const at = new Date(now).toISOString();
  const ideas = written.ideas;
  const campaign: Campaign = {
    id: newCampaignId(), brand: input.brand, name: input.name.trim(), goal, state: 'draft', createdAt: at, updatedAt: at,
    area: { name: city.name, metaKey: city.key, radiusKm: input.radiusKm }, ageMin: input.ageMin, ageMax: input.ageMax, totalBudget: input.totalBudget, startDate: input.startDate, endDate: input.endDate,
    ideas, ads: written.ads.map((a) => ({ id: newAdId(), idea: a.idea, headline: a.headline, text: a.text, imageKey: null, enabled: true })),
    approval: null, meta: { creatives: {}, ads: {} }, autopilot: 'starter', manualPause: false,
    log: [{ at, by: BY, what: written.by === 'ai' ? 'Made a draft; the ideas and words were written by the AI writer' : 'Made a draft; the ideas and words were written from the template' }], suggestions: [], alerted: [],
  };
  await saveNow(campaign);
  return { campaign, note: written.note ?? null };
}

export interface CampaignPatch {
  name?: string;
  areaName?: string;
  radiusKm?: number;
  ageMin?: number;
  ageMax?: number;
  totalBudget?: number;
  startDate?: string;
  endDate?: string;
  autopilot?: 'starter' | 'smart';
  ads?: Array<{ id: string; headline?: string; text?: string; enabled?: boolean; imageKey?: string | null }>;
}

/** Edits a draft or an approved-but-unsent campaign. An approved one goes back to a draft: the approval no longer matches. */
export async function edit(brand: string, id: string, patch: CampaignPatch, now: number): Promise<Campaign> {
  const city = patch.areaName === undefined ? null : (await meta.searchCity((await connectionOf(brand)).token, patch.areaName))[0];
  if (patch.areaName !== undefined && !city) throw new CampaignError(`Meta does not know a city called "${patch.areaName}".`, 422, 'NOT_FOUND');
  return mutate(brand, id, (current) => {
    if (!['draft', 'awaiting-approval', 'approved'].includes(current.state) || current.meta.campaignId) throw new CampaignError('A campaign that was sent to Meta cannot be edited. Pause it and make a new one.', 409, 'CONFLICT');
    let next: Campaign = { ...current };
    if (patch.name !== undefined) next.name = patch.name.trim();
    if (city) next.area = { name: city.name, metaKey: city.key, radiusKm: patch.radiusKm ?? current.area.radiusKm };
    else if (patch.radiusKm !== undefined) next.area = { ...current.area, radiusKm: patch.radiusKm };
    if (patch.ageMin !== undefined) next.ageMin = patch.ageMin;
    if (patch.ageMax !== undefined) next.ageMax = patch.ageMax;
    if (patch.totalBudget !== undefined) next.totalBudget = patch.totalBudget;
    if (patch.startDate !== undefined) next.startDate = patch.startDate;
    if (patch.endDate !== undefined) next.endDate = patch.endDate;
    if (patch.autopilot !== undefined) next.autopilot = patch.autopilot;
    if (patch.ads) {
      const changes = new Map(patch.ads.map((a) => [a.id, a]));
      for (const id of changes.keys()) if (!current.ads.some((a) => a.id === id)) throw new CampaignError(`No ad ${id} in this campaign.`, 404, 'NOT_FOUND');
      next.ads = current.ads.map((a) => {
        const c = changes.get(a.id);
        return c ? { ...a, ...(c.headline !== undefined ? { headline: c.headline } : {}), ...(c.text !== undefined ? { text: c.text } : {}), ...(c.enabled !== undefined ? { enabled: c.enabled } : {}), ...(c.imageKey !== undefined ? { imageKey: c.imageKey } : {}) } : a;
      });
    }
    next = logged(next, BY, 'Edited the campaign', now);
    return withdraw(next, BY, now, 'Edited, so the approval was taken back');
  });
}

export interface CampaignChecks {
  problems: Problem[];
  policies: Array<{ adId: string; flags: PolicyFlag[] }>;
}

/** Why a campaign cannot be approved yet, and what is wrong with each ad's words. */
export async function checksFor(campaign: Campaign, file: AdsCampaignFile, connection: AdsConnection | undefined, now: number): Promise<CampaignChecks> {
  return { problems: problemsOf(campaign, { connection, file, now }), policies: campaign.ads.map((a) => ({ adId: a.id, flags: policyFlags(a.headline, a.text) })) };
}

export async function approveCampaign(brand: string, id: string, now: number): Promise<Campaign> {
  const { connection } = await connectionOf(brand);
  return mutate(brand, id, (c, file) => approve(c, BY, { connection, file, now }));
}

/** Sends the approved campaign to Meta (paused, read back) and, when `live`, switches it on. */
export async function send(brand: string, id: string, live: boolean, now: number): Promise<Campaign> {
  const { connection, token } = await connectionOf(brand);
  const { file } = await loadAdsCampaigns();
  const found = campaignOf(file, brand, id);
  if (!found) throw new CampaignError('No such campaign.', 404, 'NOT_FOUND');
  const base = (current: Campaign): LaunchContext => ({ token, connection, file, readImage: bytesOf, save: saveNow, by: BY, now });
  let campaign = found.state === 'created' ? found : await createOnMeta(found, base(found));
  if (live) campaign = await switchOn(campaign, base(campaign));
  return campaign;
}

/** A person pauses a campaign: it stays paused until a person switches it on. */
/** Starts a failed send over: removes the paused leftovers from Meta and makes the campaign a draft again. */
export async function startOver(brand: string, id: string, now: number): Promise<Campaign> {
  const { token } = await connectionOf(brand);
  const { file } = await loadAdsCampaigns();
  const found = campaignOf(file, brand, id);
  if (!found) throw new CampaignError('No such campaign.', 404, 'NOT_FOUND');
  return discardOnMeta(found, { token, save: saveNow, by: BY, now });
}

export async function pause(brand: string, id: string, now: number): Promise<Campaign> {
  const { token } = await connectionOf(brand);
  const { file } = await loadAdsCampaigns();
  const found = campaignOf(file, brand, id);
  if (!found) throw new CampaignError('No such campaign.', 404, 'NOT_FOUND');
  return pauseOnMeta(found, { token, save: saveNow, by: BY, now }, true, 'paused by staff');
}

/** A person switches a paused campaign on again (the end date and budget must still be fine). */
export async function resume(brand: string, id: string, now: number): Promise<Campaign> {
  const { connection, token } = await connectionOf(brand);
  const { file } = await loadAdsCampaigns();
  const found = campaignOf(file, brand, id);
  if (!found) throw new CampaignError('No such campaign.', 404, 'NOT_FOUND');
  const cleared: Campaign = { ...found, manualPause: false };
  return switchOn(logged(cleared, BY, 'A person asked to switch it on again', now), { token, connection, file, readImage: bytesOf, save: saveNow, by: BY, now });
}

/** Changes how much the system may do by itself on a campaign, also after it was sent: "starter" only suggests, "smart" may pause clearly losing ads. */
export async function setAutopilot(brand: string, id: string, mode: 'starter' | 'smart', now: number): Promise<Campaign> {
  return mutate(brand, id, (c) => logged({ ...c, autopilot: mode }, BY, mode === 'smart' ? 'Autopilot set to smart: clearly losing ads may be paused by the system' : 'Autopilot set to starter: the system only suggests', now));
}

export async function remove(brand: string, id: string): Promise<void> {
  const { file, etag } = await loadAdsCampaigns();
  const found = campaignOf(file, brand, id);
  if (!found) throw new CampaignError('No such campaign.', 404, 'NOT_FOUND');
  if (found.meta.campaignId) throw new CampaignError('This campaign exists on Meta. Pause it; it cannot be deleted from here.', 409, 'CONFLICT');
  await saveAdsCampaigns({ ...file, campaigns: file.campaigns.filter((c) => c.id !== id) }, etag);
}

export async function setMonthlyCap(brand: string, cap: number): Promise<void> {
  if (!Number.isFinite(cap) || cap < 0 || cap > 1_000_000) throw new CampaignError('The cap must be a number of rupees from 0 to 1,000,000.', 400, 'INVALID_REQUEST');
  const { file, etag } = await loadAdsCampaigns();
  const caps = { ...file.monthlyCaps };
  if (cap === 0) delete caps[brand];
  else caps[brand] = cap;
  await saveAdsCampaigns({ ...file, monthlyCaps: caps }, etag);
}

/** The pause-everything switch. Turning it on pauses every campaign that is live on Meta, for every client; turning it off only lifts the block. */
export async function setPausedAll(on: boolean, now: number): Promise<{ paused: string[]; failed: string[] }> {
  const { file, etag } = await loadAdsCampaigns();
  await saveAdsCampaigns({ ...file, pausedAll: on }, etag);
  const out = { paused: [] as string[], failed: [] as string[] };
  if (!on) return out;
  for (const c of file.campaigns.filter((x) => (x.state === 'in-review' || x.state === 'delivering') && x.meta.campaignId)) {
    try {
      const { token } = await connectionOf(c.brand);
      await pauseOnMeta(c, { token, save: saveNow, by: BY, now }, false, 'the pause-everything switch was turned on');
      out.paused.push(c.id);
    } catch {
      out.failed.push(c.id);
    }
  }
  return out;
}

/** Applies or dismisses a suggestion. Applying "pause this ad" pauses that ad on Meta. */
export async function decideSuggestion(brand: string, id: string, suggestionId: string, apply: boolean, now: number): Promise<Campaign> {
  const { token } = await connectionOf(brand);
  const { file } = await loadAdsCampaigns();
  const found = campaignOf(file, brand, id);
  const suggestion = found?.suggestions.find((s) => s.id === suggestionId);
  if (!found || !suggestion) throw new CampaignError('No such suggestion.', 404, 'NOT_FOUND');
  if (suggestion.state !== 'open') throw new CampaignError('That suggestion was already decided.', 409, 'CONFLICT');
  if (apply) {
    const metaId = found.meta.ads[suggestion.adId];
    if (!metaId) throw new CampaignError('That ad is not on Meta.', 409, 'CONFLICT');
    await meta.setStatus(token, metaId, 'PAUSED');
  }
  return mutate(brand, id, (c) => logged({ ...c, suggestions: c.suggestions.map((s) => (s.id === suggestionId ? { ...s, state: apply ? 'applied' : 'dismissed' } : s)) }, BY, apply ? `Paused ad ${suggestion.adId} as suggested` : `Left ad ${suggestion.adId} running`, now));
}

// ---- The regular check ------------------------------------------------------------------------------------------

export interface CheckReport {
  checked: number;
  alerts: number;
  failed: number;
}

/**
 * Reads every live campaign's statuses and numbers from Meta, updates it, sends the alerts that are due, and (only with autopilot "smart")
 * pauses clear losing ads. Read-mostly: the only thing it ever changes on Meta is pausing, never switching on or raising money.
 */
export async function runAdsCheck(now: number, send: (alert: Alert) => Promise<unknown>): Promise<CheckReport> {
  const { file } = await loadAdsCampaigns();
  const report: CheckReport = { checked: 0, alerts: 0, failed: 0 };
  for (const campaign of file.campaigns.filter((c) => ['in-review', 'delivering', 'paused'].includes(c.state) && c.meta.campaignId)) {
    try {
      const { token, connection } = await connectionOf(campaign.brand);
      const ids = [campaign.meta.campaignId as string, ...(campaign.meta.adSetId ? [campaign.meta.adSetId] : []), ...Object.values(campaign.meta.ads)];
      const [states, insights] = await Promise.all([meta.readStates(token, ids), meta.readInsights(token, connection.adAccountId, { since: campaign.startDate, until: istDay(now) < campaign.endDate ? istDay(now) : campaign.endDate }, campaign.meta.campaignId as string)]);
      const result = watch(campaign, states, insights, now);
      let next = result.campaign;
      for (const adId of result.pauseNow) {
        const metaId = next.meta.ads[adId];
        if (!metaId) continue;
        await meta.setStatus(token, metaId, 'PAUSED');
        next = logged({ ...next, suggestions: next.suggestions.map((s) => (s.adId === adId && s.state === 'open' ? { ...s, state: 'applied' } : s)) }, 'system', `Paused ad ${adId} on its own (autopilot "smart"): ${next.suggestions.find((s) => s.adId === adId)?.message ?? ''}`, now);
      }
      await saveNow(next);
      for (const alert of result.alerts) {
        await send(alert);
        report.alerts += 1;
      }
      report.checked += 1;
    } catch {
      report.failed += 1;
    }
  }
  return report;
}

// ---- What a screen sees -----------------------------------------------------------------------------------------

/** A campaign as the dashboard shows it: the campaign (without the approval's internal fingerprint) plus why it is not ready yet. */
export interface CampaignView extends Omit<Campaign, 'approval' | 'ads'> {
  /** Each ad with the address its picture can be shown from, or null when it has none yet. */
  ads: Array<Campaign['ads'][number] & { imageUrl: string | null }>;
  approvedBy: string | null;
  approvedAt: string | null;
  problems: Problem[];
  policies: Array<{ adId: string; flags: PolicyFlag[] }>;
  perDay: number;
  budgetNote: string | null;
}

export function viewOf(campaign: Campaign, file: AdsCampaignFile, connection: AdsConnection | undefined, now: number, origin = ''): CampaignView {
  const { approval, ...rest } = campaign;
  const money = budgetNote(campaign.totalBudget, campaign.startDate, campaign.endDate);
  return {
    ...rest,
    ads: campaign.ads.map((a) => ({ ...a, imageUrl: a.imageKey ? `${origin.replace(/\/+$/, '')}${imagePathFor(a.imageKey)}` : null })),
    approvedBy: approval?.by ?? null,
    approvedAt: approval?.at ?? null,
    problems: ['draft', 'awaiting-approval'].includes(campaign.state) ? problemsOf(campaign, { connection, file, now }) : [],
    policies: campaign.ads.map((a) => ({ adId: a.id, flags: policyFlags(a.headline, a.text) })),
    perDay: money.perDay,
    budgetNote: money.note,
  };
}

export interface CampaignsFeed {
  campaigns: CampaignView[];
  monthlyCaps: Record<string, number>;
  pausedAll: boolean;
}

export function feedOf(file: AdsCampaignFile, connections: ReadonlyArray<AdsConnection>, now: number, origin = ''): CampaignsFeed {
  return { campaigns: file.campaigns.map((c) => viewOf(c, file, connections.find((x) => x.brand === c.brand), now, origin)), monthlyCaps: file.monthlyCaps, pausedAll: file.pausedAll };
}
