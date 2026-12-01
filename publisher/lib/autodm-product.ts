/** What a product's customer sees and may do with her Auto-DM rules (api/_v1/autodm*.ts). The rules and their checks are the engine's own (autodm.ts). */
import type { AutoDmRule } from './autodm.js';
import type { InstagramChannel } from './channels.js';
import { decrypt, parseKey } from './crypto.js';
import { describeError } from './http.js';
import { subscribeAccountWebhooks } from './instagram.js';
import { loadChannels } from './store.js';

/** The most rules one workspace may hold. */
export const MAX_RULES_PER_WORKSPACE = 25;
/** The longest JSON body of a rule call. */
export const MAX_RULE_BODY_BYTES = 8 * 1024;

export interface RuleView {
  id: string;
  keyword: string;
  message: string;
  enabled: boolean;
  requireFollow: boolean;
  mediaId?: string;
  commentReply?: string;
  file?: { name: string; bytes: number; kind: string };
  createdAt: string;
  updatedAt: string;
}

/** A rule as the product sees it: never the brand, never the file's public key. */
export function ruleView(rule: AutoDmRule): RuleView {
  return {
    id: rule.id,
    keyword: rule.keyword,
    message: rule.message,
    enabled: rule.enabled,
    requireFollow: rule.requireFollow === true,
    ...(rule.mediaId ? { mediaId: rule.mediaId } : {}),
    ...(rule.commentReply ? { commentReply: rule.commentReply } : {}),
    ...(rule.file ? { file: { name: rule.file.name, bytes: rule.file.bytes, kind: rule.file.kind } } : {}),
    createdAt: rule.createdAt,
    updatedAt: rule.updatedAt,
  };
}

/** The workspace's connected Instagram account with its usable token, or null when none is connected. */
export async function instagramOf(brand: string): Promise<{ channel: InstagramChannel; token: string } | null> {
  const { file } = await loadChannels();
  const channel = file.channels.find((c): c is InstagramChannel => c.platform === 'instagram' && c.brand === brand);
  return channel ? { channel, token: decrypt(channel.token, parseKey(process.env['CHANNEL_KEY'])) } : null;
}

/** Subscribes the account to comment and message events so Instagram sends them to us; a failure is logged, never the customer's problem. */
export async function ensureSubscribed(brand: string): Promise<void> {
  try {
    const ig = await instagramOf(brand);
    if (ig) await subscribeAccountWebhooks(ig.channel.userId, ig.token);
  } catch (error) {
    console.error(`Instagram webhook subscription failed for ${brand}: ${describeError(error)}`);
  }
}

/** A string field of a JSON body: undefined when absent, null cleared, else it must be a string (otherwise the sentence to show). */
export function optionalText(body: Record<string, unknown>, name: string): string | null | undefined | { problem: string } {
  const value = body[name];
  if (value === undefined || value === null) return value;
  return typeof value === 'string' ? value : { problem: `${name} must be text` };
}

export function optionalFlag(body: Record<string, unknown>, name: string): boolean | undefined | { problem: string } {
  const value = body[name];
  if (value === undefined) return undefined;
  return typeof value === 'boolean' ? value : { problem: `${name} must be true or false` };
}

export const isProblem = (value: unknown): value is { problem: string } => typeof value === 'object' && value !== null && 'problem' in value;
