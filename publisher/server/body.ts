/** Reading a request off the wire, no further than the address it is for will take. */
import type { IncomingMessage } from 'node:http';

/**
 * The request as a web Request, or 'too-large' as soon as its declared or received size passes `maxBytes`. The rest of a refused body is
 * thrown away without being kept; the caller answers with `Connection: close`.
 */
export async function readRequest(req: IncomingMessage, maxBytes: number): Promise<Request | 'too-large'> {
  const refuse = (): 'too-large' => {
    req.resume();
    return 'too-large';
  };
  if (Number(req.headers['content-length'] ?? 0) > maxBytes) return refuse();
  const chunks: Buffer[] = [];
  let size = 0;
  // Leaving the loop early must not destroy the connection, or the refusal could never be sent.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) return refuse();
    chunks.push(chunk as Buffer);
  }
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  return new Request(`http://${req.headers.host ?? 'localhost'}${req.url}`, { method: req.method, headers, body: hasBody ? Buffer.concat(chunks) : undefined });
}
