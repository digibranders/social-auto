/**
 * A person's own brand: they set it up once (who they are, what they want to be known for, their own earlier writing, and consent), give their resume if they have one, look over the
 * lines taken from it, and ask for posts. The posts are written in the first person from those lines only, for LinkedIn only, and the person approves each one: nothing is approved for them.
 *
 * GET  /api/v1/person?externalId=...        {"setUp": false} or {"setUp": true, "hasMaterial", "profile", "facts": [{id, section, text, state: "ready" | "confirm" | "removed"}], "leftOut": {reason: count}}
 * POST /api/v1/person                       {"externalId", "name", "role", "knownFor"?, "audience"?, "tone"?, "samples"?: [up to 3 texts], "avoid"?: [...], "material"?: "pasted text", "consent": true}
 *                                           saves the setup (consent must be true) and answers as GET does.
 * PUT  /api/v1/person/material?externalId=...&name=resume.pdf   the file itself as the request body (PDF, Word .docx or text, 5 MB at most). It is read to text, cleaned and thrown away;
 *                                           lines that are private (contact details, address, ID numbers, date of birth, salary, references) are dropped and never shown back. Answers as GET.
 * POST /api/v1/person/facts                 {"externalId", "factId", "decision": "confirm" | "remove"}: a line that states an award, a result or a count is held (state "confirm") until the person
 *                                           confirms it; any line can be removed. Answers as GET.
 * Posts are asked for with POST /api/v1/site-jobs {"externalId", "kind": "person", "count"?: 1 to 5, "startDate"?}.
 */
import { actorOf, engineActor } from '../../lib/actor.js';
import { apiError, errorResponse } from '../../lib/api-error.js';
import { json } from '../../lib/http.js';
import { archivedAnswer, engineFor, workspaceFor } from '../../lib/product-workspace.js';

const MAX_JSON_BYTES = 16 * 1024;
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
    const fields = ['name', 'role', 'knownFor', 'audience', 'tone', 'samples', 'avoid', 'material', 'consent'];
    return json(200, await ready.engine.personSave(ready.by, Object.fromEntries(Object.entries(rest).filter(([key]) => fields.includes(key)))));
  } catch (error) {
    return errorResponse(error, 'save your personal brand');
  }
}

/** The resume: the raw file in the body. */
export async function PUT(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  if (Number(request.headers.get('content-length') ?? 0) > MAX_RESUME_BYTES) return apiError(413, 'REQUEST_TOO_LARGE', 'the file is larger than 5 MB');
  const ready = await start(request, params.get('externalId'));
  if (ready instanceof Response) return ready;
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength === 0) return apiError(400, 'INVALID_REQUEST', 'the file is empty');
  if (bytes.byteLength > MAX_RESUME_BYTES) return apiError(413, 'REQUEST_TOO_LARGE', 'the file is larger than 5 MB');
  try {
    return json(200, await ready.engine.personMaterial(ready.by, (params.get('name') ?? 'resume.txt').slice(0, 80), bytes));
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
  if (typeof body['factId'] !== 'string' || body['factId'].length > 80) return apiError(400, 'INVALID_REQUEST', 'factId is needed');
  if (body['decision'] !== 'confirm' && body['decision'] !== 'remove') return apiError(400, 'INVALID_REQUEST', 'decision must be "confirm" or "remove"');
  try {
    return json(200, await ready.engine.personFact(ready.by, body['factId'], body['decision']));
  } catch (error) {
    return errorResponse(error, 'save your decision');
  }
}
