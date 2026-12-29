/** Message templates, Meta's answers about them, and filling their variables. Part of the customer book (see whatsapp-crm.ts); pure, sends nothing. */

import { randomUUID } from 'node:crypto';
import { clickBase, clickTarget } from './whatsapp-clicks.js';
import { nameParts, type Contact } from './whatsapp-crm-contacts.js';
import type { CrmFile } from './whatsapp-crm.js';
import { CrmError, isRecord, text, strings, need, when } from './whatsapp-crm-base.js';
import { FILE_ID } from './whatsapp-files.js';
import { authBody, authFooter, type LibraryButtonInput } from './whatsapp.js';
import { extrasProblem, NAMED_VARIABLE, slotsOf, urlHasVariable, variablesIn, type CardButton, type MediaFormat, type SendExtras, type TemplateCard, type TemplateCta, type TemplateShape } from './whatsapp-template-shape.js';

export const MAX_TEMPLATES = 100;
export type TemplateCategory = 'MARKETING' | 'UTILITY' | 'AUTHENTICATION';
export type TemplateStatus = 'draft' | 'pending' | 'approved' | 'rejected' | 'paused';

export interface Template extends TemplateShape {
  id: string;
  /** Lower-case letters, digits and underscores: how Meta names it. */
  name: string;
  language: string;
  category: TemplateCategory;
  /** An example for each body variable, in order, which Meta requires to review the template. */
  examples: string[];
  /** The example for the heading's variable. */
  headerExample?: string;
  status: TemplateStatus;
  rejectedReason?: string;
  /** Set on a template brought in from Meta that we cannot send, with why. */
  unsendable?: string;
  /** Meta's own id for it, once Meta holds it. */
  metaId?: string;
  /** Set on a draft that was with WhatsApp before, when the account of the number connected now does not have it. */
  notOnNumber?: true;
  createdAt: string;
}

const MEDIA_FORMATS: readonly MediaFormat[] = ['image', 'video', 'document'];
const mediaFormat = (value: unknown): MediaFormat | undefined => MEDIA_FORMATS.find((format) => format === value);

function readCardButton(raw: unknown): CardButton[] {
  if (!isRecord(raw)) return [];
  const words = text(raw['text']);
  const url = text(raw['url']);
  const phone = text(raw['phone']);
  if (!words) return [];
  if (raw['type'] === 'quick_reply') return [{ type: 'quick_reply', text: words }];
  if (raw['type'] === 'url' && url) return [{ type: 'url', text: words, url }];
  if (raw['type'] === 'phone' && phone) return [{ type: 'phone', text: words, phone }];
  return [];
}

const fileIdOf = (value: unknown): string | undefined => (typeof value === 'string' && FILE_ID.test(value) ? value : undefined);

function readCard(raw: unknown): TemplateCard[] {
  if (!isRecord(raw)) return [];
  const body = text(raw['body']);
  const handle = text(raw['handle']);
  const fileId = fileIdOf(raw['fileId']);
  return [{ ...(body ? { body } : {}), buttons: Array.isArray(raw['buttons']) ? raw['buttons'].flatMap(readCardButton) : [], ...(handle ? { handle } : {}), ...(fileId ? { fileId } : {}) }];
}

/** The parts of a template beside its text and buttons, as they were saved. */
function readRich(e: Record<string, unknown>): Pick<Template, 'headerFormat' | 'headerHandle' | 'headerFileId' | 'auth' | 'offer' | 'cards' | 'cardFormat' | 'metaId'> {
  const headerFileId = fileIdOf(e['headerFileId']);
  const auth = isRecord(e['auth']) ? e['auth'] : null;
  const minutes = auth?.['expiresMinutes'];
  const headerFormat = mediaFormat(e['headerFormat']);
  const headerHandle = text(e['headerHandle']);
  const offer = isRecord(e['offer']) ? e['offer'] : null;
  const offerText = offer ? text(offer['text']) : null;
  const cards = Array.isArray(e['cards']) ? e['cards'].flatMap(readCard) : [];
  const metaId = text(e['metaId']);
  return {
    ...(headerFormat ? { headerFormat } : {}),
    ...(headerHandle ? { headerHandle } : {}),
    ...(headerFileId ? { headerFileId } : {}),
    ...(auth ? { auth: { security: auth['security'] === true, ...(typeof minutes === 'number' && Number.isInteger(minutes) ? { expiresMinutes: minutes } : {}) } } : {}),
    ...(offerText ? { offer: { text: offerText, expires: offer?.['expires'] === true } } : {}),
    ...(cards.length ? { cards, cardFormat: e['cardFormat'] === 'video' ? ('video' as const) : ('image' as const) } : {}),
    ...(metaId ? { metaId } : {}),
  };
}

function readCta(raw: unknown): TemplateCta[] {
  if (!isRecord(raw)) return [];
  const words = text(raw['text']);
  const url = text(raw['url']);
  const phone = text(raw['phone']);
  const example = text(raw['example']);
  if (raw['type'] === 'url' && words && url) return [{ type: 'url', text: words, url, ...(example ? { example } : {}), ...(raw['track'] === true ? { track: true as const } : {}) }];
  if (raw['type'] === 'phone' && words && phone) return [{ type: 'phone', text: words, phone }];
  if (raw['type'] === 'copy' && example) return [{ type: 'copy', example }];
  return [];
}

export function readTemplate(e: Record<string, unknown>, w: string): Template {
  const category = categoryOfMeta(typeof e['category'] === 'string' ? e['category'] : undefined) ?? 'MARKETING';
  const status = (['draft', 'pending', 'approved', 'rejected', 'paused'] as const).find((s) => s === e['status']) ?? 'draft';
  const reason = text(e['rejectedReason']);
  const header = text(e['header']);
  const headerExample = text(e['headerExample']);
  const footer = text(e['footer']);
  const buttons = strings(e['buttons']);
  const ctas = Array.isArray(e['ctas']) ? e['ctas'].flatMap(readCta) : [];
  const ttl = e['ttlSeconds'];
  const unsendable = text(e['unsendable']);
  return {
    id: need(e['id'], w, 'id'),
    name: need(e['name'], w, 'name'),
    language: need(e['language'], w, 'language'),
    category,
    body: need(e['body'], w, 'body'),
    examples: strings(e['examples']),
    ...(e['parameterFormat'] === 'named' ? { parameterFormat: 'named' as const } : {}),
    ...(header ? { header } : {}),
    ...(headerExample ? { headerExample } : {}),
    ...(footer ? { footer } : {}),
    ...(buttons.length ? { buttons } : {}),
    ...(ctas.length ? { ctas } : {}),
    ...(e['ctasFirst'] === true ? { ctasFirst: true } : {}),
    ...(typeof ttl === 'number' && Number.isInteger(ttl) ? { ttlSeconds: ttl } : {}),
    status,
    ...(reason ? { rejectedReason: reason } : {}),
    ...(unsendable ? { unsendable } : {}),
    ...(status === 'draft' && e['notOnNumber'] === true ? { notOnNumber: true as const } : {}),
    ...readRich(e),
    createdAt: when(e['createdAt'], w, 'createdAt'),
  };
}

const TEMPLATE_NAME = /^[a-z0-9_]{1,60}$/;
const LANGUAGE = /^[a-z]{2,3}(_[A-Z]{2})?$/;
const MAX_TEMPLATE_BODY = 1024;
const MAX_LINE = 60;
const MAX_BUTTON_TEXT = 25;
const MAX_BUTTONS = 10;
const MAX_QUICK_REPLIES = 10;
const MAX_URL = 2000;
export const MAX_COUPON = 15;
const MAX_OFFER_TEXT = 16;
const MAX_OFFER_BODY = 600;
const MAX_CARD_BODY = 160;
const MIN_CARDS = 2;
const MAX_CARDS = 10;
const MAX_CARD_BUTTONS = 2;
/** Meta's upload handle: printable, no spaces. */
const HANDLE = /^[\x21-\x7e]{1,2000}$/;
/** How long Meta lets a message wait to be delivered, in seconds, by category. */
const VALIDITY: Record<TemplateCategory, readonly [number, number]> = { MARKETING: [43_200, 2_592_000], UTILITY: [30, 43_200], AUTHENTICATION: [30, 900] };
const MAX_CODE_MINUTES = 90;

/** How many {{n}} the text has; Meta needs them numbered 1, 2, 3 in order, so anything else is refused. */
export function placeholderCount(body: string): number {
  const found = [...body.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1]));
  const distinct = [...new Set(found)].sort((a, b) => a - b);
  if (distinct.some((n, i) => n !== i + 1)) throw new CrmError('Number the variables {{1}}, {{2}}, {{3}} in order, without gaps.');
  return distinct.length;
}

/** The variables of a heading or body, refusing anything in curly brackets that Meta would not take. */
function variablesOfText(words: string, format: TemplateShape['parameterFormat']): string[] {
  for (const match of words.matchAll(/\{\{([^{}]*)\}\}/g)) {
    const name = (match[1] ?? '').trim();
    if (format === 'named' && !NAMED_VARIABLE.test(name)) throw new CrmError('A named variable is lower-case letters, numbers and underscores, such as {{first_name}}.');
    if (format !== 'named' && !/^\d+$/.test(name)) throw new CrmError('Use numbered variables such as {{1}}, or choose named variables.');
  }
  if (format !== 'named') placeholderCount(words);
  return variablesIn(words, format);
}

function cleanQuickReplies(value: unknown): string[] {
  const list = (Array.isArray(value) ? strings(value) : typeof value === 'string' ? value.split(/[,\n]/) : []).map((b) => b.trim()).filter(Boolean);
  if (list.length > MAX_QUICK_REPLIES) throw new CrmError(`At most ${MAX_QUICK_REPLIES} quick reply buttons.`);
  if (list.some((b) => b.length > MAX_BUTTON_TEXT)) throw new CrmError(`A button can be at most ${MAX_BUTTON_TEXT} characters.`);
  if (list.some((b) => b.includes('{{') || b.includes('\n'))) throw new CrmError('A button cannot have a variable or a new line.');
  return list;
}

function buttonText(value: unknown): string {
  const words = text(value);
  if (!words) throw new CrmError('Write the words of every button.');
  if (words.length > MAX_BUTTON_TEXT) throw new CrmError(`A button can be at most ${MAX_BUTTON_TEXT} characters.`);
  if (words.includes('{{') || words.includes('\n')) throw new CrmError('A button cannot have a variable or a new line.');
  return words;
}

function cleanCta(raw: unknown): TemplateCta {
  const given = isRecord(raw) ? raw : {};
  const example = text(given['example']);
  if (given['type'] === 'copy') {
    if (!example || !/^[A-Za-z0-9_-]+$/.test(example) || example.length > MAX_COUPON) throw new CrmError(`Give a sample coupon code of up to ${MAX_COUPON} letters and numbers.`);
    return { type: 'copy', example };
  }
  if (given['type'] === 'phone') {
    const phone = (text(given['phone']) ?? '').replace(/[\s()-]/g, '');
    if (!/^\+?[1-9]\d{6,14}$/.test(phone)) throw new CrmError('Give the phone number of the call button with its country code.');
    return { type: 'phone', text: buttonText(given['text']), phone };
  }
  if (given['type'] !== 'url') throw new CrmError('That kind of button is not one we can make.');
  const words = buttonText(given['text']);
  const url = text(given['url']) ?? '';
  if (given['track'] === true) return trackedCta(words, url);
  if (!/^https?:\/\/[^\s/]+\.[^\s]+$/.test(url) || url.length > MAX_URL) throw new CrmError('Give each web button a full address starting with https://.');
  if (!urlHasVariable(url)) return { type: 'url', text: words, url };
  if (!url.endsWith('{{1}}') || url.indexOf('{{') !== url.length - 5) throw new CrmError('A web address can have one variable, {{1}}, and only at its end.');
  if (!example) throw new CrmError('Give an example of the ending of the web address.');
  return { type: 'url', text: words, url, example };
}

/** A button that counts clicks: our redirect only ever leads to a fixed https address saved here. */
function trackedCta(words: string, url: string): TemplateCta {
  const base = clickBase();
  if (!base) throw new CrmError('Counting clicks is not set up on this server yet. Untick "Count clicks".');
  if (urlHasVariable(url)) throw new CrmError('To count clicks, the web address must be the same for everyone, with no {{1}}.');
  if (!clickTarget(url)) throw new CrmError('To count clicks, give a full address starting with https://.');
  if (url.startsWith(base.slice(0, base.indexOf('?')))) throw new CrmError('That is our own address. Give the address of your page.');
  return { type: 'url', text: words, url, track: true };
}

function cleanTemplateButtons(quick: unknown, other: unknown, category: TemplateCategory): { buttons: string[]; ctas: TemplateCta[] } {
  const buttons = cleanQuickReplies(quick);
  const ctas = (Array.isArray(other) ? other : []).map(cleanCta);
  const of = (type: TemplateCta['type']): number => ctas.filter((c) => c.type === type).length;
  if (buttons.length + ctas.length > MAX_BUTTONS) throw new CrmError(`At most ${MAX_BUTTONS} buttons.`);
  if (of('url') > 2) throw new CrmError('At most two web address buttons.');
  if (of('phone') > 1) throw new CrmError('At most one call button.');
  if (of('copy') > 1) throw new CrmError('At most one coupon code button.');
  if (of('copy') > 0 && category !== 'MARKETING') throw new CrmError('A coupon code button is for marketing templates only.');
  const words = [...buttons, ...ctas.flatMap((c) => (c.type === 'copy' ? [] : [c.text]))].map((w) => w.toLowerCase());
  if (new Set(words).size !== words.length) throw new CrmError('Two buttons have the same words.');
  return { buttons, ctas };
}

export interface NewTemplate {
  name: unknown;
  language?: unknown;
  category?: unknown;
  parameterFormat?: unknown;
  header?: unknown;
  headerExample?: unknown;
  body: unknown;
  examples?: unknown;
  footer?: unknown;
  buttons?: unknown;
  ctas?: unknown;
  ttlSeconds?: unknown;
  headerFormat?: unknown;
  headerHandle?: unknown;
  headerFileId?: unknown;
  auth?: unknown;
  offer?: unknown;
  cards?: unknown;
  cardFormat?: unknown;
}

/** Everything about a template that can still be changed after its name and language are chosen. */
export type TemplateContent = Omit<NewTemplate, 'name' | 'language'>;
type Content = Omit<Template, 'id' | 'name' | 'language' | 'status' | 'createdAt' | 'metaId' | 'rejectedReason' | 'unsendable' | 'notOnNumber' | 'ctasFirst'>;

function sampleHandle(value: unknown, what: string): string {
  const handle = text(value);
  if (!handle || !HANDLE.test(handle)) throw new CrmError(`Upload a sample ${what}: Meta reviews the template with it.`);
  return handle;
}

function cleanCardButton(raw: unknown): CardButton {
  const given = isRecord(raw) ? raw : {};
  const words = buttonText(given['text']);
  if (given['type'] === 'quick_reply') return { type: 'quick_reply', text: words };
  if (given['type'] === 'phone') {
    const phone = (text(given['phone']) ?? '').replace(/[\s()-]/g, '');
    if (!/^\+?[1-9]\d{6,14}$/.test(phone)) throw new CrmError('Give the phone number of the call button with its country code.');
    return { type: 'phone', text: words, phone };
  }
  if (given['type'] !== 'url') throw new CrmError('That kind of button is not one a card can have.');
  const url = text(given['url']) ?? '';
  if (!/^https?:\/\/[^\s/]+\.[^\s]+$/.test(url) || url.length > MAX_URL || urlHasVariable(url)) throw new CrmError('Give each web button on a card one full address starting with https://, with no variable.');
  return { type: 'url', text: words, url };
}

function cleanCards(value: unknown, format: 'image' | 'video'): TemplateCard[] {
  const list = Array.isArray(value) ? value : [];
  if (list.length < MIN_CARDS || list.length > MAX_CARDS) throw new CrmError(`A carousel has ${MIN_CARDS} to ${MAX_CARDS} cards.`);
  const cards = list.map((raw): TemplateCard => {
    const given = isRecord(raw) ? raw : {};
    const body = text(given['body']);
    if (body && body.length > MAX_CARD_BODY) throw new CrmError(`A card's text can be at most ${MAX_CARD_BODY} characters.`);
    if (body?.includes('{{')) throw new CrmError("A card's text cannot have a variable.");
    const buttons = (Array.isArray(given['buttons']) ? given['buttons'] : []).map(cleanCardButton);
    if (buttons.length < 1 || buttons.length > MAX_CARD_BUTTONS) throw new CrmError(`Each card has 1 or ${MAX_CARD_BUTTONS} buttons.`);
    const fileId = fileIdOf(given['fileId']);
    return { ...(body ? { body } : {}), buttons, handle: sampleHandle(given['handle'], format), ...(fileId ? { fileId } : {}) };
  });
  const kinds = (card: TemplateCard | undefined): string => card?.buttons.map((b) => b.type).join(',') ?? '';
  if (cards.some((card) => kinds(card) !== kinds(cards[0]))) throw new CrmError('All cards must have the same kinds of button, in the same order.');
  return cards;
}

/** A login code template: WhatsApp writes its words, so only the choices around them are kept. */
function buildAuthContent(input: TemplateContent): Content {
  const given = isRecord(input.auth) ? input.auth : {};
  const security = given['security'] !== false;
  const asked = given['expiresMinutes'];
  const minutes = asked === undefined || asked === null || asked === '' ? null : Number(asked);
  if (minutes !== null && (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_CODE_MINUTES)) throw new CrmError(`A code can last 1 to ${MAX_CODE_MINUTES} minutes.`);
  const ttl = input.ttlSeconds === undefined || input.ttlSeconds === null ? null : Number(input.ttlSeconds);
  const [shortest, longest] = VALIDITY.AUTHENTICATION;
  if (ttl !== null && (!Number.isInteger(ttl) || ttl < shortest || ttl > longest)) throw new CrmError(`The validity period of a login code is ${shortest} to ${longest} seconds.`);
  return {
    category: 'AUTHENTICATION',
    body: authBody(security),
    examples: ['123456'],
    auth: { security, ...(minutes === null ? {} : { expiresMinutes: minutes }) },
    ...(minutes === null ? {} : { footer: authFooter(minutes) }),
    ...(ttl === null ? {} : { ttlSeconds: ttl }),
  };
}

/** Checks what was written against Meta's rules and gives back only what is kept. */
function buildContent(input: TemplateContent): Content {
  if (input.category === 'AUTHENTICATION') return buildAuthContent(input);
  const category: TemplateCategory = input.category === 'UTILITY' ? 'UTILITY' : 'MARKETING';
  const format = typeof input.parameterFormat === 'string' && input.parameterFormat.toLowerCase() === 'named' ? ('named' as const) : undefined;
  const givenOffer = isRecord(input.offer) ? input.offer : null;
  const isCarousel = Array.isArray(input.cards) && input.cards.length > 0;
  if ((givenOffer || isCarousel) && category !== 'MARKETING') throw new CrmError('A limited-time offer or a carousel is a marketing template.');
  if (givenOffer && isCarousel) throw new CrmError('A template is a limited-time offer or a carousel, not both.');
  const body = text(input.body);
  if (!body) throw new CrmError('Write the message text.');
  const longest = givenOffer ? MAX_OFFER_BODY : MAX_TEMPLATE_BODY;
  if (body.length > longest) throw new CrmError(`The text can be at most ${longest} characters.`);
  const variables = variablesOfText(body, format);
  if (body.startsWith('{{') || body.endsWith('}}')) throw new CrmError('A variable cannot be at the start or end of the message: add some words there.');
  const examples = strings(input.examples).map((e) => e.trim());
  if (examples.length < variables.length || examples.slice(0, variables.length).some((e) => !e)) throw new CrmError(`Give an example for each of the ${variables.length} variables: Meta reviews templates with them.`);
  const headerFormat = mediaFormat(input.headerFormat);
  const header = text(input.header);
  if (header && headerFormat) throw new CrmError('The heading is a line of text or a file, not both.');
  if (header && header.length > MAX_LINE) throw new CrmError(`The heading can be at most ${MAX_LINE} characters.`);
  if (header?.includes('\n')) throw new CrmError('The heading is one line.');
  const headerVariables = header ? variablesOfText(header, format) : [];
  if (headerVariables.length > 1) throw new CrmError('The heading can have one variable at most.');
  const headerExample = headerVariables.length ? text(input.headerExample) : null;
  if (headerVariables.length && !headerExample) throw new CrmError("Give an example for the heading's variable.");
  const headerHandle = headerFormat ? sampleHandle(input.headerHandle, headerFormat) : null;
  const footer = text(input.footer);
  if (footer && footer.length > MAX_LINE) throw new CrmError(`The footer can be at most ${MAX_LINE} characters.`);
  if (footer?.includes('{{')) throw new CrmError('The footer cannot have a variable.');
  const { buttons, ctas } = cleanTemplateButtons(input.buttons, input.ctas, category);
  const ttl = input.ttlSeconds === undefined || input.ttlSeconds === null ? null : Number(input.ttlSeconds);
  const [shortest, ttlLongest] = VALIDITY[category];
  if (ttl !== null && (!Number.isInteger(ttl) || ttl < shortest || ttl > ttlLongest)) throw new CrmError(`The validity period of a ${category.toLowerCase()} template is ${shortest} to ${ttlLongest} seconds.`);

  let offer: Content['offer'];
  let ordered = ctas;
  if (givenOffer) {
    const words = text(givenOffer['text']);
    if (!words || words.length > MAX_OFFER_TEXT) throw new CrmError(`Give the offer a heading of up to ${MAX_OFFER_TEXT} characters.`);
    if (header || headerFormat === 'document') throw new CrmError('A limited-time offer has a picture or a video at the top, or nothing.');
    if (footer) throw new CrmError('A limited-time offer has no footer.');
    const copy = ctas.find((c) => c.type === 'copy');
    const url = ctas.find((c) => c.type === 'url');
    if (buttons.length || ctas.length !== 2 || !copy || !url) throw new CrmError('A limited-time offer has a coupon code button and one web button.');
    // Meta wants the code button first.
    ordered = [copy, url];
    offer = { text: words, expires: givenOffer['expires'] !== false };
  }
  const cardFormat = input.cardFormat === 'video' ? 'video' : 'image';
  if (isCarousel && (header || headerFormat || footer || buttons.length || ctas.length)) throw new CrmError('A carousel has a message and its cards, with no heading, footer or buttons of its own.');
  const cards = isCarousel ? cleanCards(input.cards, cardFormat) : null;

  return {
    category,
    body,
    examples: examples.slice(0, variables.length),
    ...(format ? { parameterFormat: format } : {}),
    ...(header ? { header } : {}),
    ...(headerExample ? { headerExample } : {}),
    ...(headerFormat && headerHandle ? { headerFormat, headerHandle, ...(fileIdOf(input.headerFileId) ? { headerFileId: fileIdOf(input.headerFileId) as string } : {}) } : {}),
    ...(footer ? { footer } : {}),
    ...(buttons.length ? { buttons } : {}),
    ...(ordered.length ? { ctas: ordered } : {}),
    ...(ttl !== null ? { ttlSeconds: ttl } : {}),
    ...(offer ? { offer } : {}),
    ...(cards ? { cards, cardFormat } : {}),
  };
}

export function createTemplate(crm: CrmFile, input: NewTemplate, now: number): { crm: CrmFile; template: Template } {
  const name = text(input.name);
  if (!name || !TEMPLATE_NAME.test(name)) throw new CrmError('A template name is lower-case letters, numbers and underscores only, such as spring_offer.');
  const language = text(input.language) ?? 'en';
  if (!LANGUAGE.test(language)) throw new CrmError('The language is a code such as en or en_US.');
  const content = buildContent(input);
  if (crm.templates.some((t) => t.name === name && t.language === language)) throw new CrmError('A template with that name and language already exists.', 409);
  if (crm.templates.length >= MAX_TEMPLATES) throw new CrmError(`At most ${MAX_TEMPLATES} templates.`, 409);
  const template: Template = { id: randomUUID(), name, language, ...content, status: 'draft', createdAt: new Date(now).toISOString() };
  return { crm: { ...crm, templates: [...crm.templates, template] }, template };
}

/** A caller that sends back the same sample handles without our file ids keeps the files it had. */
function keepFiles(before: Template, next: Content): Content {
  const known = new Map<string, string>([
    ...(before.headerHandle && before.headerFileId ? [[before.headerHandle, before.headerFileId] as [string, string]] : []),
    ...(before.cards ?? []).flatMap((c): [string, string][] => (c.handle && c.fileId ? [[c.handle, c.fileId]] : [])),
  ]);
  const found = (handle: string | undefined): string | undefined => (handle ? known.get(handle) : undefined);
  const header = next.headerFileId ?? found(next.headerHandle);
  const cards = next.cards?.map((card) => {
    const fileId = card.fileId ?? found(card.handle);
    return fileId ? { ...card, fileId } : card;
  });
  return { ...next, ...(header ? { headerFileId: header } : {}), ...(cards ? { cards } : {}) };
}

/** A template with new content: the same name, language and Meta id. */
export function changedTemplate(before: Template, input: TemplateContent): Template {
  if (before.unsendable) throw new CrmError(`That template cannot be changed here. ${before.unsendable}`, 409);
  const content = keepFiles(before, buildContent({ ...input, category: input.category ?? before.category }));
  return {
    id: before.id,
    name: before.name,
    language: before.language,
    ...content,
    ...(before.ctasFirst ? { ctasFirst: true } : {}),
    ...(before.metaId ? { metaId: before.metaId } : {}),
    status: before.status,
    createdAt: before.createdAt,
  };
}

export const replaceTemplate = (crm: CrmFile, next: Template): CrmFile => ({ ...crm, templates: crm.templates.map((t) => (t.id === next.id ? next : t)) });

/** Changes a template that has not been sent to Meta. */
export function updateTemplate(crm: CrmFile, id: unknown, input: TemplateContent): CrmFile {
  const before = templateById(crm, id);
  if (before.status !== 'draft') throw new CrmError('That template is already with WhatsApp.', 409);
  return replaceTemplate(crm, changedTemplate(before, input));
}

/** Refuses to change or delete a template that something is still going to send. */
export function assertUnused(crm: CrmFile, id: string): void {
  if (crm.campaigns.some((c) => c.templateId === id && c.status !== 'done')) throw new CrmError('A campaign that is not finished uses this template.', 409);
  if (crm.sequences.some((s) => s.steps.some((st) => st.templateId === id))) throw new CrmError('A sequence uses this template. Change the sequence first.', 409);
}

export function templateById(crm: CrmFile, id: unknown): Template {
  const found = typeof id === 'string' ? crm.templates.find((t) => t.id === id) : undefined;
  if (!found) throw new CrmError('That template does not exist.', 404);
  return found;
}

export function setTemplateStatus(crm: CrmFile, id: string, status: TemplateStatus, reason?: string): CrmFile {
  return {
    ...crm,
    templates: crm.templates.map((t) => {
      if (t.id !== id) return t;
      const { rejectedReason: _r, notOnNumber: _n, ...rest } = t;
      return { ...rest, status, ...(reason ? { rejectedReason: reason } : {}) };
    }),
  };
}

export function deleteTemplate(crm: CrmFile, id: unknown): CrmFile {
  const template = templateById(crm, id);
  assertUnused(crm, template.id);
  return { ...crm, templates: crm.templates.filter((t) => t.id !== template.id) };
}

/** What Meta says about each template, by name and language, applied to the ones we hold. */
export interface MetaTemplateStatus {
  name: string;
  language: string;
  status: string;
  rejectedReason?: string;
  category?: string;
  metaId?: string;
}

/** Statuses Meta may still list for a template that is gone. */
const GONE: ReadonlySet<string> = new Set(['DELETED', 'PENDING_DELETION']);

const statusOfMeta = (status: string): TemplateStatus => (status === 'APPROVED' ? 'approved' : status === 'REJECTED' ? 'rejected' : status === 'PAUSED' || status === 'DISABLED' ? 'paused' : 'pending');

/** Meta can move a template to another category after it was made, which changes what it costs and how it is delivered. */
const categoryOfMeta = (category: string | undefined): TemplateCategory | null => (category === 'MARKETING' || category === 'UTILITY' || category === 'AUTHENTICATION' ? category : null);

export function applyMetaStatuses(crm: CrmFile, statuses: MetaTemplateCopy[]): { crm: CrmFile; changed: number } {
  let changed = 0;
  const templates = crm.templates.map((t) => {
    if (t.status === 'draft' && !t.notOnNumber) return t;
    const seen = statuses.find((s) => s.name === t.name && s.language === t.language);
    if (!seen) return t;
    const status = statusOfMeta(seen.status);
    const reason = status === 'rejected' && seen.rejectedReason && seen.rejectedReason !== 'NONE' ? seen.rejectedReason : undefined;
    const category = categoryOfMeta(seen.category) ?? t.category;
    // One we could not send before and can read now takes Meta's content.
    const readable = t.unsendable !== undefined && seen.unsendable === undefined && seen.body !== undefined;
    const learned = t.metaId === undefined && seen.metaId !== undefined;
    if (status === t.status && reason === t.rejectedReason && category === t.category && !readable && !learned) return t;
    // Learning Meta's id is not a change she would notice.
    if (status !== t.status || reason !== t.rejectedReason || category !== t.category || readable) changed++;
    const { rejectedReason: _r, unsendable: why, notOnNumber: _n, ...rest } = t;
    const content = readable ? copiedContent(seen) : why === undefined ? {} : { unsendable: why };
    return { ...rest, ...content, category, status, ...(seen.metaId ? { metaId: seen.metaId } : {}), ...(reason ? { rejectedReason: reason } : {}) };
  });
  return { crm: { ...crm, templates }, changed };
}

/**
 * Turns the templates the connected number's account does not have back into drafts, so they cannot be picked for a message Meta would refuse.
 * Every WhatsApp account has its own templates, so this happens when another number is connected. `found` must be everything the account holds.
 * One in review is left alone, since Meta's list can be a little behind, and so is one we cannot send, whose content we do not have in full.
 */
export function withoutMissingTemplates(crm: CrmFile, found: readonly MetaTemplateStatus[]): { crm: CrmFile; missing: number } {
  const held = new Set(found.filter((m) => !GONE.has(m.status)).map((m) => `${m.name}\n${m.language}`));
  let missing = 0;
  const templates = crm.templates.map((t): Template => {
    if (t.status === 'draft' || t.status === 'pending' || t.unsendable || held.has(`${t.name}\n${t.language}`)) return t;
    missing++;
    const { metaId: _id, rejectedReason: _reason, ...rest } = t;
    return { ...rest, status: 'draft', notOnNumber: true };
  });
  return missing ? { crm: { ...crm, templates }, missing } : { crm, missing };
}

/** A template as Meta lists it, with its words. */
export interface MetaTemplateCopy extends MetaTemplateStatus, Partial<TemplateShape> {
  examples?: string[];
  headerExample?: string;
  unsendable?: string;
}

/** What Meta's copy says a template is made of, without what is ours to keep. */
function copiedContent(found: MetaTemplateCopy): Partial<Template> {
  const { name: _name, language: _language, status: _status, rejectedReason: _reason, category: _category, metaId: _id, ...content } = found;
  return content;
}

/** Adds the templates that exist on Meta and not here (made in Meta's own screens). Login code templates of a kind we cannot send are left out. */
export function importMetaTemplates(crm: CrmFile, found: MetaTemplateCopy[], now: number): { crm: CrmFile; added: number } {
  const have = new Set(crm.templates.map((t) => `${t.name}\n${t.language}`));
  const fresh = found.flatMap((m): Template[] => {
    const category = categoryOfMeta(m.category);
    const key = `${m.name}\n${m.language}`;
    if (!category || !m.body || have.has(key) || GONE.has(m.status) || (category === 'AUTHENTICATION' && !m.auth)) return [];
    have.add(key);
    const status = statusOfMeta(m.status);
    const { status: _status, rejectedReason: _reason, category: _category, body, examples, ...rest } = m;
    return [{ ...rest, id: randomUUID(), category, body, examples: examples ?? [], status, createdAt: new Date(now).toISOString() }];
  });
  const added = fresh.slice(0, Math.max(0, MAX_TEMPLATES - crm.templates.length));
  return { crm: added.length ? { ...crm, templates: [...crm.templates, ...added] } : crm, added: added.length };
}

const FIELD_TOKEN = /\{name\}|\$(first_name|last_name|phone_number|email|company|tags)(?![A-Za-z0-9_])|\$(cf_[\p{L}\p{N}_]+)/gu;

type Fillable = Pick<Contact, 'phone' | 'name' | 'firstName' | 'lastName' | 'email' | 'company' | 'tags' | 'custom'>;

/** What a contact has for one field, `cf_` ones being the customer's own. Null or empty when there is nothing. */
function fieldValue(contact: Fillable, field: string): string | null {
  if (field.startsWith('cf_')) {
    const key = field.slice(3);
    return contact.custom && Object.hasOwn(contact.custom, key) ? (contact.custom[key] ?? null) : null;
  }
  switch (field) {
    case 'first_name':
      return nameParts(contact).firstName;
    case 'last_name':
      return nameParts(contact).lastName;
    case 'phone_number':
      return contact.phone;
    case 'email':
      return contact.email ?? null;
    case 'company':
      return contact.company ?? null;
    case 'tags':
      return contact.tags?.join(', ') ?? null;
    default:
      return null;
  }
}

/**
 * One parameter with its field tokens replaced for one contact: "$first_name", "$last_name", "$phone_number", "$email", "$company", "$tags" and "$cf_<key>" for
 * the customer's own fields. A field the contact has no value for takes `fallbacks[field]`. The older "{name}" is the first name, or "there" when there is none.
 * `missing` lists the fields that had neither a value nor a backup text, so the caller can refuse a parameter that ended up empty (WhatsApp rejects those).
 */
export function fillFields(param: string, contact: Fillable, fallbacks: Readonly<Record<string, string>> = {}): { text: string; missing: string[] } {
  const missing: string[] = [];
  const out = param.replace(FIELD_TOKEN, (_token, standard: string | undefined, own: string | undefined) => {
    const field = standard ?? own;
    if (field === undefined) return fieldValue(contact, 'first_name') || 'there';
    const value = fieldValue(contact, field) || (Object.hasOwn(fallbacks, field) ? fallbacks[field] : '');
    if (!value) {
      missing.push(field);
      return '';
    }
    return value;
  });
  return { text: out.trim(), missing: [...new Set(missing)] };
}

/** The made-up contact a saved message is checked against: it stands for someone who has every detail. */
const PROBE_ID = 'probe';

/** The values for a template's variables: "{name}" and the field tokens are filled in for this contact, and missing ones are an error rather than a blank. */
export function fillParams(template: Template, params: readonly string[], contact: Contact, fallbacks: Readonly<Record<string, string>> = {}, extras: SendExtras = {}, now: number = Date.now()): string[] {
  // A caller that has no file to give (a sequence) is refused here for a template that needs one.
  const lacking = extrasProblem(template, extras, now);
  if (lacking) throw new CrmError(lacking);
  const slots = slotsOf(template);
  const count = slots.length;
  if (params.length < count) throw new CrmError(`The template has ${count} variable(s); give a value for each.`);
  return params.slice(0, count).map((param, i) => {
    const { text: filled, missing } = contact.id === PROBE_ID ? { text: param.trim(), missing: [] } : fillFields(param, contact, fallbacks);
    if (template.auth && filled.length > MAX_COUPON) throw new CrmError(`A login code can be at most ${MAX_COUPON} characters.`);
    if (filled && slots[i]?.part === 'copy' && filled.length > MAX_COUPON) throw new CrmError(`A coupon code can be at most ${MAX_COUPON} characters.`);
    if (filled) return filled;
    if (missing.length) throw new CrmError(`No value for ${missing.map((f) => `$${f}`).join(' and ')} and no backup text`);
    throw new CrmError(`The template has ${count} variable(s); give a value for each.`);
  });
}

/** What is needed to add one of Meta's library templates: its name there, ours, and the address or number its buttons open. */
export function cleanLibraryChoice(crm: CrmFile, input: Record<string, unknown>): { name: string; language: string; libraryName: string; buttons: LibraryButtonInput[] } {
  const name = text(input['name']);
  if (!name || !TEMPLATE_NAME.test(name)) throw new CrmError('A template name is lower-case letters, numbers and underscores only, such as order_update.');
  const language = text(input['language']);
  if (!language || !LANGUAGE.test(language)) throw new CrmError('The language is a code such as en or en_US.');
  const libraryName = text(input['libraryName']);
  if (!libraryName || !/^[a-z0-9_]{1,512}$/.test(libraryName)) throw new CrmError('Choose a template from the library.');
  const buttons = (Array.isArray(input['buttons']) ? input['buttons'].slice(0, MAX_BUTTONS) : []).map((raw): LibraryButtonInput => {
    const given = isRecord(raw) ? raw : {};
    if (given['type'] === 'PHONE_NUMBER') {
      const phone = (text(given['phone']) ?? '').replace(/[\s()-]/g, '');
      if (!/^\+?[1-9]\d{6,14}$/.test(phone)) throw new CrmError('Give the phone number of the call button with its country code.');
      return { type: 'PHONE_NUMBER', phone_number: phone };
    }
    if (given['type'] !== 'URL') throw new CrmError('That template has a button we cannot set up here. Choose another.');
    const url = (text(given['url']) ?? '').replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s/]+\.[^\s]+$/.test(url) || url.length > MAX_URL || urlHasVariable(url)) throw new CrmError('Give a full website address starting with https://.');
    // When the library's address takes an ending, ours is the start of it.
    return given['variable'] === true ? { type: 'URL', url: { base_url: `${url}/{{1}}`, url_suffix_example: `${url}/example` } } : { type: 'URL', url: { base_url: url, url_suffix_example: url } };
  });
  if (crm.templates.some((t) => t.name === name && t.language === language)) throw new CrmError('A template with that name and language already exists.', 409);
  if (crm.templates.length >= MAX_TEMPLATES) throw new CrmError(`At most ${MAX_TEMPLATES} templates.`, 409);
  return { name, language, libraryName, buttons };
}
