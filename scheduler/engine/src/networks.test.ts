import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captionTarget } from './planner.ts';
import { captionRulesView, COMPOSITION_BY_NETWORK, composeVariant, NETWORK_RULES, NETWORKS, pictureGroups, recommendedLengthText, SQUARE_SHAPE, variantTexts, type PostVariants } from './networks.ts';

const v = (caption: string, hashtags: string[] = []) => ({ caption, hashtags });

test('every network a post is written for gets its own picture: square and portrait ones first, in network order, the wide LinkedIn one last', () => {
  const posts = [
    { id: 'p1', variants: { instagram: v('a'), facebook: v('b'), linkedin: v('c'), google: v('d') } as PostVariants },
    { id: 'p2', variants: { linkedin: v('only linkedin') } as PostVariants },
    { id: 'p3', variants: { instagram: v('only instagram') } as PostVariants },
  ];
  const groups = pictureGroups(posts);
  assert.deepEqual(groups.map((g) => g.networks), [['instagram'], ['facebook'], ['google'], ['linkedin']]);
  assert.deepEqual(groups.map((g) => g.shape.shape), ['portrait', 'square', 'square', 'wide']);
  assert.deepEqual(groups[0]?.postIds.sort(), ['p1', 'p3']);
  assert.deepEqual(groups[1]?.postIds, ['p1'], 'p1 is the only post written for Facebook');
  assert.deepEqual(groups[2]?.postIds, ['p1']);
  assert.deepEqual(groups[3]?.postIds.sort(), ['p1', 'p2']);
  assert.deepEqual(groups[3]?.shape, NETWORK_RULES.linkedin.picture);
});

test('a post with no network captions needs the square picture only, as before networks existed', () => {
  const groups = pictureGroups([{ id: 'p1' }, { id: 'p2', variants: {} }]);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0]?.shape, SQUARE_SHAPE);
  assert.deepEqual(groups[0]?.networks, []);
  assert.deepEqual(groups[0]?.postIds, ['p1', 'p2']);
  assert.deepEqual(pictureGroups([]), []);
});

test('a network caption is its words, then its hashtags; a network with none shows no hashtag line', () => {
  assert.equal(composeVariant(v('Words.', ['#a', '#b'])), 'Words.\n\n#a #b');
  assert.equal(composeVariant(v('Words.')), 'Words.');
  assert.equal(variantTexts({}), undefined);
  assert.deepEqual(variantTexts({ variants: { google: v('Plain.') } }), { google: 'Plain.' });
});

test('each network has a length worth aiming for inside its limit, a cut-off inside that, and the page is told all of it', () => {
  for (const network of NETWORKS) {
    const r = NETWORK_RULES[network];
    assert.ok(r.recommended.min > 0 && r.recommended.min < r.recommended.max, `${network}: a range`);
    assert.ok(r.recommended.max <= r.maxCaption, `${network}: aim for less than the most`);
    assert.ok(r.visibleChars > 0 && r.visibleChars < r.recommended.max, `${network}: what is seen first is shorter than the whole`);
  }
  assert.equal(recommendedLengthText('instagram'), '80 to 120 words');
  assert.equal(recommendedLengthText('facebook'), '150 to 300 words');
  assert.equal(recommendedLengthText('linkedin'), '150 to 300 words');
  assert.equal(recommendedLengthText('google'), 'about 150 to 300 characters');
  // The shorter channels are held to a shorter most than LinkedIn.
  assert.ok(NETWORK_RULES.instagram.maxCaption < NETWORK_RULES.linkedin.maxCaption);
  assert.deepEqual(captionRulesView().google, { maxCaption: 1000, recommendedMin: 150, recommendedMax: 300, visibleChars: 100, maxHashtags: 0 });
  assert.deepEqual(captionRulesView().instagram.wordsMin, 80);
  assert.deepEqual([captionRulesView().linkedin.wordsMin, captionRulesView().linkedin.wordsMax, captionRulesView().facebook.wordsMin, captionRulesView().facebook.wordsMax], [150, 300, 150, 300]);
  assert.deepEqual(Object.keys(captionRulesView()), [...NETWORKS]);
});

test('the main caption, which is Instagram\'s, is asked for inside Instagram\'s word range, whatever the facts', () => {
  const words = NETWORK_RULES.instagram.words as { min: number; max: number };
  assert.deepEqual(words, { min: 80, max: 120 });
  for (const facts of [1, 2, 3]) assert.equal(captionTarget(facts), '80 to 120 words');
});

test('the Google picture is asked for a concrete, believable scene, not a plain stock one', () => {
  assert.doesNotMatch(COMPOSITION_BY_NETWORK.google, /plain|simply/i);
  assert.match(COMPOSITION_BY_NETWORK.google, /concrete/i);
  assert.match(COMPOSITION_BY_NETWORK.google, /different scene from the social pictures/);
});

import { restrictToConnected } from './networks.ts';

test('a post the customer asked for herself is drawn once for all its networks; other posts keep a picture per network', () => {
  const v = { caption: 'c', hashtags: [] };
  const own = { id: 'topic', variants: { instagram: v, linkedin: v } };
  const planned = { id: 'planned', variants: { instagram: v, linkedin: v } };
  const groups = pictureGroups([own, planned], { shared: new Set(['topic']) });
  assert.deepEqual(groups.map((g) => [g.networks.join('+'), g.shape.shape, g.postIds.join(',')]), [['instagram+linkedin', 'square', 'topic'], ['instagram', 'portrait', 'planned'], ['linkedin', 'wide', 'planned']]);
  assert.deepEqual(pictureGroups([{ id: 'one', variants: { instagram: v } }], { shared: new Set(['one']) }).map((g) => g.networks), [['instagram']], 'one network needs no sharing');
});

test('a shared group loses only the networks that are not connected, and a single-network group is dropped as before', () => {
  const groups = [
    { networks: ['instagram', 'linkedin'] as Array<'instagram' | 'linkedin'>, shape: SQUARE_SHAPE, postIds: ['t'] },
    { networks: ['linkedin'] as Array<'instagram' | 'linkedin'>, shape: SQUARE_SHAPE, postIds: ['p'] },
    { networks: [] as Array<'instagram' | 'linkedin'>, shape: SQUARE_SHAPE, postIds: ['plain'] },
  ];
  assert.deepEqual(restrictToConnected(groups, new Set(['instagram'])).map((g) => [g.networks.join('+'), g.postIds[0]]), [['instagram', 't'], ['', 'plain']]);
  assert.equal(restrictToConnected(groups, null).length, 3);
  assert.equal(restrictToConnected(groups, new Set()).length, 1, 'nothing connected: only the unplaced picture remains');
});
