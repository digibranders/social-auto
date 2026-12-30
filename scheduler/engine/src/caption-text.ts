/** Small rules about caption text, kept apart so the places that compose captions can all use them. */

/**
 * A sentence that ends in two full stops (the writer's full stop plus one added when the closing line was joined on) ends in one; an ellipsis ("...") is left alone.
 * The engine's own closing line "(link in bio)" is not a sentence: a full stop the writer put after it is dropped.
 */
export const tidyPunctuation = (text: string): string => text.replace(/(?<![.…])\.{2}(?![.…])/g, '.').replace(/(\(link in bio\))\.+/gi, '$1');

const ONLY_TAGS = /^(?:#[^\s#]+\s*)+$/;

/** A caption's own words and the hashtags that close it: trailing paragraphs made only of #tags are the hashtags, everything before them the words. */
export function splitTrailingHashtags(text: string): { body: string; hashtags: string[] } {
  // A browser form sends line breaks as \r\n: read as they are, no blank line would be found and the hashtags would stay in the words.
  const paragraphs = text.replace(/\r\n?/g, '\n').trim().split(/\n{2,}/);
  const tags: string[] = [];
  while (paragraphs.length > 1 && ONLY_TAGS.test((paragraphs.at(-1) as string).trim())) tags.unshift(...(paragraphs.pop() as string).trim().split(/\s+/));
  return { body: paragraphs.join('\n\n').trim(), hashtags: tags };
}

/**
 * Sentences in which a caption talks about itself (its wording, its facts, "this post") instead of speaking to the reader. A writer held to "use only the facts" and "quote the
 * wording" drifts into describing its own compliance: "This post stays with that one design concept and the wording of the stated fact. It does not add another feature...".
 * That is never copy a business would say to a customer, so it is turned back. Each pattern names a way of describing the post, the statement or the wording, so ordinary
 * sentences that merely use the same nouns ("we keep the wording clear", "our statement of work") are not touched.
 */
const SELF_TALK: readonly RegExp[] = [
  /\bthis (?:post|caption|poster|text)\b[^.!?]*\b(?:stays|keeps|states|names|sticks|only|does not|doesn't|is built|is based)\b/i,
  /\b(?:stated|verified|supplied|original) (?:fact|statement|wording)s?\b/i,
  /\bthe (?:wording|statement|facts?)\b[^.!?]*\b(?:is|are) (?:kept|presented|shown|used|supplied|left)\b/i,
  /\bdoes not add\b[^.!?]*\b(?:feature|promise|detail|claim|figure|condition|example|story|offer|outcome)/i,
  /\bbeyond that statement\b/i,
  /^the message is\b/i,
  /^the (?:message|post|caption|headline|text|poster)\s+(?:\w+\s+){0,2}?(?:invites|asks|tells|encourages|says|states|explains|shows|highlights|focuses|describes|presents)\b/i,
  /\bleft unstated\b|\bfilled in with assumptions\b/i,
  /\bthe statement (?:connects|says|names|states|describes|presents)\b/i,
  /\bthe (?:\w+ ){0,3}(?:is|are) (?:presented|described|framed) as\b/i,
  /\bwithout adding (?:an|any|another) (?:interpretation|claim|promise|detail)\b/i,
];

/** The first sentence of the text that talks about the post, its wording or its facts, or null when there is none. */
export function metaCommentary(text: string): string | null {
  for (const sentence of text.split(/(?<=[.!?])\s+|\n+/)) {
    const line = sentence.trim().replace(/^[\u201c"']+/, '');
    if (line !== '' && SELF_TALK.some((pattern) => pattern.test(line))) return sentence.trim();
  }
  return null;
}

/** How many sentences of the text are questions (a question mark inside an address or a number does not count). */
export const questionCount = (text: string): number => (text.match(/\?(?=\s|$|["\u201d')])/g) ?? []).length;

/** The most questions a caption may ask. A hook may ask one or two; a caption made of a pile of them says nothing. */
export const MAX_QUESTIONS = 2;

const letters = (text: string): string => text.replace(/\|/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Whether the caption's own words add nothing: they are empty or only the headline said again. */
export const repeatsHeadline = (caption: string, headline: string): boolean => letters(caption) === '' || letters(caption) === letters(headline);
