import { channelLabel, channelToken, type Channel, type PostedLog } from './channels.js';
import { parseKey } from './crypto.js';
import { deletePost as deleteFacebookPost } from './facebook.js';
import { accessTokenFor, deletePost as deleteGooglePost } from './google.js';
import { describeError, requireEnv } from './http.js';
import { deletePost as deleteLinkedInPost } from './linkedin.js';
import { dropManualPost } from './manual-service.js';
import { isManualId, toScheduled } from './manual.js';
import { EditError, isEditable } from './overrides.js';
import { isWantedOn } from './schedule.js';
import { loadChannels, loadManual, loadPosted, savePosted } from './store.js';

/** What the removal needs from each network; the real ones are below, tests use stubs. Each throws when the network refuses. */
export interface Deleters {
  facebook(remoteId: string, pageToken: string): Promise<void>;
  linkedin(remoteId: string, token: string): Promise<void>;
  /** Takes the saved refresh token: the access token is fetched here. */
  google(remoteId: string, refreshToken: string): Promise<void>;
}

export const realDeleters: Deleters = {
  facebook: (remoteId, pageToken) => deleteFacebookPost(remoteId, pageToken),
  linkedin: (remoteId, token) => deleteLinkedInPost(token, remoteId),
  google: async (remoteId, refreshToken) => {
    const app = { clientId: requireEnv('GOOGLE_CLIENT_ID'), clientSecret: requireEnv('GOOGLE_CLIENT_SECRET') };
    await deleteGooglePost(await accessTokenFor(app, refreshToken), remoteId);
  },
};

export interface RemovalResult {
  channel: string;
  platform: Channel['platform'] | 'unknown';
  account: string;
  /** removed: gone from the network. manual: the network does not let other tools delete it. failed: the network refused. */
  status: 'removed' | 'manual' | 'failed';
  /** Plain words for the person; set for manual and failed. */
  note?: string;
}

export interface RemovalOutcome {
  /** True when the post is off the calendar. False when a network refused and the post was kept so it can be tried again. */
  gone: boolean;
  results: RemovalResult[];
}

const INSTAGRAM_NOTE = 'Instagram does not let other tools delete a post. Delete it in the Instagram app.';

/**
 * Removes a hand-made post wherever it went: a post that has not gone out is simply taken off the calendar; a post that went out is
 * deleted on every network that allows it first. If a network refuses, the post is kept (so the person can try again) and the
 * answer says which one. Instagram cannot be deleted from outside the app, so it is reported and never blocks the rest.
 */
export async function removePost(id: unknown, now: number, brand: string | undefined, deleters: Deleters = realDeleters, keyHex: string | undefined = process.env['CHANNEL_KEY']): Promise<RemovalOutcome> {
  if (typeof id !== 'string' || !isManualId(id)) throw new EditError('post is required', 400, 'INVALID_REQUEST');
  const { file, etag } = await loadManual();
  const post = file.posts.find((p) => p.id === id);
  if (!post || (brand !== undefined && post.brand !== brand)) throw new EditError('no such post', 404, 'POST_NOT_FOUND');

  const results: RemovalResult[] = [];
  if (!isEditable(toScheduled(post), now)) {
    const [{ file: channels }, posted] = await Promise.all([loadChannels(), loadPosted()]);
    const entries = Object.entries(posted.log).filter(([logKey]) => logKey.startsWith(`${id}|`));
    const removedKeys: string[] = [];
    for (const [logKey, entry] of entries) {
      const channelId = logKey.slice(id.length + 1);
      const channel = channels.channels.find((c) => c.id === channelId);
      if (!channel) {
        results.push({ channel: channelId, platform: 'unknown', account: channelId, status: 'manual', note: 'This account has been disconnected, so the post could not be deleted there. Delete it on the network.' });
        continue;
      }
      const base = { channel: channel.id, platform: channel.platform, account: channelLabel(channel) };
      if (channel.platform === 'instagram') {
        results.push({ ...base, status: 'manual', note: INSTAGRAM_NOTE });
        continue;
      }
      try {
        const token = channelToken(channel, parseKey(keyHex));
        if (channel.platform === 'facebook') await deleters.facebook(entry.remoteId, token);
        else if (channel.platform === 'linkedin') await deleters.linkedin(entry.remoteId, token);
        else await deleters.google(entry.remoteId, token);
        removedKeys.push(logKey);
        results.push({ ...base, status: 'removed' });
      } catch (error) {
        results.push({ ...base, status: 'failed', note: describeError(error) });
      }
    }
    // Instagram's shared account is not in the posted log, so a post wanted there is named too.
    if (isWantedOn(toScheduled(post), 'instagram') && !results.some((r) => r.platform === 'instagram')) {
      results.push({ channel: 'instagram', platform: 'instagram', account: 'Instagram', status: 'manual', note: INSTAGRAM_NOTE });
    }
    if (removedKeys.length > 0) await forgetPosted(removedKeys);
    if (results.some((r) => r.status === 'failed')) return { gone: false, results };
  }
  await dropManualPost(post, file.posts, etag);
  return { gone: true, results };
}

/** Reloads the posted log before writing, so a send running at the same moment is not overwritten. */
async function forgetPosted(keys: readonly string[]): Promise<void> {
  const latest = await loadPosted();
  const next: PostedLog = { ...latest.log };
  for (const key of keys) delete next[key];
  await savePosted(next, latest.etag);
}
