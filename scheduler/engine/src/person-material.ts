/**
 * A person's own material (a resume, an "about me" text) turned into facts the writer can use, for the Personal brand option.
 *
 * Only what the person gave is read, never anything about them from outside. The material is cut into lines; lines that are private (contact details, address, ID numbers, date of
 * birth, references, salary) are dropped before anything else sees them; the rest are kept under the section they were in and become facts whose source is
 * `person-material:<id>`, with the person's own words as the quote. Lines that state something needing proof (an award, a certificate, a result, a ranking) are kept but held for the
 * person to confirm. The claim gate then treats these facts like any others: a post cannot say more than its line does.
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { promisify } from 'node:util';
import { flatTextEvidence, type EvidenceFact, type ReasonCode } from './evidence.ts';

const run = promisify(execFile);

export type Section = 'summary' | 'experience' | 'education' | 'skills' | 'projects' | 'achievements' | 'interests' | 'about' | 'other' | /** What the person said about a topic of the week. */ 'views' | /** What the person answered when asked about one of their lines. */ 'stories';
export const personUrl = (id: string): string => `person-material:${id}`;
export const isPersonFact = (fact: Pick<EvidenceFact, 'source'>): boolean => fact.source.url.startsWith('person-material:');

export const MAX_MATERIAL_BYTES = 5 * 1024 * 1024;
export const MAX_LINES = 400;
const MIN_WORDS = 3;

/** Why a line was left out, as a fixed code for the person's list of what was dropped. */
export type DropReason = 'contact' | 'private_section' | 'personal_detail' | 'link' | 'too_short' | 'heading_only';
export interface DroppedLine { text: string; reason: DropReason }
export interface PersonLine { section: Section; text: string }
export interface CleanedMaterial { lines: PersonLine[]; dropped: DroppedLine[] }

const SECTION_HEADS: ReadonlyArray<[RegExp, Section | 'private']> = [
  [/^(professional |career )?(summary|profile|about( me)?|objective|introduction)$/i, 'summary'],
  [/^(work |professional |relevant )?(experience|history)|^employment( history)?$|^career( history)?$/i, 'experience'],
  [/^(education|academics?|qualifications?|academic (background|qualifications?))$/i, 'education'],
  [/^((technical|key|core) )?(skills|competencies|expertise|tools( and technologies)?|technologies)$/i, 'skills'],
  [/^(key |selected |personal |academic )?projects$/i, 'projects'],
  [/^(achievements?|awards?( and honou?rs)?|accomplishments|certifications?|honou?rs|publications|talks)$/i, 'achievements'],
  [/^(interests|hobbies( and interests)?|extra[- ]?curricular( activities)?|volunteering|beyond work)$/i, 'interests'],
  [/^(references?|declaration|personal (details|information|particulars)|contact( details| information)?|referees)$/i, 'private'],
];

export const EMAIL = /[^\s@]+@[^\s@]+\.[a-z]{2,}/i;
const PHONE_SHAPE = /\+?\d[\d\s().-]{8,}\d/g;
/** A phone number: a run of digits and separators holding at least ten digits. A year range ("2019 - 2022") has eight. */
export const hasPhone = (text: string): boolean => (text.match(PHONE_SHAPE) ?? []).some((run) => run.replace(/\D/g, '').length >= 10);
const LINK = /https?:\/\/|www\.[a-z0-9-]+\.[a-z]{2,}|\b(?:linkedin|github|twitter|instagram|facebook)\.com\b|\b[a-z0-9-]+\.(?:com|in|io|dev|me|org|net|co)\/[^\s]*/i;
/** A link inside a line, with the words that only lead to it ("see", "at", "Portfolio:", "for more details"), so what is left still reads. A name such as Booking.com or Node.js is not a link. */
const URL_PART = String.raw`(?:https?:\/\/\S+|www\.\S+|(?:[a-z]{2,3}\.)?(?:linkedin|github|gitlab|twitter|x|instagram|facebook|medium|behance|dribbble)\.(?:com|net)\/\S*|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|in|io|dev|me|org|net|co|app|design)\/\S+)`;
const LINK_IN_LINE = new RegExp(String.raw`[\s,;|(\[–—-]*\b(?:(?:portfolio|website|site|blog|web|url|link|github|linkedin|demo|code)\s*[:–-]\s*|(?:see|visit|at|via|available at|read it at|more at)\s+)?${URL_PART}[)\]]?(?:\s+for (?:more|details)(?: details| information)?)?`, 'gi');
const LABELLED_SITE = /[\s,;|(-]*\b(?:portfolio|website|site|blog|web|url)\s*[:–-]\s*[a-z0-9-]+(?:\.[a-z0-9-]+)+[)\]]?/gi;
/** The line without its links, and whether it had any. */
const withoutLinks = (text: string): { text: string; had: boolean } => {
  const rest = text.replace(LINK_IN_LINE, ' ').replace(LABELLED_SITE, ' ').replace(/\s+([,.;)])/g, '$1').replace(/\(\s*\)/g, '').replace(/\s+/g, ' ').replace(/^[\s,;:|–—-]+|[\s,;:|–—-]+$/g, '');
  return { text: rest, had: rest !== text };
};
const PERSONAL_DETAIL = /\b(date of birth|d\.?o\.?b\.?|born on|nationality|marital status|passport|aadhaar|aadhar|pan (no|number|card)|driving licen[cs]e|religion|gender|father'?s name|mother'?s name|visa status|current ctc|expected ctc|salary|notice period|residential address|permanent address|address)\b\s*[:\-]/i;
/** A postal code. Six digits followed by a plain word ("250000 orders"), a plus or a percent sign, or after a currency, are a count or an amount. */
const PIN_CODE = /\b[Pp][Ii][Nn](?:\s*[Cc][Oo][Dd][Ee])?\b\D{0,5}\d{6}\b|(?<!(?:[₹$€£]|\b(?:[Rr][Ss]|INR|USD)\.?)\s*)\b[1-9]\d{5}\b(?!\s*(?:[+%]|(?!(?:and|or|is|in|near|since|where|with)\b)[a-z]))|\b[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}\b/;

/** Statements a person's own typing cannot prove: kept, but held until the person confirms them. */
const NEEDS_CONFIRM: ReadonlyArray<RegExp> = [
  /\b(award|awarded|winner|won|ranked|rank \d+|top \d+%|topper|gold medal|certified|certification|accredited|patent)\b/i,
  /\b(increased|reduced|grew|boosted|saved|generated|improved|cut|doubled|tripled)\b[^.]{0,60}\b\d[\d,.]*\s?(%|x|k|m|lakh|crore|million|billion)/i,
  /\b(best|leading|number one|#1|world[- ]class|expert in the)\b/i,
  /\b(used by|trusted by|loved by|serving|served)\b[^.]{0,40}\d/i,
];

/** Whether a program this needs is not installed on the server (a set-up fault, never the customer's file). */
const missingTool = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === 'ENOENT';

/** The text of a file or of pasted text. PDF through pdftotext, Word (.docx) through its zip, anything else as plain text. */
export async function readMaterialText(input: { path?: string; text?: string }): Promise<string> {
  if (input.text !== undefined) return input.text;
  if (input.path === undefined) throw new Error('give the material as a file or as text');
  const bytes = await readFile(input.path);
  if (bytes.byteLength > MAX_MATERIAL_BYTES) throw new Error(`the file is larger than ${MAX_MATERIAL_BYTES / 1024 / 1024} MB`);
  const ext = extname(input.path).toLowerCase();
  if (ext === '.pdf') {
    try {
      const { stdout } = await run('pdftotext', ['-enc', 'UTF-8', input.path, '-'], { maxBuffer: 10 * 1024 * 1024 });
      return stdout;
    } catch (error) {
      if (missingTool(error)) throw new Error('PDF files cannot be read just now. Use a text file, or write about yourself instead.');
      throw new Error('That PDF could not be read. If it is a scan or a photo, use a Word or text version instead.');
    }
  }
  if (ext === '.docx') {
    const { stdout } = await run('unzip', ['-p', input.path, 'word/document.xml'], { maxBuffer: 20 * 1024 * 1024 }).catch((error: unknown) => {
      throw new Error(missingTool(error) ? 'Word files cannot be read just now. Use a text file, or write about yourself instead.' : 'That Word file could not be read. Save it again as .docx or PDF and try once more.');
    });
    return stdout.replace(/<\/w:p>/g, '\n').replace(/<w:tab\/>/g, ' ').replace(/<w:br\/>/g, '\n').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
  }
  if (ext === '.txt' || ext === '.md' || ext === '') return bytes.toString('utf8');
  throw new Error(`a ${ext} file cannot be read: use a PDF, a Word (.docx) or a text file`);
}

const BULLET = /^[\s•●▪◦‣▸►■□*·–—-]+\s*/;
const startsBullet = (line: string): boolean => /^\s*[•●▪◦‣▸►■□*·–—-]\s/.test(line);
const headingOf = (line: string): Section | 'private' | null => {
  const word = line.replace(/[:：]\s*$/, '').trim();
  if (word.length > 40 || word.split(/\s+/).length > 4) return null;
  for (const [pattern, section] of SECTION_HEADS) if (pattern.test(word)) return section;
  return null;
};

/** Cuts the text into lines under their sections, joins lines the page wrapped, and drops what is private. */
export function cleanMaterial(raw: string): CleanedMaterial {
  const dropped: DroppedLine[] = [];
  const kept: PersonLine[] = [];
  let section: Section | 'private' = 'summary';
  let sawHeading = false;
  let pending: string | null = null;
  const flush = (): void => {
    if (pending === null) return;
    let text = pending.replace(/\s+/g, ' ').trim();
    pending = null;
    if (text === '') return;
    if (section === 'private') return void dropped.push({ text, reason: 'private_section' });
    if (EMAIL.test(text) || hasPhone(text)) return void dropped.push({ text, reason: 'contact' });
    // Only the link goes: the words around it are the person's work. Whatever still looks like a link after that takes the line with it.
    const bare = withoutLinks(text);
    if (bare.had) {
      dropped.push({ text, reason: 'link' });
      if (LINK.test(bare.text) || bare.text.split(/\s+/).length < MIN_WORDS) return;
      text = bare.text;
    } else if (LINK.test(text)) return void dropped.push({ text, reason: 'link' });
    if (PERSONAL_DETAIL.test(text) || PIN_CODE.test(text)) return void dropped.push({ text, reason: 'personal_detail' });
    if (text.split(/\s+/).length < MIN_WORDS) return void dropped.push({ text, reason: 'too_short' });
    kept.push({ section: sawHeading ? section : 'other', text });
  };
  for (const original of raw.replace(/\r/g, '').split('\n')) {
    const line = original.trim();
    if (line === '') { flush(); continue; }
    const head = headingOf(line);
    if (head !== null) { flush(); section = head; sawHeading = true; continue; }
    const stripped = line.replace(BULLET, '');
    // A page wraps long lines: a line that goes on in lower case, or after one that ended mid-sentence, belongs to the one before.
    const continues = pending !== null && !startsBullet(line) && (/^[a-z(]/.test(stripped) || /[,;&]$|\b(and|of|with|in|for|to|the|a|an|on|at|by)$/i.test(pending));
    if (continues) pending = `${pending} ${stripped}`;
    else { flush(); pending = stripped; }
  }
  flush();
  return { lines: kept.slice(0, MAX_LINES), dropped };
}

/** The facts of cleaned material: each line as a fact whose quote is the person's own line, held for confirmation when it states something needing proof. */
export function factsOfMaterial(id: string, lines: readonly PersonLine[], at: string): EvidenceFact[] {
  const out: EvidenceFact[] = [];
  for (const section of new Set(lines.map((l) => l.section))) {
    const text = lines.filter((l) => l.section === section).map((l) => l.text).join('\n');
    const set = flatTextEvidence(personUrl(id), text, new Date(at));
    for (const f of set.facts) {
      const { proofHold: _hold, ...rest } = f;
      const confirm = NEEDS_CONFIRM.some((p) => p.test(f.text));
      const codes = f.reasonCodes.filter((c): c is ReasonCode => c !== 'flat_text_only');
      out.push({
        ...rest,
        id: `${f.id}-${section}`,
        status: confirm ? 'needs_review' : 'usable',
        reasonCodes: confirm ? [...new Set<ReasonCode>([...codes, 'customer_result'])] : codes,
        capturedAt: at,
        source: { ...f.source, context: `From your own material: ${section}`, heading: section, pageRole: 'other' },
      });
    }
  }
  return out;
}

/** What a resume can fill in for the person, to look over and change before saving. Empty when the resume does not say it. */
export interface ResumeSuggestion { name: string; role: string; knownFor: string; about: string }

/** Cuts at a word boundary so a suggestion fits its box. */
const fit = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max + 1).replace(/\s+\S*$/, '')}`.slice(0, max));
/** What a document calls itself at the top: never the person's name. */
const DOCUMENT_TITLE = /^(?:my\s+)?(?:curriculum vitae|resume|résumé|cv|bio-?data)$/i;
const NAME = /^\p{Lu}[\p{L}.'-]*(?:\s+\p{Lu}[\p{L}.'-]*){1,3}$/u;

/**
 * The name and job title from the top of a resume (the lines before its first section), a first "known for" from its summary and the interests as "about you". Only what is written in
 * it: nothing is guessed, and a private line (contact, address, ID, salary) is never used.
 */
export function suggestFromResume(raw: string): ResumeSuggestion {
  const head: string[] = [];
  for (const line of raw.replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean)) {
    if (headingOf(line) !== null || head.length === 6) break;
    const words = line.replace(BULLET, '');
    if (!DOCUMENT_TITLE.test(words)) head.push(words);
  }
  const usable = (text: string): boolean => text !== '' && !EMAIL.test(text) && !hasPhone(text) && !LINK.test(text) && !PERSONAL_DETAIL.test(text) && !PIN_CODE.test(text);
  const nameAt = head.findIndex((l) => NAME.test(l) && usable(l));
  const name = nameAt < 0 ? '' : (head[nameAt] as string);
  // The title is the next header line that is not contact details; a "Title | City" line gives its first part.
  const role = nameAt < 0 ? '' : head.slice(nameAt + 1).map((l) => (l.split(/[|•·]/)[0] ?? '').trim()).find((l) => usable(l) && !/\d/.test(l) && l.split(/\s+/).length >= 2 && l.split(/\s+/).length <= 8 && !/[.!?]$/.test(l)) ?? '';
  const { lines } = cleanMaterial(raw);
  const summary = lines.filter((l) => l.section === 'summary').map((l) => l.text).join(' ');
  const first = /^.*?[.!?](?=\s|$)/.exec(summary)?.[0] ?? summary;
  return { name: fit(name, 80), role: fit(role, 160), knownFor: fit(first, 240), about: fit(lines.filter((l) => l.section === 'interests').map((l) => l.text).join('\n'), 3000) };
}
