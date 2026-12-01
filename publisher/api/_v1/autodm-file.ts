/**
 * The file an Auto-DM rule sends with its words (the engine's own file rules, lib/autodm-file.ts): a PDF, JPG or PNG up to 8 MB, judged by what the bytes really are.
 *
 * PUT    /api/v1/autodm/file?externalId=...&id=<rule id>&name=<name>   the file's raw bytes as the body; replaces the rule's earlier file; answers {"rule"}
 * DELETE /api/v1/autodm/file?externalId=...&id=<rule id>               takes the file off the rule and removes it; answers {"rule"}
 */
import { attachRuleFile, removeRuleFile } from '../../lib/autodm.js';
import { cleanFileName, detectKind, MAX_FILE_BYTES, newFileKey } from '../../lib/autodm-file.js';
import { ruleView } from '../../lib/autodm-product.js';
import { apiError, errorResponse } from '../../lib/api-error.js';
import { json } from '../../lib/http.js';
import { archivedAnswer, workspaceFor } from '../../lib/product-workspace.js';
import { deleteAutoDmFile, loadAutoDm, saveAutoDm, saveAutoDmFile } from '../../lib/store.js';

const NO_RULE = 'no such Auto-DM rule';
const TOO_BIG = `the file is larger than ${MAX_FILE_BYTES / 1048576} MB`;

export async function PUT(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const found = await workspaceFor(request, params.get('externalId'));
  if (found instanceof Response) return found;
  const stopped = archivedAnswer(found.workspace);
  if (stopped) return stopped;
  const id = params.get('id')?.trim() ?? '';
  if (!id) return apiError(400, 'INVALID_REQUEST', 'id is required');
  if (Number(request.headers.get('content-length') ?? 0) > MAX_FILE_BYTES) return apiError(413, 'REQUEST_TOO_LARGE', TOO_BIG);
  try {
    // The rule must be hers before the body is read at all.
    const { file, etag } = await loadAutoDm();
    if (!file.rules.some((r) => r.id === id && r.brand === found.workspace.brand)) return apiError(404, 'NOT_FOUND', NO_RULE);
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.length === 0) return apiError(400, 'INVALID_REQUEST', 'no file was sent');
    if (bytes.length > MAX_FILE_BYTES) return apiError(413, 'REQUEST_TOO_LARGE', TOO_BIG);
    const kind = detectKind(bytes);
    if (kind === null) return apiError(400, 'INVALID_REQUEST', 'The file must be a PDF, a JPG or a PNG.');
    const ruleFile = { key: newFileKey(), name: cleanFileName(params.get('name'), kind), kind, bytes: bytes.length };
    let attached: ReturnType<typeof attachRuleFile>;
    try {
      // Checked before anything is stored: the rule's words and the file's line must fit in one DM.
      attached = attachRuleFile(file, id, ruleFile, Date.now());
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('The DM is')) return apiError(400, 'INVALID_REQUEST', error.message);
      throw error;
    }
    await saveAutoDmFile(ruleFile.key, kind, bytes);
    try {
      await saveAutoDm(attached.file, etag);
    } catch (error) {
      await deleteAutoDmFile(ruleFile.key, kind).catch(() => undefined);
      throw error;
    }
    if (attached.replaced) await deleteAutoDmFile(attached.replaced.key, attached.replaced.kind).catch(() => undefined);
    return json(200, { rule: ruleView(attached.rule) });
  } catch (error) {
    return errorResponse(error, 'save the file');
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
    if (!file.rules.some((r) => r.id === id && r.brand === found.workspace.brand)) return apiError(404, 'NOT_FOUND', NO_RULE);
    const { file: next, rule, removed } = removeRuleFile(file, id, Date.now());
    await saveAutoDm(next, etag);
    if (removed) await deleteAutoDmFile(removed.key, removed.kind).catch(() => undefined);
    return json(200, { rule: ruleView(rule) });
  } catch (error) {
    return errorResponse(error, 'remove the file');
  }
}
