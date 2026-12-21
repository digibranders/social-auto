// A topic the customer asked for herself, asked again for another channel, shows the picture it already has instead of getting a new one drawn.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addNetworkToBatch, type NetworkWriter } from './add-network.ts';
import { composeCaption } from './content.ts';
import { CopyStage } from './copy-stage.ts';
import { customerFactsOf, saveStatement } from './customer-facts.ts';
import type { EvidenceFact } from './evidence.ts';
import { registerManualRelease } from './manual-release.ts';
import { variantTexts } from './networks.ts';
import { ReviewStore } from './review-store.ts';

process.env['SOCIAL_PUBLISHING_ENABLED'] = 'true';

const writer: NetworkWriter = async (posts, networks) => {
  const network = networks[0] as 'linkedin';
  return { variants: Object.fromEntries(posts.map((p) => [p.id, { [network]: { caption: `${network} words for ${p.id}`, hashtags: [] } }])), report: { requested: posts.length, written: posts.length, retried: 0, fallback: [] } };
};

function setup(own: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'shared-topic-'));
  const dir = join(root, 'bb-acme');
  mkdirSync(dir, { recursive: true });
  const saved = saveStatement(dir, { id: 't-1', text: 'Our Diwali box of sweets is on offer until 5 November.', by: 'owner', at: '2030-01-01T00:00:00Z' });
  assert.ok(saved);
  const customerFact = customerFactsOf(dir)[0] as EvidenceFact;
  const siteFact = { id: 'site1', text: 'We make festival sweets boxes.', status: 'usable', intent: 'claim', attribution: 'brand', source: { url: 'https://acme.example/' } } as unknown as EvidenceFact;
  const factId = own ? customerFact.id : siteFact.id;
  const post = { id: 'topic-1', date: '2099-11-10T10:00:00+05:30', painPoint: 'p', mode: 'ai', headline: 'Diwali box on offer', subline: '', caption: 'Diwali box', hashtags: ['#a'], imagePrompt: 'x', factIds: [factId], variants: { instagram: { caption: 'ig words', hashtags: ['#a'] } } };
  writeFileSync(join(dir, 'week-01.json'), JSON.stringify({ brand: 'bb-acme', timezone: '+05:30', renderMode: 'ai_v1', posts: [post] }));
  const stage = new CopyStage(dir, 'bb-acme');
  stage.open('week-01.json', [{ postId: post.id, headline: post.headline, caption: composeCaption(post as never), captions: Object.fromEntries(Object.entries(variantTexts(post as never) ?? {}).map(([n, text]) => [n, { text }])) }]);
  stage.decide('week-01.json', post.id, 'kept', 'u');
  stage.markDrawn('week-01.json');
  registerManualRelease({ brandDir: dir, siteBrand: 'bb-acme', client: 'bb-acme', site: 'https://acme.example', planFile: 'week-01.json' });
  const store = new ReviewStore(dir, 'bb-acme');
  const picture = join(root, 'p.jpg');
  writeFileSync(picture, 'a picture');
  store.addVersion({ postId: post.id, planFile: 'week-01.json', network: 'instagram', width: 1024, height: 1024, headline: post.headline, caption: 'ig words', ctaUrl: 'https://acme.example', factIds: [factId], evidence: [], imagePath: picture, validation: { accepted: true, readings: 2, defects: [], reportFile: 'r.json' }, attempts: 1, costUsd: 0.02 });
  return { root, dir, store, facts: [customerFact, siteFact], done: () => rmSync(root, { recursive: true, force: true }) };
}

test("the customer's own topic asked again for LinkedIn shows the picture it already has, with LinkedIn's own words, and nothing is drawn", async () => {
  const s = setup(true);
  try {
    const result = await addNetworkToBatch({ brandDir: s.dir, brand: 'bb-acme', planFile: 'week-01.json', network: 'linkedin', facts: s.facts, write: writer });
    const topic = result.topics[0];
    assert.equal(topic?.needsDraw, undefined, 'no new picture is asked for');
    assert.equal(topic?.versionIds?.length, 1);
    const versions = s.store.list().map((i) => i.version);
    const [instagram, linkedin] = ['instagram', 'linkedin'].map((n) => versions.find((v) => v.network === n)) as [typeof versions[number], typeof versions[number]];
    assert.equal(linkedin.imageSha256, instagram.imageSha256, 'the very same picture');
    assert.equal(linkedin.caption, 'linkedin words for topic-1', "LinkedIn's own words");
    assert.equal(linkedin.costUsd, 0);
    assert.equal(linkedin.versionId, topic?.versionIds?.[0]);
    assert.equal(linkedin.validation.accepted, true);
  } finally {
    s.done();
  }
});

test('a topic that was not the customer\'s own still gets a picture drawn for the new network, as before', async () => {
  const s = setup(false);
  try {
    const result = await addNetworkToBatch({ brandDir: s.dir, brand: 'bb-acme', planFile: 'week-01.json', network: 'linkedin', facts: s.facts, write: writer });
    assert.equal(result.topics[0]?.needsDraw, true);
    assert.equal(result.topics[0]?.versionIds, undefined);
    assert.equal(s.store.list().length, 1, 'no version was added without a picture');
  } finally {
    s.done();
  }
});
