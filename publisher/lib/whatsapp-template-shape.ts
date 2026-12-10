/**
 * What a message template is made of and what Meta's Cloud API wants for it: its variables, the values a send needs, and the
 * components for creating and for sending. Pure; used by whatsapp.ts (talking to Meta) and the customer book.
 *
 * The values of a send are one flat list in a fixed order: the heading's variable, the body's variables, then each web address
 * button that ends in a variable, then the coupon code. A template with only body variables takes exactly the list it always did.
 */

export type TemplateCta =
  /** `url` may end in {{1}}; `example` is the sample of that ending. `track` counts clicks (whatsapp-clicks.ts): `url` is then one fixed address. */
  | { type: 'url'; text: string; url: string; example?: string; track?: true }
  | { type: 'phone'; text: string; phone: string }
  /** WhatsApp writes this button's words itself; `example` is a sample coupon code. */
  | { type: 'copy'; example: string };

/** The kind of file a heading or a card shows. */
export type MediaFormat = 'image' | 'video' | 'document';

/** A button under a carousel card. Card web addresses are fixed: nothing in a card is filled in at send time. */
export type CardButton = { type: 'quick_reply'; text: string } | { type: 'url'; text: string; url: string } | { type: 'phone'; text: string; phone: string };

export interface TemplateCard {
  body?: string;
  buttons: CardButton[];
  /** Meta's handle for the sample file the card was reviewed with. */
  handle?: string;
  /** Our own copy of that file (lib/whatsapp-files.ts). */
  fileId?: string;
}

/** One file given at send time: Meta's media id, and the name a document is shown with. */
export interface SendMedia {
  id: string;
  filename?: string;
}

/** A file chosen for a later send: our own kept copy, Meta's media id, or both. */
export interface MediaChoice {
  id?: string;
  fileId?: string;
  filename?: string;
}

/** What a send needs beside its text values. */
export interface SendExtras {
  /** The heading's file, or one for each carousel card in order. */
  media?: readonly SendMedia[];
  /** When a limited-time offer ends (milliseconds since 1970). */
  offerEndsAt?: number;
}

export interface TemplateShape {
  /** The text; {{1}} or {{first_name}} are filled in when it is sent. */
  body: string;
  /** Set when the variables are words ({{first_name}}) rather than numbers. */
  parameterFormat?: 'named';
  /** A line of bold text above the message. */
  header?: string;
  footer?: string;
  /** The quick-reply buttons. */
  buttons?: string[];
  /** The buttons that open a web address, call a number or copy a code. */
  ctas?: TemplateCta[];
  /** Set when the buttons above come before the quick replies (a template made in Meta's own screens). */
  ctasFirst?: boolean;
  /** How long Meta keeps trying to deliver, in seconds. */
  ttlSeconds?: number;
  /** Set when a picture, video or file is at the top instead of a line of text. */
  headerFormat?: MediaFormat;
  /** Meta's handle for the sample file of that heading. */
  headerHandle?: string;
  /** Our own copy of that sample file (lib/whatsapp-files.ts). */
  headerFileId?: string;
  /** Set on a login code template (AUTHENTICATION): WhatsApp writes its words, and the code is its only value. */
  auth?: { security: boolean; expiresMinutes?: number };
  /** A limited-time offer: its heading, and whether it counts down to an end time. */
  offer?: { text: string; expires: boolean };
  /** A carousel's cards, all pictures or all videos (`cardFormat`). */
  cards?: TemplateCard[];
  cardFormat?: 'image' | 'video';
}

/** The kind of each file a send must carry, in order: the heading's, or one for each card. */
export function mediaNeeded(shape: TemplateShape): MediaFormat[] {
  if (shape.cards?.length) return shape.cards.map(() => shape.cardFormat ?? 'image');
  return shape.headerFormat ? [shape.headerFormat] : [];
}

/** Why this send lacks what the template needs beside its text, or null. */
export function extrasProblem(shape: TemplateShape, extras: SendExtras, now: number): string | null {
  const wanted = mediaNeeded(shape);
  const given = extras.media?.length ?? 0;
  if (given !== wanted.length) {
    if (!wanted.length) return 'This template takes no file.';
    return shape.cards?.length ? `Add a ${wanted[0]} for each of the ${wanted.length} cards.` : `Add the ${wanted[0]} this template shows at the top.`;
  }
  if (shape.offer?.expires) {
    if (extras.offerEndsAt === undefined) return 'Say when the offer ends.';
    if (!Number.isInteger(extras.offerEndsAt) || extras.offerEndsAt <= now) return 'The offer must end in the future.';
  }
  return null;
}

/** The longest an offer counted from the send may run. */
export const MAX_OFFER_HOURS = 720;

/** Whether the template's own saved samples can stand for the files of a send. */
const hasSavedFiles = (shape: TemplateShape): boolean => (shape.cards?.length ? shape.cards.every((c) => c.fileId) : shape.headerFileId !== undefined);

/** Why a sequence or a flow cannot send this template as the step is set, or null. */
export function automationProblem(shape: TemplateShape, step: { media?: readonly MediaChoice[]; offerHours?: number }): string | null {
  if (shape.auth) return 'A login code cannot be sent by a sequence or a flow.';
  const wanted = mediaNeeded(shape);
  if (wanted.length && step.media?.length !== wanted.length && !hasSavedFiles(shape)) {
    return shape.cards?.length ? `Add a ${wanted[0]} for each of the ${wanted.length} cards.` : `Add the ${wanted[0]} this template shows at the top.`;
  }
  if (shape.offer?.expires && !step.offerHours) return 'Say how many hours after sending the offer ends.';
  return null;
}

/** Stand-in files and end time, to check a step's values before anything is sent. */
export const probeExtras = (shape: TemplateShape, step: { offerHours?: number }): SendExtras => ({
  media: mediaNeeded(shape).map(() => ({ id: '0' })),
  ...(shape.offer?.expires && step.offerHours ? { offerEndsAt: step.offerHours * 3_600_000 } : {}),
});

const mediaParameter = (format: MediaFormat, file: SendMedia): Record<string, unknown> => ({
  type: format,
  [format]: { id: file.id, ...(format === 'document' && file.filename ? { filename: file.filename } : {}) },
});

export const NAMED_VARIABLE = /^[a-z][a-z0-9_]*$/;
const TOKEN = /\{\{\s*([^{}]*?)\s*\}\}/g;

/** Whether a web address button needs an ending each time. */
export const urlHasVariable = (url: string): boolean => url.includes('{{');

/** The variables of a text, each once: numbers in number order, names in the order they first appear. */
export function variablesIn(text: string, format: TemplateShape['parameterFormat']): string[] {
  const found = [...new Set([...text.matchAll(TOKEN)].map((m) => m[1] ?? ''))];
  return format === 'named' ? found.filter((v) => NAMED_VARIABLE.test(v)) : found.filter((v) => /^\d+$/.test(v)).sort((a, b) => Number(a) - Number(b));
}

export interface TemplateSlot {
  part: 'header' | 'body' | 'url' | 'copy';
  /** The variable's number or name. */
  name?: string;
  /** The button's position in the message, for `url` and `copy`. */
  index?: number;
}

/** The website buttons that count clicks, with their position in the message. */
export function trackedButtons(shape: TemplateShape): { index: number; url: string }[] {
  const first = shape.ctasFirst ? 0 : (shape.buttons?.length ?? 0);
  return (shape.ctas ?? []).flatMap((cta, i) => (cta.type === 'url' && cta.track ? [{ index: first + i, url: cta.url }] : []));
}

/** Every value a send of this template needs, in order. */
export function slotsOf(shape: TemplateShape): TemplateSlot[] {
  const first = shape.ctasFirst ? 0 : (shape.buttons?.length ?? 0);
  const ctas = (shape.ctas ?? []).map((cta, i) => ({ cta, index: first + i }));
  return [
    ...variablesIn(shape.header ?? '', shape.parameterFormat).map((name): TemplateSlot => ({ part: 'header', name })),
    ...variablesIn(shape.body, shape.parameterFormat).map((name): TemplateSlot => ({ part: 'body', name })),
    ...ctas.filter((c) => c.cta.type === 'url' && urlHasVariable(c.cta.url)).map((c): TemplateSlot => ({ part: 'url', index: c.index })),
    ...ctas.filter((c) => c.cta.type === 'copy').map((c): TemplateSlot => ({ part: 'copy', index: c.index })),
  ];
}

const textParameter = (shape: TemplateShape, name: string | undefined, text: string): Record<string, string> => ({
  type: 'text',
  ...(shape.parameterFormat === 'named' && name !== undefined ? { parameter_name: name } : {}),
  text,
});

/** The `components` of a template send. `params` follows `slotsOf`. */
export function sendComponents(shape: TemplateShape, params: readonly string[], extras: SendExtras = {}, now: number = Date.now()): Record<string, unknown>[] {
  const problem = extrasProblem(shape, extras, now);
  if (problem) throw new Error(problem);
  const files = extras.media ?? [];
  const slots = slotsOf(shape).map((slot, i) => ({ ...slot, value: params[i] ?? '' }));
  const text = (part: 'header' | 'body'): Record<string, unknown>[] => {
    const parameters = slots.filter((s) => s.part === part).map((s) => textParameter(shape, s.name, s.value));
    return parameters.length ? [{ type: part, parameters }] : [];
  };
  const buttons = slots
    .filter((s) => s.part === 'url' || s.part === 'copy')
    .map((s) => ({
      type: 'button',
      sub_type: s.part === 'url' ? 'url' : 'copy_code',
      index: String(s.index),
      parameters: [s.part === 'url' ? { type: 'text', text: s.value } : { type: 'coupon_code', coupon_code: s.value }],
    }));
  // A login code goes in the words and in the "Copy code" button.
  if (shape.auth) {
    const code = { type: 'text', text: params[0] ?? '' };
    return [{ type: 'body', parameters: [code] }, { type: 'button', sub_type: 'url', index: '0', parameters: [code] }];
  }
  const first = files[0];
  const heading = shape.headerFormat && first ? [{ type: 'header', parameters: [mediaParameter(shape.headerFormat, first)] }] : text('header');
  const offer = shape.offer?.expires ? [{ type: 'limited_time_offer', parameters: [{ type: 'limited_time_offer', limited_time_offer: { expiration_time_ms: extras.offerEndsAt } }] }] : [];
  const cards = shape.cards?.length
    ? [{ type: 'carousel', cards: files.map((file, i) => ({ card_index: i, components: [{ type: 'header', parameters: [mediaParameter(shape.cardFormat ?? 'image', file)] }] })) }]
    : [];
  return [...heading, ...text('body'), ...offer, ...buttons, ...cards];
}

/** The words of the heading and body with a send's values put in, for the record of what was sent. */
export function renderTemplate(shape: TemplateShape, given: readonly string[]): string {
  // A login code is never kept in the chat history.
  const params = shape.auth ? given.map(() => '••••••') : given;
  const slots = slotsOf(shape);
  const fill = (part: 'header' | 'body', words: string): string =>
    words.replace(TOKEN, (whole, name: string) => {
      const at = slots.findIndex((s) => s.part === part && s.name === name);
      return at === -1 ? whole : (params[at] ?? '');
    });
  const body = fill('body', shape.body);
  return shape.header ? `${fill('header', shape.header)}\n${body}` : body;
}

/** The sample values of one text part, in the form Meta asks for. */
function exampleOf(shape: TemplateShape, part: 'header' | 'body', names: readonly string[], values: readonly string[]): Record<string, unknown> {
  if (!names.length || !values.length) return {};
  if (shape.parameterFormat === 'named') return { example: { [`${part}_text_named_params`]: names.map((param_name, i) => ({ param_name, example: values[i] ?? '' })) } };
  return { example: part === 'body' ? { body_text: [values] } : { header_text: values } };
}

function ctaButton(cta: TemplateCta): Record<string, unknown> {
  if (cta.type === 'phone') return { type: 'PHONE_NUMBER', text: cta.text, phone_number: cta.phone };
  if (cta.type === 'copy') return { type: 'COPY_CODE', example: cta.example };
  return { type: 'URL', text: cta.text, url: cta.url, ...(urlHasVariable(cta.url) && cta.example ? { example: [cta.url.replace(/\{\{\s*1\s*\}\}/, cta.example)] } : {}) };
}

const sampleOf = (handle: string | undefined): Record<string, unknown> => ({ example: { header_handle: [handle ?? ''] } });

const cardButton = (button: CardButton): Record<string, unknown> =>
  button.type === 'quick_reply' ? { type: 'QUICK_REPLY', text: button.text } : button.type === 'url' ? { type: 'URL', text: button.text, url: button.url } : { type: 'PHONE_NUMBER', text: button.text, phone_number: button.phone };

const carousel = (shape: TemplateShape, cards: readonly TemplateCard[]): Record<string, unknown> => ({
  type: 'CAROUSEL',
  cards: cards.map((card) => ({
    components: [
      { type: 'HEADER', format: (shape.cardFormat ?? 'image').toUpperCase(), ...sampleOf(card.handle) },
      ...(card.body ? [{ type: 'BODY', text: card.body }] : []),
      { type: 'BUTTONS', buttons: card.buttons.map(cardButton) },
    ],
  })),
});

/** The `components` of a template sent to Meta for review. */
export function createComponents(shape: TemplateShape, examples: readonly string[], headerExample?: string): Record<string, unknown>[] {
  const components: Record<string, unknown>[] = [];
  if (shape.auth) {
    return [
      { type: 'BODY', add_security_recommendation: shape.auth.security },
      ...(shape.auth.expiresMinutes ? [{ type: 'FOOTER', code_expiration_minutes: shape.auth.expiresMinutes }] : []),
      { type: 'BUTTONS', buttons: [{ type: 'OTP', otp_type: 'COPY_CODE' }] },
    ];
  }
  if (shape.headerFormat) components.push({ type: 'HEADER', format: shape.headerFormat.toUpperCase(), ...sampleOf(shape.headerHandle) });
  else if (shape.header) components.push({ type: 'HEADER', format: 'TEXT', text: shape.header, ...exampleOf(shape, 'header', variablesIn(shape.header, shape.parameterFormat), headerExample ? [headerExample] : []) });
  if (shape.offer) components.push({ type: 'LIMITED_TIME_OFFER', limited_time_offer: { text: shape.offer.text, has_expiration: shape.offer.expires } });
  components.push({ type: 'BODY', text: shape.body, ...exampleOf(shape, 'body', variablesIn(shape.body, shape.parameterFormat), examples) });
  if (shape.footer) components.push({ type: 'FOOTER', text: shape.footer });
  const quick = (shape.buttons ?? []).map((text): Record<string, unknown> => ({ type: 'QUICK_REPLY', text }));
  const others = (shape.ctas ?? []).map(ctaButton);
  const buttons = shape.ctasFirst ? [...others, ...quick] : [...quick, ...others];
  if (buttons.length) components.push({ type: 'BUTTONS', buttons });
  if (shape.cards?.length) components.push(carousel(shape, shape.cards));
  return components;
}
