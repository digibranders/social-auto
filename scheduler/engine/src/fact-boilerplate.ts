/**
 * Page furniture that is not something a business says to its customers: a copyright line, a legal or cookie notice, a bare name or a quote credit.
 * A fact like "© Copyright 2024 By Digibranders.Com" is true and usable by every other check, and still makes a poster about nothing, so it is not
 * offered to the writer. Shape rules only; they never look at industry words.
 */
const LEGAL = /©|\bcopyright\b|\ball rights reserved\b|\bprivacy policy\b|\bterms (?:of|and) (?:use|service|conditions)\b|\bcookie(?:s)? (?:policy|settings|notice)\b/i;

export function isPageFurniture(text: string): boolean {
  const plain = text.replace(/\s+/g, ' ').trim();
  if (plain === '') return true;
  if (LEGAL.test(plain)) return true;
  // A name or credit between dashes ("- HENRY FORD -", "— Jane Doe").
  if (/^[-–—~•]/.test(plain) || /[-–—~•]$/.test(plain)) return plain.split(/[^\p{L}']+/u).filter(Boolean).length <= 5;
  return false;
}

const CTA_START = /^(?:book|call|contact|get|start|try|request|schedule|subscribe|sign up|join|learn more|read more|download|buy|order|see|view|explore|talk|click|let's|let us)\b/i;

/**
 * A button label or a heading is true and says nothing a post can be built on: "Book a 15-minute call", "Let's Make Magic Happen", "Amplify your Digital Impact".
 * It stays a usable fact for every other check, but it is not offered as the message of a post. Shape rules only: a short run of words with no sentence ending that
 * either begins with a call-to-action verb or is set like a heading (most of its words capitalised). A sentence that states something is never matched.
 */
export function isLabelNotMessage(text: string): boolean {
  const plain = text.replace(/\s+/g, ' ').trim();
  const words = plain.split(' ').filter(Boolean);
  if (words.length === 0 || words.length > 6 || /[.!?]["')\]]?$/.test(plain)) return false;
  if (CTA_START.test(plain)) return true;
  if (/\d/.test(plain)) return false;
  const capitalised = words.filter((w) => /^\p{Lu}/u.test(w)).length;
  return capitalised >= 2 && capitalised * 2 >= words.length;
}
