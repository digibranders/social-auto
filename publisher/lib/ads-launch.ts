import type { AdsConnection } from './ads.js';
import { approvalHolds, CampaignError, logged, problemsOf, toIsoWindow, type AdsCampaignFile, type Campaign } from './ads-campaign.js';
import * as meta from './ads-meta.js';

/**
 * Sends an approved campaign to Meta, and switches it on, pauses it or resumes it. Every step is saved as soon as it is done, so a crash
 * or a retry never makes a second campaign: a step whose Meta id is already saved is skipped. Nothing is switched on until what Meta now holds
 * has been read back and matches what was approved.
 */

export interface LaunchContext {
  /** The client's ads login, already decrypted. Never logged. */
  token: string;
  connection: AdsConnection;
  /** The file as it is now, for the monthly cap and the pause-everything switch. */
  file: AdsCampaignFile;
  /** The picture's bytes by key, or null when it is gone. */
  readImage(key: string): Promise<Uint8Array | null>;
  /** Saves the campaign after every step. */
  save(campaign: Campaign): Promise<void>;
  by: string;
  now: number;
}

const TRUE_ERROR_LIMIT = 300;
const failure = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, TRUE_ERROR_LIMIT);

/** Refuses anything that must not go ahead: a changed campaign, a problem, or the pause-everything switch. */
function mustBeSendable(campaign: Campaign, context: LaunchContext): void {
  if (context.file.pausedAll) throw new CampaignError('Everything is paused, so nothing is sent or switched on.', 409, 'PAUSED_ALL');
  if (!approvalHolds(campaign, context.connection)) throw new CampaignError('What would be sent is not what was approved. Approve it again.', 409, 'NOT_APPROVED');
  const problems = problemsOf(campaign, { connection: context.connection, file: context.file, now: context.now });
  if (problems.length > 0) throw new CampaignError(`It is not ready: ${problems[0]?.message}`, 422, 'NOT_READY');
}

async function step(campaign: Campaign, context: LaunchContext, change: (c: Campaign) => Promise<Campaign>): Promise<Campaign> {
  const next = await change(campaign);
  await context.save(next);
  return next;
}

/**
 * Creates the campaign, ad set, pictures, creatives and ads on Meta, all paused, then reads them back. Safe to call again after a failure:
 * what is already made is kept. Ends in state "created", or "error" with the reason.
 */
export async function createOnMeta(start: Campaign, context: LaunchContext): Promise<Campaign> {
  if (!['approved', 'error'].includes(start.state) || start.approval === null) throw new CampaignError('Only an approved campaign can be sent.', 409, 'CONFLICT');
  mustBeSendable(start, context);
  const { token, connection } = context;
  const account = connection.adAccountId;
  if (!start.area.metaKey) throw new CampaignError('Choose the city from Meta\'s list first.', 422, 'NOT_READY');
  let campaign: Campaign = { ...start, state: 'approved', lastError: '' };
  delete campaign.lastError;
  try {
    if (!campaign.meta.campaignId) {
      const id = await meta.createCampaign(token, account, campaign.name);
      campaign = await step(campaign, context, async (c) => logged({ ...c, meta: { ...c.meta, campaignId: id } }, context.by, 'Made the campaign on Meta, paused', context.now));
    }
    if (!campaign.meta.adSetId) {
      const window = toIsoWindow(campaign.startDate, campaign.endDate);
      const id = await meta.createAdSet(token, account, {
        name: `${campaign.name} · ${campaign.area.name}`,
        campaignId: campaign.meta.campaignId as string,
        pageId: connection.pageId,
        cityKey: campaign.area.metaKey as string,
        radiusKm: campaign.area.radiusKm,
        ageMin: campaign.ageMin,
        ageMax: campaign.ageMax,
        totalBudget: campaign.totalBudget,
        startTime: window.start,
        endTime: window.end,
        goal: campaign.goal,
      });
      campaign = await step(campaign, context, async (c) => logged({ ...c, meta: { ...c.meta, adSetId: id } }, context.by, `Made the ad set on Meta, paused, with a total budget of ₹${c.totalBudget}`, context.now));
    }
    for (const ad of campaign.ads.filter((a) => a.enabled)) {
      if (campaign.meta.ads[ad.id]) continue;
      const bytes = ad.imageKey ? await context.readImage(ad.imageKey) : null;
      if (!bytes) throw new CampaignError(`The picture of ad ${ad.id} is gone. Choose it again.`, 422, 'NOT_READY');
      const hash = await meta.uploadAdImage(token, account, bytes, `${ad.id}.jpg`);
      const creativeId = campaign.meta.creatives[ad.id] ?? (await meta.createAdCreative(token, account, { name: `${campaign.name} · ${ad.id}`, pageId: connection.pageId, imageHash: hash, headline: ad.headline, text: ad.text, goal: campaign.goal }));
      campaign = await step(campaign, context, async (c) => ({ ...c, meta: { ...c.meta, creatives: { ...c.meta.creatives, [ad.id]: creativeId } } }));
      const adId = await meta.createAd(token, account, { name: `${campaign.name} · ${ad.id}`, adSetId: campaign.meta.adSetId as string, creativeId });
      campaign = await step(campaign, context, async (c) => logged({ ...c, meta: { ...c.meta, ads: { ...c.meta.ads, [ad.id]: adId } } }, context.by, `Made ad ${ad.id} on Meta, paused`, context.now));
    }
    await verifyPaused(campaign, context);
    return await step(campaign, context, async (c) => logged({ ...c, state: 'created' }, context.by, 'Checked on Meta: everything made matches what was approved, and it is all paused', context.now));
  } catch (error) {
    const message = failure(error);
    await context.save(logged({ ...campaign, state: 'error', lastError: message }, context.by, `Sending to Meta stopped: ${message}`, context.now));
    if (error instanceof CampaignError) throw error;
    throw new CampaignError(`Sending to Meta stopped: ${message}`, 502, 'META_FAILED');
  }
}

/** Reads the objects back and refuses to go on unless the budget, end time and paused state are as approved. */
async function verifyPaused(campaign: Campaign, context: LaunchContext): Promise<void> {
  const ids = [campaign.meta.campaignId as string, campaign.meta.adSetId as string, ...Object.values(campaign.meta.ads)];
  const states = await meta.readStates(context.token, ids, campaign.meta.adSetId);
  const adSet = states.find((s) => s.id === campaign.meta.adSetId);
  if (!adSet || adSet.lifetimeBudget !== meta.toPaise(campaign.totalBudget)) throw new CampaignError('Meta holds a different budget than the one approved. Nothing was switched on.', 502, 'MISMATCH');
  if (!adSet.endTime) throw new CampaignError('Meta holds no end date for the ad set. Nothing was switched on.', 502, 'MISMATCH');
  const active = states.find((s) => s.status !== 'PAUSED');
  if (active) throw new CampaignError('Something on Meta is not paused. Nothing was switched on.', 502, 'MISMATCH');
}

/** Switches a created campaign on: the ads, then the ad set, then the campaign last, so the campaign is the final gate. */
export async function switchOn(start: Campaign, context: LaunchContext): Promise<Campaign> {
  if (start.manualPause) throw new CampaignError('A person paused this campaign; only a person can resume it.', 409, 'MANUALLY_PAUSED');
  if (start.state !== 'created' && start.state !== 'paused') throw new CampaignError('Only a campaign that was made on Meta and is paused can be switched on.', 409, 'CONFLICT');
  mustBeSendable(start, context);
  const ids = [...Object.values(start.meta.ads), start.meta.adSetId as string, start.meta.campaignId as string];
  try {
    await verifyPaused(start, context);
    for (const id of ids) await meta.setStatus(context.token, id, 'ACTIVE');
  } catch (error) {
    const message = failure(error);
    await context.save(logged({ ...start, state: 'error', lastError: message }, context.by, `Switching on stopped: ${message}`, context.now));
    if (error instanceof CampaignError) throw error;
    throw new CampaignError(`Switching on stopped: ${message}`, 502, 'META_FAILED');
  }
  const next = logged({ ...start, state: 'in-review' }, context.by, 'Switched on. Meta now checks the ads, then they start showing', context.now);
  await context.save(next);
  return next;
}

/**
 * Removes what a failed send left on Meta, so the campaign can be edited and sent again. Refuses unless everything there is still paused, so
 * it can never delete something that is running. Each object is dropped from the saved ids as soon as Meta has deleted it, so a retry after a
 * partial failure carries on where it stopped. The campaign goes back to a draft and its approval is taken back.
 */
export async function discardOnMeta(start: Campaign, context: Pick<LaunchContext, 'token' | 'save' | 'by' | 'now'>): Promise<Campaign> {
  if (start.state !== 'error' || !start.meta.campaignId) throw new CampaignError('Only a send that stopped with a problem can be started over.', 409, 'CONFLICT');
  const ids = [...Object.values(start.meta.ads), ...(start.meta.adSetId ? [start.meta.adSetId] : []), start.meta.campaignId];
  let running: meta.MetaObjectState | undefined;
  try {
    running = (await meta.readStates(context.token, ids)).find((s) => s.status !== 'PAUSED');
  } catch (error) {
    const message = failure(error);
    await context.save(logged({ ...start, lastError: `Checking Meta before removing stopped: ${message}` }, context.by, `Checking Meta before removing stopped: ${message}`, context.now));
    throw new CampaignError(`Checking Meta before removing stopped: ${message}. Nothing was removed.`, 502, 'META_FAILED');
  }
  if (running) throw new CampaignError('Something of this campaign is not paused on Meta. Pause it first; nothing was removed.', 409, 'NOT_PAUSED');
  let campaign = start;
  const dropped = async (next: Campaign): Promise<void> => {
    campaign = next;
    await context.save(campaign);
  };
  try {
    for (const [ours, theirs] of Object.entries(start.meta.ads)) {
      await meta.setStatus(context.token, theirs, 'DELETED');
      const { [ours]: _gone, ...ads } = campaign.meta.ads;
      await dropped({ ...campaign, meta: { ...campaign.meta, ads } });
    }
    if (start.meta.adSetId) {
      await meta.setStatus(context.token, start.meta.adSetId, 'DELETED');
      const { adSetId: _adSet, ...rest } = campaign.meta;
      await dropped({ ...campaign, meta: rest });
    }
    await meta.setStatus(context.token, start.meta.campaignId, 'DELETED');
  } catch (error) {
    const message = failure(error);
    await context.save(logged({ ...campaign, lastError: `Removing from Meta stopped: ${message}` }, context.by, `Removing from Meta stopped: ${message}`, context.now));
    if (error instanceof CampaignError) throw error;
    throw new CampaignError(`Removing from Meta stopped: ${message}. Try again.`, 502, 'META_FAILED');
  }
  const { campaignId: _campaign, ...rest } = campaign.meta;
  const fresh: Campaign = { ...campaign, state: 'draft', approval: null, meta: { ...rest, creatives: {}, ads: {} } };
  delete fresh.lastError;
  const next = logged(fresh, context.by, 'Removed what the failed send had made on Meta. It is a draft again: edit it, approve it and send it', context.now);
  await context.save(next);
  return next;
}

/** Pauses everything of the campaign on Meta. `manual` means a person asked: then only a person may switch it on again. */
export async function pauseOnMeta(start: Campaign, context: Pick<LaunchContext, 'token' | 'save' | 'by' | 'now'>, manual: boolean, why: string): Promise<Campaign> {
  if (!start.meta.campaignId) throw new CampaignError('This campaign was never sent to Meta.', 409, 'CONFLICT');
  // The campaign first: that alone stops delivery, so even a partly failed pause has stopped the spending.
  const ids = [start.meta.campaignId, ...(start.meta.adSetId ? [start.meta.adSetId] : []), ...Object.values(start.meta.ads)];
  const failed: string[] = [];
  for (const id of ids) {
    try {
      await meta.setStatus(context.token, id, 'PAUSED');
    } catch (error) {
      failed.push(failure(error));
    }
  }
  const next = logged({ ...start, state: 'paused', manualPause: manual || start.manualPause }, context.by, failed.length ? `Paused (${why}), but ${failed.length} call(s) to Meta failed: ${failed[0]}` : `Paused: ${why}`, context.now);
  await context.save(next);
  if (failed.length === ids.length) throw new CampaignError('Meta did not accept the pause. Check Ads Manager now.', 502, 'META_FAILED');
  return next;
}
