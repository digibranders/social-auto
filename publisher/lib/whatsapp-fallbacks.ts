/** The backup texts for fields a contact may lack, shared by campaigns and sequences. */
import { MAX_FALLBACK_LENGTH, CrmError, isRecord, text } from './whatsapp-crm-base.js';

const MAX_FALLBACKS = 10;
// A standard field's name, or `cf_` and the key of one of the customer's own, which may be in any script and as long as its name (50).
const FALLBACK_KEY = /^(?:[a-z][a-z0-9_]{0,39}|cf_[\p{L}\p{N}_]{1,50})$/u;

/** Keys are field names without the dollar sign, values are 1 to 100 characters, at most 10 of them. */
export function cleanFallbacks(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) throw new CrmError('fallbacks is an object of field names and backup texts.');
  const entries = Object.entries(value);
  if (entries.length > MAX_FALLBACKS) throw new CrmError(`At most ${MAX_FALLBACKS} backup texts.`);
  return Object.fromEntries(
    entries.map(([key, raw]): [string, string] => {
      if (!FALLBACK_KEY.test(key)) throw new CrmError(`"${key}" is not a field name: use lower-case letters, numbers and underscores, such as first_name.`);
      const backup = text(raw);
      if (!backup) throw new CrmError(`Give the backup text for ${key}, or leave it out.`);
      if (backup.length > MAX_FALLBACK_LENGTH) throw new CrmError(`The backup text for ${key} can be at most ${MAX_FALLBACK_LENGTH} characters.`);
      return [key, backup];
    }),
  );
}
