// Topics of the week for a personal brand, as a product asks for them: the search, and the customer's own view that starts the posts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TRENDS, VIEW } from '../api/_v1/person.ts';
import { POST as workspacesPost } from '../api/_v1/workspaces.ts';
import { call, fakeEngine, KEY, withProducts, type FakeJob } from '../dev/product-test-kit.ts';

const workspace = async (externalId: string): Promise<string> => {
  const made = await call(workspacesPost, '/api/v1/workspaces', { key: KEY, json: { externalId, name: externalId } });
  return String((made.body['workspace'] as { id: string }).id);
};
const view = (json: Record<string, unknown>) => call(VIEW, '/api/v1/person/view', { json: { externalId: 'asha', ideaId: 't-0123456789', text: 'I read small changes the same day.', ...json } });

test('a search and a view reach the engine for the customer\'s own brand; the job is answered without the engine\'s own details', async () => {
  await withProducts(async () => {
    const engine = await fakeEngine();
    try {
      const brand = await workspace('asha');
      const asked = await call(TRENDS, '/api/v1/person/trends', { json: { externalId: 'asha' } });
      assert.equal(asked.status, 200, JSON.stringify(asked.body));
      assert.equal((asked.body['trends'] as { state: string }).state, 'finding');
      assert.deepEqual([engine.seen.at(-1)?.url, engine.seen.at(-1)?.brand], ['/review/person/trends', brand]);

      const said = await view({ startDate: '2027-01-04', extra: 'x' });
      assert.equal(said.status, 202, JSON.stringify(said.body));
      assert.equal((said.body['job'] as { kind: string }).kind, 'write');
      assert.deepEqual(engine.seen.at(-1)?.body, { ideaId: 't-0123456789', text: 'I read small changes the same day.', startDate: '2027-01-04' });
    } finally {
      await engine.close();
    }
  });
});

test('a view that is not whole is refused before the engine is asked, and it counts as a batch', async () => {
  await withProducts(async () => {
    const engine = await fakeEngine();
    try {
      const brand = await workspace('asha');
      for (const bad of [{ ideaId: 7 }, { text: '' }, { text: 9 }, { startDate: 'soon' }, { ideaId: '../x' }]) assert.equal((await view(bad)).status, 400, JSON.stringify(bad));
      assert.ok(!engine.seen.some((s) => s.url === '/review/person/view'));
      for (let n = 0; n < 3; n += 1) engine.jobs.push({ id: `job-p0000${n}-0123abcd`, key: `person:${brand}`, kind: 'person', brand, site: 'https://person.invalid', by: 'x', networks: ['linkedin'], state: 'succeeded', createdAt: new Date(Date.now() - 3_600_000).toISOString() } as FakeJob);
      const over = await view({});
      assert.deepEqual([over.status, over.body['code']], [429, 'JOB_LIMIT_REACHED']);
    } finally {
      await engine.close();
    }
  });
});
