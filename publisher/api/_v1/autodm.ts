/**
 * A customer's Instagram Auto-DM rules: a keyword in a comment on her posts sends the commenter a private DM (and, if she wants, a public reply). Called by a product's server with its own
 * key; a customer only ever reaches the rules of her own workspace. The rules and their checks are the engine's (lib/autodm.ts), the same the staff route /api/autodm uses. See docs/autodm-api-contract.md.
 *
 * GET    /api/v1/autodm?externalId=...                 {"connected", "canSend", "rules": [{id, keyword, message, enabled, requireFollow, mediaId?, commentReply?, file?: {name, bytes, kind}}]}
 * POST   /api/v1/autodm {"externalId", "keyword", "message", "mediaId"?, "commentReply"?, "requireFollow"?, "enabled"?}   answers {"rule"}; needs a connected Instagram account (409 CHANNEL_NOT_CONNECTED)
 * PATCH  /api/v1/autodm {"externalId", "id", "keyword"?, "message"?, "mediaId"?, "commentReply"?, "requireFollow"?, "enabled"?}   answers {"rule"}; "" or null clears mediaId / commentReply
 * DELETE /api/v1/autodm?externalId=...&id=...          answers {"ok": true}; the rule's file goes with it
 *
 * `canSend` is true only when Instagram is connected and its token may message. Another customer's rule answers 404 NOT_FOUND. Writes on an archived workspace or an ended plan answer 409.
 */
import { addAutoDmRule, deleteAutoDmRule, updateAutoDmRule, type AutoDmRule } from '../../lib/autodm.js';
import { apiError, errorResponse } from '../../lib/api-error.js';
import { isProblem, instagramOf, ensureSubscribed, MAX_RULE_BODY_BYTES, MAX_RULES_PER_WORKSPACE, optionalFlag, optionalText, ruleView } from '../../lib/autodm-product.js';
import { isExternalId } from '../../lib/clients.js';
import { json } from '../../lib/http.js';
import { canSendMessages } from '../../lib/instagram.js';
import { EditError } from '../../lib/overrides.js';
import { archivedAnswer, workspaceFor } from '../../lib/product-workspace.js';
import { deleteAutoDmFile, loadAutoDm, saveAutoDm } from '../../lib/store.js';

/** The JSON body of a write, or the answer to send. */
async function bodyOf(request: Request): Promise<Record<string, unknown> | Response> {
  if (Number(request.headers.get('content-length') ?? 0) > MAX_RULE_BODY_BYTES) return apiError(413, 'REQUEST_TOO_LARGE', 'request too large');
  const body = (await request.json().catch(() => null)) as unknown;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return apiError(400, 'INVALID_REQUEST', 'send JSON');
  if (!isExternalId((body as Record<string, unknown>)['externalId'])) return apiError(400, 'INVALID_EXTERNAL_ID', 'externalId is required');
  return body as Record<string, unknown>;
}

/** A sentence from the engine's own checks (keyword, message, post, reply, DM length) is the customer's to read: 400. Anything else is ours to fail on. */
function inputProblem(error: unknown): Response | null {
  return error instanceof Error && !(error instanceof EditError) && error.name === 'Error' ? apiError(400, 'INVALID_REQUEST', error.message) : null;
}

function fieldsOf(body: Record<string, unknown>): { text: Record<'keyword' | 'message' | 'mediaId' | 'commentReply', string | null | undefined>; requireFollow: boolean | undefined; enabled: boolean | undefined } | Response {
  const parsed = { keyword: optionalText(body, 'keyword'), message: optionalText(body, 'message'), mediaId: optionalText(body, 'mediaId'), commentReply: optionalText(body, 'commentReply') };
  const requireFollow = optionalFlag(body, 'requireFollow');
  const enabled = optionalFlag(body, 'enabled');
  for (const value of [...Object.values(parsed), requireFollow, enabled]) if (isProblem(value)) return apiError(400, 'INVALID_REQUEST', value.problem);
  return { text: parsed as Record<'keyword' | 'message' | 'mediaId' | 'commentReply', string | null | undefined>, requireFollow: requireFollow as boolean | undefined, enabled: enabled as boolean | undefined };
}

export async function GET(request: Request): Promise<Response> {
  const found = await workspaceFor(request, new URL(request.url).searchParams.get('externalId'));
  if (found instanceof Response) return found;
  try {
    const { brand } = found.workspace;
    const [{ file }, ig] = await Promise.all([loadAutoDm(), instagramOf(brand)]);
    const canSend = ig ? await canSendMessages(ig.channel.userId, ig.token) : false;
    return json(200, { connected: ig !== null, canSend, rules: file.rules.filter((r) => r.brand === brand).map(ruleView) });
  } catch (error) {
    return errorResponse(error, 'read the Auto-DM rules');
  }
}

export async function POST(request: Request): Promise<Response> {
  const body = await bodyOf(request);
  if (body instanceof Response) return body;
  const fields = fieldsOf(body);
  if (fields instanceof Response) return fields;
  const found = await workspaceFor(request, body['externalId']);
  if (found instanceof Response) return found;
  const stopped = archivedAnswer(found.workspace);
  if (stopped) return stopped;
  try {
    const { brand } = found.workspace;
    if (!(await instagramOf(brand))) return apiError(409, 'CHANNEL_NOT_CONNECTED', 'Connect Instagram first: Auto-DM needs your Instagram account.');
    const { file, etag } = await loadAutoDm();
    if (file.rules.filter((r) => r.brand === brand).length >= MAX_RULES_PER_WORKSPACE) return apiError(409, 'OVER_LIMIT', `You can have up to ${MAX_RULES_PER_WORKSPACE} Auto-DM rules.`);
    let created: { file: typeof file; rule: AutoDmRule };
    try {
      created = addAutoDmRule(
        file,
        brand,
        {
          keyword: fields.text.keyword ?? '',
          message: fields.text.message ?? '',
          ...(fields.text.mediaId ? { mediaId: fields.text.mediaId } : {}),
          ...(fields.text.commentReply ? { commentReply: fields.text.commentReply } : {}),
          ...(fields.requireFollow !== undefined ? { requireFollow: fields.requireFollow } : {}),
          ...(fields.enabled !== undefined ? { enabled: fields.enabled } : {}),
        },
        Date.now(),
      );
    } catch (error) {
      const problem = inputProblem(error);
      if (problem) return problem;
      throw error;
    }
    await saveAutoDm(created.file, etag);
    await ensureSubscribed(brand);
    return json(200, { rule: ruleView(created.rule) });
  } catch (error) {
    return errorResponse(error, 'save the Auto-DM rule');
  }
}

export async function PATCH(request: Request): Promise<Response> {
  const body = await bodyOf(request);
  if (body instanceof Response) return body;
  const id = typeof body['id'] === 'string' ? body['id'].trim() : '';
  if (!id) return apiError(400, 'INVALID_REQUEST', 'id is required');
  const fields = fieldsOf(body);
  if (fields instanceof Response) return fields;
  const found = await workspaceFor(request, body['externalId']);
  if (found instanceof Response) return found;
  const stopped = archivedAnswer(found.workspace);
  if (stopped) return stopped;
  try {
    const { brand } = found.workspace;
    const { file, etag } = await loadAutoDm();
    if (!file.rules.some((r) => r.id === id && r.brand === brand)) return apiError(404, 'NOT_FOUND', 'no such Auto-DM rule');
    let updated: ReturnType<typeof updateAutoDmRule>;
    try {
      // null clears mediaId / commentReply (the engine reads "" as clear); a field left out stays.
      updated = updateAutoDmRule(
        file,
        id,
        {
          keyword: fields.text.keyword,
          message: fields.text.message,
          mediaId: fields.text.mediaId === null ? '' : fields.text.mediaId,
          commentReply: fields.text.commentReply === null ? '' : fields.text.commentReply,
          requireFollow: fields.requireFollow,
          enabled: fields.enabled,
        },
        Date.now(),
      );
    } catch (error) {
      const problem = inputProblem(error);
      if (problem) return problem;
      throw error;
    }
    await saveAutoDm(updated.file, etag);
    await ensureSubscribed(brand);
    return json(200, { rule: ruleView(updated.rule) });
  } catch (error) {
    return errorResponse(error, 'update the Auto-DM rule');
  }
}

export async function DELETE(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const found = await workspaceFor(request, params.get('externalId'));
  if (found instanceof Response) return found;
  const id = params.get('id')?.trim() ?? '';
  if (!id) return apiError(400, 'INVALID_REQUEST', 'id is required');
  try {
    const { file, etag } = await loadAutoDm();
    const mine = file.rules.find((r) => r.id === id && r.brand === found.workspace.brand);
    if (!mine) return apiError(404, 'NOT_FOUND', 'no such Auto-DM rule');
    await saveAutoDm(deleteAutoDmRule(file, id).file, etag);
    if (mine.file) await deleteAutoDmFile(mine.file.key, mine.file.kind).catch(() => undefined);
    return json(200, { ok: true });
  } catch (error) {
    return errorResponse(error, 'delete the Auto-DM rule');
  }
}
