/**
 * A person's own brand: they set it up once (who they are, what they want to be known for, their own earlier writing, and consent), give their resume if they have one, look over the
 * lines taken from it, and ask for posts. The posts are written in the first person from those lines only, for LinkedIn only, and the person approves each one: nothing is approved for them.
 *
 * GET  /api/v1/person?externalId=...        {"setUp": false} or {"setUp": true, "hasMaterial", "profile", "facts": [{id, section, text, state: "ready" | "confirm" | "removed"}], "leftOut": {reason: count}}
 * POST /api/v1/person                       {"externalId", "name", "role", "knownFor"?, "audience"?, "tone"?, "samples"?: [up to 3 texts], "avoid"?: [...], "links"?: ["github.com/asha", "asha.dev"] (up to 5), "material"?: "pasted text", "about"?: "more about yourself, typed", "consent": true}
 *                                           saves or edits the setup (consent must be true) and answers as GET does. "link" is still taken for one link alone. Editing keeps the resume lines and the decisions made on them.
 *                                           "about" left out keeps what was typed before; an empty one clears it.
 * PUT  /api/v1/person/material?externalId=...&name=resume.pdf   the file itself as the request body (PDF, Word .docx or text, 5 MB at most). It is read to text, cleaned and thrown away;
 *                                           lines that are private (contact details, address, ID numbers, date of birth, salary, references) are dropped and never shown back. Answers as GET.
 * PUT  /api/v1/person/scan?externalId=...&name=resume.pdf       the same file, read only to suggest what the boxes could say: {"suggestion": {name, role, knownFor, about}}. Nothing is saved.
 * POST /api/v1/person/facts                 {"externalId", "factId", "decision": "confirm" | "remove" | "edit", "text"?: the new words of an edited line}: a line that states an award, a result or a count is held (state "confirm") until the person
 *                                           confirms it; any line can be removed. Answers as GET.
 *                                           Saving the setup, a new resume and a changed or removed line also answer "affected": {"waiting": how many waiting posts were put back to undecided
 *                                           because they still carry the old words (each with a note in its "advice"), "drawn": [{"headline", "date"}] posts to come that are already drawn}; left out when none.
 *                                           {"externalId", "decision": "add", "section": "skills", "text"} adds a line of the person's own words to a section.
 * POST /api/v1/person/trends                {"externalId"}: looks for topics people in the person's field are talking about (a web search of their field only, never of them; a few times a week).
 *                                           Every answer above carries "trends": {"state": "none" | "finding" | "ready" | "failed", "canFind", "ideas": [{id, topic, question, url, site, view, written}]}.
 * POST /api/v1/person/view                  {"externalId", "ideaId", "text", "startDate"?}: what the person thinks about one of those topics, in their own words. A topic is only a prompt: the post is
 *                                           written from this text alone. It starts the next three posts, this one first, and answers {job, created}.
 * POST /api/v1/person/questions             {"externalId"}: one short question about each of up to six lines of the person's own material (a few times a week). Every answer above carries
 *                                           "stories": {"state": "none" | "finding" | "ready" | "failed", "canFind", "questions": [{factId, line, question, answer, written}]}.
 * POST /api/v1/person/stories               {"externalId", "answers": [{"factId", "text"}], "startDate"?}: what the person answered, all of it or nothing. One post is written from each answer,
 *                                           and from nothing else; answers {job, created}.
 * Posts are asked for with POST /api/v1/site-jobs {"externalId", "kind": "person", "count"?: 1 to 5, "startDate"?}.
 */
import { actorOf, engineActor } from '../../lib/actor.js';
import { apiError, errorResponse } from '../../lib/api-error.js';
import { batchLimitReached } from '../../lib/batch-limits.js';
import { json } from '../../lib/http.js';
import { archivedAnswer, engineFor, workspaceFor } from '../../lib/product-workspace.js';

const MAX_JSON_BYTES = 32 * 1024;
export const MAX_RESUME_BYTES = 5 * 1024 * 1024;

type Found = Exclude<Awaited<ReturnType<typeof workspaceFor>>, Response>;

async function start(request: Request, externalId: unknown): Promise<{ found: Found; engine: Exclude<ReturnType<typeof engineFor>, Response>; by: string } | Response> {
  const found = await workspaceFor(request, externalId);
  if (found instanceof Response) return found;
  const away = archivedAnswer(found.workspace);
  if (away) return away;
  const engine = engineFor(found.product.id, found.workspace.brand);
  if (engine instanceof Response) return engine;
  return { found, engine, by: engineActor(found.product.id, request.headers.has('x-social-actor') ? actorOf(request) : null) };
}

export async function GET(request: Request): Promise<Response> {
  const ready = await start(request, new URL(request.url).searchParams.get('externalId'));
  if (ready instanceof Response) return ready;
  try {
    return json(200, await ready.engine.personView(ready.by));
  } catch (error) {
    return errorResponse(error, 'read your personal brand');
  }
}

export async function POST(request: Request): Promise<Response> {
  if (Number(request.headers.get('content-length') ?? 0) > MAX_JSON_BYTES) return apiError(413, 'REQUEST_TOO_LARGE', 'request too large');
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (typeof body !== 'object' || body === null) return apiError(400, 'INVALID_REQUEST', 'send JSON');
  const ready = await start(request, body['externalId']);
  if (ready instanceof Response) return ready;
  const { externalId: _id, ...rest } = body;
  try {
    // Only the fields of the setup are passed on; the engine checks them and says in plain words what is missing.
    const fields = ['name', 'role', 'knownFor', 'audience', 'tone', 'samples', 'avoid', 'links', 'link', 'material', 'about', 'consent'];
    return json(200, await ready.engine.personSave(ready.by, Object.fromEntries(Object.entries(rest).filter(([key]) => fields.includes(key)))));
  } catch (error) {
    return errorResponse(error, 'save your personal brand');
  }
}

/** The resume: the raw file in the body, kept as the person's lines. */
export const PUT = (request: Request): Promise<Response> => file(request, false);
/** The resume read only to fill in the setup boxes: {"suggestion": {name, role, knownFor, about}}. Nothing is saved. */
export const SCAN = (request: Request): Promise<Response> => file(request, true);

async function file(request: Request, scanOnly: boolean): Promise<Response> {
  const params = new URL(request.url).searchParams;
  if (Number(request.headers.get('content-length') ?? 0) > MAX_RESUME_BYTES) return apiError(413, 'REQUEST_TOO_LARGE', 'the file is larger than 5 MB');
  const ready = await start(request, params.get('externalId'));
  if (ready instanceof Response) return ready;
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength === 0) return apiError(400, 'INVALID_REQUEST', 'the file is empty');
  if (bytes.byteLength > MAX_RESUME_BYTES) return apiError(413, 'REQUEST_TOO_LARGE', 'the file is larger than 5 MB');
  try {
    // The end of a long name is kept, so the kind of file is never cut off.
    const name = (params.get('name') ?? 'resume.txt').slice(-80);
    return json(200, scanOnly ? await ready.engine.personScan(ready.by, name, bytes) : await ready.engine.personMaterial(ready.by, name, bytes));
  } catch (error) {
    return errorResponse(error, 'read your resume');
  }
}

export async function FACTS(request: Request): Promise<Response> {
  if (Number(request.headers.get('content-length') ?? 0) > MAX_JSON_BYTES) return apiError(413, 'REQUEST_TOO_LARGE', 'request too large');
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (typeof body !== 'object' || body === null) return apiError(400, 'INVALID_REQUEST', 'send JSON');
  const ready = await start(request, body['externalId']);
  if (ready instanceof Response) return ready;
  if (body['decision'] === 'add') {
    if (typeof body['section'] !== 'string' || typeof body['text'] !== 'string') return apiError(400, 'INVALID_REQUEST', 'section and text are needed to add a line');
    try {
      return json(200, await ready.engine.personAddLine(ready.by, body['section'], body['text']));
    } catch (error) {
      return errorResponse(error, 'add your line');
    }
  }
  if (typeof body['factId'] !== 'string' || body['factId'].length > 80) return apiError(400, 'INVALID_REQUEST', 'factId is needed');
  const decision = body['decision'];
  if (decision !== 'confirm' && decision !== 'remove' && decision !== 'edit') return apiError(400, 'INVALID_REQUEST', 'decision must be "confirm", "remove" or "edit"');
  if (decision === 'edit' && typeof body['text'] !== 'string') return apiError(400, 'INVALID_REQUEST', 'text is needed to edit a line');
  try {
    return json(200, await ready.engine.personFact(ready.by, body['factId'], decision, decision === 'edit' ? (body['text'] as string) : undefined));
  } catch (error) {
    return errorResponse(error, 'save your decision');
  }
}

const IDEA_ID = /^t-[a-f0-9]{10}$/;
const MAX_VIEW_CHARS = 2000;
const MAX_STORY_CHARS = 2000;
const MAX_ANSWERS = 6;

/** Looks for topics of the week. */
export async function TRENDS(request: Request): Promise<Response> {
  if (Number(request.headers.get('content-length') ?? 0) > MAX_JSON_BYTES) return apiError(413, 'REQUEST_TOO_LARGE', 'request too large');
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (typeof body !== 'object' || body === null) return apiError(400, 'INVALID_REQUEST', 'send JSON');
  const ready = await start(request, body['externalId']);
  if (ready instanceof Response) return ready;
  try {
    return json(200, await ready.engine.personFindTrends(ready.by));
  } catch (error) {
    return errorResponse(error, 'look for topics');
  }
}

/** The person's own view on one topic, which starts the next posts. It counts as a batch like any other. */
export async function VIEW(request: Request): Promise<Response> {
  if (Number(request.headers.get('content-length') ?? 0) > MAX_JSON_BYTES) return apiError(413, 'REQUEST_TOO_LARGE', 'request too large');
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (typeof body !== 'object' || body === null) return apiError(400, 'INVALID_REQUEST', 'send JSON');
  const { ideaId, text, startDate } = body;
  if (typeof ideaId !== 'string' || !IDEA_ID.test(ideaId)) return apiError(400, 'INVALID_REQUEST', 'ideaId is needed');
  if (typeof text !== 'string' || text.trim() === '' || text.length > MAX_VIEW_CHARS) return apiError(400, 'INVALID_REQUEST', 'text is needed: what the person thinks about the topic');
  if (startDate !== undefined && (typeof startDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(startDate))) return apiError(400, 'INVALID_REQUEST', 'startDate must be a day like 2026-12-07');
  const ready = await start(request, body['externalId']);
  if (ready instanceof Response) return ready;
  try {
    const tooMany = batchLimitReached(await ready.engine.listJobs(ready.by));
    if (tooMany) return tooMany;
    const made = await ready.engine.personSayView({ ideaId, text, actor: ready.by, ...(startDate === undefined ? {} : { startDate }) });
    return json(made.created ? 202 : 200, { job: made.job, created: made.created });
  } catch (error) {
    return errorResponse(error, 'save your view');
  }
}

/** One question about each of a few of the person's own lines. */
export async function QUESTIONS(request: Request): Promise<Response> {
  if (Number(request.headers.get('content-length') ?? 0) > MAX_JSON_BYTES) return apiError(413, 'REQUEST_TOO_LARGE', 'request too large');
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (typeof body !== 'object' || body === null) return apiError(400, 'INVALID_REQUEST', 'send JSON');
  const ready = await start(request, body['externalId']);
  if (ready instanceof Response) return ready;
  try {
    return json(200, await ready.engine.personAskQuestions(ready.by));
  } catch (error) {
    return errorResponse(error, 'think of questions');
  }
}

/** What the person answered, which starts one post for each answer. It counts as a batch like any other. */
export async function STORIES(request: Request): Promise<Response> {
  if (Number(request.headers.get('content-length') ?? 0) > MAX_JSON_BYTES) return apiError(413, 'REQUEST_TOO_LARGE', 'request too large');
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (typeof body !== 'object' || body === null) return apiError(400, 'INVALID_REQUEST', 'send JSON');
  const { answers: given, startDate } = body;
  if (!Array.isArray(given) || given.length === 0 || given.length > MAX_ANSWERS) return apiError(400, 'INVALID_REQUEST', `answers must be a list of 1 to ${MAX_ANSWERS}`);
  const answers: Array<{ factId: string; text: string }> = [];
  for (const item of given as unknown[]) {
    const { factId, text } = (typeof item === 'object' && item !== null ? item : {}) as { factId?: unknown; text?: unknown };
    if (typeof factId !== 'string' || factId === '' || factId.length > 80) return apiError(400, 'INVALID_REQUEST', 'each answer needs the factId of its question');
    if (typeof text !== 'string' || text.trim() === '' || text.length > MAX_STORY_CHARS) return apiError(400, 'INVALID_REQUEST', 'each answer needs text: what happened, in the person\'s own words');
    answers.push({ factId, text });
  }
  if (startDate !== undefined && (typeof startDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(startDate))) return apiError(400, 'INVALID_REQUEST', 'startDate must be a day like 2026-12-07');
  const ready = await start(request, body['externalId']);
  if (ready instanceof Response) return ready;
  try {
    const tooMany = batchLimitReached(await ready.engine.listJobs(ready.by));
    if (tooMany) return tooMany;
    const made = await ready.engine.personTellStories({ answers, actor: ready.by, ...(startDate === undefined ? {} : { startDate }) });
    return json(made.created ? 202 : 200, { job: made.job, created: made.created });
  } catch (error) {
    return errorResponse(error, 'save your answers');
  }
}
