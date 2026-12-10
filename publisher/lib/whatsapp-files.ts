/**
 * The pictures, videos and documents of a client's templates, kept so the screens can show the real file and so a message can be sent
 * again later: Meta forgets a media id after 30 days, so it is uploaded again from here when needed.
 *
 * One list per client (whatsapp-files-<client>.json) and one file per id. The id is made here; the name a file came with is only ever
 * shown, never used in a path. A file nothing refers to is removed after a week.
 */
import { randomUUID } from 'node:crypto';
import { inTurn } from './in-turn.js';
import { deleteWhatsAppFileBytes, loadWhatsAppCrm, loadWhatsAppFileBytes, loadWhatsAppFiles, saveWhatsAppFileBytes, saveWhatsAppFiles } from './store.js';
import { CrmError, isRecord, isTime, need, text, when } from './whatsapp-crm-base.js';
import { mediaNeeded, type MediaChoice, type MediaFormat, type SendExtras, type SendMedia, type TemplateShape } from './whatsapp-template-shape.js';
import { uploadMedia, type WhatsAppConfig } from './whatsapp.js';

export const MEGABYTE = 1024 * 1024;
export const MAX_VIDEO_BYTES = 16 * MEGABYTE;
export const MAX_OTHER_FILE_BYTES = 5 * MEGABYTE;
/** All of one client's kept files together: the server's disk is shared. */
export const MAX_CLIENT_BYTES = 400 * MEGABYTE;
export const MAX_CLIENT_FILES = 300;
const UNUSED_KEPT_MS = 7 * 24 * 3_600_000;
/** A media id is used again for this long; Meta keeps the file for 30 days. */
const MEDIA_ID_FRESH_MS = 25 * 24 * 3_600_000;

export const FILE_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

/** The file types WhatsApp takes at the top of a template or on a card. */
export const TEMPLATE_FILE_TYPES: Readonly<Record<string, MediaFormat>> = {
  'image/jpeg': 'image',
  'image/png': 'image',
  'video/mp4': 'video',
  'application/pdf': 'document',
};

export const maxBytesFor = (mime: string): number => (mime.startsWith('video/') ? MAX_VIDEO_BYTES : MAX_OTHER_FILE_BYTES);
export const tooBigWords = (mime: string): string => `A ${mime.startsWith('video/') ? 'video' : 'file'} can be at most ${maxBytesFor(mime) / MEGABYTE} MB.`;

export interface StoredFile {
  id: string;
  mime: string;
  /** What it was called, to show it and to name a document with. */
  name: string;
  size: number;
  at: string;
  /** The newest upload of it to Meta, for the number it was uploaded to. */
  meta?: { mediaId: string; phoneNumberId: string; at: string };
}

export interface FilesIndex {
  files: StoredFile[];
}

export const EMPTY_FILES: FilesIndex = { files: [] };

export function parseFilesIndex(raw: unknown): FilesIndex {
  if (!isRecord(raw) || !Array.isArray(raw['files'])) throw new Error('whatsapp-files.json: "files" must be an array');
  return {
    files: raw['files'].map((entry, index): StoredFile => {
      const where = `files[${index}]`;
      if (!isRecord(entry)) throw new Error(`whatsapp-files.json: ${where} must be an object`);
      const id = need(entry['id'], where, 'id');
      if (!FILE_ID.test(id)) throw new Error(`whatsapp-files.json: ${where}.id is not valid`);
      const meta = isRecord(entry['meta']) ? entry['meta'] : null;
      const mediaId = meta ? text(meta['mediaId']) : null;
      const phoneNumberId = meta ? text(meta['phoneNumberId']) : null;
      return {
        id,
        mime: need(entry['mime'], where, 'mime'),
        name: need(entry['name'], where, 'name'),
        size: typeof entry['size'] === 'number' && entry['size'] >= 0 ? entry['size'] : 0,
        at: when(entry['at'], where, 'at'),
        ...(meta && mediaId && phoneNumberId && isTime(meta['at']) ? { meta: { mediaId, phoneNumberId, at: meta['at'] } } : {}),
      };
    }),
  };
}

/** Whether the first bytes are those of the type the file says it is, so nothing is served as something it is not. */
export function looksLike(mime: string, bytes: Uint8Array): boolean {
  const starts = (values: readonly number[], from = 0): boolean => values.every((value, i) => bytes[from + i] === value);
  if (mime === 'image/jpeg') return starts([0xff, 0xd8, 0xff]);
  if (mime === 'image/png') return starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (mime === 'video/mp4') return starts([0x66, 0x74, 0x79, 0x70], 4);
  if (mime === 'application/pdf') return starts([0x25, 0x50, 0x44, 0x46]);
  return false;
}

const turnOf = (brand: string): string => `whatsapp:files:${brand}`;

async function changeIndex<T>(brand: string, change: (index: FilesIndex) => Promise<{ index: FilesIndex; extra: T }>): Promise<T> {
  return inTurn(turnOf(brand), async () => {
    const { file, etag } = await loadWhatsAppFiles(brand);
    const changed = await change(file);
    if (changed.index !== file) await saveWhatsAppFiles(brand, changed.index, etag);
    return changed.extra;
  });
}

/**
 * Keeps one template file. Null when its content is not what its type says (it is then not kept). `media` is the upload to Meta that has
 * just been made with the same bytes.
 */
export async function keepTemplateFile(brand: string, file: File, now: number, media?: { mediaId: string; phoneNumberId: string }): Promise<StoredFile | null> {
  if (!Object.hasOwn(TEMPLATE_FILE_TYPES, file.type) || file.size > maxBytesFor(file.type)) return null;
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!looksLike(file.type, bytes)) return null;
  const entry: StoredFile = {
    id: randomUUID(),
    mime: file.type,
    name: file.name.replace(/[\u0000-\u001f\u007f"\\/]/g, '').slice(0, 200) || 'file',
    size: bytes.length,
    at: new Date(now).toISOString(),
    ...(media ? { meta: { ...media, at: new Date(now).toISOString() } } : {}),
  };
  return changeIndex(brand, async (index) => {
    // Anything the book still names (a template, a campaign, a sequence or a flow) stays.
    const book = JSON.stringify((await loadWhatsAppCrm(brand)).file);
    const keep = index.files.filter((f) => book.includes(f.id) || now - Date.parse(f.at) < UNUSED_KEPT_MS);
    for (const gone of index.files) if (!keep.includes(gone)) await deleteWhatsAppFileBytes(brand, gone.id);
    if (keep.length >= MAX_CLIENT_FILES || keep.reduce((total, f) => total + f.size, 0) + entry.size > MAX_CLIENT_BYTES) {
      throw new CrmError('Your saved files are full. Delete a template you no longer use, or ask us for help.', 409);
    }
    await saveWhatsAppFileBytes(brand, entry.id, bytes, entry.mime);
    return { index: { files: [...keep, entry] }, extra: entry };
  });
}

export interface KeptFile {
  info: StoredFile;
  bytes: Uint8Array;
}

/** One kept file of a client, or null. */
export async function readStoredFile(brand: string, id: string): Promise<KeptFile | null> {
  if (!FILE_ID.test(id)) return null;
  const info = (await loadWhatsAppFiles(brand)).file.files.find((f) => f.id === id);
  if (!info) return null;
  const bytes = await loadWhatsAppFileBytes(brand, id);
  return bytes ? { info, bytes } : null;
}

/** The media id to send a kept file with: the last one while Meta still has it, else it is uploaded again. */
export async function mediaIdFor(config: WhatsAppConfig, brand: string, fileId: string, now: number): Promise<SendMedia> {
  const missing = new CrmError('The saved file is missing. Add it again.', 409);
  const info = (await loadWhatsAppFiles(brand)).file.files.find((f) => f.id === fileId);
  if (!info) throw missing;
  const named = info.mime === 'application/pdf' ? { filename: info.name } : {};
  if (info.meta && info.meta.phoneNumberId === config.phoneNumberId && now - Date.parse(info.meta.at) < MEDIA_ID_FRESH_MS) return { id: info.meta.mediaId, ...named };
  const bytes = await loadWhatsAppFileBytes(brand, fileId);
  if (!bytes) throw missing;
  const mediaId = await uploadMedia(config, new Blob([Buffer.from(bytes)], { type: info.mime }), info.name);
  const meta = { mediaId, phoneNumberId: config.phoneNumberId, at: new Date(now).toISOString() };
  await changeIndex(brand, async (index) => ({ index: { files: index.files.map((f) => (f.id === fileId ? { ...f, meta } : f)) }, extra: null }));
  return { id: mediaId, ...named };
}

/** The files of a send, each as Meta takes it. One that is only a media id is used as it is. */
export async function resolveMedia(config: WhatsAppConfig, brand: string, media: readonly MediaChoice[], now: number): Promise<SendMedia[]> {
  const resolved: SendMedia[] = [];
  for (const choice of media) {
    const kept = choice.fileId ? (await loadWhatsAppFiles(brand)).file.files.some((f) => f.id === choice.fileId) : false;
    // A file we no longer have may still be with Meta under the id given with it.
    if (choice.fileId && (kept || !choice.id)) {
      const made = await mediaIdFor(config, brand, choice.fileId, now);
      resolved.push({ ...made, ...(choice.filename ? { filename: choice.filename } : {}) });
    } else if (choice.id) resolved.push({ id: choice.id, ...(choice.filename ? { filename: choice.filename } : {}) });
  }
  return resolved;
}

/** The files saved with a template (its samples), one for each it needs, or null when any is missing. */
export function savedFiles(template: TemplateShape): MediaChoice[] | null {
  const ids = template.cards?.length ? template.cards.map((card) => card.fileId) : mediaNeeded(template).map(() => template.headerFileId);
  return ids.every((id): id is string => id !== undefined) ? ids.map((fileId) => ({ fileId })) : null;
}

/**
 * What a step of a sequence or a flow adds to its template send: the step's own files, else the ones saved with the template, and an
 * offer end counted from now.
 */
export async function automationExtras(config: WhatsAppConfig, brand: string, template: TemplateShape, step: { media?: readonly MediaChoice[]; offerHours?: number }, now: number): Promise<SendExtras> {
  const wanted = mediaNeeded(template).length;
  const choices = wanted === 0 ? [] : step.media?.length === wanted ? step.media : (savedFiles(template) ?? []);
  return {
    ...(wanted ? { media: await resolveMedia(config, brand, choices, now) } : {}),
    ...(template.offer?.expires && step.offerHours ? { offerEndsAt: now + step.offerHours * 3_600_000 } : {}),
  };
}
