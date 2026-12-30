// The questions about a person's own lines and their answers, as a product asks for them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QUESTIONS, STORIES } from '../api/_v1/person.ts';
import { PHOTO } from '../api/_v1/posters.ts';
import { POST as workspacesPost } from '../api/_v1/workspaces.ts';
import { call, fakeEngine, KEY, withProducts, type FakeJob, type FakePoster } from '../dev/product-test-kit.ts';

const workspace = async (externalId: string): Promise<string> => {
  const made = await call(workspacesPost, '/api/v1/workspaces', { key: KEY, json: { externalId, name: externalId } });
  return String((made.body['workspace'] as { id: string }).id);
};
const ANSWER = { factId: 'f-1', text: 'We were always waiting for one stock count.' };
const tell = (json: Record<string, unknown>) => call(STORIES, '/api/v1/person/stories', { json: { externalId: 'asha', answers: [ANSWER], ...json } });

test('the questions and the answers reach the engine for the customer\'s own brand', async () => {
  await withProducts(async () => {
    const engine = await fakeEngine();
    try {
      const brand = await workspace('asha');
      const asked = await call(QUESTIONS, '/api/v1/person/questions', { json: { externalId: 'asha' } });
      assert.equal(asked.status, 200, JSON.stringify(asked.body));
      assert.equal((asked.body['stories'] as { state: string }).state, 'finding');
      assert.deepEqual([engine.seen.at(-1)?.url, engine.seen.at(-1)?.brand], ['/review/person/questions', brand]);
      const told = await tell({ startDate: '2027-01-04', answers: [{ ...ANSWER, extra: 'x' }] });
      assert.equal(told.status, 202, JSON.stringify(told.body));
      assert.equal((told.body['job'] as { kind: string }).kind, 'write');
      assert.deepEqual(engine.seen.at(-1)?.body, { answers: [ANSWER], startDate: '2027-01-04' });
    } finally { await engine.close(); }
  });
});

test('answers that are not whole are refused before the engine is asked, and they count as a batch', async () => {
  await withProducts(async () => {
    const engine = await fakeEngine();
    try {
      const brand = await workspace('asha');
      for (const answers of [[], 'x', [{ factId: 'f-1' }], [{ text: 'words' }], [{ ...ANSWER, text: ' ' }], [{ ...ANSWER, text: 'x'.repeat(2001) }], Array.from({ length: 7 }, () => ANSWER)]) assert.equal((await tell({ answers })).status, 400, JSON.stringify(answers).slice(0, 80));
      assert.equal((await tell({ startDate: 'soon' })).status, 400);
      assert.ok(!engine.seen.some((s) => s.url === '/review/person/stories'));
      for (let n = 0; n < 3; n += 1) engine.jobs.push({ id: `job-p0000${n}-0123abcd`, key: `person:${brand}`, kind: 'person', brand, site: 'https://person.invalid', by: 'x', networks: ['linkedin'], state: 'succeeded', createdAt: new Date(Date.now() - 3_600_000).toISOString() } as FakeJob);
      const over = await tell({});
      assert.deepEqual([over.status, over.body['code']], [429, 'JOB_LIMIT_REACHED']);
    } finally { await engine.close(); }
  });
});

test('a person\'s own photo becomes a new waiting picture; one that cannot be used is explained in the engine\'s plain sentence', async () => {
  await withProducts(async () => {
    const engine = await fakeEngine();
    try {
      const brand = await workspace('asha');
      const versionId = `${brand}.${'1'.padStart(16, '0')}`;
      engine.posters.push({ versionId, brand, postId: 'person-01-1', planFile: 'week-01.json', versionNumber: 1, network: 'linkedin', headline: 'H', caption: 'My words', status: 'pending', createdAt: new Date().toISOString(), imageSha256: 'a'.repeat(64) } as unknown as FakePoster);
      const put = async (id: string, bytes: Uint8Array, actor = 'u1'): Promise<{ status: number; body: Record<string, unknown> }> => {
        const response = await PHOTO(new Request(`https://social.example.test/api/v1/posters/photo?externalId=asha&id=${id}`, { method: 'PUT', headers: { authorization: `Bearer ${KEY}`, 'x-social-actor': actor }, body: bytes.length > 0 ? new Uint8Array(bytes) : null }));
        return { status: response.status, body: (await response.json()) as Record<string, unknown> };
      };
      assert.equal((await put(versionId, new Uint8Array())).status, 400);
      assert.equal((await put(versionId, new Uint8Array(5 * 1024 * 1024 + 1))).status, 413);
      const small = await put(versionId, Buffer.from('small'));
      assert.deepEqual([small.status, small.body['error']], [400, 'That photo is too small. Choose one at least 400 pixels wide and high.']);
      const made = await put(versionId, Buffer.from([0xff, 0xd8, 1, 2]));
      assert.equal(made.status, 200, JSON.stringify(made.body));
      const poster = made.body['poster'] as { id: string; status: string; caption: string };
      assert.deepEqual([poster.status, poster.caption], ['pending', 'My words']);
      assert.notEqual(poster.id, versionId);
      assert.equal((await put(`${brand}x.${'1'.padStart(16, '0')}`, Buffer.from('ab'))).status, 404);
    } finally { await engine.close(); }
  });
});
