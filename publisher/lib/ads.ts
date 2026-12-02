import { decrypt, encrypt } from './crypto.js';
import type { ChannelFile } from './channels.js';

/**
 * A client's paid-ads connection: the Meta ad account, Facebook Page and (later) WhatsApp number their ads run on.
 * It is kept apart from the posting channels (ads.json, not channels.json) because it is a different kind of access:
 * a person's login that may manage an ad account, not a Page that posts. Nothing here spends money; it only connects
 * and checks. Tokens are stored encrypted and never leave the publisher.
 */

/** Overridable only so local tests can talk to dev/fake-meta-ads.ts. */
const GRAPH = process.env['FACEBOOK_GRAPH_URL'] ?? 'https://graph.facebook.com/v23.0';

/** What the person approves for ads: manage and read the ad account, see the business, find their Pages. */
export const ADS_SCOPES = ['ads_management', 'ads_read', 'business_management', 'pages_show_list', 'pages_read_engagement'] as const;

/**
 * How the person logs in for ads, compared with the Facebook login already used for posting:
 * - same: the ads login must be the one that connected the posting Page;
 * - different: it must be another Facebook account (for example the owner of the ad account);
 * - any: no check (used when nothing is connected for posting yet).
 */
export type AccountMode = 'same' | 'different' | 'any';
export const ACCOUNT_MODES: readonly AccountMode[] = ['same', 'different', 'any'];
export const isAccountMode = (value: unknown): value is AccountMode => typeof value === 'string' && (ACCOUNT_MODES as readonly string[]).includes(value);

/** How the ads login relates to the posting login once saved. */
export type AdsSource = 'same-as-posting' | 'different-account' | 'ads-first';

export type AdAccountState = 'active' | 'disabled' | 'unsettled' | 'in-review' | 'closed' | 'other';

export interface AdsAdAccount {
  /** "act_<digits>", the form the Marketing API takes. */
  id: string;
  name: string;
  currency: string;
  state: AdAccountState;
}

export interface AdsPage {
  id: string;
  name: string;
}

export interface AdsConnection {
  /** "ads:<ad account digits>" of the chosen ad account. */
  id: string;
  brand: string;
  fbUserId: string;
  fbUserName: string;
  /** Encrypted long-lived user token. Secret: never print, log or send it to a browser. */
  token: string;
  /** About 60 days after connecting; Meta does not say exactly, so this is the planning date, not a promise. */
  tokenExpiresAt: string;
  adAccounts: AdsAdAccount[];
  adAccountId: string;
  pages: AdsPage[];
  pageId: string;
  /** Whether a person confirmed the WhatsApp number is linked to the Page (the API does not tell us). */
  whatsappConfirmed: boolean;
  source: AdsSource;
  connectedAt: string;
}

export interface AdsFile {
  connections: AdsConnection[];
}

export class AdsApiError extends Error {
  constructor(step: string, detail: string) {
    super(`Meta ${step} failed: ${detail.slice(0, 400)}`);
    this.name = 'AdsApiError';
  }
}

const TOKEN_DAYS = 60;
const DAY_MS = 24 * 60 * 60 * 1000;

// ---- Meta calls -------------------------------------------------------------------------------------------------

async function graph(step: string, path: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${GRAPH}${path}`, { signal: AbortSignal.timeout(60_000) });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || body['error']) throw new AdsApiError(step, JSON.stringify(body['error'] ?? body));
  return body;
}

export interface AdsAuthorizeOptions {
  appId: string;
  redirectUri: string;
  state: string;
  /** "Facebook Login for Business" takes a configuration (made in the Meta app) instead of scopes. */
  configId?: string | undefined;
  /** Ask Meta to make the person log in again: used when they say "a different Facebook account". */
  reauthenticate?: boolean | undefined;
}

/** The Facebook page where the person approves ads access. */
export function adsAuthorizeUrl({ appId, redirectUri, state, configId, reauthenticate }: AdsAuthorizeOptions): string {
  const params = new URLSearchParams({ client_id: appId, redirect_uri: redirectUri, state, response_type: 'code' });
  if (configId) params.set('config_id', configId);
  else params.set('scope', ADS_SCOPES.join(','));
  if (reauthenticate) params.set('auth_type', 'reauthenticate');
  return `https://www.facebook.com/v23.0/dialog/oauth?${params}`;
}

export interface FacebookIdentity {
  id: string;
  name: string;
}

/** Who the token belongs to. */
export async function fetchIdentity(userToken: string): Promise<FacebookIdentity> {
  const body = await graph('identity', `/me?${new URLSearchParams({ fields: 'id,name', access_token: userToken })}`);
  const id = body['id'];
  if (typeof id !== 'string' || !id) throw new AdsApiError('identity', 'no "id" in the answer');
  return { id, name: typeof body['name'] === 'string' && body['name'] ? body['name'] : id };
}

/** Meta's numeric account_status as a plain word. */
export function adAccountState(status: unknown): AdAccountState {
  switch (Number(status)) {
    case 1:
      return 'active';
    case 2:
      return 'disabled';
    case 3:
      return 'unsettled';
    case 7:
    case 8:
    case 9:
      return 'in-review';
    case 100:
    case 101:
    case 202:
      return 'closed';
    default:
      return 'other';
  }
}

const digitsOf = (value: string): string => value.replace(/^act_/, '');

/** The ad accounts the person can manage and approved for this app. */
export async function listAdAccounts(userToken: string): Promise<AdsAdAccount[]> {
  const params = new URLSearchParams({ fields: 'account_id,name,currency,account_status', limit: '100', access_token: userToken });
  const body = await graph('list ad accounts', `/me/adaccounts?${params}`);
  const data = Array.isArray(body['data']) ? (body['data'] as Array<Record<string, unknown>>) : [];
  return data.flatMap((a) => {
    const raw = typeof a['account_id'] === 'string' ? a['account_id'] : typeof a['id'] === 'string' ? a['id'] : '';
    const digits = digitsOf(raw);
    if (!/^\d{5,25}$/.test(digits)) return [];
    return [{ id: `act_${digits}`, name: typeof a['name'] === 'string' && a['name'] ? a['name'] : `act_${digits}`, currency: typeof a['currency'] === 'string' ? a['currency'] : '', state: adAccountState(a['account_status']) }];
  });
}

/** The Pages the person manages (names only: no Page token is kept for ads). */
export async function listAdsPages(userToken: string): Promise<AdsPage[]> {
  const params = new URLSearchParams({ fields: 'id,name', limit: '100', access_token: userToken });
  const body = await graph('list pages', `/me/accounts?${params}`);
  const data = Array.isArray(body['data']) ? (body['data'] as Array<Record<string, unknown>>) : [];
  return data.flatMap((p) => (typeof p['id'] === 'string' && p['id'] ? [{ id: p['id'], name: typeof p['name'] === 'string' && p['name'] ? p['name'] : p['id'] }] : []));
}

export interface AdAccountHealth {
  ok: boolean;
  state: AdAccountState;
  /** Whether Meta lists a payment method on the account. Null when Meta did not say. */
  hasPaymentMethod: boolean | null;
  /** The account's balance as Meta states it, in the account's smallest currency unit. Null when not said. */
  balance: number | null;
  currency: string;
  error?: string;
}

/** Whether the ad account can run ads right now, read-only. */
export async function adAccountHealth(userToken: string, adAccountId: string): Promise<AdAccountHealth> {
  try {
    const params = new URLSearchParams({ fields: 'account_status,disable_reason,balance,currency,funding_source_details', access_token: userToken });
    const body = await graph('ad account check', `/${adAccountId}?${params}`);
    const state = adAccountState(body['account_status']);
    const funding = body['funding_source_details'];
    const balance = Number(body['balance']);
    return {
      ok: state === 'active',
      state,
      hasPaymentMethod: funding === undefined ? null : typeof funding === 'object' && funding !== null,
      balance: Number.isFinite(balance) ? balance : null,
      currency: typeof body['currency'] === 'string' ? body['currency'] : '',
      ...(state === 'active' ? {} : { error: `The ad account is ${state}.` }),
    };
  } catch (error) {
    return { ok: false, state: 'other', hasPaymentMethod: null, balance: null, currency: '', error: error instanceof Error ? error.message : String(error) };
  }
}

// ---- Same or different Facebook account ----------------------------------------------------------------------

export type ModeVerdict = { ok: true; source: AdsSource } | { ok: false; code: 'WRONG_ACCOUNT' | 'SAME_ACCOUNT'; error: string };

/**
 * Compares the person who just logged in for ads with the Facebook connection used for posting.
 * The posting connection may carry the login's id (new connections) or only its Pages (older ones), so both are used:
 * a known id decides; without one, a Page the person manages that is also connected for posting counts as "same".
 */
export function checkAccountMode(options: {
  mode: AccountMode;
  login: FacebookIdentity;
  pages: readonly AdsPage[];
  posting: ReadonlyArray<{ pageId: string; fbUserId?: string | undefined }>;
}): ModeVerdict {
  const { mode, login, pages, posting } = options;
  if (posting.length === 0) return { ok: true, source: 'ads-first' };
  const known = posting.flatMap((c) => (c.fbUserId ? [c.fbUserId] : []));
  const sameLogin = known.length > 0 ? known.includes(login.id) : pages.some((p) => posting.some((c) => c.pageId === p.id));
  const decided = known.length > 0 || sameLogin; // no id and no shared Page: we cannot tell, so a "different" choice is accepted
  if (mode === 'same') {
    if (sameLogin) return { ok: true, source: 'same-as-posting' };
    return { ok: false, code: 'WRONG_ACCOUNT', error: 'That is not the Facebook account used for posting. Log in with the same account, or choose "a different account".' };
  }
  if (mode === 'different') {
    if (decided && sameLogin) return { ok: false, code: 'SAME_ACCOUNT', error: 'That is the same Facebook account used for posting. Log in with another account, or choose "the same account".' };
    return { ok: true, source: 'different-account' };
  }
  return { ok: true, source: sameLogin && decided ? 'same-as-posting' : 'different-account' };
}

/** The same comparison the other way round: a posting login against the ads connection that already exists. */
export function checkPostingMode(options: { mode: AccountMode; loginId: string; ads: AdsConnection | undefined }): { ok: true } | { ok: false; code: 'WRONG_ACCOUNT' | 'SAME_ACCOUNT'; error: string } {
  const { mode, loginId, ads } = options;
  if (!ads || mode === 'any') return { ok: true };
  const same = ads.fbUserId === loginId;
  if (mode === 'same' && !same) return { ok: false, code: 'WRONG_ACCOUNT', error: 'That is not the Facebook account used for paid ads. Log in with the same account, or choose "a different account".' };
  if (mode === 'different' && same) return { ok: false, code: 'SAME_ACCOUNT', error: 'That is the same Facebook account used for paid ads. Log in with another account, or choose "the same account".' };
  return { ok: true };
}

// ---- Choosing and saving ----------------------------------------------------------------------------------------

/** The ad account to start with: the first active one, else the first. */
export function defaultAdAccount(accounts: readonly AdsAdAccount[]): AdsAdAccount | undefined {
  return accounts.find((a) => a.state === 'active') ?? accounts[0];
}

/** The Page to start with: one already connected for posting, else the first. */
export function defaultPage(pages: readonly AdsPage[], postingPageIds: readonly string[]): AdsPage | undefined {
  return pages.find((p) => postingPageIds.includes(p.id)) ?? pages[0];
}

export function parseAdsFile(raw: unknown): AdsFile {
  const list = (raw as { connections?: unknown } | null)?.connections;
  if (!Array.isArray(list)) throw new Error('ads file must contain a "connections" array');
  const connections = list.map((c: Record<string, unknown>, i): AdsConnection => {
    for (const key of ['id', 'brand', 'fbUserId', 'fbUserName', 'token', 'tokenExpiresAt', 'adAccountId', 'pageId', 'source', 'connectedAt'] as const) {
      if (typeof c[key] !== 'string' || !c[key]) throw new Error(`ads connections[${i}].${key} must be a non-empty string`);
    }
    if (!Array.isArray(c['adAccounts']) || !Array.isArray(c['pages'])) throw new Error(`ads connections[${i}] needs adAccounts and pages lists`);
    if (typeof c['whatsappConfirmed'] !== 'boolean') throw new Error(`ads connections[${i}].whatsappConfirmed must be true or false`);
    if (Number.isNaN(Date.parse(c['tokenExpiresAt'] as string))) throw new Error(`ads connections[${i}].tokenExpiresAt is not a date`);
    return c as unknown as AdsConnection;
  });
  return { connections };
}

export const adsFor = (file: AdsFile, brand: string): AdsConnection | undefined => file.connections.find((c) => c.brand === brand);

/** An ad account is used for one workspace at a time: who holds it, if it is not `brand`. */
export function adAccountHolder(file: AdsFile, adAccountId: string, brand: string): string | null {
  return file.connections.find((c) => c.brand !== brand && c.adAccountId === adAccountId)?.brand ?? null;
}

/** Saves a client's ads connection, replacing the one it had. */
export function saveAdsConnection(
  file: AdsFile,
  input: {
    brand: string;
    login: FacebookIdentity;
    userToken: string;
    adAccounts: AdsAdAccount[];
    pages: AdsPage[];
    adAccountId: string;
    pageId: string;
    source: AdsSource;
  },
  key: Buffer,
  now: number,
): AdsFile {
  const connection: AdsConnection = {
    id: `ads:${digitsOf(input.adAccountId)}`,
    brand: input.brand,
    fbUserId: input.login.id,
    fbUserName: input.login.name,
    token: encrypt(input.userToken, key),
    tokenExpiresAt: new Date(now + TOKEN_DAYS * DAY_MS).toISOString(),
    adAccounts: input.adAccounts,
    adAccountId: input.adAccountId,
    pages: input.pages,
    pageId: input.pageId,
    whatsappConfirmed: false,
    source: input.source,
    connectedAt: new Date(now).toISOString(),
  };
  return { connections: [...file.connections.filter((c) => c.brand !== input.brand), connection] };
}

export class AdsChoiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdsChoiceError';
  }
}

/** Changes which ad account or Page a connection uses, or records the WhatsApp confirmation. Only listed choices are accepted. */
export function chooseAdsAssets(
  file: AdsFile,
  brand: string,
  choice: { adAccountId?: string; pageId?: string; whatsappConfirmed?: boolean },
): AdsFile {
  const current = adsFor(file, brand);
  if (!current) throw new AdsChoiceError('this client has no paid ads connection');
  let next: AdsConnection = { ...current };
  if (choice.adAccountId !== undefined) {
    if (!current.adAccounts.some((a) => a.id === choice.adAccountId)) throw new AdsChoiceError('that ad account was not approved for this connection');
    if (adAccountHolder(file, choice.adAccountId, brand)) throw new AdsChoiceError('that ad account is already used by another client');
    next = { ...next, adAccountId: choice.adAccountId, id: `ads:${digitsOf(choice.adAccountId)}` };
  }
  if (choice.pageId !== undefined) {
    if (!current.pages.some((p) => p.id === choice.pageId)) throw new AdsChoiceError('that Page was not approved for this connection');
    next = { ...next, pageId: choice.pageId };
  }
  if (choice.whatsappConfirmed !== undefined) next = { ...next, whatsappConfirmed: choice.whatsappConfirmed };
  return { connections: file.connections.map((c) => (c.brand === brand ? next : c)) };
}

export const removeAdsConnection = (file: AdsFile, brand: string): AdsFile => ({ connections: file.connections.filter((c) => c.brand !== brand) });

export const adsToken = (connection: AdsConnection, key: Buffer): string => decrypt(connection.token, key);

/** What a screen or a product may see of a connection: everything except the token. */
export interface AdsView {
  brand: string;
  facebookUser: string;
  adAccountId: string;
  adAccountName: string;
  currency: string;
  adAccountState: AdAccountState;
  pageId: string;
  pageName: string;
  adAccounts: AdsAdAccount[];
  pages: AdsPage[];
  whatsappConfirmed: boolean;
  source: AdsSource;
  connectedAt: string;
  tokenExpiresAt: string;
}

export function adsView(connection: AdsConnection): AdsView {
  const account = connection.adAccounts.find((a) => a.id === connection.adAccountId);
  const page = connection.pages.find((p) => p.id === connection.pageId);
  return {
    brand: connection.brand,
    facebookUser: connection.fbUserName,
    adAccountId: connection.adAccountId,
    adAccountName: account?.name ?? connection.adAccountId,
    currency: account?.currency ?? '',
    adAccountState: account?.state ?? 'other',
    pageId: connection.pageId,
    pageName: page?.name ?? connection.pageId,
    adAccounts: connection.adAccounts,
    pages: connection.pages,
    whatsappConfirmed: connection.whatsappConfirmed,
    source: connection.source,
    connectedAt: connection.connectedAt,
    tokenExpiresAt: connection.tokenExpiresAt,
  };
}

/** The Facebook posting connections of a client, as the mode check needs them. */
export function postingFacebook(channels: ChannelFile, brand: string): Array<{ pageId: string; fbUserId?: string | undefined }> {
  return channels.channels.flatMap((c) => (c.platform === 'facebook' && c.brand === brand ? [{ pageId: c.pageId, fbUserId: c.fbUserId }] : []));
}

/**
 * How the ads login relates to the Facebook connections for posting as they are now (it can change after ads were connected):
 * none = nothing connected for posting; same / different = decided by the recorded login; unknown = connected before logins were recorded.
 */
export type PostingRelation = 'none' | 'same' | 'different' | 'unknown';

export function postingRelation(channels: ChannelFile, brand: string, fbUserId: string): PostingRelation {
  const posting = postingFacebook(channels, brand);
  if (posting.length === 0) return 'none';
  const known = posting.flatMap((c) => (c.fbUserId ? [c.fbUserId] : []));
  if (known.length === 0) return 'unknown';
  return known.includes(fbUserId) ? 'same' : 'different';
}
