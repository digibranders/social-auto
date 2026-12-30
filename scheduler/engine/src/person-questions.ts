/**
 * One question about each of a few lines of a person's own material, for the Personal brand option. A resume line says what was done, never what happened; the person's answer does, and
 * the post is written from that answer (person-writer.ts, 'my_story'). The question is made from the line itself, so it suits any profession, and it takes nothing for granted that the line
 * does not say. The lines are sent without the person's name.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AiConfig } from './ai.ts';
import type { EvidenceFact } from './evidence.ts';
import { instructionLike, UNTRUSTED_DATA_RULE } from './instruction-guard.ts';
import { chatJson } from './llm.ts';
import type { Section } from './person-material.ts';
import { personFacts, PersonSetupError, readPerson, writtenSoFar, type PersonRecord } from './person-store.ts';
import { mentions, type PersonProfile } from './person-writer.ts';

export const QUESTIONS_FILE = 'questions.json';
export const MAX_QUESTIONS = 6;
export interface PersonQuestion { factId: string; line: string; question: string }
export interface QuestionFile { version: 1; at: string; questions: PersonQuestion[] }

/** The parts of a person's material with something to tell, the richest first. */
const ASK_SECTIONS: readonly Section[] = ['experience', 'achievements', 'projects', 'skills', 'education', 'interests', 'about', 'summary', 'other'];
const MIN_LINE_WORDS = 3;

export function readQuestions(brandDir: string): QuestionFile | null {
  try {
    const raw = JSON.parse(readFileSync(join(brandDir, QUESTIONS_FILE), 'utf8')) as QuestionFile;
    return raw.version === 1 && Array.isArray(raw.questions) ? raw : null;
  } catch {
    return null;
  }
}

/** The lines that can be asked about: ready, not written about yet, not answered yet, one from each part in turn so the questions are not all about one job. */
export function linesToAsk(brandDir: string, record: PersonRecord): EvidenceFact[] {
  const { factIds } = writtenSoFar(brandDir);
  const answered = new Set((record.stories ?? []).map((s) => s.factId));
  const open = personFacts(record).filter((f) => f.status === 'usable' && !factIds.has(f.id) && !answered.has(f.id) && f.text.split(/\s+/).length >= MIN_LINE_WORDS);
  const parts = ASK_SECTIONS.map((section) => open.filter((f) => f.source.heading === section)).filter((lines) => lines.length > 0);
  const out: EvidenceFact[] = [];
  for (let row = 0; parts.some((lines) => lines.length > row); row += 1) for (const lines of parts) if (lines[row] !== undefined) out.push(lines[row] as EvidenceFact);
  return out;
}

const numbersIn = (text: string): string[] => text.match(/\d+(?:[.,]\d+)*/g) ?? [];

/** The questions of an answer that may be shown: short, one question each, about a line that was asked about, with no figure the line does not state. */
export function questionsOf(answer: unknown, lines: ReadonlyArray<{ id: string; text: string }>, profile: Pick<PersonProfile, 'avoid'>): PersonQuestion[] {
  const given = (answer as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(given)) throw new Error('"questions" must be a list');
  const kept: PersonQuestion[] = [];
  for (const item of given as unknown[]) {
    const { id, question: raw } = (typeof item === 'object' && item !== null ? item : {}) as { id?: unknown; question?: unknown };
    const line = lines.find((_, i) => id === `q${i + 1}`);
    if (line === undefined || typeof raw !== 'string') continue;
    const question = raw.replace(/\s+/g, ' ').trim();
    if (question.length < 12 || question.length > 140 || !question.endsWith('?') || question.split('?').length !== 2) continue;
    if (/https?:|www\./i.test(question) || instructionLike(question)) continue;
    const said = new Set(numbersIn(line.text));
    if (numbersIn(question).some((n) => !said.has(n)) || profile.avoid.some((a) => mentions(question, a))) continue;
    if (kept.some((k) => k.factId === line.id || k.question.toLowerCase() === question.toLowerCase())) continue;
    kept.push({ factId: line.id, line: line.text, question });
  }
  return kept;
}

export interface FindQuestionsInput { brandDir: string; ai: AiConfig; now?: () => Date; fetchFn?: typeof fetch }

/** Asks for one question per line and saves them. When it fails, the questions already there stay. */
export async function findQuestions(input: FindQuestionsInput): Promise<QuestionFile> {
  const record = readPerson(input.brandDir);
  if (record === null) throw new PersonSetupError('there is no personal brand set up here');
  const lines = linesToAsk(input.brandDir, record).slice(0, MAX_QUESTIONS);
  if (lines.length === 0) throw new PersonSetupError('there are no unused lines left to ask about');
  const { profile } = record;
  const questions = await chatJson({
    ai: input.ai,
    system: `You interview people about their own work so that they can tell one true story about it. You ask one short question at a time, the way a curious colleague would over tea. You never answer for them.\n\n${UNTRUSTED_DATA_RULE}`,
    user: `Someone who works as: ${JSON.stringify(profile.role)} wrote these lines about themself:
${JSON.stringify(lines.map((f, i) => ({ id: `q${i + 1}`, line: f.text })), null, 2)}

Write one question for each line. The answer should be something only this person can say, never a description of the job.
- 5 to 12 simple everyday words, spoken to them as "you". One thing only: never two questions joined with "and".
- Never tack on "that you remember", "stands out" or "most clearly": just ask.
- Specific to that line: it should make no sense for a different line or a different profession.
- Ask about something people remember: what went wrong, what surprised them, who helped and how, what they tried first, what they changed their mind about, what others usually get wrong.
- Do not take anything for granted that the line does not say. "Was there an article you had to write again?" is fine; "Why did the client leave?" is not when no client left.
- Most questions ask for one moment. When there are four lines or more, let one ask for a practical tip only someone in this work would know, and one ask what others in this work get wrong or what they see differently.
- Use a different kind of question for each line. No "how did it feel", no "what did you learn", no "what are you most proud of".${profile.avoid.length > 0 ? `\n- Never ask about: ${profile.avoid.join('; ')}.` : ''}

Return JSON only: {"questions":[{"id":"q1","question":"..."}]}`,
    ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}),
    parse: (value) => {
      const kept = questionsOf(value, lines, profile);
      if (kept.length === 0) throw new Error('each question must be one short question ending in "?" with the id of its line');
      return kept;
    },
  });
  const file: QuestionFile = { version: 1, at: (input.now ?? (() => new Date()))().toISOString(), questions };
  const path = join(input.brandDir, QUESTIONS_FILE);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
  return file;
}
