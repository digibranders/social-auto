import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { DELETE as removeFile, PUT as uploadFile } from '../api/autodm-file.ts';
import { createSession, SESSION_COOKIE } from '../lib/security.ts';
import { fileProblem } from './autodm-page.ts';

const SECRET = 'session-secret-0123456789abcdef-0123456789';

test('a file is checked in the form before it is sent: empty, over 8 MB, or not a PDF, JPG or PNG are refused with a reason; the rest pass', () => {
  assert.equal(fileProblem({ name: 'Brochure.pdf', size: 1000 }), null);
  assert.equal(fileProblem({ name: 'menu.JPG', size: 1000 }), null);
  assert.equal(fileProblem({ name: 'menu.jpeg', size: 1000 }), null);
  assert.equal(fileProblem({ name: 'logo.png', size: 8 * 1024 * 1024 }), null);
  assert.match(fileProblem({ name: 'a.pdf', size: 0 }) ?? '', /empty/);
  assert.match(fileProblem({ name: 'a.pdf', size: 8 * 1024 * 1024 + 1 }) ?? '', /8 MB/);
  assert.match(fileProblem({ name: 'notes.docx', size: 1000 }) ?? '', /PDF, a JPG or a PNG/);
  assert.match(fileProblem({ name: 'run.exe', size: 1000 }) ?? '', /PDF, a JPG or a PNG/);
});

const origin = 'https://dashboard.example.com';
const request = (method: string, query: string, init: { signedIn?: boolean; cross?: boolean; body?: Uint8Array } = {}): Request => {
  const headers: Record<string, string> = { Origin: init.cross ? 'https://evil.example.com' : origin, Host: 'dashboard.example.com' };
  if (init.signedIn !== false) headers['cookie'] = `${SESSION_COOKIE}=${createSession(SECRET, Date.now())}`;
  return new Request(`${origin}/api/autodm-file${query}`, { method, headers, ...(init.body ? { body: Buffer.from(init.body) } : {}) });
};

async function withEnv(run: () => Promise<void>): Promise<void> {
  const keep = { s: process.env['SESSION_SECRET'], u: process.env['EDIT_URL'], e: process.env['EDIT_SECRET'] };
  process.env['SESSION_SECRET'] = SECRET;
  process.env['EDIT_URL'] = 'http://publisher.test';
  process.env['EDIT_SECRET'] = 'edit-secret-0123456789abcdef-0123';
  try {
    await run();
  } finally {
    for (const [name, value] of [['SESSION_SECRET', keep.s], ['EDIT_URL', keep.u], ['EDIT_SECRET', keep.e]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test('the upload proxy needs a signed-in person on this site\'s own pages, and refuses an empty or oversize file before sending anything', async () => {
  await withEnv(async () => {
    const calls = mock.method(globalThis, 'fetch', async () => Response.json({ rule: {} }));
    try {
      assert.equal((await uploadFile(request('PUT', '?id=r1', { signedIn: false, body: Buffer.from('%PDF-1') }))).status, 401);
      assert.equal((await uploadFile(request('PUT', '?id=r1', { cross: true, body: Buffer.from('%PDF-1') }))).status, 403);
      assert.equal((await uploadFile(request('PUT', '?id=r1', { body: new Uint8Array() }))).status, 400);
      assert.equal((await uploadFile(request('PUT', '?id=r1', { body: new Uint8Array(8 * 1024 * 1024 + 1) }))).status, 413);
      assert.equal(calls.mock.callCount(), 0, 'nothing reached the publisher');
    } finally {
      calls.mock.restore();
    }
  });
});

test('an upload is passed to the publisher with the secret, the rule and the name, as the file\'s own bytes; the publisher\'s reason is shown and a failure is a bad gateway', async () => {
  await withEnv(async () => {
    const seen: Array<{ url: string; method: string; auth: string | null; type: string | null; body: string }> = [];
    let answer: Response = Response.json({ rule: { id: 'r1' } });
    const fetchMock = mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), method: String(init?.method), auth: new Headers(init?.headers).get('authorization'), type: new Headers(init?.headers).get('content-type'), body: init?.body ? Buffer.from(init.body as Uint8Array).toString('latin1') : '' });
      return answer;
    });
    try {
      const ok = await uploadFile(request('PUT', '?id=r1&name=Brochure.pdf', { body: Buffer.from('%PDF-1.7 body') }));
      assert.equal(ok.status, 200);
      assert.deepEqual(seen[0], { url: 'http://publisher.test/api/autodm-file?id=r1&name=Brochure.pdf', method: 'PUT', auth: 'Bearer edit-secret-0123456789abcdef-0123', type: 'application/octet-stream', body: '%PDF-1.7 body' });
      answer = Response.json({ error: 'The file must be a PDF, a JPG or a PNG.' }, { status: 400 });
      const refused = await uploadFile(request('PUT', '?id=r1&name=a.pdf', { body: Buffer.from('<html>') }));
      assert.equal(refused.status, 400);
      assert.equal(((await refused.json()) as { error: string }).error, 'The file must be a PDF, a JPG or a PNG.');
      answer = new Response('boom', { status: 500 });
      assert.equal((await uploadFile(request('PUT', '?id=r1', { body: Buffer.from('%PDF-1') }))).status, 502);
      answer = Response.json({ rule: {} });
      assert.equal((await removeFile(request('DELETE', '?id=r1'))).status, 200);
      assert.deepEqual([seen.at(-1)?.method, seen.at(-1)?.url], ['DELETE', 'http://publisher.test/api/autodm-file?id=r1']);
    } finally {
      fetchMock.mock.restore();
    }
  });
});
