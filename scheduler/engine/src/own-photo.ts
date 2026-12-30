/**
 * The person's own photo in place of a drawn picture. It must be a JPEG (the customer's page makes one of whatever they choose, upright and of a sensible size). It is never decoded here:
 * only the parts that make up the picture and its colours are copied, so the place, the time, the phone and anything hidden after the picture are gone before it is saved.
 */


const MIN_PIXELS_A_SIDE = 400;
const MAX_PIXELS_A_SIDE = 8000;

/** Why a photo cannot be used, in words for the person. */
export class PhotoError extends Error {}

const NOT_A_PHOTO = 'That file could not be read as a photo. Choose a JPG or PNG picture.';
/** The longest side may be this many times the shortest one: anything thinner is cut off by LinkedIn. */
const MAX_RATIO = 2.5;
const isFrame = (marker: number): boolean => marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);

/** Whether a part belongs to the picture itself: application parts only for the file kind and its colours, and no comments. */
function belongs(marker: number, body: Buffer): boolean {
  if (marker === 0xfe) return false;
  if (marker < 0xe0 || marker > 0xef) return true;
  const name = body.toString('latin1', 0, 12);
  return (marker === 0xe0 && name.startsWith('JFIF\0')) || (marker === 0xe2 && name === 'ICC_PROFILE\0') || (marker === 0xee && name.startsWith('Adobe'));
}

export function cleanPhoto(bytes: Buffer): { bytes: Buffer; width: number; height: number } {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new PhotoError(NOT_A_PHOTO);
  const kept: Buffer[] = [bytes.subarray(0, 2)];
  let size: { width: number; height: number } | null = null;
  let scanned = false;
  let at = 2;
  for (;;) {
    if (at + 4 > bytes.length) {
      // The end mark is the last two bytes, so nothing but that mark may stand here.
      if (at + 2 === bytes.length && bytes[at] === 0xff && bytes[at + 1] === 0xd9) { kept.push(bytes.subarray(at)); break; }
      throw new PhotoError(NOT_A_PHOTO);
    }
    if (bytes[at] !== 0xff) throw new PhotoError(NOT_A_PHOTO);
    const marker = bytes[at + 1] as number;
    if (marker === 0xff) { at += 1; continue; }
    if (marker === 0xd9) { kept.push(bytes.subarray(at, at + 2)); break; }
    const length = bytes.readUInt16BE(at + 2);
    let end = at + 2 + length;
    if (length < 2 || end > bytes.length) throw new PhotoError(NOT_A_PHOTO);
    if (isFrame(marker)) {
      if (length < 9) throw new PhotoError(NOT_A_PHOTO);
      size = { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
    }
    if (marker === 0xda) {
      // The picture's own data runs until the next mark; "ff 00" and the restart marks are part of it.
      while (end + 1 < bytes.length && !(bytes[end] === 0xff && bytes[end + 1] !== 0 && !((bytes[end + 1] as number) >= 0xd0 && (bytes[end + 1] as number) <= 0xd7))) end += 1;
      scanned = true;
    }
    if (belongs(marker, bytes.subarray(at + 4, at + 2 + length))) kept.push(bytes.subarray(at, end));
    at = end;
  }
  if (size === null || !scanned) throw new PhotoError(NOT_A_PHOTO);
  const [short, long] = [Math.min(size.width, size.height), Math.max(size.width, size.height)];
  if (short < MIN_PIXELS_A_SIDE) throw new PhotoError(`That photo is too small. Choose one at least ${MIN_PIXELS_A_SIDE} pixels wide and high.`);
  if (long > MAX_PIXELS_A_SIDE) throw new PhotoError('That photo is too large. Choose a smaller one.');
  if (long / short > MAX_RATIO) throw new PhotoError('That photo is too long and thin. Crop it first.');
  return { bytes: Buffer.concat(kept), ...size };
}
