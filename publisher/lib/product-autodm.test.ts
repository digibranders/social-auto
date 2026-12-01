import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DELETE as ruleDelete, GET as rulesGet, PATCH as rulePatch, POST as rulePost } from '../api/_v1/autodm.ts';
import { DELETE as fileDelete, PUT as filePut } from '../api/_v1/autodm-file.ts';
import { GET as postsGet } from '../api/_v1/autodm-posts.ts';
import { GET as staffGet, POST as staffPost } from '../api/autodm.ts';
import { POST as workspacesPost } from '../api/_v1/workspaces.ts';
import { call, CHANNEL_KEY, KEY, OTHER_KEY, withProducts } from '../dev/product-test-kit.ts';
import { addInstagramAccount } from './channels.ts';
import { parseKey } from './crypto.ts';
import { loadAutoDm, loadChannels, saveChannels } from './store.ts';

const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);

interface Graph { urls: string[]; messaging: boolean; media: boolean }

/** A pretend Instagram: the conversations call (messaging permission), the post list and the webhook subscription. */
async function withGraph(state: Graph, run: () => Promise<void>): Promise<void> {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    state.urls.push(url);
    const reply = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status });
    if (url.includes('/conversations')) return state.messaging ? reply(200, { data: [] }) : reply(400, { error: { message: 'permission', code: 10 } });
    if (url.includes('/media')) return state.media ? reply(200, { data: [{ id: '1790001', caption: 'Hello', timestamp: '2026-11-30T09:00:00+0000' }] }) : reply(400, { error: { message: 'expired', code: 190 } });
    if (url.includes('/subscribed_apps')) return reply(200, { success: true });
    return reply(404, { error: { message: 'unexpected' } });
  }) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = real;
  }
}

async function workspace(externalId: string, key = KEY): Promise<string> {
  const made = await call(workspacesPost, '/api/v1/workspaces', { key, json: { externalId, name: externalId } });
  return String((made.body['workspace'] as { id: string }).id);
}

async function connectInstagram(brand: string, userId: string): Promise<void> {
  const { file, etag } = await loadChannels();
  await saveChannels(addInstagramAccount(file, brand, { userId, username: `u${userId}` }, 'ig-token', 5_184_000, parseKey(CHANNEL_KEY), Date.now()), etag);
}

const put = (qs: string, bytes: Uint8Array, key: string = KEY): Promise<Response> =>
  filePut(new Request(`https://social.example.test/api/v1/autodm/file?${qs}`, { method: 'PUT', headers: { authorization: `Bearer ${key}` }, body: Buffer.from(bytes) }));

test('a customer reads, creates, changes and deletes her own Auto-DM rules', async () => {
  await withProducts(async () => {
    const graph: Graph = { urls: [], messaging: true, media: true };
    await withGraph(graph, async () => {
      const brand = await workspace('shop-1');
      const empty = await call(rulesGet, '/api/v1/autodm?externalId=shop-1');
      assert.deepEqual(empty.body, { connected: false, canSend: false, rules: [] });
      const early = await call(rulePost, '/api/v1/autodm', { json: { externalId: 'shop-1', keyword: 'LINK', message: 'Hi' } });
      assert.equal(early.status, 409);
      assert.equal(early.body['code'], 'CHANNEL_NOT_CONNECTED');

      await connectInstagram(brand, '17841400000000001');
      const made = await call(rulePost, '/api/v1/autodm', { json: { externalId: 'shop-1', keyword: ' LINK, PRICE ', message: 'Here: https://x.test', mediaId: '1790001', commentReply: 'Sent!', requireFollow: true } });
      assert.equal(made.status, 200, JSON.stringify(made.body));
      const rule = made.body['rule'] as { id: string; keyword: string; mediaId: string; requireFollow: boolean; enabled: boolean };
      assert.deepEqual([rule.keyword, rule.mediaId, rule.requireFollow, rule.enabled], ['LINK, PRICE', '1790001', true, true]);
      assert.doesNotMatch(JSON.stringify(made.body), /brand|token/);
      assert.ok(graph.urls.some((u) => u.includes('/subscribed_apps')), 'the account is subscribed to webhooks');
      assert.equal((await loadAutoDm()).file.rules[0]?.brand, brand);

      const read = await call(rulesGet, '/api/v1/autodm?externalId=shop-1');
      assert.equal(read.body['connected'], true);
      assert.equal(read.body['canSend'], true);
      assert.equal((read.body['rules'] as unknown[]).length, 1);

      const patched = await call(rulePatch, '/api/v1/autodm', { method: 'PATCH', json: { externalId: 'shop-1', id: rule.id, message: 'New words', enabled: false, mediaId: null, commentReply: '' } });
      assert.equal(patched.status, 200, JSON.stringify(patched.body));
      const after = patched.body['rule'] as Record<string, unknown>;
      assert.deepEqual([after['message'], after['enabled'], 'mediaId' in after, 'commentReply' in after, after['keyword']], ['New words', false, false, false, 'LINK, PRICE']);

      const gone = await call(ruleDelete, `/api/v1/autodm?externalId=shop-1&id=${rule.id}`, { method: 'DELETE' });
      assert.deepEqual(gone.body, { ok: true });
      assert.equal((await loadAutoDm()).file.rules.length, 0);
      assert.equal((await call(ruleDelete, `/api/v1/autodm?externalId=shop-1&id=${rule.id}`, { method: 'DELETE' })).status, 404);
    });
  });
});

test('canSend is false without the messaging permission, and posts say why they cannot be listed', async () => {
  await withProducts(async () => {
    const graph: Graph = { urls: [], messaging: false, media: false };
    await withGraph(graph, async () => {
      const brand = await workspace('shop-1');
      assert.deepEqual((await call(postsGet, '/api/v1/autodm/posts?externalId=shop-1')).body, { connected: false, posts: [] });
      await connectInstagram(brand, '17841400000000001');
      const read = await call(rulesGet, '/api/v1/autodm?externalId=shop-1');
      assert.deepEqual([read.body['connected'], read.body['canSend']], [true, false]);
      const failed = await call(postsGet, '/api/v1/autodm/posts?externalId=shop-1');
      assert.equal(failed.status, 200);
      assert.deepEqual(failed.body['posts'], []);
      assert.match(String(failed.body['postsError']), /could not be loaded/);
      assert.doesNotMatch(JSON.stringify(failed.body), /expired|190/);
      graph.media = true;
      const ok = await call(postsGet, '/api/v1/autodm/posts?externalId=shop-1');
      assert.deepEqual(ok.body['posts'], [{ id: '1790001', caption: 'Hello', timestamp: '2026-11-30T09:00:00+0000' }]);
      assert.equal(ok.body['postsError'], undefined);
    });
  });
});

test('customer A cannot read or change customer B\'s rules, and another product cannot reach either', async () => {
  await withProducts(async () => {
    await withGraph({ urls: [], messaging: true, media: true }, async () => {
      const brandA = await workspace('shop-a');
      const brandB = await workspace('shop-b');
      await connectInstagram(brandA, '17841400000000001');
      await connectInstagram(brandB, '17841400000000002');
      const a = (await call(rulePost, '/api/v1/autodm', { json: { externalId: 'shop-a', keyword: 'A', message: 'for A' } })).body['rule'] as { id: string };
      const b = (await call(rulePost, '/api/v1/autodm', { json: { externalId: 'shop-b', keyword: 'B', message: 'for B' } })).body['rule'] as { id: string };

      assert.deepEqual(((await call(rulesGet, '/api/v1/autodm?externalId=shop-a')).body['rules'] as Array<{ id: string }>).map((r) => r.id), [a.id]);
      assert.deepEqual(((await call(rulesGet, '/api/v1/autodm?externalId=shop-b')).body['rules'] as Array<{ id: string }>).map((r) => r.id), [b.id]);

      const patch = await call(rulePatch, '/api/v1/autodm', { method: 'PATCH', json: { externalId: 'shop-a', id: b.id, message: 'hacked' } });
      assert.equal(patch.status, 404);
      assert.equal(patch.body['code'], 'NOT_FOUND');
      assert.equal((await call(ruleDelete, `/api/v1/autodm?externalId=shop-a&id=${b.id}`, { method: 'DELETE' })).status, 404);
      assert.equal((await put(`externalId=shop-a&id=${b.id}`, PDF)).status, 404);
      assert.equal((await fileDelete(new Request(`https://social.example.test/api/v1/autodm/file?externalId=shop-a&id=${b.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${KEY}` } }))).status, 404);
      const rules = (await loadAutoDm()).file.rules;
      assert.equal(rules.find((r) => r.id === b.id)?.message, 'for B');

      assert.equal((await call(rulesGet, '/api/v1/autodm?externalId=shop-a', { key: OTHER_KEY })).status, 404);
      assert.equal((await call(rulesGet, '/api/v1/autodm?externalId=shop-a', { key: null })).status, 401);
      assert.equal((await call(rulesGet, '/api/v1/autodm?externalId=shop-a', { key: 'wrong-key-0123456789abcdef0123' })).status, 401);
      assert.equal((await call(rulesGet, '/api/v1/autodm')).status, 400);
    });
  });
});

test('every input is checked at the edge with a sentence the customer can read', async () => {
  await withProducts(async () => {
    await withGraph({ urls: [], messaging: true, media: true }, async () => {
      const brand = await workspace('shop-1');
      await connectInstagram(brand, '17841400000000001');
      const create = (extra: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> => call(rulePost, '/api/v1/autodm', { json: { externalId: 'shop-1', keyword: 'K', message: 'M', ...extra } });
      for (const [extra, pattern] of [
        [{ keyword: '' }, /Keyword is required/],
        [{ keyword: 'x'.repeat(121) }, /120 characters/],
        [{ message: ' ' }, /DM message is required/],
        [{ message: 'x'.repeat(1001) }, /1000 characters/],
        [{ commentReply: 'x'.repeat(301) }, /300 characters/],
        [{ mediaId: 'abc' }, /numeric/],
        [{ keyword: 5 }, /keyword must be text/],
        [{ requireFollow: 'yes' }, /true or false/],
        [{ enabled: 1 }, /true or false/],
      ] as Array<[Record<string, unknown>, RegExp]>) {
        const answer = await create(extra);
        assert.equal(answer.status, 400, JSON.stringify(extra));
        assert.equal(answer.body['code'], 'INVALID_REQUEST');
        assert.match(String(answer.body['error']), pattern);
      }
      assert.equal((await call(rulePost, '/api/v1/autodm', { json: { keyword: 'K', message: 'M' } })).body['code'], 'INVALID_EXTERNAL_ID');
      const tooBig = await rulePost(new Request('https://social.example.test/api/v1/autodm', { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-length': '99999', 'content-type': 'application/json' }, body: '{}' }));
      assert.equal(tooBig.status, 413);
      assert.equal((await loadAutoDm()).file.rules.length, 0);

      const rule = (await create({})).body['rule'] as { id: string };
      const bad = await call(rulePatch, '/api/v1/autodm', { method: 'PATCH', json: { externalId: 'shop-1', id: rule.id, message: 'x'.repeat(1001) } });
      assert.equal(bad.status, 400);
      assert.equal((await call(rulePatch, '/api/v1/autodm', { method: 'PATCH', json: { externalId: 'shop-1', message: 'x' } })).status, 400);
    });
  });
});

test('a rule keeps at most 25 per workspace', async () => {
  await withProducts(async () => {
    await withGraph({ urls: [], messaging: true, media: true }, async () => {
      const brand = await workspace('shop-1');
      await connectInstagram(brand, '17841400000000001');
      for (let i = 0; i < 25; i += 1) assert.equal((await call(rulePost, '/api/v1/autodm', { json: { externalId: 'shop-1', keyword: `k${i}`, message: 'm' } })).status, 200);
      const over = await call(rulePost, '/api/v1/autodm', { json: { externalId: 'shop-1', keyword: 'more', message: 'm' } });
      assert.equal(over.status, 409);
      assert.equal(over.body['code'], 'OVER_LIMIT');
    });
  });
});

test('a rule takes a PDF or picture by what the bytes are, and the file goes with the rule', async () => {
  await withProducts(async (dir) => {
    await withGraph({ urls: [], messaging: true, media: true }, async () => {
      const brand = await workspace('shop-1');
      await connectInstagram(brand, '17841400000000001');
      const rule = (await call(rulePost, '/api/v1/autodm', { json: { externalId: 'shop-1', keyword: 'K', message: 'M' } })).body['rule'] as { id: string };
      const q = `externalId=shop-1&id=${rule.id}&name=${encodeURIComponent('../Brochure.exe')}`;

      const notAFile = await put(q, new Uint8Array([1, 2, 3]));
      assert.equal(notAFile.status, 400);
      assert.equal(((await notAFile.json()) as { code: string }).code, 'INVALID_REQUEST');
      assert.equal((await put(q, new Uint8Array())).status, 400);

      const stored = await put(q, PDF);
      assert.equal(stored.status, 200);
      const withFile = ((await stored.json()) as { rule: { file: { name: string; bytes: number; kind: string } } }).rule;
      assert.deepEqual(withFile.file, { name: 'Brochure.exe.pdf', bytes: PDF.length, kind: 'pdf' });
      const first = (await loadAutoDm()).file.rules[0]?.file;
      assert.ok(first);
      assert.doesNotMatch(JSON.stringify(withFile), new RegExp(first.key));

      const replaced = await put(`externalId=shop-1&id=${rule.id}&name=Pic`, PNG);
      assert.equal(replaced.status, 200);
      const second = (await loadAutoDm()).file.rules[0]?.file;
      assert.equal(second?.kind, 'png');
      const { access } = await import('node:fs/promises');
      await assert.rejects(access(`${dir}/autodm-files/${first.key}.pdf`), 'the earlier file is gone');
      await access(`${dir}/autodm-files/${second?.key}.png`);

      const removed = await fileDelete(new Request(`https://social.example.test/api/v1/autodm/file?externalId=shop-1&id=${rule.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${KEY}` } }));
      assert.equal(((await removed.json()) as { rule: Record<string, unknown> }).rule['file'], undefined);
      await assert.rejects(access(`${dir}/autodm-files/${second?.key}.png`));

      await put(q, PDF);
      const kept = (await loadAutoDm()).file.rules[0]?.file;
      await call(ruleDelete, `/api/v1/autodm?externalId=shop-1&id=${rule.id}`, { method: 'DELETE' });
      await assert.rejects(access(`${dir}/autodm-files/${kept?.key}.pdf`), 'deleting the rule deletes its file');

      const long = (await call(rulePost, '/api/v1/autodm', { json: { externalId: 'shop-1', keyword: 'K', message: 'x'.repeat(1000) } })).body['rule'] as { id: string };
      const tooLong = await put(`externalId=shop-1&id=${long.id}`, PDF);
      assert.equal(tooLong.status, 400);
      assert.match(((await tooLong.json()) as { error: string }).error, /^The DM is/);
    });
  });
});

test('the staff route still works on the same rules, and still needs its own secret', async () => {
  await withProducts(async () => {
    await withGraph({ urls: [], messaging: true, media: true }, async () => {
      const brand = await workspace('shop-1');
      await connectInstagram(brand, '17841400000000001');
      process.env['EDIT_SECRET'] = 'edit-secret-0123456789';
      try {
        const asStaff = (method: string, path: string, body?: unknown, secret = 'edit-secret-0123456789'): Promise<Response> =>
          (method === 'GET' ? staffGet : staffPost)(new Request(`https://social.example.test${path}`, { method, headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
        const made = await asStaff('POST', '/api/autodm', { brand, keyword: 'STAFF', message: 'from staff' });
        assert.equal(made.status, 200);
        const read = await call(rulesGet, '/api/v1/autodm?externalId=shop-1');
        assert.equal((read.body['rules'] as Array<{ keyword: string }>)[0]?.keyword, 'STAFF');
        const list = (await (await asStaff('GET', `/api/autodm?brand=${brand}`)).json()) as { rules: Array<{ brand: string }> };
        assert.equal(list.rules[0]?.brand, brand);
        assert.equal((await asStaff('GET', '/api/autodm', undefined, 'nope')).status, 401);
        assert.equal((await call(rulesGet, '/api/v1/autodm?externalId=shop-1', { key: 'edit-secret-0123456789' })).status, 401);
      } finally {
        delete process.env['EDIT_SECRET'];
      }
    });
  });
});
