/**
 * The publisher as a normal long-running server, for the VPS: the same handlers Vercel ran as functions, plus the
 * poster pictures. It listens on the local address only; nginx puts HTTPS in front.
 *
 *   node --import ./dev/resolver.ts server/main.ts
 *
 * Settings come from the environment (see deploy/). PORT defaults to 4021, HOST to 127.0.0.1.
 */
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { readRequest } from './body.js';
import { contentTypeFor, publicFile } from './files.js';
import { matchRoute, SMALL_BODY_BYTES } from './routes.js';

const PORT = Number(process.env['PORT'] ?? 4021);
const HOST = process.env['HOST'] ?? '127.0.0.1';
const PUBLIC_DIR = process.env['PUBLIC_DIR'] ?? join(import.meta.dirname, '..', 'public');
/** The biggest request accepted: a 4 MB picture plus its wrapper. */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

function end(res: ServerResponse, status: number, body?: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'X-Robots-Tag': 'noindex, nofollow, noarchive, noimageindex', 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

async function sendResponse(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => {
    if (name !== 'set-cookie') res.setHeader(name, value);
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) res.setHeader('set-cookie', cookies);
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive, noimageindex');
  res.end(Buffer.from(await response.arrayBuffer()));
}

async function sendFile(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) return end(res, 404);
  res.writeHead(200, {
    'Content-Type': contentTypeFor(path),
    'Content-Length': info.size,
    'Cache-Control': 'public, max-age=300',
    'X-Robots-Tag': 'noindex, nofollow, noarchive, noimageindex',
  });
  if (req.method === 'HEAD') return void res.end();
  createReadStream(path).pipe(res);
}

createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (pathname === '/healthz') return end(res, 200, 'ok', { 'Content-Type': 'text/plain; charset=utf-8' });

    if (req.method === 'GET' || req.method === 'HEAD') {
      const file = publicFile(PUBLIC_DIR, pathname);
      if (file) return await sendFile(req, res, file);
    }

    const match = matchRoute(req.method ?? 'GET', pathname);
    if (match.kind !== 'ok') return end(res, match.kind === 'not-found' ? 404 : 405);

    let limit = match.route.maxBodyBytes ?? MAX_BODY_BYTES;
    if (match.route.mayBeLarge) {
      const headers = new Headers();
      for (const name of ['authorization', 'x-api-key']) {
        const value = req.headers[name];
        if (typeof value === 'string') headers.set(name, value);
      }
      if (!match.route.mayBeLarge(headers)) limit = SMALL_BODY_BYTES;
    }
    const request = await readRequest(req, limit);
    if (request === 'too-large') return end(res, 413, '{"error":"request too large","code":"REQUEST_TOO_LARGE"}', { 'Content-Type': 'application/json', Connection: 'close' });
    await sendResponse(res, await (await match.route.load())(request));
  } catch (error) {
    console.error(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    if (!res.headersSent) end(res, 500, '{"error":"internal error"}', { 'Content-Type': 'application/json' });
    else res.end();
  }
}).listen(PORT, HOST, () => console.log(`publisher listening on http://${HOST}:${PORT}`));
