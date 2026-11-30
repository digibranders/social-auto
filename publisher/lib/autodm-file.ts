/**
 * A file an Auto-DM rule sends along with its words (a brochure, a price list, a picture). It is uploaded once from the dashboard, kept in the publisher's own store under an
 * unguessable key, and served from a public address (`/api/autodm-file?k=<key>`), because the DM carries that address and Instagram fetches an attachment from it.
 */
import { randomBytes } from 'node:crypto';

/** The largest file: what a brochure PDF needs, and well inside Instagram's own limits (25 MB for a file, 8 MB for a picture). */
export const MAX_FILE_BYTES = 8 * 1024 * 1024;

export type FileKind = 'pdf' | 'jpg' | 'png';

export interface RuleFile {
  /** Random 128-bit key (32 hex characters): the file's address and its name in the store. */
  key: string;
  /** What the person sees ("Brochure.pdf"), always ending in the extension of what the file really is. */
  name: string;
  kind: FileKind;
  bytes: number;
}

const KINDS: Record<FileKind, { mime: string; extension: string; attachment: 'file' | 'image' }> = {
  pdf: { mime: 'application/pdf', extension: 'pdf', attachment: 'file' },
  jpg: { mime: 'image/jpeg', extension: 'jpg', attachment: 'image' },
  png: { mime: 'image/png', extension: 'png', attachment: 'image' },
};

export const isFileKind = (value: unknown): value is FileKind => typeof value === 'string' && value in KINDS;
export const isFileKey = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
export const newFileKey = (): string => randomBytes(16).toString('hex');
export const mimeOf = (kind: FileKind): string => KINDS[kind].mime;
export const extensionOf = (kind: FileKind): string => KINDS[kind].extension;
/** The kind of attachment Instagram's Send API calls this file. */
export const attachmentTypeOf = (kind: FileKind): 'file' | 'image' => KINDS[kind].attachment;

/** What the bytes really are, from the file's own first bytes (never from a name or a declared type); null for anything that is not a PDF, JPEG or PNG. */
export function detectKind(bytes: Uint8Array): FileKind | null {
  const starts = (...signature: number[]): boolean => signature.every((byte, i) => bytes[i] === byte);
  if (starts(0x25, 0x50, 0x44, 0x46, 0x2d)) return 'pdf'; // %PDF-
  if (starts(0xff, 0xd8, 0xff)) return 'jpg';
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'png';
  return null;
}

/** A name that is safe to show and to put in a header: no folders, no control characters or quotes, at most 80 characters, ending in the extension of the real kind. */
export function cleanFileName(raw: unknown, kind: FileKind): string {
  const extension = `.${KINDS[kind].extension}`;
  const base = (typeof raw === 'string' ? raw : '')
    .replace(/^.*[\\/]/, '')
    .replace(/[\u0000-\u001f\u007f"<>:*?|]/g, '')
    .replace(/\.(pdf|jpe?g|png)$/i, '')
    .trim()
    .slice(0, 80 - extension.length)
    .trim();
  return `${base === '' ? 'File' : base}${extension}`;
}

/** The public address of a rule's file. */
export const fileUrl = (origin: string, file: Pick<RuleFile, 'key'>): string => `${origin.replace(/\/+$/, '')}/api/autodm-file?k=${file.key}`;
