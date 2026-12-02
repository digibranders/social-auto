import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GET as adsGet } from '../api/_v1/ads-connection.ts';
import { POST as workspacesPost } from '../api/_v1/workspaces.ts';
import { saveAdsConnection } from './ads.ts';
import { addFacebookPages } from './channels.ts';
import { parseKey } from './crypto.ts';
import { call, CHANNEL_KEY, OTHER_KEY, withProducts } from '../dev/product-test-kit.ts';
import { loadAds, loadChannels, saveAds, saveChannels } from './store.ts';

const ads = (key?: string, id = 'shop-1') => call(adsGet, `/api/v1/ads-connection?externalId=${id}`, key ? { key } : {});

test('a product reads whether its customer\'s ads are connected, never the login, and only for its own workspaces', async () => {
  await withProducts(async () => {
    const made = await call(workspacesPost, '/api/v1/workspaces', { json: { externalId: 'shop-1', name: 'Shop' } });
    const brand = String((made.body['workspace'] as { id: string }).id);
    assert.deepEqual((await ads()).body, { connected: false, connection: null, posting: { facebook: false } });

    const key = parseKey(CHANNEL_KEY);
    const channels = await loadChannels();
    await saveChannels(addFacebookPages(channels.file, brand, [{ id: '1000000000001', name: 'Shop Page', accessToken: 'page-token' }], key, Date.now(), '1001'), channels.etag);
    const file = await loadAds();
    await saveAds(
      saveAdsConnection(file.file, { brand, login: { id: '1001', name: 'Steve J' }, userToken: 'secret-login', adAccounts: [{ id: 'act_2203087027276104', name: 'Steve J', currency: 'INR', state: 'active' }], pages: [{ id: '1000000000001', name: 'Shop Page' }], adAccountId: 'act_2203087027276104', pageId: '1000000000001', source: 'same-as-posting' }, key, Date.now()),
      file.etag,
    );
    const answer = await ads();
    assert.equal(answer.status, 200);
    assert.equal(answer.body['connected'], true);
    assert.deepEqual(answer.body['posting'], { facebook: true });
    const connection = answer.body['connection'] as Record<string, unknown>;
    assert.equal(connection['adAccountName'], 'Steve J');
    assert.equal(connection['source'], 'same-as-posting');
    assert.equal(JSON.stringify(answer.body).includes('secret-login'), false);
    assert.equal(JSON.stringify(answer.body).includes('"token"'), false);

    const other = await ads(OTHER_KEY);
    assert.equal(other.status, 404);
    assert.equal(other.body['code'], 'WORKSPACE_NOT_FOUND');
    assert.equal((await ads(undefined, 'nobody')).status, 404);
    assert.equal((await call(adsGet, '/api/v1/ads-connection?externalId=shop-1', { key: null })).status, 401);
  });
});
