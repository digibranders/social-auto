/**
 * The one way the WhatsApp flows reach a web address a customer typed (the Web Request step). A flow author is not trusted with our network,
 * so everything that could turn this into a way to look inside it is refused here, in one place:
 *
 *  - only https, only port 443, no user name or password in the address;
 *  - the name is looked up ONCE; every address it gives must be public (not private, loopback, link-local, carrier-grade NAT, the cloud
 *    metadata address, multicast or reserved, in IPv4 and IPv6, also when an IPv4 address is wrapped in an IPv6 one) or the request is refused;
 *  - the connection goes to the address that was checked (the name only goes into the Host header and the certificate check), so a second
 *    lookup can never give another answer;
 *  - a redirect is never followed: it is handed back as an answer, and the caller treats it as a failure;
 *  - at most 8 seconds for everything and 64 KB of the answer, whichever way the other side drags it out.
 *
 * Errors are plain sentences (NetBlocked) that never contain the address, its query, a header or the body.
 *
 * For automated tests ONLY, a server on this machine can be allowed (plain http, any port, loopback addresses): see testLoopbackEnabled.
 * It does nothing unless NODE_ENV is "test" AND WHATSAPP_HTTP_ALLOW_LOOPBACK=1, so a production environment cannot switch it on by accident.
 */
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';

export const TIMEOUT_MS = 8000;
export const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_URL = 2000;

/** A request that was refused or could not be made, in words that are safe to show and to log. */
export class NetBlocked extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NetBlocked';
  }
}

export interface SafeRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string | undefined;
}

export interface SafeResponse {
  status: number;
  contentType: string;
  text: string;
  /** The answer was longer than the limit and was cut. */
  truncated: boolean;
}

/** Where to connect: the checked address, and the name the other side knows itself by. */
export interface Target {
  ip: string;
  port: number;
  host: string;
  tls: boolean;
  path: string;
}

export type Transport = (target: Target, request: Pick<SafeRequest, 'method' | 'headers' | 'body'>, limits: { timeoutMs: number; maxBytes: number }) => Promise<SafeResponse>;

export interface NetDeps {
  resolve(host: string): Promise<string[]>;
  transport: Transport;
  /** Tests only: allow plain http, any port and loopback addresses. */
  allowLoopback: boolean;
  timeoutMs: number;
  maxBytes: number;
}

/** True only inside an automated test that asked for it. Production never has NODE_ENV=test. */
export const testLoopbackEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env['NODE_ENV'] === 'test' && env['WHATSAPP_HTTP_ALLOW_LOOPBACK'] === '1';

/* ───────────────────────── addresses ───────────────────────── */

const V4_BLOCKED: ReadonlyArray<readonly [number, number, number]> = [
  // [first octet, second octet from, second octet to] (a second range of 0..255 means the whole /8)
  [0, 0, 255],
  [10, 0, 255],
  [100, 64, 127],
  [127, 0, 255],
  [169, 254, 254],
  [172, 16, 31],
  [192, 168, 168],
  [198, 18, 19],
];
const V4_BLOCKED_THREE: ReadonlyArray<readonly [number, number, number]> = [
  [192, 0, 0],
  [192, 0, 2],
  [192, 88, 99],
  [198, 51, 100],
  [203, 0, 113],
];

function v4Blocked(a: number, b: number, c: number): boolean {
  if (a >= 224) return true; // multicast, reserved and the broadcast address
  if (V4_BLOCKED.some(([first, from, to]) => a === first && b >= from && b <= to)) return true;
  return V4_BLOCKED_THREE.some(([first, second, third]) => a === first && b === second && c === third);
}

function v4Parts(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const numbers = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return numbers.every((n) => n >= 0 && n <= 255) ? (numbers as [number, number, number, number]) : null;
}

/** An IPv6 address as its 16 bytes (the `::` gap and a trailing dotted IPv4 part are handled). */
function v6Bytes(ip: string): number[] | null {
  if (ip.includes('%')) return null;
  let text = ip.toLowerCase();
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const v4 = v4Parts(dotted[1] as string);
    if (!v4) return null;
    text = `${text.slice(0, -(dotted[1] as string).length)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const read = (part: string): number[] | null => {
    if (part === '') return [];
    const groups = part.split(':');
    if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
    return groups.map((g) => parseInt(g, 16));
  };
  const head = read(halves[0] as string);
  const tail = halves.length === 2 ? read(halves[1] as string) : [];
  if (!head || !tail) return null;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<number>(halves.length === 2 ? missing : 0).fill(0), ...tail];
  return groups.flatMap((g) => [g >> 8, g & 255]);
}

/** Whether an address is one a public server can have. Anything not understood counts as not public. */
export function isPublicIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const p = v4Parts(ip);
    return p !== null && !v4Blocked(p[0], p[1], p[2]);
  }
  if (kind !== 6) return false;
  const b = v6Bytes(ip);
  if (!b) return false;
  // ::ffff:a.b.c.d is an IPv4 address in IPv6 clothes: it is judged as that IPv4 address.
  if (b.slice(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff) return !v4Blocked(b[12] as number, b[13] as number, b[14] as number);
  // 6to4 (2002::/16) carries an IPv4 address in the next 32 bits.
  if (b[0] === 0x20 && b[1] === 0x02) return !v4Blocked(b[2] as number, b[3] as number, b[4] as number);
  // Only global unicast (2000::/3) can be a public server; this alone leaves out ::, ::1, fc00::/7, fe80::/10, fec0::/10, ff00::/8, NAT64 and 100::/64.
  if (((b[0] as number) & 0xe0) !== 0x20) return false;
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0 && b[3] === 0) return false; // Teredo 2001::/32
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return false; // documentation 2001:db8::/32
  return true;
}

const isLoopback = (ip: string): boolean => {
  if (isIP(ip) === 4) return ip.startsWith('127.');
  const b = v6Bytes(ip);
  return b !== null && b.slice(0, 15).every((x) => x === 0) && b[15] === 1;
};

/* ───────────────────────── the request ───────────────────────── */

function checkAddress(raw: string, allowLoopback: boolean): { url: URL; hostname: string; port: number; tls: boolean } {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_URL) throw new NetBlocked('The web address is missing or too long.');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new NetBlocked('The web address is not valid.');
  }
  const tls = url.protocol === 'https:';
  if (!tls && !(allowLoopback && url.protocol === 'http:')) throw new NetBlocked('Only https addresses are allowed.');
  if (url.username !== '' || url.password !== '') throw new NetBlocked('An address with a user name or password is not allowed.');
  const port = url.port === '' ? (tls ? 443 : 80) : Number(url.port);
  if (!allowLoopback && port !== 443) throw new NetBlocked('Only the standard https port is allowed.');
  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!hostname) throw new NetBlocked('The web address has no host.');
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    if (!allowLoopback) throw new NetBlocked('That address is not allowed.');
  } else if (isIP(hostname) !== 0 && !isPublicIp(hostname) && !(allowLoopback && isLoopback(hostname))) {
    throw new NetBlocked('That address is not allowed.');
  }
  return { url, hostname, port, tls };
}

/** Makes one request, refusing anything that could reach into our own network. Throws NetBlocked with a plain sentence. */
export async function safeFetch(request: SafeRequest, deps: NetDeps = defaultDeps()): Promise<SafeResponse> {
  const { url, hostname, port, tls } = checkAddress(request.url, deps.allowLoopback);
  let addresses: string[];
  if (isIP(hostname) !== 0) addresses = [hostname];
  else {
    try {
      addresses = await deps.resolve(hostname);
    } catch {
      throw new NetBlocked('The address could not be found.');
    }
  }
  if (addresses.length === 0) throw new NetBlocked('The address could not be found.');
  for (const ip of addresses) if (!isPublicIp(ip) && !(deps.allowLoopback && isLoopback(ip))) throw new NetBlocked('That address is not allowed.');
  const target: Target = { ip: addresses[0] as string, port, host: url.host.replace(/^\[|\]$/g, '').replace(/\.$/, ''), tls, path: `${url.pathname}${url.search}` };
  try {
    return await deps.transport(target, { method: request.method, headers: request.headers, body: request.body }, { timeoutMs: deps.timeoutMs, maxBytes: deps.maxBytes });
  } catch (error) {
    if (error instanceof NetBlocked) throw error;
    throw new NetBlocked('The other side did not answer.');
  }
}

/* ───────────────────────── the real thing ───────────────────────── */

export const realTransport: Transport = (target, request, limits) =>
  new Promise<SafeResponse>((resolve, reject) => {
    let settled = false;
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      action();
    };
    const body = request.body === undefined ? undefined : Buffer.from(request.body, 'utf8');
    const named = isIP(target.host) === 0 && !target.host.includes(':');
    const client = target.tls ? https : http;
    const outgoing = client.request({
      host: target.ip,
      port: target.port,
      method: request.method,
      path: target.path,
      agent: false,
      headers: { ...request.headers, Host: target.port === 443 || target.port === 80 ? target.host.replace(/:\d+$/, '') : target.host, ...(body ? { 'Content-Length': String(body.length) } : {}) },
      ...(target.tls && named ? { servername: target.host.replace(/:\d+$/, '') } : {}),
    });
    const timer = setTimeout(() => {
      outgoing.destroy();
      finish(() => reject(new NetBlocked('The other side took too long to answer.')));
    }, limits.timeoutMs);
    outgoing.on('error', () => finish(() => reject(new NetBlocked('Could not connect.'))));
    outgoing.on('response', (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let truncated = false;
      const done = (): void => finish(() => resolve({ status: res.statusCode ?? 0, contentType: String(res.headers['content-type'] ?? ''), text: Buffer.concat(chunks).toString('utf8'), truncated }));
      res.on('data', (chunk: Buffer) => {
        if (truncated) return;
        const room = limits.maxBytes - size;
        chunks.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
        size += Math.min(chunk.length, room);
        if (chunk.length >= room) {
          truncated = true;
          res.destroy();
          done();
        }
      });
      res.on('end', done);
      res.on('error', () => finish(() => reject(new NetBlocked('The answer was cut off.'))));
      res.on('close', done);
    });
    outgoing.end(body);
  });

export const defaultDeps = (): NetDeps => ({
  resolve: async (host) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address),
  transport: realTransport,
  allowLoopback: testLoopbackEnabled(),
  timeoutMs: TIMEOUT_MS,
  maxBytes: MAX_RESPONSE_BYTES,
});
