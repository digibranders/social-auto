import { logged, type Campaign, type CampaignState, type Results, type Suggestion } from './ads-campaign.js';
import type { AdInsight, MetaObjectState } from './ads-meta.js';

/**
 * What to make of a live campaign's numbers and Meta's statuses. Pure rules, no calls: lib/ads-service.ts reads from Meta, calls this, then
 * does what it says. The rules are deliberately slow and few, because Meta needs days to learn and changing things early restarts it:
 * - nothing is proposed in the first 3 days;
 * - an ad is judged only on real evidence (spend or chats), never one lucky or unlucky day;
 * - the last running ad is never paused;
 * - raising money is never done here: a total budget is a ceiling set by a person.
 */

export const QUIET_DAYS = 3;
/** An ad that has spent this much (rupees) with no chats at all is a clear loser. */
export const NO_CHAT_SPEND = 300;
/** An ad needs this many chats before its cost per chat is compared with the best ad's. */
export const MIN_CHATS_TO_COMPARE = 8;
/** An ad this many times dearer per chat than the best ad is a clear loser. */
export const WORSE_FACTOR = 3;

export interface Alert {
  /** Reported once per campaign: `kind` plus the detail, e.g. "rejected:ad-1". */
  key: string;
  title: string;
  message: string;
  priority: 'default' | 'high';
}

export interface WatchResult {
  campaign: Campaign;
  alerts: Alert[];
  /** Ads to pause now: only with autopilot "smart", only for clear losers. */
  pauseNow: string[];
}

const startOfDay = (day: string): number => Date.parse(`${day}T00:00:00+05:30`);
const endOfDay = (day: string): number => Date.parse(`${day}T23:59:59+05:30`);

export function summarize(insights: readonly AdInsight[], campaign: Campaign, now: number): Results {
  const perAd: Results['perAd'] = {};
  const adOf = new Map(Object.entries(campaign.meta.ads).map(([ours, theirs]) => [theirs, ours]));
  for (const row of insights) {
    const ours = adOf.get(row.adId);
    if (ours) perAd[ours] = { spend: row.spend, chats: row.chats, clicks: row.clicks, impressions: row.impressions };
  }
  const rows = Object.values(perAd);
  const sum = (pick: (r: Results['perAd'][string]) => number): number => rows.reduce((total, r) => total + pick(r), 0);
  const reach = insights.reduce((total, r) => total + r.reach, 0);
  return { at: new Date(now).toISOString(), spend: sum((r) => r.spend), chats: sum((r) => r.chats), reach, impressions: sum((r) => r.impressions), perAd };
}

/** The clear losers among the ads that are still running, as ad ids with the reason. */
export function clearLosers(campaign: Campaign, results: Results): Array<{ adId: string; reason: string }> {
  const running = campaign.ads.filter((a) => a.enabled && campaign.meta.ads[a.id] && !campaign.suggestions.some((s) => s.adId === a.id && s.state === 'applied'));
  if (running.length <= 1) return [];
  const rows = running.flatMap((a) => (results.perAd[a.id] ? [{ ad: a, ...results.perAd[a.id]! }] : []));
  const priced = rows.filter((r) => r.chats >= MIN_CHATS_TO_COMPARE).map((r) => ({ ...r, perChat: r.spend / r.chats }));
  const best = priced.length > 0 ? Math.min(...priced.map((r) => r.perChat)) : null;
  const out: Array<{ adId: string; reason: string }> = [];
  for (const r of rows) {
    if (r.chats === 0 && r.spend >= NO_CHAT_SPEND) out.push({ adId: r.ad.id, reason: `The ad "${r.ad.headline}" has spent ₹${Math.round(r.spend)} and brought no chats.` });
    else if (best !== null && r.chats >= MIN_CHATS_TO_COMPARE && r.spend / r.chats >= best * WORSE_FACTOR) out.push({ adId: r.ad.id, reason: `The ad "${r.ad.headline}" costs ₹${Math.round(r.spend / r.chats)} a chat, ${WORSE_FACTOR} times or more the best ad's ₹${Math.round(best)}.` });
  }
  // Never leave nothing running: keep the one with the most chats if every running ad would be paused.
  if (out.length >= running.length) {
    const keep = [...rows].sort((a, b) => b.chats - a.chats)[0]?.ad.id;
    return out.filter((o) => o.adId !== keep);
  }
  return out;
}

const STOPPED: readonly CampaignState[] = ['draft', 'awaiting-approval', 'approved', 'error', 'completed'];

/**
 * Updates a live campaign from Meta's statuses and numbers, and says what to alert and which ads to pause.
 * `states` has the campaign, the ad set and each ad; `insights` is per ad.
 */
export function watch(start: Campaign, states: readonly MetaObjectState[], insights: readonly AdInsight[], now: number): WatchResult {
  if (STOPPED.includes(start.state) || !start.meta.campaignId) return { campaign: start, alerts: [], pauseNow: [] };
  const alerts: Alert[] = [];
  let campaign: Campaign = { ...start, results: summarize(insights, start, now) };
  const results = campaign.results as Results;
  const raise = (key: string, title: string, message: string, priority: Alert['priority'] = 'default'): void => {
    if (!campaign.alerted.includes(key)) {
      alerts.push({ key, title, message, priority });
      campaign = { ...campaign, alerted: [...campaign.alerted, key] };
    }
  };
  const label = `${campaign.name}`;
  const byId = new Map(states.map((s) => [s.id, s]));
  const root = byId.get(campaign.meta.campaignId as string);
  const adStates = Object.entries(campaign.meta.ads).flatMap(([ours, theirs]) => (byId.has(theirs) ? [{ ours, state: byId.get(theirs) as MetaObjectState }] : []));

  // Rejected ads: say so once per ad. If every ad is rejected the campaign is rejected.
  const rejected = adStates.filter((a) => /DISAPPROVED|WITH_ISSUES/.test(a.state.effectiveStatus));
  for (const a of rejected) raise(`rejected:${a.ours}`, 'An ad was rejected by Meta', `${label}: the ad "${campaign.ads.find((x) => x.id === a.ours)?.headline ?? a.ours}" was rejected or has issues. Edit its words and send a new campaign, or leave it off.`, 'high');
  if (adStates.length > 0 && rejected.length === adStates.length) campaign = logged({ ...campaign, state: 'rejected' }, 'system', 'Meta rejected every ad', now);

  const ended = now > endOfDay(campaign.endDate) || results.spend >= campaign.totalBudget * 0.995;
  if (campaign.state !== 'rejected') {
    if (ended) {
      campaign = logged({ ...campaign, state: 'completed' }, 'system', now > endOfDay(campaign.endDate) ? 'The end date passed' : 'The total budget was spent', now);
      raise('completed', 'A paid ads campaign finished', `${label} finished. It spent about ₹${Math.round(results.spend)} of ₹${campaign.totalBudget} and brought ${results.chats} chats.`);
    } else if (root && /PAUSED/.test(root.effectiveStatus) && !['paused'].includes(campaign.state)) {
      // Someone paused it in Ads Manager, or Meta did. A person may switch it on again; the system never does.
      campaign = logged({ ...campaign, state: 'paused', manualPause: true }, 'system', 'It was paused on Meta (in Ads Manager or by Meta)', now);
      raise('paused-outside', 'A paid ads campaign was paused on Meta', `${label} is paused on Meta, not by this system. It stays paused until a person switches it on.`, 'high');
    } else if (root && /ACTIVE/.test(root.effectiveStatus) && !/PENDING|IN_PROCESS/.test(root.effectiveStatus)) {
      if (campaign.state === 'in-review') campaign = logged({ ...campaign, state: 'delivering' }, 'system', 'Meta approved the ads and they are showing', now);
    } else if (root && /PENDING|IN_PROCESS/.test(root.effectiveStatus) && campaign.state === 'delivering') {
      campaign = { ...campaign, state: 'in-review' };
    }
  }
  if (!ended && results.spend >= campaign.totalBudget * 0.9) raise('cap90', 'A paid ads campaign is near its total budget', `${label} has spent ₹${Math.round(results.spend)} of its ₹${campaign.totalBudget} total. Meta stops it at the total.`);

  // Suggestions: only after the quiet days, never while ended, rejected or paused.
  const ageDays = (now - startOfDay(campaign.startDate)) / 86_400_000;
  let pauseNow: string[] = [];
  if (campaign.state === 'delivering' && ageDays >= QUIET_DAYS) {
    const fresh: Suggestion[] = [];
    for (const loser of clearLosers(campaign, results)) {
      if (campaign.suggestions.some((s) => s.adId === loser.adId && s.kind === 'pause-ad')) continue;
      fresh.push({ id: `sg-${loser.adId}`, at: new Date(now).toISOString(), kind: 'pause-ad', adId: loser.adId, message: loser.reason, state: 'open' });
    }
    if (fresh.length > 0) {
      campaign = { ...campaign, suggestions: [...campaign.suggestions, ...fresh] };
      if (campaign.autopilot === 'smart') pauseNow = fresh.map((f) => f.adId);
      else for (const f of fresh) raise(`suggest:${f.adId}`, 'A paid ads suggestion', `${label}: ${f.message} Open the campaign to pause it.`);
    }
  }
  return { campaign, alerts, pauseNow };
}
