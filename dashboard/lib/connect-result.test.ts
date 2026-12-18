import assert from 'node:assert/strict';
import { test } from 'node:test';
import { finishConnect, viaPage } from './connect-result.ts';

const request = new Request('http://localhost:4010/api/facebook-callback');

test('a person sent by a product goes back to it, and expiry is reported as a failure', () => {
  const response = finishConnect({ request, platform: 'facebook', outcome: 'expired', clearCookie: 'c=; Max-Age=0', returnUrl: 'http://localhost:3198/social' });
  assert.equal(response.status, 302);
  const back = new URL(response.headers.get('location') as string);
  assert.equal(back.origin + back.pathname, 'http://localhost:3198/social');
  assert.equal(back.searchParams.get('social'), 'failed');
  assert.equal(back.searchParams.get('channel'), 'facebook');
  assert.equal(response.headers.get('set-cookie'), 'c=; Max-Age=0');
});

test('a person with no login and no return address sees a plain page naming the platform', async () => {
  const done = finishConnect({ request, platform: 'facebook', outcome: 'connected', clearCookie: 'c=' });
  assert.equal(done.status, 200);
  assert.match(await done.text(), /Your Facebook is now linked/);
  const lost = finishConnect({ request, platform: 'linkedin', outcome: 'failed', clearCookie: 'c=' });
  assert.equal(lost.status, 400);
});

test('a client connecting Google sees its own wording, and a missing listing explains what to do', async () => {
  const done = finishConnect({ request, platform: 'google', outcome: 'connected', clearCookie: 'c=' });
  assert.equal(done.status, 200);
  assert.match(await done.text(), /Your Google Business listing is now linked/);
  const none = finishConnect({ request, platform: 'google', outcome: 'nolocation', clearCookie: 'c=' });
  assert.equal(none.status, 400);
  assert.match(await none.text(), /does not manage a business listing/);
});

test('a product is told why a connection failed, and more than one cookie can be set', () => {
  const expired = finishConnect({ request, platform: 'google', outcome: 'expired', clearCookie: 'a=; Max-Age=0', extraCookies: ['b=1'], returnUrl: 'http://localhost:3198/social' });
  assert.equal(new URL(expired.headers.get('location') as string).searchParams.get('reason'), 'EXPIRED');
  assert.deepEqual(expired.headers.getSetCookie(), ['a=; Max-Age=0', 'b=1']);
  const none = finishConnect({ request, platform: 'google', outcome: 'nolocation', clearCookie: 'a=', returnUrl: 'http://localhost:3198/social' });
  assert.equal(new URL(none.headers.get('location') as string).searchParams.get('reason'), 'NO_LOCATION');
  const fine = finishConnect({ request, platform: 'google', outcome: 'connected', clearCookie: 'a=', returnUrl: 'http://localhost:3198/social' });
  assert.equal(new URL(fine.headers.get('location') as string).searchParams.has('reason'), false);
});

test('a client whose Instagram or Facebook connection failed is told which Meta choice to make and what to do when Meta gives no reason', async () => {
  const instagram = await finishConnect({ request, platform: 'instagram', outcome: 'failed', clearCookie: 'c=' }).text();
  assert.match(instagram, /Continue with Instagram/);
  assert.match(instagram, /private window/);
  assert.match(instagram, /App not active/);
  const facebook = await finishConnect({ request, platform: 'facebook', outcome: 'failed', clearCookie: 'c=' }).text();
  assert.match(facebook, /Continue with Facebook/);
  assert.doesNotMatch(facebook, /private window/);
  // LinkedIn and Google have no Meta screens, so their wording is unchanged.
  const linkedin = await finishConnect({ request, platform: 'linkedin', outcome: 'failed', clearCookie: 'c=' }).text();
  assert.doesNotMatch(linkedin, /Meta/);
});

test('a redirect to a product after a form post becomes a page that moves on, keeping the cookies', async () => {
  const redirect = finishConnect({ request: new Request('https://dash.example/api/google/choose', { method: 'POST' }), platform: 'google', outcome: 'connected', clearCookie: 'pick=; Max-Age=0', extraCookies: ['done=1; Path=/'], returnUrl: 'https://app.brandbasket.in/social?x=1&y="2"' });
  assert.equal(redirect.status, 302);
  const page = viaPage(redirect);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('location'), null);
  assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.deepEqual(page.headers.getSetCookie(), ['pick=; Max-Age=0', 'done=1; Path=/']);
  const html = await page.text();
  assert.match(html, /<meta http-equiv="refresh" content="0;url=https:\/\/app\.brandbasket\.in\/social\?x=1&amp;y=%222%22&amp;social=connected&amp;channel=google"/);
  assert.match(html, /<a href="https:\/\/app\.brandbasket\.in\/social\?x=1&amp;y=%222%22&amp;social=connected&amp;channel=google">continue here<\/a>/);
  assert.doesNotMatch(html, /<script/);
});

test('only a redirect to a web address is turned into a page; everything else is left as it was', async () => {
  const plain = new Response('nope', { status: 403 });
  assert.equal(viaPage(plain), plain);
  const noWhere = new Response(null, { status: 302 });
  assert.equal(viaPage(noWhere), noWhere);
  const script = new Response(null, { status: 302, headers: { Location: 'javascript:alert(1)' } });
  assert.equal(viaPage(script), script);
  const relative = new Response(null, { status: 302, headers: { Location: '/relative' } });
  assert.equal(viaPage(relative), relative);
});
