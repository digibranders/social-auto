/**
 * The customer's recent Instagram posts, for choosing which post an Auto-DM rule is for.
 *
 * GET /api/v1/autodm/posts?externalId=...   {"connected", "posts": [{id, caption, timestamp}], "postsError"?}
 *
 * The 25 newest posts. Without a connected Instagram account: {connected: false, posts: []}. When Instagram cannot be asked (an expired token, Instagram down) the answer is still 200, with
 * `postsError` a plain sentence, so the screen can show it and still offer "all posts".
 */
import { instagramOf } from '../../lib/autodm-product.js';
import { errorResponse } from '../../lib/api-error.js';
import { json } from '../../lib/http.js';
import { recentMedia } from '../../lib/instagram.js';
import { workspaceFor } from '../../lib/product-workspace.js';

export async function GET(request: Request): Promise<Response> {
  const found = await workspaceFor(request, new URL(request.url).searchParams.get('externalId'));
  if (found instanceof Response) return found;
  try {
    const ig = await instagramOf(found.workspace.brand);
    if (!ig) return json(200, { connected: false, posts: [] });
    try {
      return json(200, { connected: true, posts: await recentMedia(ig.channel.userId, ig.token, 25) });
    } catch (error) {
      console.error(`Auto-DM post list failed: ${error instanceof Error ? error.message : String(error)}`);
      return json(200, { connected: true, posts: [], postsError: 'Your Instagram posts could not be loaded just now. Try again in a moment, or reconnect Instagram if this keeps happening.' });
    }
  } catch (error) {
    return errorResponse(error, 'read the Instagram posts');
  }
}
