/**
 * A first, plain check of ad words against the things Meta's Advertising Standards reject most often for small businesses.
 * It catches the obvious cases before an ad is sent; it is not a promise that Meta will approve, and Meta's own review has the last word.
 * An ad with a flag is never sent: it must be edited, or switched off.
 */

export interface PolicyFlag {
  /** Short code, e.g. "guarantee". */
  code: 'guarantee' | 'personal' | 'before-after' | 'income' | 'health' | 'shouting' | 'superlative' | 'length';
  /** A sentence a person can act on. */
  message: string;
}

const RULES: ReadonlyArray<{ code: PolicyFlag['code']; test: RegExp; message: string }> = [
  { code: 'guarantee', test: /\b(guarantee[ds]?|assured|100\s*%\s*(safe|sure|result|success|placement|job)|risk[- ]free|promise[sd]? (you|results|returns))\b/i, message: 'Promises a result nobody can guarantee. Meta rejects ads that guarantee outcomes.' },
  { code: 'personal', test: /\b(are you|do you|have you)\b[^.?!]{0,40}\b(suffering|struggling|overweight|obese|fat|bald|depress\w*|anxious|diabet\w*|in debt|broke|lonely|single|pregnant|infertile|addicted)\b|\byour (debt|weight|disease|depression|anxiety|illness|diabetes|acne|hair ?loss)\b/i, message: 'Speaks as if it knows something personal about the reader (health, money, body, relationships). Meta rejects that wording.' },
  { code: 'before-after', test: /\bbefore\s*(and|&|\/|-|→)\s*after\b/i, message: 'Before-and-after wording is often rejected, especially for health and body.' },
  { code: 'income', test: /\b(get rich|earn \$?\d|earn ₹?\d|make money|double your money|passive income|quick cash|financial freedom)\b/i, message: 'Income or get-rich wording is restricted by Meta.' },
  { code: 'health', test: /\b(cure[sd]?|miracle|lose \d+ ?(kg|kgs|pounds|lbs)|burn fat|anti-?cancer|reverse (aging|ageing|diabetes))\b/i, message: 'Health or body claims like this are rejected unless proven and allowed.' },
  { code: 'superlative', test: /\b(no\.? ?1|#1|number one|world'?s best|the best (in|of) (india|the world|city)|best in (india|town|city|the world))\b/i, message: 'An unproven "best" or "number one" claim. State something checkable instead.' },
];

export const MAX_HEADLINE = 40;
export const MAX_TEXT = 300;

/** What is wrong with one ad's headline and text, in the order found. */
export function policyFlags(headline: string, text: string): PolicyFlag[] {
  const flags: PolicyFlag[] = [];
  const both = `${headline}\n${text}`;
  for (const rule of RULES) if (rule.test.test(both)) flags.push({ code: rule.code, message: rule.message });
  const letters = both.replace(/[^A-Za-z]/g, '');
  const upper = both.replace(/[^A-Z]/g, '');
  if ((letters.length >= 12 && upper.length / letters.length > 0.6) || (both.match(/!/g)?.length ?? 0) > 3) flags.push({ code: 'shouting', message: 'Too many capital letters or exclamation marks. Write it calmly.' });
  if (headline.length > MAX_HEADLINE) flags.push({ code: 'length', message: `The headline is ${headline.length} characters; keep it within ${MAX_HEADLINE}.` });
  if (text.length > MAX_TEXT) flags.push({ code: 'length', message: `The text is ${text.length} characters; keep it within ${MAX_TEXT}.` });
  if (!headline.trim() || !text.trim()) flags.push({ code: 'length', message: 'The headline and the text must both be written.' });
  return flags;
}
