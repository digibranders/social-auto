/**
 * A site often states its services in one sentence ("We offer a wide range of services, including website development, software development, Google ads, and SEO"). As one fact
 * it can make one post. Each item is a service the sentence states, so each can have a post of its own, written from the same sentence: the fact keeps the page's exact words
 * and quote, and carries a `focus` (an exact piece of that sentence) telling the writer which item this post is about. Nothing is added to what the site says.
 * Shape rules only (a lead-in word, a short list), so a sentence that is not such a list is left alone.
 */
import type { EvidenceFact } from './evidence.ts';
import { isPageFurniture } from './fact-boilerplate.ts';

const LEAD = /\b(?:including|such as|like|for example|e\.g\.,?)\s+(.+?)[.!]?\s*$/i;
const MIN_ITEMS = 2;
const MAX_ITEMS = 6;
const MAX_ITEM_WORDS = 4;

/** The items of a short list that follows "including", "such as" or the like at the end of a sentence, exactly as written, or null. */
export function serviceItems(text: string): string[] | null {
  const plain = text.replace(/\s+/g, ' ').trim();
  const list = LEAD.exec(plain)?.[1];
  if (list === undefined) return null;
  const items = list.split(/\s*,\s*(?:(?:and|or)\s+)?|\s+(?:and|or)\s+/i).map((item) => item.trim()).filter((item) => item !== '');
  const unique = [...new Set(items)];
  if (unique.length < MIN_ITEMS || unique.length > MAX_ITEMS) return null;
  if (unique.some((item) => item.split(' ').length > MAX_ITEM_WORDS || !/\p{L}/u.test(item) || !plain.includes(item))) return null;
  return unique;
}

/** One derived fact per service of every usable, self-stated list sentence. The derived facts are not saved: they are made each time the facts are loaded. */
export function expandServiceLists(facts: readonly EvidenceFact[]): EvidenceFact[] {
  return facts.flatMap((fact) => {
    if (fact.category !== 'capability' || fact.status !== 'usable' || fact.intent !== 'claim' || fact.attribution !== 'brand' || fact.derivedFrom !== undefined || isPageFurniture(fact.text)) return [];
    const items = serviceItems(fact.text);
    if (items === null) return [];
    return items.map((item, i): EvidenceFact => ({ ...fact, id: `${fact.id}~${i + 1}`, focus: item, derivedFrom: fact.id }));
  });
}
