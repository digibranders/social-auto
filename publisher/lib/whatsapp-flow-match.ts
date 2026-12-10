/** How a message is compared with a flow's keywords, including the "pattern" kind. Pure. */

const KEYWORD_SPECIALS = /[.*+?^${}()|[\]\\]/g;
/** The most of a message a pattern reads, so a slow pattern cannot hold the server. */
const MAX_PATTERN_INPUT = 200;
const MAX_PATTERN_LENGTH = 100;

export const escapePattern = (value: string): string => value.replace(KEYWORD_SPECIALS, '\\$&');

/**
 * Whether a pattern may be run on what strangers write. The publisher is one process, so a slow match stops every business. Refused:
 * anything that does not compile, back references, a repeated group, more than three repeats or optional parts of any kind, and more
 * than five "or"s. With the input cut to MAX_PATTERN_INPUT that bounds the work to a few milliseconds.
 */
export function safePattern(pattern: string): boolean {
  if (pattern.length > MAX_PATTERN_LENGTH) return false;
  const plain = pattern.replace(/\\./g, (m) => (/\\[1-9]|\\k/.test(m) ? '\u0000' : '_'));
  if (plain.includes('\u0000') || /\)\s*[*+{]/.test(plain)) return false;
  // Inside [..] these are ordinary letters; "(?" opens a group and is not a repeat.
  const bare = plain.replace(/\[[^\]]*\]/g, '_').replace(/\(\?(?:[:=!]|<[=!]|<[A-Za-z0-9_]+>)/g, '(');
  if ((bare.match(/[*+?]|\{\d/g) ?? []).length > 3) return false;
  if ((bare.match(/[*+]|\{\d+,\}/g) ?? []).length > 2) return false;
  if ((bare.match(/\|/g) ?? []).length > 5) return false;
  try {
    new RegExp(pattern, 'u');
    return true;
  } catch {
    return false;
  }
}

export function patternMatches(patterns: readonly string[], message: string, caseSensitive: boolean): boolean {
  const words = message.slice(0, MAX_PATTERN_INPUT);
  return patterns.some((p) => safePattern(p) && new RegExp(p, caseSensitive ? 'u' : 'iu').test(words));
}
