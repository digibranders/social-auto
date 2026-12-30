import { createHash } from 'node:crypto';
import { EditError } from './overrides.js';
import type { Channel } from './channels.js';
import { DEFAULT_WEEKLY_LIMIT, MAX_WEEKLY_LIMIT, assertWithinLimit } from './quota.js';

/** A client added in the dashboard, kept apart from the clients the content job plans posts for. */
export interface AddedClient {
  /** Lower-case slug, e.g. "brand-basket". The dashboard shows it as "Brand Basket". */
  brand: string;
  createdAt: string;
  /** The product that owns it (e.g. "brandbasket"); missing for clients added by hand in the dashboard. */
  product?: string;
  /** The product's own id for this customer, so asking twice never makes two. */
  externalId?: string;
  /** The product's id for the customer who owns several brands (workspaces) under one login; missing means the workspace's own externalId (a group of one). */
  group?: string;
  /** A brand put away by its customer: paused, kept, and no longer counted against the customer's brands. */
  archived?: true;
  /** Set when putting the brand away is what paused it (so bringing it back lifts only that pause, never one the team made). */
  archivedPause?: true;
  /** The name to show, when the slug alone would read badly. */
  name?: string;
  /** The client's own website (plain https address) that posts are planned from. */
  website?: string;
  /** What to post, where and for how long: one entry per plan, each with its own platforms, so Instagram can have a different rhythm from LinkedIn. The content job makes the posters; nothing posts before they are approved. */
  plans?: ClientPlan[];
  /** The most posters a week the website may make for each channel; missing means the default (3). */
  weeklyLimit?: number;
  /** True when every poster made from the website must carry the website's real logo; otherwise a poster may use the brand name as text when no usable logo exists. Missing means false. */
  requireAuthenticLogo?: boolean;
  /** Who approves the posters made from the website: `manual` (the default, not stored) means a person approves each one in Review; `auto` means a poster that passes every automatic check is approved by the system and released. */
  approvalMode?: 'manual' | 'auto';
  /** The days of the week the customer wants posts on, for each channel (see posting-days.ts). A channel with no entry keeps the usual spread. */
  postingDays?: Partial<Record<'instagram' | 'facebook' | 'linkedin' | 'google', Array<'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun'>>>;
  /** Automatic posting, the customer's own choice for the channels listed: the system approves their checked posters inside the safety window (see auto-posting.ts). Missing means every poster waits for her. */
  autoPosting?: { channels: Array<'instagram' | 'facebook' | 'linkedin' | 'google'>; safetyHours: number; consentBy: string; consentAt: string };
  /** What the AI may cost for this client in a calendar month, in dollars. Missing means the engine's default limit (about $8); the engine refuses to buy anything past it. */
  spendCapUsd?: number;
}

/** The largest monthly AI spend limit that may be set for a client, in dollars; a larger figure is almost certainly a typing mistake. */
export const MAX_SPEND_CAP_USD = 500;

export const PLAN_PLATFORMS = ['instagram', 'facebook', 'linkedin', 'google'] as const;
export const PLAN_WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export const MAX_PLAN_DAYS = 31;
export const MAX_PLANS_PER_CLIENT = 8;

/** The id of one connected channel, as posts name it: "facebook:<page id>", "linkedin:<member id>", "google:<location id>", "instagram:<account id>". */
const CHANNEL_ID = /^(facebook|linkedin|google|instagram):[A-Za-z0-9_.:@-]{1,120}$/;

export interface ClientPlan {
  platforms: string[];
  /** The exact connected account each platform of the plan posts to, one id per platform. A platform without one posts to the client's only account on it, and to none when there are several. */
  channelIds?: string[];
  /** YYYY-MM-DD, the first day that may be posted on. */
  startDate: string;
  /** 1 is a single day. */
  durationDays: number;
  postsPerWeek?: number;
  weekdays?: string[];
  time: string;
  utcOffset: string;
  /** A weekly carousel: each week one posting day (the last posting weekday) is a carousel instead of a single poster; it replaces a post and never adds one. */
  carousel?: true;
}

const isRealDate = (date: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(date) && new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date;

/** Today's date at a UTC offset like "+05:30". */
function todayAt(utcOffset: string, now: number): string {
  const sign = utcOffset.startsWith('-') ? -1 : 1;
  const [h = 0, m = 0] = utcOffset.slice(1).split(':').map(Number);
  return new Date(now + sign * (h * 60 + m) * 60_000).toISOString().slice(0, 10);
}

/** The time of day now at a UTC offset like "+05:30", as HH:MM. */
function nowTimeAt(utcOffset: string, now: number): string {
  const sign = utcOffset.startsWith('-') ? -1 : 1;
  const [h = 0, m = 0] = utcOffset.slice(1).split(':').map(Number);
  return new Date(now + sign * (h * 60 + m) * 60_000).toISOString().slice(11, 16);
}

/** Reads a posting plan from untrusted data, or says in plain words what is wrong. A saved plan may have a start date that has since passed. */
export function parseClientPlan(raw: unknown, now: number, options: { allowPast?: boolean } = {}): ClientPlan {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new EditError('the posting plan is not valid');
  const r = raw as Record<string, unknown>;
  const platforms = r['platforms'];
  if (!Array.isArray(platforms) || platforms.length === 0) throw new EditError('choose at least one platform to post on');
  const chosen = new Set<string>();
  for (const p of platforms) {
    if (typeof p !== 'string' || !(PLAN_PLATFORMS as readonly string[]).includes(p)) throw new EditError(`"${String(p)}" is not a platform to post on`);
    chosen.add(p);
  }
  const time = r['time'] === undefined ? '10:00' : r['time'];
  const utcOffset = r['utcOffset'] === undefined ? '+05:30' : r['utcOffset'];
  if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new EditError('the time must look like 10:00');
  if (typeof utcOffset !== 'string' || !/^[+-](0\d|1[0-4]):[0-5]\d$/.test(utcOffset)) throw new EditError('the time zone must look like +05:30');
  const startDate = r['startDate'];
  if (typeof startDate !== 'string' || !isRealDate(startDate)) throw new EditError('the start date must be a real date');
  if (!options.allowPast && startDate < todayAt(utcOffset, now)) throw new EditError('the start date is in the past');
  if (!options.allowPast && startDate === todayAt(utcOffset, now) && time <= nowTimeAt(utcOffset, now)) throw new EditError('that time has already passed today; choose a later time or start tomorrow');
  const durationDays = r['durationDays'];
  if (typeof durationDays !== 'number' || !Number.isInteger(durationDays) || durationDays < 1 || durationDays > MAX_PLAN_DAYS) throw new EditError(`the length must be from 1 to ${MAX_PLAN_DAYS} days`);
  const plan: ClientPlan = { platforms: PLAN_PLATFORMS.filter((p) => chosen.has(p)), startDate, durationDays, time, utcOffset };
  if (r['channelIds'] !== undefined) {
    const ids = r['channelIds'];
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > PLAN_PLATFORMS.length) throw new EditError('the accounts to post to must be a short list of account ids');
    const byPlatform = new Map<string, string>();
    for (const id of ids) {
      if (typeof id !== 'string' || !CHANNEL_ID.test(id)) throw new EditError('one of the accounts to post to is not a valid account id');
      const platform = id.slice(0, id.indexOf(':'));
      if (!chosen.has(platform)) throw new EditError(`the account ${id} is for ${platform}, which is not one of this plan's platforms`);
      if (byPlatform.has(platform)) throw new EditError(`choose one account for ${platform}, not two`);
      byPlatform.set(platform, id);
    }
    plan.channelIds = PLAN_PLATFORMS.flatMap((p) => (byPlatform.has(p) ? [byPlatform.get(p) as string] : []));
  }
  if (r['weekdays'] !== undefined) {
    const days = r['weekdays'];
    if (!Array.isArray(days) || days.length === 0 || !days.every((d) => typeof d === 'string' && (PLAN_WEEKDAYS as readonly string[]).includes(d.trim().toLowerCase().slice(0, 3)))) throw new EditError('the weekdays must be a list like mon, wed, fri');
    const set = new Set((days as string[]).map((d) => d.trim().toLowerCase().slice(0, 3)));
    plan.weekdays = PLAN_WEEKDAYS.filter((d) => set.has(d));
  } else if (r['postsPerWeek'] !== undefined) {
    const n = r['postsPerWeek'];
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 7) throw new EditError('posts per week must be from 1 to 7');
    plan.postsPerWeek = n;
  }
  if (r['carousel'] !== undefined) {
    if (typeof r['carousel'] !== 'boolean') throw new EditError('carousel must be true or false');
    if (r['carousel']) {
      if (durationDays < 2) throw new EditError('a weekly carousel needs a plan of more than one day');
      const perWeek = plan.weekdays ? plan.weekdays.length : plan.postsPerWeek ?? 7;
      if (perWeek < 2) throw new EditError('a weekly carousel needs at least two posting days a week, so it replaces one post and does not take the only one');
      plan.carousel = true;
    }
  }
  return plan;
}

export interface ClientsFile {
  clients: AddedClient[];
}

export const MAX_ADDED_CLIENTS = 2000;
const BRAND = /^[a-z0-9][a-z0-9-]{0,40}$/;

export const isBrandSlug = (value: unknown): value is string => typeof value === 'string' && BRAND.test(value);

export function parseClientsFile(raw: unknown): ClientsFile {
  const list = (raw as { clients?: unknown } | null)?.clients;
  if (!Array.isArray(list)) throw new Error('clients file must contain a "clients" array');
  return {
    clients: list.map((c: Record<string, unknown>, i): AddedClient => {
      if (!isBrandSlug(c['brand'])) throw new Error(`clients[${i}].brand is malformed`);
      if (typeof c['createdAt'] !== 'string') throw new Error(`clients[${i}].createdAt must be a string`);
      for (const key of ['product', 'externalId', 'name', 'website', 'group'] as const) {
        if (c[key] !== undefined && typeof c[key] !== 'string') throw new Error(`clients[${i}].${key} must be a string`);
      }
      if (c['group'] !== undefined && !isExternalId(c['group'])) throw new Error(`clients[${i}].group is malformed`);
      if ((c['archived'] !== undefined && c['archived'] !== true) || (c['archivedPause'] !== undefined && c['archivedPause'] !== true)) throw new Error(`clients[${i}].archived and archivedPause must be true when present`);
      if (c['weeklyLimit'] !== undefined && (typeof c['weeklyLimit'] !== 'number' || !Number.isInteger(c['weeklyLimit']) || c['weeklyLimit'] < 1 || c['weeklyLimit'] > MAX_WEEKLY_LIMIT)) throw new Error(`clients[${i}].weeklyLimit must be a whole number from 1 to ${MAX_WEEKLY_LIMIT}`);
      if (c['requireAuthenticLogo'] !== undefined && typeof c['requireAuthenticLogo'] !== 'boolean') throw new Error(`clients[${i}].requireAuthenticLogo must be true or false`);
      if (c['approvalMode'] !== undefined && c['approvalMode'] !== 'manual' && c['approvalMode'] !== 'auto') throw new Error(`clients[${i}].approvalMode must be "manual" or "auto"`);
      if (c['spendCapUsd'] !== undefined && !isSpendCap(c['spendCapUsd'])) throw new Error(`clients[${i}].spendCapUsd must be a positive amount in dollars, at most ${MAX_SPEND_CAP_USD}`);
      // A client saved by the first version has one `plan`; it is read as a list of one.
      const { plan: single, ...rest } = c as Record<string, unknown>;
      const listed = rest['plans'] !== undefined ? rest['plans'] : single !== undefined ? [single] : undefined;
      if (listed !== undefined) {
        if (!Array.isArray(listed) || listed.length > MAX_PLANS_PER_CLIENT) throw new Error(`clients[${i}].plans must be a list of at most ${MAX_PLANS_PER_CLIENT}`);
        listed.forEach((entry, n) => {
          try {
            parseClientPlan(entry, 0, { allowPast: true });
          } catch (error) {
            throw new Error(`clients[${i}].plans[${n}] is not valid: ${error instanceof Error ? error.message : String(error)}`);
          }
        });
        return { ...rest, plans: listed } as unknown as AddedClient;
      }
      return rest as unknown as AddedClient;
    }),
  };
}

/** "Brand Basket!" becomes "brand-basket": letters and digits only, words joined by one dash. */
export function slugFor(name: unknown): string {
  if (typeof name !== 'string') throw new EditError('write the client\'s name');
  const slug = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 41)
    .replace(/-+$/g, '');
  if (!isBrandSlug(slug)) throw new EditError('the name needs at least one letter or number');
  return slug;
}

const REFUSED_SUFFIXES = ['.local', '.localhost', '.internal', '.lan', '.home', '.corp', '.intranet', '.test', '.invalid', '.example'];
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * The plain address of a client's website: https, host only. The content job fetches it from the server, so it must be
 * a public web address: no logins, ports, local or private hosts, and no addresses written as numbers.
 */
export function normalizeWebsite(input: unknown): string {
  if (typeof input !== 'string' || input.trim() === '') throw new EditError('write the website\'s address, like example.com');
  const text = input.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new EditError('that is not a website address');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new EditError('the website address must start with http or https');
  if (url.username || url.password) throw new EditError('the website address must not contain a login');
  if (url.port) throw new EditError('write the website address without a port number');
  const host = url.hostname.toLowerCase();
  const labels = host.split('.');
  const bad =
    host.length > 253 ||
    host.includes(':') ||
    labels.length < 2 ||
    !labels.every((label) => LABEL.test(label)) ||
    !/^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(labels[labels.length - 1] as string) ||
    REFUSED_SUFFIXES.some((suffix) => host.endsWith(suffix));
  if (bad) throw new EditError('that is not a public website address');
  return `https://${host}`;
}

/**
 * The address of one page of a website, for a customer who gave a single page to read: the website's host and the page's own path, never the query or the anchor.
 * What a website address may not be, a page address may not be either. The customer's saved website stays the host alone (normalizeWebsite).
 */
export function normalizePage(input: unknown): string {
  const site = normalizeWebsite(input);
  const text = (input as string).trim();
  const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  const path = url.pathname.replace(/\/+$/, '');
  if (`${site}${path}`.length > 200) throw new EditError('that page address is too long');
  return `${site}${path}`;
}

/** Adds a client, refusing a name that is already a client (planned or added). */
export function addClient(file: ClientsFile, name: unknown, existing: ReadonlySet<string>, now: number, website?: unknown, plan?: unknown, requireAuthenticLogo?: unknown): { file: ClientsFile; brand: string } {
  const brand = slugFor(name);
  const site = website === undefined || website === null || (typeof website === 'string' && website.trim() === '') ? undefined : normalizeWebsite(website);
  const posting = plan === undefined || plan === null ? undefined : parseClientPlan(plan, now);
  if (posting && !site) throw new EditError('a posting plan needs the client\'s website to make the posts from');
  if (posting) assertWithinLimit([], posting, DEFAULT_WEEKLY_LIMIT, now);
  if (requireAuthenticLogo !== undefined && typeof requireAuthenticLogo !== 'boolean') throw new EditError('the real-logo setting must be true or false');
  if (existing.has(brand) || file.clients.some((c) => c.brand === brand)) throw new EditError('there is already a client with that name', 409);
  if (file.clients.length >= MAX_ADDED_CLIENTS) throw new EditError('too many added clients; remove one first');
  return { file: { clients: [...file.clients, { brand, createdAt: new Date(now).toISOString(), ...(site ? { website: site } : {}), ...(posting ? { plans: [posting] } : {}), ...(requireAuthenticLogo === true ? { requireAuthenticLogo: true } : {}) }] }, brand };
}

/** Sets or clears (empty) the website of a client added in the dashboard. */
export function setWebsite(file: ClientsFile, brand: string, website: unknown): ClientsFile {
  const index = file.clients.findIndex((c) => c.brand === brand);
  if (index === -1) throw new EditError('only a client added in the dashboard has a website here', 404);
  const clear = website === null || (typeof website === 'string' && website.trim() === '');
  const site = clear ? undefined : normalizeWebsite(website);
  const { website: _old, ...rest } = file.clients[index] as AddedClient;
  return { clients: file.clients.map((c, i) => (i === index ? { ...rest, ...(site ? { website: site } : {}) } : c)) };
}

/**
 * Binds a plan to exact accounts. An account named in the plan must be connected to this client. A platform with no account named uses the client's only
 * account on it; with two or more the owner must choose, because a poster sent to a guessed account cannot be taken back. A platform with none connected
 * yet is left unbound (nothing is sent to it until one is).
 */
export function bindPlanChannels(plan: ClientPlan, connected: readonly Pick<Channel, 'id' | 'platform' | 'brand'>[], brand: string): ClientPlan {
  const mine = connected.filter((c) => c.brand === brand);
  const ids: string[] = [];
  for (const platform of plan.platforms) {
    const named = plan.channelIds?.find((id) => id.startsWith(`${platform}:`));
    const onPlatform = mine.filter((c) => c.platform === platform);
    if (named) {
      if (!onPlatform.some((c) => c.id === named)) throw new EditError(`the account ${named} is not connected to this client`);
      ids.push(named);
    } else if (onPlatform.length === 1) {
      ids.push((onPlatform[0] as { id: string }).id);
    } else if (onPlatform.length > 1) {
      throw new EditError(`this client has ${onPlatform.length} ${platform} accounts connected: choose which one the plan posts to`);
    }
  }
  const { channelIds: _named, ...rest } = plan;
  return ids.length > 0 ? { ...rest, channelIds: ids } : rest;
}

/** Adds one more posting plan to a client added in the dashboard (it needs the client's website). The plans already there, and the posters already made for them, are left alone. */
export function addPlan(file: ClientsFile, brand: string, plan: unknown, now: number, connected?: readonly Pick<Channel, 'id' | 'platform' | 'brand'>[]): ClientsFile {
  const index = file.clients.findIndex((c) => c.brand === brand);
  if (index === -1) throw new EditError('only a client added in the dashboard has a posting plan here', 404);
  const current = file.clients[index] as AddedClient;
  // A product's customer asks for their own posts when they want them; a plan would make and draw posters on a timetable nobody asked for.
  if (current.product !== undefined) throw new EditError('this customer asks for their own posts, so a posting plan cannot be added', 409, 'CONFLICT');
  if (!current.website) throw new EditError('add the client\'s website first: the posts are made from it');
  const parsed = parseClientPlan(plan, now);
  const added = connected ? bindPlanChannels(parsed, connected, brand) : parsed;
  const plans = current.plans ?? [];
  if (plans.length >= MAX_PLANS_PER_CLIENT) throw new EditError(`a client can have at most ${MAX_PLANS_PER_CLIENT} plans; remove one first`);
  if (plans.some((p) => JSON.stringify(p) === JSON.stringify(added))) throw new EditError('that plan is already there');
  assertWithinLimit(plans, added, current.weeklyLimit ?? DEFAULT_WEEKLY_LIMIT, now);
  return { clients: file.clients.map((c, i) => (i === index ? { ...current, plans: [...plans, added] } : c)) };
}

/** Sets how many posters a week the website may make for each channel of a client. It only governs plans added afterwards; a plan already there stays. */
export function setWeeklyLimit(file: ClientsFile, brand: string, limit: unknown): ClientsFile {
  const index = file.clients.findIndex((c) => c.brand === brand);
  if (index === -1) throw new EditError('only a client added in the dashboard has a posting limit here', 404);
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_WEEKLY_LIMIT) throw new EditError(`the limit must be a whole number from 1 to ${MAX_WEEKLY_LIMIT} posts a week`);
  const { weeklyLimit: _old, ...rest } = file.clients[index] as AddedClient;
  return { clients: file.clients.map((c, i) => (i === index ? { ...rest, ...(limit !== DEFAULT_WEEKLY_LIMIT ? { weeklyLimit: limit } : {}) } : c)) };
}

/** Sets whether every poster made from the client's website must carry its real logo. False is the default and is not stored. */
export function setRequireAuthenticLogo(file: ClientsFile, brand: string, required: unknown): ClientsFile {
  const index = file.clients.findIndex((c) => c.brand === brand);
  if (index === -1) throw new EditError('only a client added in the dashboard has a logo setting here', 404);
  if (typeof required !== 'boolean') throw new EditError('the real-logo setting must be true or false');
  const { requireAuthenticLogo: _old, ...rest } = file.clients[index] as AddedClient;
  return { clients: file.clients.map((c, i) => (i === index ? { ...rest, ...(required ? { requireAuthenticLogo: true } : {}) } : c)) };
}

/** Takes one plan off a client (by its place in the list). Posters already made for it stay in the review queue; no more are made. */
export function removePlan(file: ClientsFile, brand: string, position: unknown): ClientsFile {
  const index = file.clients.findIndex((c) => c.brand === brand);
  if (index === -1) throw new EditError('only a client added in the dashboard has a posting plan here', 404);
  const current = file.clients[index] as AddedClient;
  const plans = current.plans ?? [];
  if (typeof position !== 'number' || !Number.isInteger(position) || position < 0 || position >= plans.length) throw new EditError('that plan was not found', 404);
  const { plans: _old, ...rest } = current;
  const left = plans.filter((_, n) => n !== position);
  return { clients: file.clients.map((c, i) => (i === index ? { ...rest, ...(left.length > 0 ? { plans: left } : {}) } : c)) };
}

/** Every client the system knows: the planned ones from the content job, then the ones added by hand. */
export function allBrands(planned: Iterable<string>, file: ClientsFile): Set<string> {
  return new Set([...planned, ...file.clients.map((c) => c.brand)]);
}

const EXTERNAL_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
export const MAX_NAME_LENGTH = 80;

export const isExternalId = (value: unknown): value is string => typeof value === 'string' && EXTERNAL_ID.test(value);

/** The workspace id (brand) for a product's customer: stable, readable, and unique to that product. */
export function workspaceBrand(product: string, externalId: string): string {
  const tail = externalId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20).replace(/-+$/g, '');
  const digest = createHash('sha256').update(`${product}:${externalId}`).digest('hex').slice(0, 6);
  return `${product}-${tail ? `${tail}-` : ''}${digest}`;
}

/** The customer a workspace belongs to: its group, or itself when it has none. Only a product's own workspaces have one. */
export const groupOf = (client: AddedClient): string | undefined => (client.product === undefined ? undefined : (client.group ?? client.externalId));

/** The file with a brand put away or brought back. `pausedByArchive` says whether putting it away is what paused it. */
export function setArchived(file: ClientsFile, brand: string, archived: boolean, pausedByArchive: boolean): ClientsFile {
  if (!file.clients.some((c) => c.brand === brand)) throw new EditError('no such workspace', 404, 'WORKSPACE_NOT_FOUND');
  return {
    clients: file.clients.map((c) => {
      if (c.brand !== brand) return c;
      const { archived: _a, archivedPause: _p, ...rest } = c;
      return archived ? { ...rest, archived: true as const, ...(pausedByArchive ? { archivedPause: true as const } : {}) } : rest;
    }),
  };
}

/** The file with a workspace's shown name changed. Trimmed and cut like a name given at creation; blank is refused. Nothing but the name changes. */
export function setWorkspaceName(file: ClientsFile, brand: string, name: unknown): ClientsFile {
  const shown = typeof name === 'string' ? name.trim().slice(0, MAX_NAME_LENGTH) : '';
  if (shown === '') throw new EditError('name must be some text', 400, 'INVALID_REQUEST');
  if (!file.clients.some((c) => c.brand === brand)) throw new EditError('no such workspace', 404, 'WORKSPACE_NOT_FOUND');
  return { clients: file.clients.map((c) => (c.brand === brand ? { ...c, name: shown } : c)) };
}

/** The workspaces of one product's customer (group), oldest first. Another product's workspaces are never in it. */
export const workspacesInGroup = (file: ClientsFile, product: string, group: string): AddedClient[] =>
  file.clients.filter((c) => c.product === product && groupOf(c) === group).sort((a, b) => a.createdAt.localeCompare(b.createdAt));

/** Finds a product's customer by the product's own id. Another product's customers are never found. */
export const findWorkspace = (file: ClientsFile, product: string, externalId: string): AddedClient | undefined =>
  file.clients.find((c) => c.product === product && c.externalId === externalId);

/** Creates a workspace for a product's customer, or returns the one that already exists (asking twice is safe). */
export function ensureWorkspace(
  file: ClientsFile,
  product: string,
  externalId: unknown,
  name: unknown,
  now: number,
  group?: unknown,
): { file: ClientsFile; client: AddedClient; created: boolean } {
  if (!isExternalId(externalId)) throw new EditError('externalId must be 1-64 letters, digits or . _ : -', 400, 'INVALID_EXTERNAL_ID');
  if (group !== undefined && !isExternalId(group)) throw new EditError('group must be 1-64 letters, digits or . _ : -', 400, 'INVALID_GROUP');
  const shown = typeof name === 'string' ? name.trim().slice(0, MAX_NAME_LENGTH) : '';
  const existing = findWorkspace(file, product, externalId);
  if (existing) {
    // A workspace belongs to one customer for good: asking again with another group is a mistake, not a move.
    if (group !== undefined && group !== groupOf(existing)) throw new EditError('this brand already belongs to another customer', 409, 'GROUP_MISMATCH');
    return { file, client: existing, created: false };
  }
  if (file.clients.length >= MAX_ADDED_CLIENTS) throw new EditError('too many clients', 409, 'OVER_LIMIT');
  const brand = workspaceBrand(product, externalId);
  const client: AddedClient = { brand, createdAt: new Date(now).toISOString(), product, externalId, ...(group !== undefined && group !== externalId ? { group } : {}), ...(shown ? { name: shown } : {}) };
  return { file: { clients: [...file.clients, client] }, client, created: true };
}

/** Sets who approves a client's posters: a person ("manual", the default, not stored) or the system after its automatic checks ("auto"). It governs posters made from now on and the ones still waiting. */
export function setApprovalMode(file: ClientsFile, brand: string, mode: unknown): ClientsFile {
  if (mode !== 'manual' && mode !== 'auto') throw new EditError('the approval mode must be "manual" or "auto"');
  const index = file.clients.findIndex((c) => c.brand === brand);
  if (index === -1) throw new EditError('only a client added in the dashboard has an approval mode here', 404);
  // A product's customer approves their own posters; nobody, and nothing automatic, approves for them.
  if (mode === 'auto' && (file.clients[index] as AddedClient).product !== undefined) throw new EditError('this customer approves their own posters, so the approval cannot be made automatic', 409, 'CONFLICT');
  const { approvalMode: _old, ...rest } = file.clients[index] as AddedClient;
  return { clients: file.clients.map((c, i) => (i === index ? { ...rest, ...(mode === 'auto' ? { approvalMode: 'auto' as const } : {}) } : c)) };
}

/** A usable monthly spend limit: a positive number of dollars, at most MAX_SPEND_CAP_USD, in whole cents. */
function isSpendCap(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_SPEND_CAP_USD && Math.round(value * 100) / 100 === value;
}

/** Sets what the AI may cost for a client in a calendar month; `null` takes the client back to the engine's default limit. */
export function setSpendCap(file: ClientsFile, brand: string, cap: unknown): ClientsFile {
  if (cap !== null && !isSpendCap(cap)) throw new EditError(`the monthly limit must be an amount in dollars above 0 and at most ${MAX_SPEND_CAP_USD}, in whole cents`);
  const index = file.clients.findIndex((c) => c.brand === brand);
  if (index === -1) throw new EditError('only a client added in the dashboard has a monthly limit here', 404);
  const { spendCapUsd: _old, ...rest } = file.clients[index] as AddedClient;
  return { clients: file.clients.map((c, i) => (i === index ? { ...rest, ...(cap !== null ? { spendCapUsd: cap } : {}) } : c)) };
}

/** What the status feed says of a client the dashboard added: name, product, website, plans, the effective weekly limit, the real-logo setting, the approval mode and the monthly spend limit when one was set. */
export function clientFeedDetails(c: AddedClient): { name?: string; product?: string; website?: string; plans?: ClientPlan[]; weeklyLimit: number; requireAuthenticLogo?: true; approvalMode: 'manual' | 'auto'; spendCapUsd?: number; postingDays?: NonNullable<AddedClient['postingDays']>; autoPosting?: NonNullable<AddedClient['autoPosting']> } {
  return {
    ...(c.spendCapUsd !== undefined ? { spendCapUsd: c.spendCapUsd } : {}),
    ...(c.postingDays && Object.keys(c.postingDays).length > 0 ? { postingDays: c.postingDays } : {}),
    ...(c.autoPosting && c.autoPosting.channels.length > 0 ? { autoPosting: c.autoPosting } : {}),
    ...(c.name ? { name: c.name } : {}), ...(c.product ? { product: c.product } : {}), ...(c.website ? { website: c.website } : {}),
    ...(c.plans && c.plans.length > 0 ? { plans: c.plans } : {}), weeklyLimit: c.weeklyLimit ?? DEFAULT_WEEKLY_LIMIT, ...(c.requireAuthenticLogo ? { requireAuthenticLogo: true as const } : {}), approvalMode: c.product !== undefined ? 'manual' : (c.approvalMode ?? 'manual'),
  };
}
