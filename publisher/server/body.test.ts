import assert from 'node:assert/strict';
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { readRequest } from './body.ts';
import { matchRoute } from './routes.ts';

/** Sends only the headers and `sent` bytes, never finishing the request: an answer proves the server did not wait for the rest. */
async function answerTo(maxBytes: number, headers: Record<string, string>, sent: number): Promise<{ status: number; headers: IncomingHttpHeaders }> {
  const server = createServer(async (req, res) => {
    const read = await readRequest(req, maxBytes);
    res.writeHead(read === 'too-large' ? 413 : 200, read === 'too-large' ? { Connection: 'close' } : {});
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await new Promise((resolve, reject) => {
      const outgoing = request({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, method: 'POST', headers });
      outgoing.on('response', (res) => {
        resolve({ status: res.statusCode ?? 0, headers: res.headers });
        outgoing.destroy();
      });
      outgoing.on('error', reject);
      outgoing.setTimeout(2000, () => outgoing.destroy(new Error('no answer')));
      outgoing.write(Buffer.alloc(sent));
    });
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test('a body over the limit is refused from its declared length, or as soon as it passes the limit', async () => {
  assert.equal((await answerTo(100, { 'content-length': '5000000' }, 1)).status, 413);
  assert.equal((await answerTo(100, { 'transfer-encoding': 'chunked' }, 101)).status, 413);
});

test('a body within the limit is read whole', async () => {
  const server = createServer(async (req, res) => {
    const read = await readRequest(req, 100);
    res.end(read === 'too-large' ? 'too-large' : await read.text());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/x`, { method: 'POST', body: 'hello' });
    assert.equal(await response.text(), 'hello');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('the public send address takes at most 16 KB', () => {
  const match = matchRoute('POST', '/api/public/v1/messages/send');
  assert.equal(match.kind === 'ok' && match.route.maxBodyBytes, 16 * 1024);
});
