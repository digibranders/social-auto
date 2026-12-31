import { isSignedIn } from './security.js';

export type Platform = 'facebook' | 'linkedin' | 'instagram' | 'google';
export type Outcome = 'connected' | 'denied' | 'failed' | 'expired' | 'nolocation' | 'nopage' | 'noaccount' | 'inuse';

/** Why a connection failed, as a product is told it in `reason`. The other outcomes need no reason. */
const REASON: Partial<Record<Outcome, string>> = { expired: 'EXPIRED', nolocation: 'NO_LOCATION', nopage: 'NO_PAGE', noaccount: 'NO_ACCOUNT', inuse: 'ACCOUNT_IN_USE' };

const NAME: Record<Platform, string> = { facebook: 'Facebook', linkedin: 'LinkedIn', instagram: 'Instagram', google: 'Google Business listing' };

/** What helps a person who got stuck on Meta's screens, which give no reason of their own. */
const META_TIP: Partial<Record<Platform, string>> = {
  instagram:
    'When Meta asks how to log in, choose "Continue with Instagram". If your browser is already logged in to Facebook, Meta may skip that choice, so try again in a private window. If Meta says "App not active" or "Could not connect", tell the person who sent you the link: your account may still need to be added.',
  facebook: 'When Meta asks how to log in, choose "Continue with Facebook". If Meta says "App not active" or "Could not connect", tell the person who sent you the link: your account may still need to be added.',
};

const sentences = (...parts: (string | undefined)[]): string => parts.filter(Boolean).join(' ');

function messageFor(platform: Platform, outcome: Outcome): { title: string; body: string } {
  const name = NAME[platform];
  switch (outcome) {
    case 'connected':
      return { title: 'You are connected', body: `Thank you. Your ${name} is now linked, and posts will appear there. You can close this page.` };
    case 'denied':
      return { title: 'Nothing was connected', body: 'You chose not to allow it, so nothing was linked. If that was a mistake, open the link again and press Allow.' };
    case 'expired':
      return { title: 'This link has run out of time', body: 'Please open the link you were sent again and press Allow. If it keeps failing, tell the person who sent it.' };
    case 'nolocation':
      return { title: 'No business listing found', body: 'That Google account does not manage a business listing. Please open the link again and sign in with the account that manages it. If it keeps failing, tell the person who sent it.' };
    case 'nopage':
      return { title: 'No Facebook Page was chosen', body: 'Facebook only lets us post to a Page, not to a personal profile. Please open the link again and tick the Page you manage. If you do not have one yet, make it on Facebook first.' };
    case 'noaccount':
      return { title: 'No business account was chosen', body: 'Instagram only lets us post to a Business or Creator account. Please switch your account to a professional one in Instagram, then open the link again and choose it.' };
    case 'inuse':
      return { title: 'That account is already connected', body: `This ${name} is already connected somewhere else, so we did not change anything. Go back and choose whether to move it, or connect a different account.` };
    case 'failed':
      return { title: 'That did not work', body: sentences('The connection could not be completed. Please open the link again and press Allow.', META_TIP[platform], 'If it keeps failing, tell the person who sent it.') };
  }
}

/**
 * Where a person lands after Facebook, Instagram or LinkedIn sends them back. A person sent by a product returns to that
 * product's page, which shows the result itself. A signed-in team member returns to the dashboard. Anyone else
 * (a client with no login) sees a plain thank-you page.
 */
export function finishConnect(options: {
  request: Request;
  platform: Platform;
  outcome: Outcome;
  clearCookie: string;
  brand?: string;
  returnUrl?: string | null;
  /** With `inuse`: the customer's other brand that holds the account (never set for someone else's). */
  heldBy?: string;
  /** More cookies to set besides `clearCookie`. */
  extraCookies?: readonly string[];
}): Response {
  const { request, platform, outcome } = options;
  const headers = new Headers({ 'Cache-Control': 'no-store' });
  headers.append('Set-Cookie', options.clearCookie);
  for (const cookie of options.extraCookies ?? []) headers.append('Set-Cookie', cookie);
  if (options.returnUrl) {
    const back = new URL(options.returnUrl);
    // A product only knows connected, denied or failed; why it failed rides along as `reason` for a product that wants to say so.
    const reason = REASON[outcome];
    back.searchParams.set('social', reason ? 'failed' : outcome);
    back.searchParams.set('channel', platform);
    if (reason) back.searchParams.set('reason', reason);
    if (outcome === 'inuse' && options.heldBy) back.searchParams.set('heldBy', options.heldBy);
    headers.set('Location', back.toString());
    return new Response(null, { status: 302, headers });
  }
  if (isSignedIn(request, process.env['SESSION_SECRET'], Date.now())) {
    const where = options.brand ? `#/client/${options.brand}/channels` : '';
    headers.set('Location', new URL(`/?${platform}=${outcome}${where}`, request.url).toString());
    return new Response(null, { status: 302, headers });
  }
  const { title, body } = messageFor(platform, outcome);
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex, nofollow" />
    <meta name="color-scheme" content="light dark" />
    <title>${title}</title>
    <link rel="stylesheet" href="/styles.css" />
  </head>
  <body class="login-page">
    <main class="login">
      <h1>${title}</h1>
      <p class="muted">${body}</p>
    </main>
  </body>
</html>
`;
  headers.set('Content-Type', 'text/html; charset=utf-8');
  return new Response(html, { status: outcome === 'connected' || outcome === 'denied' ? 200 : 400, headers });
}

const escapeHtml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/**
 * A redirect answered to a plain form post, turned into a small page that moves the person on. Every page of this site is sent with `form-action 'self'`, and
 * Chrome applies that rule to where a form post is sent on to: a redirect from a form post to another site (a product's own address) is blocked, with a
 * "Sending form data ... violates form-action" error, and the person is left on the form. A page that moves on by itself is not a form submission, so it is not
 * stopped. The cookies the redirect carried are kept; any answer that is not a redirect to a web address is returned as it was.
 */
export function viaPage(response: Response): Response {
  const to = response.headers.get('Location');
  if (response.status < 300 || response.status >= 400 || !to) return response;
  let target: URL;
  try {
    target = new URL(to);
  } catch {
    return response;
  }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return response;
  const address = escapeHtml(target.toString());
  const headers = new Headers(response.headers);
  headers.delete('Location');
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  const page = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex, nofollow" />
    <meta name="color-scheme" content="light dark" />
    <meta http-equiv="refresh" content="0;url=${address}" />
    <title>Taking you back</title>
    <link rel="stylesheet" href="/styles.css" />
  </head>
  <body class="login-page">
    <main class="login">
      <h1>Taking you back</h1>
      <p class="muted">One moment. If nothing happens, <a href="${address}">continue here</a>.</p>
    </main>
  </body>
</html>
`;
  return new Response(page, { status: 200, headers });
}
