import { parseAdsFile, type AdsFile } from './ads.js';
import { EMPTY_ADS_CAMPAIGNS, parseCampaignFile, type AdsCampaignFile } from './ads-campaign.js';
import { NO_BRAND_SETTINGS, parseBrandSettings, type BrandSettings } from './brands.js';
import { EMPTY_ANALYTICS, parseAnalytics, type AnalyticsFile } from './analytics.js';
import { EMPTY_INBOX, parseInbox, type InboxFile } from './inbox.js';
import { EMPTY_OUTBOX, parseOutbox, type Outbox } from './outbox.js';
import { NO_ALERTS, parseAlertLog, type AlertLog } from './missed.js';
import { NO_PAUSES, parsePauses, type PauseFile } from './pauses.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile, statfs } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { BlobPreconditionFailedError, del, get, put } from '@vercel/blob';
import { parseChannels, parsePostedLog, type ChannelFile, type PostedLog } from './channels.js';
import { parseClientsFile, type ClientsFile } from './clients.js';
import { parseManualFile, type ManualFile } from './manual.js';
import { parseAutoDmFile, type AutoDmFile } from './autodm.js';
import { extensionOf, isFileKey, mimeOf, type FileKind } from './autodm-file.js';
import { EMPTY_WHATSAPP, parseWhatsAppFile, type WhatsAppFile } from './whatsapp.js';
import { EMPTY_AI, parseAiFile, type AiFile } from './whatsapp-ai.js';
import { inTurn } from './in-turn.js';
import { EMPTY_TEAM, parseTeamFile, type TeamFile } from './whatsapp-team.js';
import { EMPTY_CRM, parseCrmFile, type CrmFile } from './whatsapp-crm.js';
import { EMPTY_API_KEYS, parseApiKeysFile, type ApiKeysFile } from './whatsapp-api-keys.js';
import { EMPTY_CLICKS, EMPTY_CLICK_INDEX, parseClickFile, parseClickIndex, type ClickFile, type ClickIndex } from './whatsapp-clicks.js';
import { EMPTY_API_LOG, parseApiLogFile, type ApiLogFile } from './whatsapp-api-log.js';
import { EMPTY_SESSIONS, parseSessionsFile, type SessionsFile } from './whatsapp-flow-sessions.js';
import { EMPTY_CONNECTORS, parseConnectorsFile, type ConnectorsFile } from './whatsapp-connectors.js';
import { EMPTY_USAGE, parseUsageFile, type UsageFile } from './whatsapp-connector-usage.js';
import { EMPTY_STAFF, parseStaffFile, type StaffFile } from './whatsapp-staff-file.js';
import { EMPTY_STORE, parseStoreFile, type StoreFile } from './whatsapp-store-file.js';
import { EMPTY_FILES, parseFilesIndex, type FilesIndex } from './whatsapp-files.js';
import { BRAND, EMPTY_NUMBERS, parseNumbersFile, type NumbersFile } from './whatsapp-numbers.js';
import { EditError, isImageKey, parseOverrides, type OverrideMap } from './overrides.js';

/**
 * Where dashboard edits live: one private Vercel Blob store (token in BLOB_READ_WRITE_TOKEN, created
 * by `vercel blob create-store`). The edits file is a single JSON document; pictures are separate blobs.
 */
const OVERRIDES_PATH = 'overrides.json';
const imagePath = (key: string): string => `images/${key}.jpg`;

/**
 * For local testing only: when LOCAL_STORE_DIR is set, the JSON documents (edits, channels, posted log) live in
 * that folder instead of the Blob store, so a test run can never touch real data. Pictures are not stored locally.
 */
/** Kept template files are refused when less than this would be left on the disk. */
const MIN_FREE_BYTES = 5 * 1024 * 1024 * 1024;

const localDir = (): string | null => process.env['LOCAL_STORE_DIR'] || null;

export function storeConfigured(): boolean {
  return Boolean(process.env['BLOB_READ_WRITE_TOKEN']) || localDir() !== null;
}

export interface LoadedOverrides {
  overrides: OverrideMap;
  /** Version marker for a conditional write; null when nothing was saved yet. */
  etag: string | null;
}

/** Reads the saved edits. A store that is not configured or holds nothing yet means "no edits". */
export async function loadOverrides(): Promise<LoadedOverrides> {
  if (!storeConfigured()) return { overrides: {}, etag: null };
  const { value, etag } = await readJson(OVERRIDES_PATH);
  return { overrides: value === null ? {} : parseOverrides(value), etag };
}

/** Saves the edits, refusing to overwrite a version someone else saved since `etag` was read. */
export function saveOverrides(overrides: OverrideMap, etag: string | null): Promise<void> {
  return writeJson(OVERRIDES_PATH, overrides, etag, 'Another change was saved at the same moment. Reload and try again.');
}

export async function saveImage(key: string, bytes: Uint8Array): Promise<void> {
  const dir = localDir();
  if (dir) {
    await mkdir(join(dir, 'images'), { recursive: true });
    await writeFile(join(dir, imagePath(key)), bytes, { mode: 0o600 });
    return;
  }
  await put(imagePath(key), Buffer.from(bytes), {
    access: 'private',
    contentType: 'image/jpeg',
    addRandomSuffix: false,
    allowOverwrite: false,
  });
}

/** The picture's bytes, or null when no such picture exists. */
export async function loadImage(key: string): Promise<ReadableStream<Uint8Array> | null> {
  if (!isImageKey(key) || !storeConfigured()) return null;
  const dir = localDir();
  if (dir) {
    const bytes = await readFile(join(dir, imagePath(key))).catch(() => null);
    return bytes ? new Response(bytes).body : null;
  }
  const result = await get(imagePath(key), { access: 'private' });
  return result && result.statusCode === 200 ? result.stream : null;
}

export async function deleteImage(key: string): Promise<void> {
  const dir = localDir();
  if (dir) {
    await rm(join(dir, imagePath(key)), { force: true });
    return;
  }
  await del(imagePath(key));
}

/** The files Auto-DM rules send, next to the pictures: `autodm-files/<key>.<extension>`. */
const autoDmFilePath = (key: string, kind: FileKind): string => `autodm-files/${key}.${extensionOf(kind)}`;

export async function saveAutoDmFile(key: string, kind: FileKind, bytes: Uint8Array): Promise<void> {
  if (!isFileKey(key)) throw new Error('not a file key');
  const dir = localDir();
  if (dir) {
    await mkdir(join(dir, 'autodm-files'), { recursive: true });
    await writeFile(join(dir, autoDmFilePath(key, kind)), bytes, { mode: 0o600 });
    return;
  }
  await put(autoDmFilePath(key, kind), Buffer.from(bytes), { access: 'private', contentType: mimeOf(kind), addRandomSuffix: false, allowOverwrite: false });
}

/** A rule's file bytes, or null when there is no such file. */
export async function loadAutoDmFile(key: string, kind: FileKind): Promise<ReadableStream<Uint8Array> | null> {
  if (!isFileKey(key) || !storeConfigured()) return null;
  const dir = localDir();
  if (dir) {
    const bytes = await readFile(join(dir, autoDmFilePath(key, kind))).catch(() => null);
    return bytes ? new Response(bytes).body : null;
  }
  const result = await get(autoDmFilePath(key, kind), { access: 'private' });
  return result && result.statusCode === 200 ? result.stream : null;
}

export async function deleteAutoDmFile(key: string, kind: FileKind): Promise<void> {
  if (!isFileKey(key)) return;
  const dir = localDir();
  if (dir) {
    await rm(join(dir, autoDmFilePath(key, kind)), { force: true });
    return;
  }
  await del(autoDmFilePath(key, kind));
}

const CHANNELS_PATH = 'channels.json';
const POSTED_PATH = 'posted.json';

interface LoadedJson {
  value: unknown;
  etag: string | null;
}

const fingerprint = (text: string): string => createHash('sha256').update(text).digest('hex');

async function readJson(path: string): Promise<LoadedJson> {
  const dir = localDir();
  if (dir) {
    const text = await readFile(join(dir, path), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    return text === null ? { value: null, etag: null } : { value: JSON.parse(text), etag: fingerprint(text) };
  }
  const result = await get(path, { access: 'private', useCache: false });
  if (!result) return { value: null, etag: null };
  if (result.statusCode !== 200) throw new Error(`unexpected status ${result.statusCode} reading ${path}`);
  return { value: JSON.parse(await new Response(result.stream).text()), etag: result.blob.etag };
}

const CONFLICT = 'Another change was saved at the same moment. Try again.';

async function writeJson(path: string, value: unknown, etag: string | null, conflict: string = CONFLICT): Promise<void> {
  const dir = localDir();
  if (dir) {
    // The local folder has no conditional write, so the check of the version and the write are made one after the other for the
    // same file. Without that, two saves at the same moment can both pass the check and the second erases the first (a message
    // Meta was already told we have). The Blob store does this itself with `ifMatch`.
    return inTurn(`file:${dir}/${path}`, async () => {
      const current = await readJson(path);
      if (current.etag !== etag) throw new EditError(conflict, 409, 'CONFLICT');
      const file = join(dir, path);
      const temporary = `${file}.${randomUUID()}.tmp`;
      await mkdir(dirname(file), { recursive: true });
      await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
      await rename(temporary, file);
    });
  }
  try {
    await put(path, JSON.stringify(value), {
      access: 'private',
      contentType: 'application/json',
      addRandomSuffix: false,
      allowOverwrite: true,
      ...(etag ? { ifMatch: etag } : {}),
    });
  } catch (error) {
    if (error instanceof BlobPreconditionFailedError) throw new EditError(conflict, 409, 'CONFLICT');
    throw error;
  }
}

export async function loadChannels(): Promise<{ file: ChannelFile; etag: string | null }> {
  if (!storeConfigured()) return { file: { channels: [] }, etag: null };
  const { value, etag } = await readJson(CHANNELS_PATH);
  return { file: value === null ? { channels: [] } : parseChannels(value), etag };
}

export function saveChannels(file: ChannelFile, etag: string | null): Promise<void> {
  return writeJson(CHANNELS_PATH, file, etag);
}

const ADS_PATH = 'ads.json';

export async function loadAds(): Promise<{ file: AdsFile; etag: string | null }> {
  if (!storeConfigured()) return { file: { connections: [] }, etag: null };
  const { value, etag } = await readJson(ADS_PATH);
  return { file: value === null ? { connections: [] } : parseAdsFile(value), etag };
}

export function saveAds(file: AdsFile, etag: string | null): Promise<void> {
  return writeJson(ADS_PATH, file, etag);
}

const ADS_CAMPAIGNS_PATH = 'ads-campaigns.json';

export async function loadAdsCampaigns(): Promise<{ file: AdsCampaignFile; etag: string | null }> {
  if (!storeConfigured()) return { file: EMPTY_ADS_CAMPAIGNS, etag: null };
  const { value, etag } = await readJson(ADS_CAMPAIGNS_PATH);
  return { file: value === null ? EMPTY_ADS_CAMPAIGNS : parseCampaignFile(value), etag };
}

export function saveAdsCampaigns(file: AdsCampaignFile, etag: string | null): Promise<void> {
  return writeJson(ADS_CAMPAIGNS_PATH, file, etag);
}

const CLIENTS_PATH = 'clients.json';

export async function loadClients(): Promise<{ file: ClientsFile; etag: string | null }> {
  if (!storeConfigured()) return { file: { clients: [] }, etag: null };
  const { value, etag } = await readJson(CLIENTS_PATH);
  return { file: value === null ? { clients: [] } : parseClientsFile(value), etag };
}

export function saveClients(file: ClientsFile, etag: string | null): Promise<void> {
  return writeJson(CLIENTS_PATH, file, etag);
}

const MANUAL_PATH = 'manual.json';

export async function loadManual(): Promise<{ file: ManualFile; etag: string | null }> {
  if (!storeConfigured()) return { file: { posts: [] }, etag: null };
  const { value, etag } = await readJson(MANUAL_PATH);
  return { file: value === null ? { posts: [] } : parseManualFile(value), etag };
}

export function saveManual(file: ManualFile, etag: string | null): Promise<void> {
  return writeJson(MANUAL_PATH, file, etag);
}

export async function loadPosted(): Promise<{ log: PostedLog; etag: string | null }> {
  if (!storeConfigured()) return { log: {}, etag: null };
  const { value, etag } = await readJson(POSTED_PATH);
  return { log: value === null ? {} : parsePostedLog(value), etag };
}

export function savePosted(log: PostedLog, etag: string | null): Promise<void> {
  return writeJson(POSTED_PATH, log, etag);
}

const PAUSES_PATH = 'pauses.json';

export async function loadPauses(): Promise<{ file: PauseFile; etag: string | null }> {
  if (!storeConfigured()) return { file: NO_PAUSES, etag: null };
  const { value, etag } = await readJson(PAUSES_PATH);
  return { file: value === null ? NO_PAUSES : parsePauses(value), etag };
}

export function savePauses(file: PauseFile, etag: string | null): Promise<void> {
  return writeJson(PAUSES_PATH, file, etag);
}

const BRANDS_PATH = 'brands.json';

/** How many brands a customer may have (the default and each customer's own value), with the log of changes. */
export async function loadBrandSettings(): Promise<{ settings: BrandSettings; etag: string | null }> {
  if (!storeConfigured()) return { settings: NO_BRAND_SETTINGS, etag: null };
  const { value, etag } = await readJson(BRANDS_PATH);
  return { settings: value === null ? NO_BRAND_SETTINGS : parseBrandSettings(value), etag };
}

export function saveBrandSettings(settings: BrandSettings, etag: string | null): Promise<void> {
  return writeJson(BRANDS_PATH, settings, etag);
}

const EVENTS_PATH = 'events.json';

/** The events told to products, with their delivery state (lib/outbox.ts). */
export async function loadOutbox(): Promise<{ outbox: Outbox; etag: string | null }> {
  if (!storeConfigured()) return { outbox: EMPTY_OUTBOX, etag: null };
  const { value, etag } = await readJson(EVENTS_PATH);
  return { outbox: value === null ? EMPTY_OUTBOX : parseOutbox(value), etag };
}

export function saveOutbox(outbox: Outbox, etag: string | null): Promise<void> {
  return writeJson(EVENTS_PATH, outbox, etag);
}

const ALERTS_PATH = 'alerts.json';

/** The notices already sent (the missed-post notice), so each is sent once. */
export async function loadAlerts(): Promise<{ log: AlertLog; etag: string | null }> {
  if (!storeConfigured()) return { log: NO_ALERTS, etag: null };
  const { value, etag } = await readJson(ALERTS_PATH);
  return { log: value === null ? NO_ALERTS : parseAlertLog(value), etag };
}

export function saveAlerts(log: AlertLog, etag: string | null): Promise<void> {
  return writeJson(ALERTS_PATH, log, etag);
}

const ANALYTICS_PATH = 'analytics.json';

/** The numbers kept from the networks (lib/analytics.ts). */
export async function loadAnalytics(): Promise<{ file: AnalyticsFile; etag: string | null }> {
  if (!storeConfigured()) return { file: EMPTY_ANALYTICS, etag: null };
  const { value, etag } = await readJson(ANALYTICS_PATH);
  return { file: value === null ? EMPTY_ANALYTICS : parseAnalytics(value), etag };
}

export function saveAnalytics(file: AnalyticsFile, etag: string | null): Promise<void> {
  return writeJson(ANALYTICS_PATH, file, etag);
}

const INBOX_PATH = 'inbox.json';

/** The comments waiting to be answered (lib/inbox.ts). */
export async function loadInbox(): Promise<{ file: InboxFile; etag: string | null }> {
  if (!storeConfigured()) return { file: EMPTY_INBOX, etag: null };
  const { value, etag } = await readJson(INBOX_PATH);
  return { file: value === null ? EMPTY_INBOX : parseInbox(value), etag };
}

export function saveInbox(file: InboxFile, etag: string | null): Promise<void> {
  return writeJson(INBOX_PATH, file, etag);
}

const AUTODM_PATH = 'autodm.json';

export async function loadAutoDm(): Promise<{ file: AutoDmFile; etag: string | null }> {
  if (!storeConfigured()) return { file: { rules: [] }, etag: null };
  const { value, etag } = await readJson(AUTODM_PATH);
  return { file: value === null ? { rules: [] } : parseAutoDmFile(value), etag };
}

export function saveAutoDm(file: AutoDmFile, etag: string | null): Promise<void> {
  return writeJson(AUTODM_PATH, file, etag);
}

const WHATSAPP_PATH = 'whatsapp.json';

/** The WhatsApp messages kept, in and out (lib/whatsapp.ts). */
export async function loadWhatsApp(): Promise<{ file: WhatsAppFile; etag: string | null }> {
  if (!storeConfigured()) return { file: EMPTY_WHATSAPP, etag: null };
  const { value, etag } = await readJson(WHATSAPP_PATH);
  return { file: value === null ? EMPTY_WHATSAPP : parseWhatsAppFile(value), etag };
}

export function saveWhatsApp(file: WhatsAppFile, etag: string | null): Promise<void> {
  return writeJson(WHATSAPP_PATH, file, etag);
}

/** The file for one client's team bookkeeping; conversations on a number no client owns keep the original, unsuffixed file. */
function teamPath(brand: string | null): string {
  if (brand === null) return 'whatsapp-team.json';
  if (!BRAND.test(brand)) throw new Error(`whatsapp: "${brand}" is not a valid client name`);
  return `whatsapp-team-${brand}.json`;
}

/** What the team did about one client's conversations: who has each, which are resolved, the saved replies (lib/whatsapp-team.ts). `null` is the conversations no client owns. */
export async function loadWhatsAppTeam(brand: string | null): Promise<{ file: TeamFile; etag: string | null }> {
  if (!storeConfigured()) return { file: EMPTY_TEAM, etag: null };
  const { value, etag } = await readJson(teamPath(brand));
  return { file: value === null ? EMPTY_TEAM : parseTeamFile(value), etag };
}

export function saveWhatsAppTeam(brand: string | null, file: TeamFile, etag: string | null): Promise<void> {
  return writeJson(teamPath(brand), file, etag);
}

const WHATSAPP_NUMBERS_PATH = 'whatsapp-numbers.json';

/** The WhatsApp number each client sends from, tokens encrypted (lib/whatsapp-numbers.ts). */
export async function loadWhatsAppNumbers(): Promise<{ file: NumbersFile; etag: string | null }> {
  if (!storeConfigured()) return { file: EMPTY_NUMBERS, etag: null };
  const { value, etag } = await readJson(WHATSAPP_NUMBERS_PATH);
  return { file: value === null ? EMPTY_NUMBERS : parseNumbersFile(value), etag };
}

export function saveWhatsAppNumbers(file: NumbersFile, etag: string | null): Promise<void> {
  return writeJson(WHATSAPP_NUMBERS_PATH, file, etag);
}

/** One client's WhatsApp customer book and automation: contacts, groups, templates, campaigns, sequences, flows (lib/whatsapp-crm.ts). */
export async function loadWhatsAppCrm(brand: string): Promise<{ file: CrmFile; etag: string | null }> {
  if (!BRAND.test(brand)) throw new Error(`whatsapp: "${brand}" is not a valid client name`);
  if (!storeConfigured()) return { file: EMPTY_CRM, etag: null };
  const { value, etag } = await readJson(`whatsapp-crm-${brand}.json`);
  return { file: value === null ? EMPTY_CRM : parseCrmFile(value), etag };
}

export function saveWhatsAppCrm(brand: string, file: CrmFile, etag: string | null): Promise<void> {
  if (!BRAND.test(brand)) throw new Error(`whatsapp: "${brand}" is not a valid client name`);
  return writeJson(`whatsapp-crm-${brand}.json`, file, etag);
}

/** What one client told the AI that answers its chats, and the drafts waiting (lib/whatsapp-ai.ts). */
export async function loadWhatsAppAi(brand: string): Promise<{ file: AiFile; etag: string | null }> {
  if (!BRAND.test(brand)) throw new Error(`whatsapp: "${brand}" is not a valid client name`);
  if (!storeConfigured()) return { file: EMPTY_AI, etag: null };
  const { value, etag } = await readJson(`whatsapp-ai-${brand}.json`);
  return { file: value === null ? EMPTY_AI : parseAiFile(value), etag };
}

export function saveWhatsAppAi(brand: string, file: AiFile, etag: string | null): Promise<void> {
  if (!BRAND.test(brand)) throw new Error(`whatsapp: "${brand}" is not a valid client name`);
  return writeJson(`whatsapp-ai-${brand}.json`, file, etag);
}

/** Where each person is in a visual flow, one file per client (lib/whatsapp-flow-sessions.ts). */
export async function loadFlowSessions(brand: string): Promise<{ file: SessionsFile; etag: string | null }> {
  if (!BRAND.test(brand)) throw new Error(`whatsapp: "${brand}" is not a valid client name`);
  if (!storeConfigured()) return { file: EMPTY_SESSIONS, etag: null };
  const { value, etag } = await readJson(`whatsapp-flow-sessions-${brand}.json`);
  return { file: value === null ? EMPTY_SESSIONS : parseSessionsFile(value), etag };
}

export function saveFlowSessions(brand: string, file: SessionsFile, etag: string | null): Promise<void> {
  if (!BRAND.test(brand)) throw new Error(`whatsapp: "${brand}" is not a valid client name`);
  return writeJson(`whatsapp-flow-sessions-${brand}.json`, file, etag);
}

/** One client's saved connections for the WhatsApp flows (a Google account, a saved header), secrets encrypted (lib/whatsapp-connectors.ts). */
export async function loadConnectors(brand: string): Promise<{ file: ConnectorsFile; etag: string | null }> {
  if (!BRAND.test(brand)) throw new Error(`whatsapp: "${brand}" is not a valid client name`);
  if (!storeConfigured()) return { file: EMPTY_CONNECTORS, etag: null };
  const { value, etag } = await readJson(`whatsapp-connectors-${brand}.json`);
  return { file: value === null ? EMPTY_CONNECTORS : parseConnectorsFile(value), etag };
}

export function saveConnectors(brand: string, file: ConnectorsFile, etag: string | null): Promise<void> {
  if (!BRAND.test(brand)) throw new Error(`whatsapp: "${brand}" is not a valid client name`);
  return writeJson(`whatsapp-connectors-${brand}.json`, file, etag);
}

/** How many web requests and sheet rows one client's flows used lately, for the limits (lib/whatsapp-connector-usage.ts). */
export async function loadConnectorUsage(brand: string): Promise<{ file: UsageFile; etag: string | null }> {
  if (!BRAND.test(brand)) throw new Error(`whatsapp: "${brand}" is not a valid client name`);
  if (!storeConfigured()) return { file: EMPTY_USAGE, etag: null };
  const { value, etag } = await readJson(`whatsapp-connector-usage-${brand}.json`);
  return { file: value === null ? EMPTY_USAGE : parseUsageFile(value), etag };
}

export function saveConnectorUsage(brand: string, file: UsageFile, etag: string | null): Promise<void> {
  if (!BRAND.test(brand)) throw new Error(`whatsapp: "${brand}" is not a valid client name`);
  return writeJson(`whatsapp-connector-usage-${brand}.json`, file, etag);
}

/** The API keys of every business, hashes only (lib/whatsapp-api-keys.ts). */
export async function loadWhatsAppApiKeys(): Promise<{ file: ApiKeysFile; etag: string | null }> {
  if (!storeConfigured()) return { file: EMPTY_API_KEYS, etag: null };
  const { value, etag } = await readJson('whatsapp-api-keys.json');
  return { file: value === null ? EMPTY_API_KEYS : parseApiKeysFile(value), etag };
}

export function saveWhatsAppApiKeys(file: ApiKeysFile, etag: string | null): Promise<void> {
  return writeJson('whatsapp-api-keys.json', file, etag);
}

/** One business's recent API calls and event deliveries (lib/whatsapp-api-log.ts). */
export async function loadWhatsAppApiLog(brand: string): Promise<{ file: ApiLogFile; etag: string | null }> {
  if (!BRAND.test(brand)) throw new Error(`whatsapp: "${brand}" is not a valid client name`);
  if (!storeConfigured()) return { file: EMPTY_API_LOG, etag: null };
  const { value, etag } = await readJson(`whatsapp-api-log-${brand}.json`);
  return { file: value === null ? EMPTY_API_LOG : parseApiLogFile(value), etag };
}

export function saveWhatsAppApiLog(brand: string, file: ApiLogFile, etag: string | null): Promise<void> {
  if (!BRAND.test(brand)) throw new Error(`whatsapp: "${brand}" is not a valid client name`);
  return writeJson(`whatsapp-api-log-${brand}.json`, file, etag);
}

/** One client's online store and its order updates (lib/whatsapp-store-file.ts). */
export async function loadWhatsAppStore(brand: string): Promise<{ file: StoreFile; etag: string | null }> {
  if (!BRAND.test(brand)) throw new Error(`whatsapp: "${brand}" is not a valid client name`);
  if (!storeConfigured()) return { file: EMPTY_STORE, etag: null };
  const { value, etag } = await readJson(`whatsapp-store-${brand}.json`);
  return { file: value === null ? EMPTY_STORE : parseStoreFile(value), etag };
}

export function saveWhatsAppStore(brand: string, file: StoreFile, etag: string | null): Promise<void> {
  if (!BRAND.test(brand)) throw new Error(`whatsapp: "${brand}" is not a valid client name`);
  return writeJson(`whatsapp-store-${brand}.json`, file, etag);
}

/** One client's staff and the notices sent to them (lib/whatsapp-staff-file.ts). */
export async function loadWhatsAppStaff(brand: string): Promise<{ file: StaffFile; etag: string | null }> {
  if (!BRAND.test(brand)) throw new Error(`whatsapp: "${brand}" is not a valid client name`);
  if (!storeConfigured()) return { file: EMPTY_STAFF, etag: null };
  const { value, etag } = await readJson(`whatsapp-staff-${brand}.json`);
  return { file: value === null ? EMPTY_STAFF : parseStaffFile(value), etag };
}

export function saveWhatsAppStaff(brand: string, file: StaffFile, etag: string | null): Promise<void> {
  if (!BRAND.test(brand)) throw new Error(`whatsapp: "${brand}" is not a valid client name`);
  return writeJson(`whatsapp-staff-${brand}.json`, file, etag);
}

/** One client's tracked website buttons: the saved addresses and the code of each send (lib/whatsapp-clicks.ts). */
export async function loadWhatsAppClicks(brand: string): Promise<{ file: ClickFile; etag: string | null }> {
  if (!BRAND.test(brand)) throw new Error(`whatsapp: "${brand}" is not a valid client name`);
  if (!storeConfigured()) return { file: EMPTY_CLICKS, etag: null };
  const { value, etag } = await readJson(`whatsapp-clicks-${brand}.json`);
  return { file: value === null ? EMPTY_CLICKS : parseClickFile(value), etag };
}

export function saveWhatsAppClicks(brand: string, file: ClickFile, etag: string | null): Promise<void> {
  if (!BRAND.test(brand)) throw new Error(`whatsapp: "${brand}" is not a valid client name`);
  return writeJson(`whatsapp-clicks-${brand}.json`, file, etag);
}

/** Which client each click code's first part belongs to. */
export async function loadWhatsAppClickIndex(): Promise<{ file: ClickIndex; etag: string | null }> {
  if (!storeConfigured()) return { file: EMPTY_CLICK_INDEX, etag: null };
  const { value, etag } = await readJson('whatsapp-click-index.json');
  return { file: value === null ? EMPTY_CLICK_INDEX : parseClickIndex(value), etag };
}

export function saveWhatsAppClickIndex(file: ClickIndex, etag: string | null): Promise<void> {
  return writeJson('whatsapp-click-index.json', file, etag);
}

/** The files of a client's templates (lib/whatsapp-files.ts): a list, and the bytes of each under an id made by us. */
function filesBrand(brand: string): string {
  if (!BRAND.test(brand)) throw new Error(`whatsapp: "${brand}" is not a valid client name`);
  return brand;
}

const storedFilePath = (brand: string, id: string): string => {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('whatsapp: not a file id');
  return `whatsapp-files/${filesBrand(brand)}/${id}`;
};

export async function loadWhatsAppFiles(brand: string): Promise<{ file: FilesIndex; etag: string | null }> {
  const path = `whatsapp-files-${filesBrand(brand)}.json`;
  if (!storeConfigured()) return { file: EMPTY_FILES, etag: null };
  const { value, etag } = await readJson(path);
  return { file: value === null ? EMPTY_FILES : parseFilesIndex(value), etag };
}

export function saveWhatsAppFiles(brand: string, file: FilesIndex, etag: string | null): Promise<void> {
  return writeJson(`whatsapp-files-${filesBrand(brand)}.json`, file, etag);
}

export async function saveWhatsAppFileBytes(brand: string, id: string, bytes: Uint8Array, mime: string): Promise<void> {
  const path = storedFilePath(brand, id);
  const dir = localDir();
  if (dir) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    // The disk is shared with everything else on the server, so files stop being taken well before it fills.
    const disk = await statfs(dir);
    if (disk.bavail * disk.bsize - bytes.length < MIN_FREE_BYTES) throw new Error('not enough free disk space to keep another file');
    await writeFile(join(dir, path), bytes, { mode: 0o600 });
    return;
  }
  await put(path, Buffer.from(bytes), { access: 'private', contentType: mime, addRandomSuffix: false, allowOverwrite: false });
}

export async function loadWhatsAppFileBytes(brand: string, id: string): Promise<Uint8Array | null> {
  const path = storedFilePath(brand, id);
  const dir = localDir();
  if (dir) {
    return readFile(join(dir, path)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
  }
  const result = await get(path, { access: 'private' });
  return result && result.statusCode === 200 ? new Uint8Array(await new Response(result.stream).arrayBuffer()) : null;
}

export async function deleteWhatsAppFileBytes(brand: string, id: string): Promise<void> {
  const path = storedFilePath(brand, id);
  const dir = localDir();
  if (dir) {
    await rm(join(dir, path), { force: true });
    return;
  }
  await del(path);
}
