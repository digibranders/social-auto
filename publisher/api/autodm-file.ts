/**
 * The file an Auto-DM rule sends with its words.
 *
 * GET    /api/autodm-file?k=<key>                      public: the file (a PDF or a picture), served from its unguessable key so Instagram and the person who got the DM can open it
 * PUT    /api/autodm-file?id=<rule id>&name=<name>     the dashboard's server only (EDIT_SECRET): the file's bytes as the body (at most 8 MB; a PDF, JPEG or PNG, judged by what the
 *                                                      bytes really are); it replaces the rule's earlier file
 * DELETE /api/autodm-file?id=<rule id>                 the dashboard's server only: takes the file off the rule and removes it
 */
import { attachRuleFile, removeRuleFile } from '../lib/autodm.js';
import { cleanFileName, detectKind, isFileKey, MAX_FILE_BYTES, mimeOf, newFileKey } from '../lib/autodm-file.js';
import { describeError, isAuthorized, json } from '../lib/http.js';
import { deleteAutoDmFile, loadAutoDm, loadAutoDmFile, saveAutoDm, saveAutoDmFile, storeConfigured } from '../lib/store.js';

export async function GET(request: Request): Promise<Response> {
  const key = new URL(request.url).searchParams.get('k');
  if (!isFileKey(key) || !storeConfigured()) return new Response('Not found', { status: 404 });
  const { file } = await loadAutoDm();
  const found = file.rules.find((rule) => rule.file?.key === key)?.file;
  if (!found) return new Response('Not found', { status: 404 });
  const stream = await loadAutoDmFile(found.key, found.kind);
  if (!stream) return new Response('Not found', { status: 404 });
  return new Response(stream, {
    headers: {
      'Content-Type': mimeOf(found.kind),
      'Content-Disposition': `inline; filename="${found.name}"`,
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function guard(request: Request): Response | null {
  if (!isAuthorized(request, process.env['EDIT_SECRET'])) return json(401, { error: 'unauthorized' });
  if (!storeConfigured()) return json(503, { error: 'storage is not set up' });
  return null;
}

export async function PUT(request: Request): Promise<Response> {
  const denied = guard(request);
  if (denied) return denied;
  const params = new URL(request.url).searchParams;
  const id = params.get('id')?.trim() ?? '';
  if (!id) return json(400, { error: 'id is required' });
  if (Number(request.headers.get('content-length') ?? 0) > MAX_FILE_BYTES) return json(413, { error: `the file is larger than ${MAX_FILE_BYTES / 1048576} MB` });
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length === 0) return json(400, { error: 'no file was sent' });
  if (bytes.length > MAX_FILE_BYTES) return json(413, { error: `the file is larger than ${MAX_FILE_BYTES / 1048576} MB` });
  const kind = detectKind(bytes);
  if (kind === null) return json(400, { error: 'The file must be a PDF, a JPG or a PNG.' });

  const ruleFile = { key: newFileKey(), name: cleanFileName(params.get('name'), kind), kind, bytes: bytes.length };
  try {
    const { file, etag } = await loadAutoDm();
    // Checked before anything is stored: the rule must exist and its words and the file's line must fit in one DM.
    const { file: next, rule, replaced } = attachRuleFile(file, id, ruleFile, Date.now());
    await saveAutoDmFile(ruleFile.key, kind, bytes);
    try {
      await saveAutoDm(next, etag);
    } catch (error) {
      await deleteAutoDmFile(ruleFile.key, kind).catch(() => undefined);
      throw error;
    }
    if (replaced) await deleteAutoDmFile(replaced.key, replaced.kind).catch(() => undefined);
    return json(200, { rule });
  } catch (error) {
    if (error instanceof Error && error.message.includes('not found')) return json(404, { error: error.message });
    if (error instanceof Error && error.message.startsWith('The DM is')) return json(400, { error: error.message });
    console.error(describeError(error));
    return json(500, { error: 'could not save the file' });
  }
}

export async function DELETE(request: Request): Promise<Response> {
  const denied = guard(request);
  if (denied) return denied;
  const id = new URL(request.url).searchParams.get('id')?.trim() ?? '';
  if (!id) return json(400, { error: 'id is required' });
  try {
    const { file, etag } = await loadAutoDm();
    const { file: next, rule, removed } = removeRuleFile(file, id, Date.now());
    await saveAutoDm(next, etag);
    if (removed) await deleteAutoDmFile(removed.key, removed.kind).catch(() => undefined);
    return json(200, { rule });
  } catch (error) {
    if (error instanceof Error && error.message.includes('not found')) return json(404, { error: error.message });
    console.error(describeError(error));
    return json(500, { error: 'could not remove the file' });
  }
}
