import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { NetBlocked, isPublicIp, safeFetch, testLoopbackEnabled, type NetDeps, type Transport } from './whatsapp-net.ts';

const PUBLIC = '93.184.216.34';

const never: Transport = async () => {
  throw new Error('the network must not be touched');
};
const deps = (over: Partial<NetDeps> = {}): NetDeps => ({ resolve: async () => [PUBLIC], transport: never, allowLoopback: false, timeoutMs: 8000, maxBytes: 65_536, ...over });
const get = (url: string, over: Partial<NetDeps> = {}) => safeFetch({ method: 'GET', url, headers: {} }, deps(over));

test('the list of addresses that are not public covers private, loopback, link-local, carrier-grade, metadata and reserved ranges', () => {
  const blocked = [
    '0.0.0.0', '10.0.0.1', '10.255.255.255', '100.64.0.1', '100.127.255.255', '127.0.0.1', '127.255.255.254', '169.254.169.254', '172.16.0.1', '172.31.255.255',
    '192.0.0.1', '192.0.2.5', '192.168.1.1', '198.18.0.1', '198.19.255.255', '198.51.100.1', '203.0.113.9', '224.0.0.1', '239.1.1.1', '240.0.0.1', '255.255.255.255',
    '::', '::1', '::ffff:127.0.0.1', '::ffff:10.1.2.3', '::ffff:7f00:1', '::127.0.0.1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fec0::1', 'ff02::1', '64:ff9b::7f00:1',
    '2001:db8::1', '2001::1', '2002:7f00:1::1', '2002:0a00:0001::', '100::1', 'fd00:ec2::254',
  ];
  for (const ip of blocked) assert.equal(isPublicIp(ip), false, ip);
  for (const ip of ['93.184.216.34', '8.8.8.8', '1.1.1.1', '172.15.0.1', '172.32.0.1', '100.63.255.255', '100.128.0.1', '169.253.1.1', '198.17.0.1', '198.20.0.1', '2606:4700:4700::1111', '2a00:1450:4009:81f::200e', '2002:0808:0808::1']) assert.equal(isPublicIp(ip), true, ip);
  assert.equal(isPublicIp('not an address'), false);
  assert.equal(isPublicIp('::ffff:8.8.8.8'), true, 'an IPv4 address in IPv6 clothes is judged as the IPv4 address');
});

test('addresses that are refused before any lookup or connection', async () => {
  const refused = [
    'http://example.com/a', 'ftp://example.com/', 'https://127.0.0.1/', 'https://10.0.0.5/x', 'https://169.254.169.254/latest/meta-data/', 'https://[::1]/', 'https://[::ffff:127.0.0.1]/',
    'https://[fd00::1]/', 'https://100.64.0.1/', 'https://localhost/', 'https://LOCALHOST./', 'https://api.localhost/', 'https://user:pass@example.com/', 'https://user@example.com/',
    'https://example.com:8443/', 'https://example.com:80/', 'https://2130706433/', 'https://0x7f.1/', 'https://017700000001/', 'https://0/', 'not a url', '', 'https://',
  ];
  let looked = 0;
  for (const url of refused) {
    await assert.rejects(get(url, { resolve: async () => { looked++; return [PUBLIC]; } }), (error: unknown) => error instanceof NetBlocked, url);
  }
  assert.equal(looked, 0, 'a name is not even looked up when the address itself is already refused');
});

test('a name that resolves to a private address is refused, also when only one of its answers is private', async () => {
  await assert.rejects(get('https://metadata.example.com/', { resolve: async () => ['169.254.169.254'] }), NetBlocked);
  await assert.rejects(get('https://sneaky.example.com/', { resolve: async () => ['10.0.0.8'] }), NetBlocked);
  await assert.rejects(get('https://mixed.example.com/', { resolve: async () => [PUBLIC, '127.0.0.1'] }), NetBlocked);
  await assert.rejects(get('https://six.example.com/', { resolve: async () => ['::1'] }), NetBlocked);
  await assert.rejects(get('https://none.example.com/', { resolve: async () => [] }), NetBlocked);
  await assert.rejects(get('https://gone.example.com/', { resolve: async () => { throw new Error('ENOTFOUND'); } }), (e: unknown) => e instanceof NetBlocked && !/ENOTFOUND|gone\.example/.test(e.message));
});

test('a good address is reached at the IP that was checked, with the name in the Host header, and nothing else is looked up', async () => {
  const seen: Array<{ ip: string; port: number; host: string; tls: boolean; headers: Record<string, string>; path: string; body: string | undefined }> = [];
  let lookups = 0;
  const transport: Transport = async (target, request) => {
    seen.push({ ip: target.ip, port: target.port, host: target.host, tls: target.tls, headers: request.headers, path: target.path, body: request.body });
    return { status: 200, contentType: 'application/json', text: '{"ok":true}', truncated: false };
  };
  const answer = await safeFetch({ method: 'POST', url: 'https://api.example.com/v1/items?x=1&y=a%20b', headers: { Authorization: 'Bearer SECRET' }, body: '{"a":1}' }, deps({ transport, resolve: async () => { lookups++; return [PUBLIC]; } }));
  assert.equal(answer.status, 200);
  assert.equal(lookups, 1);
  assert.equal(seen.length, 1);
  assert.deepEqual({ ip: seen[0]?.ip, port: seen[0]?.port, host: seen[0]?.host, tls: seen[0]?.tls, path: seen[0]?.path }, { ip: PUBLIC, port: 443, host: 'api.example.com', tls: true, path: '/v1/items?x=1&y=a%20b' });
  assert.equal(seen[0]?.headers['Authorization'], 'Bearer SECRET');
  assert.equal(seen[0]?.body, '{"a":1}');
});

test('a redirect is handed back as it is and never followed', async () => {
  let calls = 0;
  const transport: Transport = async () => {
    calls++;
    return { status: 302, contentType: '', text: '', truncated: false, location: 'https://127.0.0.1/admin' } as never;
  };
  const answer = await safeFetch({ method: 'GET', url: 'https://api.example.com/', headers: {} }, deps({ transport }));
  assert.equal(answer.status, 302);
  assert.equal(calls, 1);
});

test('an error never carries the address, the query or a header', async () => {
  const transport: Transport = async () => {
    throw new Error('connect ECONNREFUSED 93.184.216.34:443 for https://api.example.com/x?token=SECRET');
  };
  await assert.rejects(safeFetch({ method: 'GET', url: 'https://api.example.com/x?token=SECRET', headers: { Authorization: 'Bearer SECRET' } }, deps({ transport })), (e: unknown) => e instanceof NetBlocked && !/SECRET|example|93\.184/.test(e.message));
});

test('the loopback allowance for tests only works with NODE_ENV=test and the explicit flag', () => {
  assert.equal(testLoopbackEnabled({ NODE_ENV: 'test', WHATSAPP_HTTP_ALLOW_LOOPBACK: '1' }), true);
  assert.equal(testLoopbackEnabled({ NODE_ENV: 'production', WHATSAPP_HTTP_ALLOW_LOOPBACK: '1' }), false);
  assert.equal(testLoopbackEnabled({ WHATSAPP_HTTP_ALLOW_LOOPBACK: '1' }), false);
  assert.equal(testLoopbackEnabled({ NODE_ENV: 'test' }), false);
});

/* The real transport, against a server on this machine (allowed only through the test flag). */
const servers: Server[] = [];
const hits: string[] = [];
async function listen(handler: (req: IncomingMessage, res: import('node:http').ServerResponse) => void): Promise<string> {
  const server = createServer((req, res) => {
    hits.push(req.url ?? '');
    handler(req, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
after(() => {
  for (const s of servers) s.closeAllConnections();
  for (const s of servers) s.close();
});
const local = (over: Partial<NetDeps> = {}): NetDeps => ({ ...deps(), resolve: async () => ['127.0.0.1'], transport: undefined as never, allowLoopback: true, ...over });
const realDeps = async (over: Partial<NetDeps> = {}): Promise<NetDeps> => {
  const { realTransport } = await import('./whatsapp-net.ts');
  return { ...local(over), transport: realTransport };
};

test('only 64 KB of a long answer is read, and it is said to be cut', async () => {
  const base = await listen((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('a'.repeat(300_000));
  });
  const answer = await safeFetch({ method: 'GET', url: `${base}/big`, headers: {} }, await realDeps());
  assert.equal(answer.truncated, true);
  assert.ok(answer.text.length <= 65_536 && answer.text.length > 60_000, String(answer.text.length));
});

test('a server that never answers is given up on after the time limit', async () => {
  const base = await listen(() => undefined);
  const started = Date.now();
  await assert.rejects(safeFetch({ method: 'GET', url: `${base}/slow`, headers: {} }, await realDeps({ timeoutMs: 250 })), (e: unknown) => e instanceof NetBlocked && /too long/.test(e.message));
  assert.ok(Date.now() - started < 2000);
});

test('a server that trickles its answer forever is also cut at the time limit', async () => {
  const base = await listen((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    const timer = setInterval(() => res.write('x'), 40);
    res.on('close', () => clearInterval(timer));
  });
  await assert.rejects(safeFetch({ method: 'GET', url: `${base}/trickle`, headers: {} }, await realDeps({ timeoutMs: 300 })), (e: unknown) => e instanceof NetBlocked && /too long/.test(e.message));
});

test('a redirect from a real server is not followed: only the first address is asked', async () => {
  hits.length = 0;
  const base = await listen((req, res) => {
    if (req.url === '/start') {
      res.writeHead(302, { location: '/elsewhere' });
      res.end();
    } else {
      res.writeHead(200);
      res.end('elsewhere');
    }
  });
  const answer = await safeFetch({ method: 'GET', url: `${base}/start`, headers: {} }, await realDeps());
  assert.equal(answer.status, 302);
  assert.deepEqual(hits, ['/start']);
});

test('the method, headers and body reach the server, and the Host header is the name asked for', async () => {
  let seen: { method?: string; auth?: string; host?: string; body: string; type?: string } = { body: '' };
  const base = await listen((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      seen = { method: req.method, auth: req.headers.authorization, host: req.headers.host, body, type: req.headers['content-type'] };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"fine":1}');
    });
  });
  const port = new URL(base).port;
  const answer = await safeFetch({ method: 'PUT', url: `${base}/x`, headers: { Authorization: 'Bearer T', 'Content-Type': 'application/json' }, body: '{"n":1}' }, await realDeps());
  assert.equal(answer.status, 200);
  assert.equal(answer.text, '{"fine":1}');
  assert.deepEqual(seen, { method: 'PUT', auth: 'Bearer T', host: `127.0.0.1:${port}`, body: '{"n":1}', type: 'application/json' });
});

test('without the test allowance even the real transport refuses a local server', async () => {
  const base = await listen((_req, res) => res.end('secret'));
  const { realTransport } = await import('./whatsapp-net.ts');
  await assert.rejects(safeFetch({ method: 'GET', url: `${base}/`, headers: {} }, { ...local({ allowLoopback: false }), transport: realTransport }), NetBlocked);
});
