/**
 * "Count clicks" on a template's website button. Meta holds our own address ending in {{1}}; each send gets its own code there, and the public
 * redirect (api/_public/whatsapp-click.ts) turns the code back into the address the owner saved. Pure; the files are in whatsapp-click-store.ts.
 *
 * A code is: the business's tag (8) + which saved address (6) + 96 random bits (16). The address is kept apart from the sends, so a link in
 * an old message still opens after its send has been dropped from the bounded list; it is only no longer counted. Nothing here names a person.
 */
export const CLICK_PATH = '/api/click';
/** The code in the sample address Meta reviews the template with. */
export const EXAMPLE_CODE = 'example';
export const CLICK_CODE = /^([A-Za-z0-9_-]{8})([A-Za-z0-9_-]{6})([A-Za-z0-9_-]{16})$/;

export const MAX_CLICK_SENDS = 20_000;
const MAX_CLICK_URLS = 1_000;
const KEEP_MS = 180 * 86_400_000;
const MAX_TARGET = 2_000;

export interface ClickSend {
  /** The random part of the code. */
  k: string;
  /** Which saved address. */
  u: string;
  at: number;
  /** Meta's id of the message, once it has taken it. */
  m?: string;
  /** The first click by a person. */
  c?: number;
}

export interface ClickFile {
  tag?: string;
  urls: { r: string; u: string }[];
  sends: ClickSend[];
}

export const EMPTY_CLICKS: ClickFile = { urls: [], sends: [] };

/** Which business each tag belongs to. */
export interface ClickIndex {
  tags: Record<string, string>;
}

export const EMPTY_CLICK_INDEX: ClickIndex = { tags: {} };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export function parseClickFile(raw: unknown): ClickFile {
  if (!isRecord(raw) || !Array.isArray(raw['urls']) || !Array.isArray(raw['sends'])) throw new Error('the click links file is not readable');
  const urls = (raw['urls'] as unknown[]).filter((e): e is { r: string; u: string } => isRecord(e) && typeof e['r'] === 'string' && typeof e['u'] === 'string');
  const sends = (raw['sends'] as unknown[]).filter((e): e is ClickSend => isRecord(e) && typeof e['k'] === 'string' && typeof e['u'] === 'string' && typeof e['at'] === 'number');
  return { ...(typeof raw['tag'] === 'string' ? { tag: raw['tag'] } : {}), urls, sends };
}

export function parseClickIndex(raw: unknown): ClickIndex {
  if (!isRecord(raw) || !isRecord(raw['tags'])) throw new Error('the click index file is not readable');
  return { tags: Object.fromEntries(Object.entries(raw['tags']).filter((e): e is [string, string] => typeof e[1] === 'string')) };
}

/** The sends with new ones added, without those too old, and only the newest. */
export function addClickSends(file: ClickFile, added: readonly ClickSend[], now: number): ClickFile {
  return { ...file, sends: [...file.sends.filter((s) => now - s.at < KEEP_MS), ...added].slice(-MAX_CLICK_SENDS) };
}

export const keepUrls = (urls: ClickFile['urls']): ClickFile['urls'] => urls.slice(-MAX_CLICK_URLS);

/** The address a click may be sent to, made safe for a header; null unless it is a plain https address. */
export function clickTarget(url: string): string | null {
  if (url.length > MAX_TARGET || !URL.canParse(url)) return null;
  const parsed = new URL(url);
  return parsed.protocol === 'https:' && !parsed.username && !parsed.password ? parsed.href : null;
}

/**
 * What a tracked button's address starts with, from PUBLIC_ORIGIN (the same setting the other public links use); null when it is not set
 * or is not https, and then counting is not offered. Plain http is taken only for this machine, for local testing.
 */
export function clickBase(env: NodeJS.ProcessEnv = process.env): string | null {
  const origin = (env['PUBLIC_ORIGIN'] ?? '').trim().replace(/\/+$/, '');
  if (!URL.canParse(origin)) return null;
  const { protocol, hostname, search, hash } = new URL(origin);
  const local = protocol === 'http:' && (hostname === '127.0.0.1' || hostname === 'localhost');
  return (protocol === 'https:' || local) && !search && !hash ? `${origin}${CLICK_PATH}?c=` : null;
}
