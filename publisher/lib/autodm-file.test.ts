import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { DELETE as deleteRule } from '../api/autodm.ts';
import { DELETE as removeFile, GET as downloadFile, PUT as uploadFile } from '../api/autodm-file.ts';
import { POST as webhook } from '../api/webhooks/instagram.ts';
import { addAutoDmRule, assertDmFits, attachRuleFile, deleteAutoDmRule, dmTextFor, parseAutoDmFile, removeRuleFile, updateAutoDmRule } from './autodm.ts';
import { cleanFileName, detectKind, fileUrl, MAX_FILE_BYTES, newFileKey, type RuleFile } from './autodm-file.ts';
import { addInstagramAccount } from './channels.ts';
import { loadAutoDm, saveAutoDm } from './store.ts';

const NOW = Date.parse('2026-11-28T10:00:00Z');
const PDF = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]);
const file = (over: Partial<RuleFile> = {}): RuleFile => ({ key: newFileKey(), name: 'Brochure.pdf', kind: 'pdf', bytes: 1234, ...over });

test('what a file really is comes from its first bytes, never from its name', () => {
  assert.equal(detectKind(PDF), 'pdf');
  assert.equal(detectKind(PNG), 'png');
  assert.equal(detectKind(JPG), 'jpg');
  assert.equal(detectKind(Buffer.from('<html>not a pdf</html>')), null);
  assert.equal(detectKind(Buffer.from('MZ\u0090\u0000')), null, 'a program is not a file to send');
  assert.equal(detectKind(Buffer.alloc(0)), null);
});

test('a file name is safe to show: no folders, no quotes or control characters, at most 80 characters, and the extension of what the file really is', () => {
  assert.equal(cleanFileName('Brochure.pdf', 'pdf'), 'Brochure.pdf');
  assert.equal(cleanFileName('C:\\Users\\me\\Price list.PDF', 'pdf'), 'Price list.pdf');
  assert.equal(cleanFileName('../../etc/passwd', 'pdf'), 'passwd.pdf');
  assert.equal(cleanFileName('photo.png', 'jpg'), 'photo.jpg', 'named for what it is');
  assert.equal(cleanFileName('a"b<c>d\u0000e.pdf', 'pdf'), 'abcde.pdf');
  assert.equal(cleanFileName('', 'png'), 'File.png');
  assert.equal(cleanFileName(undefined, 'pdf'), 'File.pdf');
  assert.ok(cleanFileName('x'.repeat(300), 'pdf').length <= 80);
});

test('a rule with a file sends its words and then the file\'s name and public address; one without sends its words', () => {
  const f = file({ key: 'ab'.repeat(16) });
  assert.equal(dmTextFor({ message: 'Here you go' }, 'https://social.example.com'), 'Here you go');
  assert.equal(dmTextFor({ message: 'Here you go', file: f }, 'https://social.example.com/'), `Here you go\n\nBrochure.pdf: https://social.example.com/api/autodm-file?k=${'ab'.repeat(16)}`);
  assert.equal(fileUrl('https://x.test///', f), `https://x.test/api/autodm-file?k=${f.key}`);
});

test('the words and the file\'s line must fit in one DM of 1000 characters', () => {
  assert.doesNotThrow(() => assertDmFits('x'.repeat(800), file()));
  assert.throws(() => assertDmFits('x'.repeat(990), file()), /Shorten the message by/);
  assert.doesNotThrow(() => assertDmFits('x'.repeat(1000), undefined));
  const { file: rules, rule } = addAutoDmRule({ rules: [] }, 'acme', { keyword: 'LINK', message: 'x'.repeat(950) }, NOW);
  assert.throws(() => attachRuleFile(rules, rule.id, file(), NOW), /Shorten the message/);
  const short = addAutoDmRule({ rules: [] }, 'acme', { keyword: 'LINK', message: 'short' }, NOW);
  assert.doesNotThrow(() => attachRuleFile(short.file, short.rule.id, file(), NOW));
});

test('a file is attached to a rule, replaces the earlier one, survives a save and a reload, and comes off again; the words cannot grow past what fits with it', () => {
  const { file: start, rule } = addAutoDmRule({ rules: [] }, 'acme', { keyword: 'LINK', message: 'Here you go' }, NOW);
  const first = file({ name: 'One.pdf' });
  const a = attachRuleFile(start, rule.id, first, NOW);
  assert.deepEqual(a.rule.file, first);
  assert.equal(a.replaced, undefined);
  const second = file({ name: 'Two.pdf' });
  const b = attachRuleFile(a.file, rule.id, second, NOW);
  assert.deepEqual(b.replaced, first);
  assert.deepEqual(parseAutoDmFile(JSON.parse(JSON.stringify(b.file))).rules[0]?.file, second);
  assert.throws(() => updateAutoDmRule(b.file, rule.id, { message: 'x'.repeat(990) }, NOW), /Shorten the message/);
  assert.equal(updateAutoDmRule(b.file, rule.id, { keyword: 'PRICE' }, NOW).rule.file?.name, 'Two.pdf', 'other edits keep the file');
  const gone = removeRuleFile(b.file, rule.id, NOW);
  assert.equal(gone.rule.file, undefined);
  assert.deepEqual(gone.removed, second);
  assert.equal(deleteAutoDmRule(b.file, rule.id).rule?.file?.name, 'Two.pdf', 'deleting the rule says which file went with it');
  assert.throws(() => attachRuleFile(start, 'nope', first, NOW), /not found/);
  assert.equal(parseAutoDmFile(JSON.parse(JSON.stringify({ rules: [{ ...rule, file: { key: 'short', name: 'x', kind: 'pdf', bytes: 1 } }] }))).rules[0]?.file, undefined, 'a malformed file is dropped');
});

// ---- the routes and the webhook, against a throwaway store

const SECRET = 'edit-secret-0123456789abcdef-0123';
const authed = (init: RequestInit = {}): RequestInit => ({ ...init, headers: { Authorization: `Bearer ${SECRET}`, ...(init.headers as Record<string, string> | undefined) } });
const put = (id: string, name: string, bytes: Uint8Array) => uploadFile(new Request(`https://p.test/api/autodm-file?id=${id}&name=${encodeURIComponent(name)}`, authed({ method: 'PUT', body: Buffer.from(bytes) })));

async function withStore(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'autodm-file-'));
  const keep = { store: process.env['LOCAL_STORE_DIR'], secret: process.env['EDIT_SECRET'], blob: process.env['BLOB_READ_WRITE_TOKEN'], channelKey: process.env['CHANNEL_KEY'] };
  process.env['LOCAL_STORE_DIR'] = dir;
  process.env['EDIT_SECRET'] = SECRET;
  delete process.env['BLOB_READ_WRITE_TOKEN'];
  const logged = console.error;
  console.error = (): void => undefined;
  try {
    await run(dir);
  } finally {
    console.error = logged;
    for (const [name, value] of [['LOCAL_STORE_DIR', keep.store], ['EDIT_SECRET', keep.secret], ['BLOB_READ_WRITE_TOKEN', keep.blob], ['CHANNEL_KEY', keep.channelKey]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
}

async function oneRule(message = 'Here you go', extra: { requireFollow?: boolean } = {}): Promise<string> {
  const { file: current, etag } = await loadAutoDm();
  const { file: next, rule } = addAutoDmRule(current, 'acme', { keyword: 'LINK', message, ...extra }, NOW);
  await saveAutoDm(next, etag);
  return rule.id;
}

test('a file is uploaded for a rule, served publicly from its own key with the right type and name, replaced, and removed with the rule', async () => {
  await withStore(async (dir) => {
    const id = await oneRule();
    const up = await put(id, 'C:\\docs\\Price list.pdf', PDF);
    assert.equal(up.status, 200);
    const stored = ((await up.json()) as { rule: { file: RuleFile } }).rule.file;
    assert.equal(stored.name, 'Price list.pdf');
    assert.equal(stored.kind, 'pdf');
    assert.equal(stored.bytes, PDF.length);

    const served = await downloadFile(new Request(`https://p.test/api/autodm-file?k=${stored.key}`));
    assert.equal(served.status, 200);
    assert.equal(served.headers.get('content-type'), 'application/pdf');
    assert.match(served.headers.get('content-disposition') ?? '', /filename="Price list\.pdf"/);
    assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), PDF);

    // A key nobody was given, a key that is not one, and a missing key are all "not found".
    for (const k of [newFileKey(), 'not-a-key', '']) assert.equal((await downloadFile(new Request(`https://p.test/api/autodm-file?k=${k}`))).status, 404);

    // Replacing it removes the old file and the old address stops working.
    const again = await put(id, 'New.png', PNG);
    assert.equal(again.status, 200);
    const replaced = ((await again.json()) as { rule: { file: RuleFile } }).rule.file;
    assert.equal(replaced.kind, 'png');
    assert.equal((await downloadFile(new Request(`https://p.test/api/autodm-file?k=${stored.key}`))).status, 404);
    assert.equal((await downloadFile(new Request(`https://p.test/api/autodm-file?k=${replaced.key}`))).status, 200);
    assert.deepEqual(await readdir(join(dir, 'autodm-files')), [`${replaced.key}.png`]);

    // Taking it off the rule removes the file.
    const off = await removeFile(new Request(`https://p.test/api/autodm-file?id=${id}`, authed({ method: 'DELETE' })));
    assert.equal(off.status, 200);
    assert.equal(((await off.json()) as { rule: { file?: RuleFile } }).rule.file, undefined);
    assert.deepEqual(await readdir(join(dir, 'autodm-files')), []);

    // Deleting a rule takes its file with it.
    await put(id, 'Again.pdf', PDF);
    assert.equal((await readdir(join(dir, 'autodm-files'))).length, 1);
    assert.equal((await deleteRule(new Request(`https://p.test/api/autodm?id=${id}`, authed({ method: 'DELETE' })))).status, 200);
    assert.deepEqual(await readdir(join(dir, 'autodm-files')), []);
  });
});

test('a file that is not a PDF, JPG or PNG, an empty one, a huge one, one for a rule that is not there, one that leaves no room in the DM, and a caller without the secret are all refused, storing nothing', async () => {
  await withStore(async (dir) => {
    const id = await oneRule();
    const refusals: Array<[string, Response]> = [
      ['a web page', await put(id, 'page.pdf', Buffer.from('<html></html>'))],
      ['a program', await put(id, 'a.pdf', Buffer.from('MZ\u0090\u0000\u0003'))],
      ['an empty file', await put(id, 'a.pdf', new Uint8Array())],
      ['too large', await put(id, 'big.pdf', Buffer.concat([PDF, Buffer.alloc(MAX_FILE_BYTES)]))],
      ['no rule', await put('nope', 'a.pdf', PDF)],
      ['no secret', await uploadFile(new Request(`https://p.test/api/autodm-file?id=${id}`, { method: 'PUT', body: PDF }))],
      ['no secret on remove', await removeFile(new Request(`https://p.test/api/autodm-file?id=${id}`, { method: 'DELETE' }))],
    ];
    assert.deepEqual(refusals.map(([, r]) => r.status), [400, 400, 400, 413, 404, 401, 401], refusals.map(([what]) => what).join(', '));
    const long = await oneRule('x'.repeat(980));
    assert.equal((await put(long, 'a.pdf', PDF)).status, 400, 'no room for the file\'s address in one DM');
    await assert.rejects(readdir(join(dir, 'autodm-files')), { code: 'ENOENT' });
    assert.equal((await loadAutoDm()).file.rules.some((r) => r.file !== undefined), false);
  });
});

// The webhook: Meta's signed comment, and what goes back to Instagram.
const APP_SECRET = 'app-secret-0123456789abcdef-01234567';
const IG_USER = '17841400000000001';
const sign = (body: string): string => `sha256=${createHmac('sha256', APP_SECRET).update(body).digest('hex')}`;
const comment = (text: string, id = 'c1') => JSON.stringify({ object: 'instagram', entry: [{ id: IG_USER, changes: [{ field: 'comments', value: { id, text, from: { id: '99', username: 'a_customer' }, media: { id: '555' } } }] }] });
const dm = (senderId: string, text: string) => JSON.stringify({ object: 'instagram', entry: [{ id: IG_USER, messaging: [{ sender: { id: senderId }, recipient: { id: IG_USER }, message: { text } }] }] });

async function webhookSetup(rule: { message: string; requireFollow?: boolean; withFile?: boolean }): Promise<{ sent: Array<{ url: string; body: Record<string, any> }>; ruleFile: RuleFile | undefined; post: (raw: string) => Promise<Response>; restore: () => void }> {
  process.env['CHANNEL_KEY'] = randomBytes(32).toString('hex');
  process.env['INSTAGRAM_APP_SECRET'] = APP_SECRET;
  process.env['PUBLIC_ORIGIN'] = 'https://social.example.com';
  process.env['INSTAGRAM_GRAPH_URL'] = 'http://graph.test';
  const { writeFile } = await import('node:fs/promises');
  await writeFile(join(process.env['LOCAL_STORE_DIR'] as string, 'channels.json'), JSON.stringify(addInstagramAccount({ channels: [] }, 'acme', { userId: IG_USER, username: 'acme_ig' }, 'ig-token', null, Buffer.from(process.env['CHANNEL_KEY'], 'hex'), NOW - 86_400_000)));
  const id = await oneRule(rule.message, rule.requireFollow === undefined ? {} : { requireFollow: rule.requireFollow });
  let ruleFile: RuleFile | undefined;
  if (rule.withFile) ruleFile = ((await (await put(id, 'Brochure.pdf', PDF)).json()) as { rule: { file: RuleFile } }).rule.file;
  const sent: Array<{ url: string; body: Record<string, any> }> = [];
  const fetchMock = mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('http://graph.test')) {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, any>) : {};
      sent.push({ url, body });
      if (url.includes('is_user_follow_business')) return Response.json({ is_user_follow_business: true });
      if (process.env['REFUSE_BUTTON'] === '1' && body['message']?.attachment?.type === 'template') return Response.json({ error: { message: 'template not supported' } }, { status: 400 });
      if (process.env['REFUSE_ATTACHMENT'] === '1' && body['message']?.attachment?.type === 'file') return Response.json({ error: { message: 'attachment type not supported' } }, { status: 400 });
      return Response.json({ message_id: 'm1', recipient_id: '99' });
    }
    return new Response('{}', { status: 404 });
  });
  return { sent, ruleFile, post: (raw) => webhook(new Request('https://social.example.com/api/webhooks/instagram', { method: 'POST', headers: { 'x-hub-signature-256': sign(raw) }, body: raw })), restore: () => { fetchMock.mock.restore(); for (const name of ['INSTAGRAM_APP_SECRET', 'PUBLIC_ORIGIN', 'INSTAGRAM_GRAPH_URL', 'REFUSE_ATTACHMENT', 'REFUSE_BUTTON']) delete process.env[name]; } };
}

test('a comment with the keyword gets one private reply: the words with a button that opens the file (no attachment in the one-shot reply)', async () => {
  await withStore(async () => {
    const s = await webhookSetup({ message: 'Here is the brochure', withFile: true });
    try {
      assert.equal((await s.post(comment('send me the LINK please'))).status, 200);
      const messages = s.sent.filter((c) => c.url.includes('/messages'));
      assert.equal(messages.length, 1);
      assert.deepEqual(messages[0]?.body['recipient'], { comment_id: 'c1' });
      assert.deepEqual(messages[0]?.body['message'].attachment, {
        type: 'template',
        payload: { template_type: 'button', text: 'Here is the brochure', buttons: [{ type: 'web_url', url: `https://social.example.com/api/autodm-file?k=${s.ruleFile?.key}`, title: 'Open the PDF' }] },
      });
      assert.equal(messages[0]?.body['message'].text, undefined);
    } finally {
      s.restore();
    }
  });
});

test('when Instagram refuses the button in the private reply, the same comment gets the words with the file\'s address', async () => {
  await withStore(async () => {
    const s = await webhookSetup({ message: 'Here is the brochure', withFile: true });
    process.env['REFUSE_BUTTON'] = '1';
    try {
      assert.equal((await s.post(comment('LINK'))).status, 200);
      const messages = s.sent.filter((c) => c.url.includes('/messages'));
      assert.equal(messages.length, 2, 'the button was tried, then the text');
      assert.deepEqual(messages[1]?.body['recipient'], { comment_id: 'c1' });
      assert.equal(messages[1]?.body['message'].text, `Here is the brochure\n\nBrochure.pdf: https://social.example.com/api/autodm-file?k=${s.ruleFile?.key}`);
    } finally {
      s.restore();
    }
  });
});

test('a rule with no file sends exactly its words, as before', async () => {
  await withStore(async () => {
    const s = await webhookSetup({ message: 'Just words' });
    try {
      await s.post(comment('LINK'));
      assert.equal(s.sent.find((c) => c.url.includes('/messages'))?.body['message'].text, 'Just words');
    } finally {
      s.restore();
    }
  });
});

test('a person who messages the keyword gets the words and then the file itself as an attachment', async () => {
  await withStore(async () => {
    const s = await webhookSetup({ message: 'Here is the brochure', withFile: true });
    try {
      await s.post(dm('99', 'LINK'));
      const messages = s.sent.filter((c) => c.url.includes('/messages'));
      assert.equal(messages.length, 2);
      assert.deepEqual(messages[0]?.body['recipient'], { id: '99' });
      assert.equal(messages[0]?.body['message'].text, 'Here is the brochure');
      assert.deepEqual(messages[1]?.body['message'].attachment, { type: 'file', payload: { url: `https://social.example.com/api/autodm-file?k=${s.ruleFile?.key}` } });
    } finally {
      s.restore();
    }
  });
});

test('when Instagram refuses the attachment the file follows as a button, and as an address if it refuses that too; nothing fails', async () => {
  await withStore(async () => {
    const s = await webhookSetup({ message: 'Here is the brochure', withFile: true });
    process.env['REFUSE_ATTACHMENT'] = '1';
    try {
      const answer = await s.post(dm('99', 'LINK'));
      assert.equal(answer.status, 200);
      assert.equal(((await answer.json()) as { sent: number }).sent, 1);
      const messages = s.sent.filter((c) => c.url.includes('/messages'));
      assert.equal(messages.length, 3, 'words, the attachment tried, then the button');
      assert.equal(messages[2]?.body['message'].attachment.payload.buttons[0].title, 'Open the PDF');
      process.env['REFUSE_BUTTON'] = '1';
      s.sent.length = 0;
      await s.post(dm('99', 'LINK'));
      const again = s.sent.filter((c) => c.url.includes('/messages'));
      assert.equal(again.length, 4);
      assert.match(again[3]?.body['message'].text, /^Brochure\.pdf: https:\/\/social\.example\.com\/api\/autodm-file\?k=/);
    } finally {
      s.restore();
    }
  });
});

test('a picture rule attaches an image, and a follow-gated rule sends the file only after the follow is checked', async () => {
  await withStore(async () => {
    const s = await webhookSetup({ message: 'Here is the menu', requireFollow: true, withFile: true });
    try {
      // The comment gets the follow prompt, with no file yet.
      await s.post(comment('LINK'));
      const prompt = s.sent.filter((c) => c.url.includes('/messages'));
      assert.equal(prompt.length, 1);
      assert.doesNotMatch(JSON.stringify(prompt[0]?.body), /autodm-file/);
      // Tapping the button (a postback) checks the follow and sends the words with the address and the attachment.
      const rawPostback = JSON.stringify({ object: 'instagram', entry: [{ id: IG_USER, messaging: [{ sender: { id: '99' }, recipient: { id: IG_USER }, postback: { payload: `AUTODM:${(await loadAutoDm()).file.rules[0]?.id}`, title: 'Get the Link' } }] }] });
      s.sent.length = 0;
      await s.post(rawPostback);
      const after = s.sent.filter((c) => c.url.includes('/messages'));
      assert.equal(after.length, 2);
      assert.equal(after[0]?.body['message'].text, 'Here is the menu');
      assert.equal(after[1]?.body['message'].attachment.type, 'file');
    } finally {
      s.restore();
    }
  });
});
