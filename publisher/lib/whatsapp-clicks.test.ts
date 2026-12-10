/** "Count clicks" on a template's website button: the address Meta gets, the code each person gets, the public redirect, and the numbers. */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, mock, test } from 'node:test';

process.env['EDIT_SECRET'] = 'edit-secret';
process.env['CHANNEL_KEY'] = '07'.repeat(32);
process.env['PUBLIC_ORIGIN'] = 'https://social.example/publisher';
delete process.env['WHATSAPP_GRAPH_URL'];

const { GET: follow, HEAD: peek, resetClickLimits } = await import('../api/_public/whatsapp-click.ts');
const { matchRoute } = await import('../server/routes.ts');
const { saveWhatsAppNumbers, loadWhatsAppClicks } = await import('./store.ts');
const { encrypt } = await import('./crypto.ts');
const { addGroup, createSequence, createTemplate, EMPTY_CRM, parseCrmFile, setTemplateStatus, sequenceReport } = await import('./whatsapp-crm.ts');
const { addClickSends, clickBase, EMPTY_CLICKS, MAX_CLICK_SENDS } = await import('./whatsapp-clicks.ts');
const { linkClicks } = await import('./whatsapp-click-store.ts');
const { forMeta, sendTemplate, readMetaTemplate, submitTemplate } = await import('./whatsapp.ts');
const { slotsOf } = await import('./whatsapp-template-shape.ts');

const NOW = Date.parse('2026-12-10T10:00:00.000Z');
const CONFIG = { phoneNumberId: '111222333', token: 'TOKEN', wabaId: '999000111' };
const BASE = 'https://social.example/publisher/api/click?c=';
const TARGET = 'https://shop.example/sale?x=1';
const PHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148';

let dir = '';
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'whatsapp-clicks-'));
  process.env['LOCAL_STORE_DIR'] = dir;
  await saveWhatsAppNumbers({ numbers: [{ brand: 'shop', phoneNumberId: '111222333', wabaId: '999000111', token: encrypt('TOKEN', Buffer.from('07'.repeat(32), 'hex')) }] }, null);
});
after(async () => {
  delete process.env['LOCAL_STORE_DIR'];
  await rm(dir, { recursive: true, force: true });
});
beforeEach(() => resetClickLimits());

const make = (cta: Record<string, unknown>) => createTemplate(EMPTY_CRM, { name: 'sale', body: 'Hello.', examples: [], ctas: [{ type: 'url', text: 'Shop', url: TARGET, ...cta }] } as never, NOW);

const withPublicOrigin = <T>(value: string | undefined, run: () => T): T => {
  const before = process.env['PUBLIC_ORIGIN'];
  if (value === undefined) delete process.env['PUBLIC_ORIGIN'];
  else process.env['PUBLIC_ORIGIN'] = value;
  try {
    return run();
  } finally {
    process.env['PUBLIC_ORIGIN'] = before;
  }
};

/** Sends the tracked template once and gives back the code that person got. */
async function sendOne(template: ReturnType<typeof make>['template'], id: string): Promise<{ code: string; components: Record<string, unknown>[] }> {
  let components: Record<string, unknown>[] = [];
  const meta = mock.method(globalThis, 'fetch', async (_url: string | URL | Request, init?: RequestInit) => {
    components = (JSON.parse(String(init?.body)) as { template: { components: Record<string, unknown>[] } }).template.components;
    return Response.json({ messages: [{ id }] });
  });
  try {
    await sendTemplate(CONFIG, '919800000001', template.name, 'en', [], template);
  } finally {
    meta.mock.restore();
  }
  const button = components.find((c) => c['type'] === 'button') as { parameters: { text: string }[] };
  return { code: button.parameters[0]!.text, components };
}

const request = (code: string, headers: Record<string, string> = {}, method = 'GET', address = '203.0.113.5'): Request =>
  new Request(`https://x/api/click?c=${code}`, { method, headers: { 'user-agent': PHONE_UA, 'x-real-ip': address, ...headers } });

test('the public address comes from PUBLIC_ORIGIN, https only (plain http only on this machine), and nothing is offered without it', () => {
  assert.equal(clickBase(), BASE);
  assert.equal(withPublicOrigin(undefined, () => clickBase()), null);
  assert.equal(withPublicOrigin('http://social.example', () => clickBase()), null);
  assert.equal(withPublicOrigin('nonsense', () => clickBase()), null);
  assert.equal(withPublicOrigin('http://127.0.0.1:4131', () => clickBase()), 'http://127.0.0.1:4131/api/click?c=');
});

test('count clicks is kept on a website button with one fixed https address, and refused otherwise', () => {
  const made = make({ track: true });
  assert.deepEqual(made.template.ctas, [{ type: 'url', text: 'Shop', url: TARGET, track: true }]);
  assert.deepEqual(parseCrmFile(JSON.parse(JSON.stringify(made.crm))).templates[0]!.ctas, made.template.ctas);
  assert.deepEqual(make({}).template.ctas, [{ type: 'url', text: 'Shop', url: TARGET }]);
  assert.equal(slotsOf(made.template).length, 0, 'nobody types a value for it');
  assert.throws(() => make({ track: true, url: 'http://shop.example/a' }), /https/);
  assert.throws(() => make({ track: true, url: 'https://user:pw@shop.example/a' }), /https/);
  assert.throws(() => make({ track: true, url: 'https://shop.example/{{1}}', example: 'a' }), /same for everyone/);
  assert.throws(() => make({ track: true, url: `${BASE}abc` }), /own address/);
  assert.throws(() => withPublicOrigin(undefined, () => make({ track: true })), /not set up/);
});

test('Meta gets our address ending in {{1}}, never the shop address', async () => {
  const { template } = make({ track: true });
  assert.deepEqual(forMeta(template).ctas, [{ type: 'url', text: 'Shop', url: `${BASE}{{1}}`, example: 'example' }]);
  let sent = '';
  const meta = mock.method(globalThis, 'fetch', async (_url: string | URL | Request, init?: RequestInit) => {
    sent = String(init?.body);
    return Response.json({ id: '1', status: 'PENDING' });
  });
  try {
    await submitTemplate(CONFIG, template);
  } finally {
    meta.mock.restore();
  }
  assert.ok(sent.includes(`${BASE}{{1}}`));
  assert.ok(!sent.includes('shop.example'));
});

test('a copy read back from Meta that points at our address cannot be sent, because its real address is not known', () => {
  const read = readMetaTemplate({ name: 'sale', language: 'en', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hi' }, { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Shop', url: `${BASE}{{1}}` }] }] });
  assert.match(read?.unsendable ?? '', /real address/);
});

test('each send gets its own long code at the button position, and the code opens the saved address', async () => {
  const { template } = createTemplate(EMPTY_CRM, { name: 'sale', body: 'Hello.', examples: [], buttons: ['Yes'], ctas: [{ type: 'url', text: 'Shop', url: TARGET, track: true }] } as never, NOW);
  const one = await sendOne(template, 'wamid.1');
  const two = await sendOne(template, 'wamid.2');
  assert.match(one.code, /^[A-Za-z0-9_-]{30}$/);
  assert.notEqual(one.code, two.code);
  assert.deepEqual(one.components, [{ type: 'button', sub_type: 'url', index: '1', parameters: [{ type: 'text', text: one.code }] }]);

  const answer = await follow(request(`${one.code}&url=https://evil.example&c=zzz`));
  assert.equal(answer.status, 302);
  assert.equal(answer.headers.get('location'), TARGET);
  assert.equal(answer.headers.get('cache-control'), 'no-store');
  assert.equal(answer.headers.get('referrer-policy'), 'no-referrer');
  assert.deepEqual([...(await linkClicks('shop')).keys()], ['wamid.1']);

  const stored = await readFile(join(dir, 'whatsapp-clicks-shop.json'), 'utf8');
  assert.ok(!stored.includes('919800000001'), 'no phone number is kept with the links');
});

test('link previews, crawlers, HEAD and prefetches are sent on but not counted; a second click changes nothing', async () => {
  const { template } = make({ track: true });
  const { code } = await sendOne(template, 'wamid.bots');
  const counted = async (): Promise<boolean> => (await linkClicks('shop')).has('wamid.bots');
  const notPeople: Record<string, string>[] = [
    { 'user-agent': 'WhatsApp/2.23.20.0 A' },
    { 'user-agent': 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)' },
    { 'user-agent': 'meta-externalagent/1.1' },
    { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)' },
    { 'user-agent': '' },
    { 'sec-purpose': 'prefetch' },
  ];
  for (const headers of notPeople) {
    assert.equal((await follow(request(code, headers))).status, 302);
  }
  assert.equal((await peek(request(code, {}, 'HEAD'))).status, 302);
  assert.equal(await counted(), false);
  // A CUBOT phone is a person, not a bot.
  await follow(request(code, { 'user-agent': 'Mozilla/5.0 (Linux; Android 14; CUBOT NOTE 21) Chrome/130 Mobile Safari/537.36' }));
  assert.equal(await counted(), true);
  const first = (await loadWhatsAppClicks('shop')).file;
  await follow(request(code));
  assert.deepEqual((await loadWhatsAppClicks('shop')).file, first);
});

test('a code that was never given goes nowhere; the sample code Meta may open says so', async () => {
  const { template } = make({ track: true });
  const { code } = await sendOne(template, 'wamid.x');
  const flipped = `${code.slice(0, 8)}AAAAAA${code.slice(14)}`;
  for (const wrong of ['', 'abc', 'a'.repeat(30), flipped, 'https://evil.example']) {
    const answer = await follow(request(wrong));
    assert.equal(answer.status, 404, wrong);
    assert.equal(answer.headers.get('location'), null);
  }
  const sample = await follow(request('example'));
  assert.equal(sample.status, 200);
  assert.equal(sample.headers.get('location'), null);
});

test('guessing is slowed down for one address without stopping others', async () => {
  const { template } = make({ track: true });
  const { code } = await sendOne(template, 'wamid.rate');
  for (let i = 0; i < 30; i++) assert.equal((await follow(request('a'.repeat(30)))).status, 404);
  assert.equal((await follow(request(code))).status, 429);
  assert.equal((await follow(request(code, {}, 'GET', '198.51.100.9'))).status, 302);
});

test('one address cannot call without end even with a real code', async () => {
  const { template } = make({ track: true });
  const { code } = await sendOne(template, 'wamid.flood');
  for (let i = 0; i < 300; i++) await follow(request(code));
  assert.equal((await follow(request(code))).status, 429);
});

test('the kept sends are bounded, and a link older than the kept ones still opens', async () => {
  const sends = Array.from({ length: MAX_CLICK_SENDS + 5 }, (_, i) => ({ k: `k${i}`, u: 'r', at: NOW }));
  assert.equal(addClickSends(EMPTY_CLICKS, sends, NOW).sends.length, MAX_CLICK_SENDS);
  assert.equal(addClickSends({ ...EMPTY_CLICKS, sends: [{ k: 'old', u: 'r', at: NOW - 181 * 86_400_000 }] }, [], NOW).sends.length, 0);

  const { template } = make({ track: true });
  const { code } = await sendOne(template, 'wamid.old');
  const forgotten = `${code.slice(0, 14)}${'A'.repeat(16)}`;
  assert.equal((await follow(request(forgotten))).headers.get('location'), TARGET);
});

test('a sequence step counts a link click as Clicked, as it does a quick reply tap', () => {
  const made = make({ track: true });
  const seq = createSequence(setTemplateStatus(addGroup(made.crm, 'all'), made.template.id, 'approved'), { name: 'a', trigger: 'group', group: 'all', steps: [{ templateId: made.template.id, delayHours: 0, params: [] }] } as never, NOW);
  const crm = { ...seq.crm, sequenceLog: [{ sequenceId: seq.sequence.id, contactId: 'c1', phone: '919800000001', step: 0, at: new Date(NOW).toISOString(), messageId: 'wamid.s' }] };
  const report = sequenceReport(crm, seq.sequence.id, new Map(), [], new Map([['wamid.s', new Date(NOW + 60_000).toISOString()]]));
  assert.equal(report.steps[0]!.clicked, 1);
  assert.equal(report.series.reduce((sum, point) => sum + point.clicked, 0), 1);
});

test('the redirect is a public GET and HEAD address', () => {
  assert.equal(matchRoute('GET', '/api/click').kind, 'ok');
  assert.equal(matchRoute('HEAD', '/api/click').kind, 'ok');
});
