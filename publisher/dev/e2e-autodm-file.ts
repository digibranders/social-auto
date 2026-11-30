/**
 * End-to-end check of a file on an Instagram Auto-DM rule: the real publisher server, the real dashboard server (its upload proxy) and a pretend Instagram Graph that records
 * every message it is sent. Nothing real is touched.
 *
 *   node --import ./dev/resolver.ts dev/e2e-autodm-file.ts
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addInstagramAccount } from '../lib/channels.ts';
import { createSession, SESSION_COOKIE } from '../../dashboard/lib/security.ts';

const EDIT_SECRET = 'edit-secret-0123456789abcdef-0123';
const APP_SECRET = 'app-secret-0123456789abcdef-01234567';
const DASH_SESSION_SECRET = 'dev-session-secret-dev-session-secret';
const CHANNEL_KEY = randomBytes(32).toString('hex');
const IG_USER = '17841400000000001';
const dir = await mkdtemp(join(tmpdir(), 'autodm-e2e-'));
const store = join(dir, 'store');
const { mkdir } = await import('node:fs/promises');
await mkdir(store, { recursive: true });

// A real, small PDF.
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');

// The pretend Graph: records every message; can be told to refuse attachments.
const messages: Array<{ recipient: any; message: any }> = [];
let refuseAttachments = false;
let refuseButtons = false;
const graph = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const url = new URL(req.url ?? '/', 'http://x');
    const send = (status: number, body: unknown): void => void res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (url.pathname.endsWith('/messages') && req.method === 'POST') {
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as { recipient: any; message: any };
      messages.push(body);
      if (refuseButtons && body.message?.attachment?.type === 'template') return send(400, { error: { message: 'template not supported' } });
      if (refuseAttachments && body.message?.attachment?.type === 'file') return send(400, { error: { message: 'attachment type not supported' } });
      return send(200, { message_id: `m${messages.length}`, recipient_id: '99' });
    }
    if (url.pathname.endsWith('/subscribed_apps')) return send(200, { success: true });
    return send(200, {});
  });
});
await new Promise<void>((done) => graph.listen(4062, '127.0.0.1', done));

const env = {
  ...process.env,
  LOCAL_STORE_DIR: store,
  PUBLIC_DIR: join(dir, 'public'),
  PUBLIC_ORIGIN: 'http://127.0.0.1:4020',
  CHANNEL_KEY,
  EDIT_SECRET,
  EDIT_URL: 'http://127.0.0.1:4020',
  CRON_SECRET: 'cron-secret-0123456789abcdef-0123',
  STATUS_SECRET: 'status-secret-0123456789abcdef-01',
  INSTAGRAM_APP_SECRET: APP_SECRET,
  INSTAGRAM_GRAPH_URL: 'http://127.0.0.1:4062',
  SCHEDULE_FILE: join(dir, 'schedule.ts'),
  COOKIE_INSECURE: '1',
};
delete (env as Record<string, string | undefined>)['BLOB_READ_WRITE_TOKEN'];
await writeFile(join(dir, 'schedule.ts'), `export const schedule = ${JSON.stringify({ posts: [{ id: 'acme-w01-d1', brand: 'acme', date: '2026-12-30T10:00:00+05:30', caption: 'c', image: null }] })};\n`);
await writeFile(join(store, 'channels.json'), JSON.stringify(addInstagramAccount({ channels: [] }, 'acme', { userId: IG_USER, username: 'acme_ig' }, 'ig-token', null, Buffer.from(CHANNEL_KEY, 'hex'), Date.now() - 86_400_000)));

const children: ChildProcess[] = [];
children.push(spawn('node', ['--import', './dev/resolver.ts', 'dev/server.ts'], { env, stdio: 'ignore' }));
children.push(spawn('node', ['--import', './dev/resolver.ts', 'dev/server.ts'], { env: { ...env, PORT: '4010', FEED_PORT: '4011' }, cwd: join(import.meta.dirname, '..', '..', 'dashboard'), stdio: 'ignore' }));
const stop = (): void => {
  children.forEach((c) => c.kill());
  graph.close();
};
let failed = 0;

const check = (ok: boolean, what: string, detail?: unknown): void => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${ok || detail === undefined ? '' : `  ${JSON.stringify(detail)}`}`);
};
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const publisher = (path: string, init: RequestInit = {}): Promise<Response> => fetch(`http://127.0.0.1:4020${path}`, { ...init, headers: { Authorization: `Bearer ${EDIT_SECRET}`, ...(init.headers as Record<string, string> | undefined) } });
const dashboard = (path: string, init: RequestInit = {}): Promise<Response> =>
  fetch(`http://127.0.0.1:4010${path}`, { ...init, headers: { Cookie: `${SESSION_COOKIE}=${createSession(DASH_SESSION_SECRET, Date.now())}`, Origin: 'http://127.0.0.1:4010', ...(init.headers as Record<string, string> | undefined) } });
const signed = (raw: string): RequestInit => ({ method: 'POST', headers: { 'x-hub-signature-256': `sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}`, 'Content-Type': 'application/json' }, body: raw });
const webhook = (raw: string): Promise<Response> => fetch('http://127.0.0.1:4020/api/webhooks/instagram', signed(raw));
const commentEvent = (text: string, id: string): string => JSON.stringify({ object: 'instagram', entry: [{ id: IG_USER, changes: [{ field: 'comments', value: { id, text, from: { id: '99', username: 'a_customer' }, media: { id: '555' } } }] }] });
const dmEvent = (text: string): string => JSON.stringify({ object: 'instagram', entry: [{ id: IG_USER, messaging: [{ sender: { id: '99' }, recipient: { id: IG_USER }, message: { text } }] }] });

try {
  for (let i = 0; i < 40; i += 1) {
    const up = await fetch('http://127.0.0.1:4020/nothing').then(() => fetch('http://127.0.0.1:4010/login')).then(() => true, () => false);
    if (up) break;
    await wait(250);
  }

  const made = await publisher('/api/autodm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ brand: 'acme', keyword: 'BROCHURE', message: 'Here is our brochure, thanks for asking!' }) });
  const rule = ((await made.json()) as { rule: { id: string } }).rule;
  check(made.status === 200 && Boolean(rule?.id), 'a keyword rule is made', made.status);

  // Upload through the dashboard's own proxy, as the browser does.
  const refused = await dashboard(`/api/autodm-file?id=${rule.id}&name=notes.pdf`, { method: 'PUT', body: Buffer.from('<html>not a pdf</html>') });
  check(refused.status === 400, 'a file that is not a PDF, JPG or PNG is refused through the dashboard', refused.status);
  const uploaded = await dashboard(`/api/autodm-file?id=${rule.id}&name=${encodeURIComponent('Our Brochure.pdf')}`, { method: 'PUT', body: PDF });
  const stored = ((await uploaded.json()) as { rule: { file: { key: string; name: string; kind: string; bytes: number } } }).rule?.file;
  check(uploaded.status === 200 && stored?.name === 'Our Brochure.pdf' && stored.kind === 'pdf' && stored.bytes === PDF.length, 'the PDF is uploaded through the dashboard and stored on the rule', stored);

  const link = `http://127.0.0.1:4020/api/autodm-file?k=${stored?.key}`;
  const served = await fetch(link);
  check(served.status === 200 && served.headers.get('content-type') === 'application/pdf' && Buffer.from(await served.arrayBuffer()).equals(PDF), 'the public address serves the same PDF, with no login', served.status);

  const listed = (await (await dashboard('/api/autodm?brand=acme')).json()) as { rules: Array<{ file?: { name: string } }> };
  check(listed.rules[0]?.file?.name === 'Our Brochure.pdf', 'the dashboard lists the rule with its file', listed.rules[0]?.file);

  // A comment with the keyword: one private reply with the words and a button that opens the PDF.
  const first = await webhook(commentEvent('Can you send the BROCHURE?', 'comment-1'));
  check(first.status === 200, 'the signed comment is accepted', first.status);
  const reply = messages.find((m) => m.recipient?.comment_id === 'comment-1');
  const button = reply?.message?.attachment?.payload;
  check(reply?.message?.attachment?.type === 'template' && button?.text === 'Here is our brochure, thanks for asking!' && button?.buttons?.[0]?.url === link && button?.buttons?.[0]?.title === 'Open the PDF', 'the commenter is sent the words with a button that opens the file, in one private reply', reply?.message);
  const opened = await fetch(button?.buttons?.[0]?.url ?? link);
  check(opened.status === 200 && Buffer.from(await opened.arrayBuffer()).equals(PDF), 'the button address opens the PDF');

  // Instagram refusing the button in the private reply: the same comment gets the words with the address.
  refuseButtons = true;
  await webhook(commentEvent('BROCHURE please', 'comment-2'));
  const textReply = messages.filter((m) => m.recipient?.comment_id === 'comment-2').at(-1);
  check(textReply?.message?.text?.startsWith('Here is our brochure, thanks for asking!') === true && textReply?.message?.text?.includes(`Our Brochure.pdf: ${link}`) === true, 'when the button is refused the commenter still gets the words and the address', textReply?.message);
  refuseButtons = false;

  // A person who messages the keyword: the words, then the file as an attachment.
  const before = messages.length;
  await webhook(dmEvent('BROCHURE'));
  const direct = messages.slice(before);
  check(direct.length === 2 && direct[0]?.recipient?.id === '99' && direct[0]?.message?.text === 'Here is our brochure, thanks for asking!', 'a direct DM gets the words', direct[0]?.message?.text);
  check(direct[1]?.message?.attachment?.type === 'file' && direct[1]?.message?.attachment?.payload?.url === link, 'then the PDF itself as an attachment', direct[1]?.message);

  // Instagram refusing the attachment: the file follows as a button.
  refuseAttachments = true;
  const refusedBefore = messages.length;
  const answer = (await (await webhook(dmEvent('BROCHURE'))).json()) as { sent: number };
  const afterRefusal = messages.slice(refusedBefore);
  check(answer.sent === 1 && afterRefusal.length === 3 && afterRefusal[2]?.message?.attachment?.payload?.buttons?.[0]?.url === link, 'when the attachment is refused the file follows as a button', { sent: answer.sent, tried: afterRefusal.length });
  refuseAttachments = false;

  // Replacing the file: the old address stops working, the new one works.
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const replaced = await dashboard(`/api/autodm-file?id=${rule.id}&name=menu.png`, { method: 'PUT', body: png });
  const newFile = ((await replaced.json()) as { rule: { file: { key: string; kind: string } } }).rule?.file;
  check(replaced.status === 200 && newFile?.kind === 'png' && (await fetch(link)).status === 404 && (await fetch(`http://127.0.0.1:4020/api/autodm-file?k=${newFile?.key}`)).status === 200, 'replacing the file retires the old address', newFile);
  const pictureDm = messages.length;
  await webhook(dmEvent('BROCHURE'));
  check(messages.slice(pictureDm)[1]?.message?.attachment?.type === 'image', 'a picture is attached as an image');

  // Removing the file, and the rule.
  const removed = await dashboard(`/api/autodm-file?id=${rule.id}`, { method: 'DELETE' });
  check(removed.status === 200 && (await fetch(`http://127.0.0.1:4020/api/autodm-file?k=${newFile?.key}`)).status === 404, 'removing the file takes it off the rule and out of the store', removed.status);
  const plain = messages.length;
  await webhook(commentEvent('BROCHURE please', 'comment-2'));
  check(messages.slice(plain)[0]?.message?.text === 'Here is our brochure, thanks for asking!', 'with no file the rule sends just its words');
  await dashboard(`/api/autodm-file?id=${rule.id}&name=a.pdf`, { method: 'PUT', body: PDF });
  const key2 = (((await (await dashboard('/api/autodm?brand=acme')).json()) as { rules: Array<{ file: { key: string } }> }).rules[0] as { file: { key: string } }).file.key;
  const gone = await dashboard(`/api/autodm?id=${rule.id}`, { method: 'DELETE' });
  check(gone.status === 200 && (await fetch(`http://127.0.0.1:4020/api/autodm-file?k=${key2}`)).status === 404, 'deleting the rule takes its file with it', gone.status);

  const unsigned = await dashboard('/api/autodm-file?id=x&name=a.pdf', { method: 'PUT', body: PDF, headers: { Cookie: '' } });
  check(unsigned.status === 401, 'nothing is uploaded without signing in', unsigned.status);
} finally {
  stop();
  await rm(dir, { recursive: true, force: true });
}
console.log(failed === 0 ? '\nALL PASSED' : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
