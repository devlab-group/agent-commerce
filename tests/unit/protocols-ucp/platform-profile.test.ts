/**
 * Test profile fetching against local servers. UCP's `overview.md` describes
 * the expected behavior under "Fetching" and "Error Codes".
 */
import type { LookupAddress } from 'node:dns';
import { readFileSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import {
  type AddressInfo,
  createServer as createTcpServer,
  getDefaultAutoSelectFamily,
  type Server as NetServer,
  type Socket,
  setDefaultAutoSelectFamily,
} from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NOOP_LOGGER } from '../../../src/core';
import {
  createPlatformProfiles,
  isAllowedAddress,
  type PlatformProfilesOptions,
} from '../../../src/protocols/ucp/platform-profile';
import { platformProfile } from './fixtures';

const PROFILE = platformProfile();
const LOCAL_GATEWAY = 'http://localhost:8080';
const PUBLIC_GATEWAY = 'https://shop.example';

const UNREACHABLE = {
  ok: false,
  status: 424,
  body: { code: 'profile_unreachable', content: 'The platform profile could not be fetched.' },
};
const REFUSED_ADDRESS = {
  ok: false,
  status: 400,
  body: {
    code: 'invalid_profile_url',
    content: 'The platform profile URL does not resolve to a public address.',
  },
};

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function listen(server: NetServer): Promise<number> {
  const sockets = new Set<Socket>();
  server.on('connection', (socket: Socket) => sockets.add(socket));
  cleanups.push(() => {
    server.close();
    for (const socket of sockets) socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

const sendProfile: RequestListener = (_req, res) => {
  res.end(JSON.stringify(PROFILE));
};

async function serve(listener: RequestListener = sendProfile) {
  const handler = vi.fn(listener);
  const server: Server = createServer(handler);
  return { url: `http://127.0.0.1:${await listen(server)}/profile.json`, handler };
}

// Return the DNS answers in order, then repeat the last one
function resolver(...answers: (string[] | Error)[]) {
  return vi.fn<NonNullable<PlatformProfilesOptions['resolve']>>((_host, _options, callback) => {
    const answer = (answers.length > 1 ? answers.shift() : answers[0]) ?? [];
    if (answer instanceof Error) return callback(answer, []);
    const addresses = answer.map(
      (address): LookupAddress => ({ address, family: address.includes(':') ? 6 : 4 }),
    );
    callback(null, addresses);
  });
}

function setup(options: Partial<PlatformProfilesOptions> = {}) {
  let now = 0;
  const warn = vi.fn();
  const profiles = createPlatformProfiles({
    publicBaseUrl: LOCAL_GATEWAY,
    clock: { now: () => new Date(0), nowIso: () => '', monotonicMs: () => now },
    logger: { ...NOOP_LOGGER, warn },
    ...options,
  });
  return {
    profiles,
    warn,
    advanceSeconds: (seconds: number) => {
      now += seconds * 1_000;
    },
  };
}

describe('a profile fetch', () => {
  it('returns the validated profile, and asks for it with nothing about the caller', async () => {
    const { url, handler } = await serve();

    expect(await setup().profiles(url)).toEqual({ ok: true, profile: PROFILE });
    const request = handler.mock.calls[0]?.[0];
    expect(request?.method).toBe('GET');
    expect(request?.url).toBe('/profile.json');
    expect(request?.headers).toEqual({
      accept: 'application/json',
      'accept-encoding': 'identity',
      'user-agent': 'agent-commerce',
      host: new URL(url).host,
      connection: 'close',
    });
  });

  it.each([301, 302, 303, 307, 308])('does not follow a %i', async (status) => {
    const target = await serve();
    const { url } = await serve((_req, res) => {
      res.writeHead(status, { location: target.url }).end(JSON.stringify(PROFILE));
    });

    expect(await setup().profiles(url)).toEqual(UNREACHABLE);
    expect(target.handler).not.toHaveBeenCalled();
  });

  it.each([304, 404, 500, 503])('refuses a %i, whatever its body', async (status) => {
    const { url } = await serve((_req, res) => {
      res.writeHead(status).end(status === 304 ? undefined : JSON.stringify(PROFILE));
    });

    expect(await setup().profiles(url)).toEqual(UNREACHABLE);
  });

  it('refuses a server that is not there, and names the cause only in the log', async () => {
    const { profiles, warn } = setup({
      resolve: resolver(Object.assign(new Error('queryA ESERVFAIL'), { code: 'EAI_AGAIN' })),
    });

    expect(await profiles('https://platform.example/profile')).toEqual(UNREACHABLE);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls[0])).toContain('ESERVFAIL');
    expect(JSON.stringify(warn.mock.calls[0])).toContain('https://platform.example/profile');
  });

  it('answers 400 when the host does not exist', async () => {
    const { profiles } = setup({
      resolve: resolver(Object.assign(new Error('not found'), { code: 'ENOTFOUND' })),
    });

    expect(await profiles('https://platform.example/profile')).toEqual(REFUSED_ADDRESS);
  });
});

describe('the profile document', () => {
  const malformed = (content: string) => ({
    ok: false,
    status: 422,
    body: { code: 'profile_malformed', content },
  });

  it.each([
    ['an empty body', ''],
    ['HTML', '<!doctype html>'],
    ['a cut-off document', JSON.stringify(PROFILE).slice(0, -1)],
  ])('is refused when it is %s', async (_case, body) => {
    const { url } = await serve((_req, res) => {
      res.end(body);
    });

    expect(await setup().profiles(url)).toEqual(
      malformed('The platform profile is not valid JSON.'),
    );
  });

  it.each([
    ['null', null, '$', 'type'],
    ['an array', [], '$', 'type'],
    ['without a ucp member', {}, '$.ucp', 'required'],
    [
      'without services',
      { ucp: { version: '2026-04-08', payment_handlers: {} } },
      '$.ucp.services',
      'required',
    ],
    [
      'without a dated version',
      { ucp: { ...PROFILE.ucp, version: 'draft' } },
      '$.ucp.version',
      'pattern',
    ],
  ])('is refused by the schema when it is %s', async (_case, document, path, code) => {
    const { url } = await serve((_req, res) => {
      res.end(JSON.stringify(document));
    });

    expect(await setup().profiles(url)).toEqual(
      malformed(`The platform profile does not conform to UCP 2026-04-08 at "${path}" (${code}).`),
    );
  });

  it('of another UCP version is left to negotiation, whatever its shape', async () => {
    const { url } = await serve((_req, res) => {
      res.end(JSON.stringify({ ucp: { version: '2099-01-01', services: 'reshaped' } }));
    });

    expect(await setup().profiles(url)).toEqual({
      ok: true,
      profile: { ucp: { version: '2099-01-01', services: {}, payment_handlers: {} } },
    });
  });
});

describe('the size limit', () => {
  const LIMIT = 256 * 1024;
  const padded = (bytes: number) => {
    const text = JSON.stringify({ ...PROFILE, padding: '' });
    return text.replace('"padding":""', `"padding":"${'x'.repeat(bytes - text.length)}"`);
  };

  it('accepts a profile of exactly 256 KiB', async () => {
    const { url } = await serve((_req, res) => {
      res.end(padded(LIMIT));
    });

    expect(await setup().profiles(url)).toMatchObject({ ok: true });
  });

  it('refuses one byte more', async () => {
    const { url } = await serve((_req, res) => {
      res.end(padded(LIMIT + 1));
    });

    expect(await setup().profiles(url)).toEqual(UNREACHABLE);
  });

  it('hangs up at once on an error status with an endless body', async () => {
    const onClose = vi.fn();
    const { url } = await serve((_req, res) => {
      const timer = setInterval(() => res.write('x'), 1);
      res.writeHead(500).on('close', () => {
        clearInterval(timer);
        onClose();
      });
    });

    expect(await setup().profiles(url)).toEqual(UNREACHABLE);
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled(), { timeout: 1_000 });
  });

  it('hangs up on an endless body', async () => {
    const onClose = vi.fn();
    const { url } = await serve((_req, res) => {
      const timer = setInterval(() => res.write('x'.repeat(64 * 1024)), 1);
      res.on('close', () => {
        clearInterval(timer);
        onClose();
      });
    });

    expect(await setup().profiles(url)).toEqual(UNREACHABLE);
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled(), { timeout: 1_000 });
  });
});

describe('the deadline', () => {
  // Shorten the deadline while keeping the real abort signal
  const shorten = () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    return vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(100));
  };

  it('is five seconds for the whole fetch', async () => {
    const spy = vi.spyOn(AbortSignal, 'timeout');
    const { url } = await serve();
    await setup().profiles(url);

    expect(spy.mock.calls).toEqual([[5_000]]);
  });

  it.each<[string, RequestListener]>([
    ['never answers', () => {}],
    [
      'stops in the middle of the body',
      (_req, res) => {
        res.write('{"ucp":');
      },
    ],
    [
      'keeps sending a little',
      (_req, res) => {
        const timer = setInterval(() => res.write(' '), 10);
        res.on('close', () => clearInterval(timer));
      },
    ],
  ])('ends a fetch when the server %s', async (_case, listener) => {
    shorten();
    const { url } = await serve(listener);

    expect(await setup().profiles(url)).toEqual(UNREACHABLE);
  });

  it('ends a fetch when DNS never answers', async () => {
    shorten();

    expect(await setup({ resolve: () => {} }).profiles('https://platform.example/')).toEqual(
      UNREACHABLE,
    );
  });
});

describe('a broken connection', () => {
  // An unhandled socket error would also fail the test run
  it.each([
    ['before the response', ''],
    ['after the headers', 'HTTP/1.1 200 OK\r\ncontent-length: 1000\r\n\r\n'],
    ['in the body', 'HTTP/1.1 200 OK\r\ncontent-length: 1000\r\n\r\n{"ucp":'],
    ['after an error status', 'HTTP/1.1 500 Oops\r\ncontent-length: 1000\r\n\r\nx'],
    [
      'after a protocol switch',
      'HTTP/1.1 101 Switching\r\nupgrade: x\r\nconnection: upgrade\r\n\r\n',
    ],
    ['after nonsense', 'nonsense\r\n\r\n'],
  ])('%s is a failed fetch, and the next one works', async (_case, bytes) => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(500));
    let broken = true;
    const body = JSON.stringify(PROFILE);
    const port = await listen(
      createTcpServer((socket) => {
        socket.on('error', () => {});
        socket.once('data', () => {
          if (!broken) {
            socket.end(`HTTP/1.1 200 OK\r\ncontent-length: ${body.length}\r\n\r\n${body}`);
            return;
          }
          socket.write(bytes, () => setTimeout(() => socket.resetAndDestroy(), 20));
        });
      }),
    );
    const { profiles } = setup();
    const url = `http://127.0.0.1:${port}/`;

    expect(await profiles(url)).toEqual(UNREACHABLE);
    broken = false;
    expect(await profiles(url)).toEqual({ ok: true, profile: PROFILE });
  });
});

describe('special-use addresses', () => {
  // Sample special-use ranges from the IANA registries (RFC 6890) and multicast
  const SPECIAL = [
    ['0.0.0.0', 'this network'],
    ['10.0.0.1', 'private'],
    ['10.255.255.255', 'private'],
    ['100.64.0.1', 'shared'],
    ['100.127.255.255', 'shared'],
    ['127.0.0.1', 'loopback'],
    ['127.255.255.254', 'loopback'],
    ['169.254.169.254', 'cloud metadata'],
    ['172.16.0.1', 'private'],
    ['172.31.255.255', 'private'],
    ['192.0.0.8', 'protocol assignments'],
    ['192.0.2.1', 'documentation'],
    ['192.88.99.1', '6to4 relay'],
    ['192.168.0.1', 'private'],
    ['198.18.0.1', 'benchmarking'],
    ['198.19.255.255', 'benchmarking'],
    ['198.51.100.1', 'documentation'],
    ['203.0.113.1', 'documentation'],
    ['224.0.0.1', 'multicast'],
    ['240.0.0.1', 'reserved'],
    ['255.255.255.255', 'broadcast'],
    ['::', 'unspecified'],
    ['::1', 'loopback'],
    ['::ffff:127.0.0.1', 'IPv4-mapped loopback'],
    ['::ffff:8.8.8.8', 'IPv4-mapped'],
    ['64:ff9b::a00:1', 'NAT64 of a private address'],
    ['100::1', 'discard'],
    ['2001::1', 'Teredo'],
    ['2001:db8::1', 'documentation'],
    ['2002:7f00:1::1', '6to4 of loopback'],
    ['3fff::1', 'documentation'],
    ['fc00::1', 'unique local'],
    ['fd00:ec2::254', 'cloud metadata'],
    ['fe80::1', 'link-local'],
    ['ff02::1', 'multicast'],
  ] as const;

  it.each(SPECIAL)('%s (%s) is refused as a DNS answer and as a host', async (address) => {
    const { profiles } = setup({ publicBaseUrl: PUBLIC_GATEWAY, resolve: resolver([address]) });
    const literal = address.includes(':') ? `[${address}]` : address;

    expect(await profiles('https://platform.example/')).toEqual(REFUSED_ADDRESS);
    expect(await profiles(`https://${literal}/`)).toEqual(REFUSED_ADDRESS);
  });

  it.each(['https://0x7f000001/', 'https://2130706433/', 'https://127.1/', 'https://0177.0.0.1/'])(
    'refuses loopback written as %s',
    async (url) => {
      expect(await setup({ publicBaseUrl: PUBLIC_GATEWAY }).profiles(url)).toEqual(REFUSED_ADDRESS);
    },
  );

  // Check public addresses near the blocked ranges without making outbound requests
  it.each([
    '1.0.0.1',
    '9.255.255.255',
    '11.0.0.0',
    '100.63.255.255',
    '100.128.0.0',
    '126.255.255.255',
    '128.0.0.0',
    '169.253.255.255',
    '169.255.0.0',
    '172.15.255.255',
    '172.32.0.0',
    '192.0.1.0',
    '192.0.3.0',
    '192.88.98.255',
    '192.167.255.255',
    '192.169.0.0',
    '198.17.255.255',
    '198.20.0.0',
    '198.51.101.0',
    '203.0.114.0',
    '223.255.255.255',
    '2001:200::1',
    '2001:db9::1',
    '2003::1',
    '2606:4700::1111',
    '3ffe::1',
  ])('%s is public', (address) => {
    expect(isAllowedAddress(address, false)).toBe(true);
  });

  it('does not take text for an address', () => {
    expect(isAllowedAddress('platform.example', true)).toBe(false);
  });

  it('refuses a host with one such address among public ones', async () => {
    const { profiles } = setup({
      publicBaseUrl: PUBLIC_GATEWAY,
      resolve: resolver(['8.8.8.8', '2606:4700::1111', '10.0.0.1']),
    });

    expect(await profiles('https://platform.example/')).toEqual(REFUSED_ADDRESS);
  });

  it('refuses a host without an address', async () => {
    expect(await setup({ resolve: resolver([]) }).profiles('https://platform.example/')).toEqual(
      REFUSED_ADDRESS,
    );
  });

  it('never opens a connection to one', async () => {
    const onConnection = vi.fn();
    const port = await listen(createTcpServer(onConnection));
    const { profiles, warn } = setup({
      publicBaseUrl: PUBLIC_GATEWAY,
      resolve: resolver(['127.0.0.1']),
    });

    expect(await profiles(`https://platform.example:${port}/`)).toEqual(REFUSED_ADDRESS);
    expect(await profiles(`https://127.0.0.1:${port}/`)).toEqual(REFUSED_ADDRESS);
    expect(onConnection).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('stays closed to private addresses when the gateway runs on loopback', async () => {
    const { profiles } = setup({ resolve: resolver(['192.168.0.1']) });

    expect(await profiles('https://platform.example/')).toEqual(REFUSED_ADDRESS);
    expect(await profiles('http://169.254.169.254/latest/meta-data')).toEqual(REFUSED_ADDRESS);
  });
});

describe('DNS', () => {
  it('is asked again on each fetch, and a host that moved inside is refused', async () => {
    const { url, handler } = await serve();
    const { port } = new URL(url);
    const resolve = resolver(['127.0.0.1'], ['10.0.0.1']);
    const { profiles, advanceSeconds } = setup({ resolve });

    expect(await profiles(`http://localhost:${port}/`)).toMatchObject({ ok: true });
    advanceSeconds(61);
    expect(await profiles(`http://localhost:${port}/`)).toEqual(REFUSED_ADDRESS);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('is asked once per fetch, and the connection goes to the address that was checked', async () => {
    const { url, handler } = await serve();
    const resolve = resolver(['127.0.0.1'], ['10.0.0.1']);
    const { profiles } = setup({ resolve });

    expect(await profiles(`http://localhost:${new URL(url).port}/`)).toMatchObject({ ok: true });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('is checked the same way when Node asks for a single address', async () => {
    const before = getDefaultAutoSelectFamily();
    cleanups.push(() => setDefaultAutoSelectFamily(before));
    setDefaultAutoSelectFamily(false);
    const { url } = await serve();
    const { port } = new URL(url);
    const { profiles } = setup({ resolve: resolver(['127.0.0.1'], ['127.0.0.1', '10.0.0.1']) });

    expect(await profiles(`http://localhost:${port}/a`)).toMatchObject({ ok: true });
    expect(await profiles(`http://localhost:${port}/b`)).toEqual(REFUSED_ADDRESS);
  });
});

describe('HTTPS', () => {
  const pem = readFileSync(new URL('../../fixtures/ucp/self-signed.pem', import.meta.url));
  const serveTls = async () => {
    const hosts: (string | undefined)[] = [];
    const port = await listen(
      createTlsServer({ key: pem, cert: pem }, (req, res) => {
        hosts.push(req.headers.host);
        res.end(JSON.stringify(PROFILE));
      }),
    );
    return { port, hosts };
  };

  it('refuses a certificate nobody vouches for', async () => {
    const { port, hosts } = await serveTls();
    const { profiles } = setup({ resolve: resolver(['127.0.0.1']) });

    expect(await profiles(`https://platform.example:${port}/`)).toEqual(UNREACHABLE);
    expect(hosts).toEqual([]);
  });

  it('works, and sends the name from the URL rather than the address', async () => {
    vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
    const { port, hosts } = await serveTls();
    const { profiles } = setup({ resolve: resolver(['127.0.0.1']) });

    expect(await profiles(`https://platform.example:${port}/`)).toMatchObject({ ok: true });
    expect(hosts).toEqual([`platform.example:${port}`]);
  });
});

describe('the cache', () => {
  const cached = (cacheControl?: string) =>
    serve((_req, res) => {
      if (cacheControl !== undefined) res.setHeader('cache-control', cacheControl);
      res.end(JSON.stringify(PROFILE));
    });

  it.each([
    ['nothing', undefined, 60],
    ['no-store', 'no-store', 60],
    ['less than UCP allows', 'public, max-age=5', 60],
    ['ten minutes', 'public, max-age=600', 600],
    ['ten minutes, first', 'max-age=600, public', 600],
    ['a shared age only', 's-maxage=600', 60],
    ['a year', 'public,max-age=31536000', 3_600],
    ['an absurd age', `max-age=${'9'.repeat(400)}`, 3_600],
  ])('given %s (%s) keeps a profile for %i seconds', async (_case, header, seconds) => {
    const { url, handler } = await cached(header);
    const { profiles, advanceSeconds } = setup();

    const first = await profiles(url);
    advanceSeconds(seconds - 1);
    expect(await profiles(url)).toEqual(first);
    expect(handler).toHaveBeenCalledTimes(1);
    advanceSeconds(1);
    expect(await profiles(url)).toEqual(first);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('keeps each URL apart', async () => {
    const { url, handler } = await cached();
    const { profiles } = setup();
    await profiles(url);
    await profiles(`${url}?b`);

    expect(handler.mock.calls.map(([req]) => req.url)).toEqual([
      '/profile.json',
      '/profile.json?b',
    ]);
  });

  it('lets requests at the same moment share one fetch', async () => {
    const { url, handler } = await cached();
    const { profiles } = setup();
    const results = await Promise.all([profiles(url), profiles(url), profiles(url)]);

    expect(results).toEqual(Array(3).fill({ ok: true, profile: PROFILE }));
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('does not keep a failure', async () => {
    let status = 503;
    const { url } = await serve((_req, res) => {
      res.writeHead(status).end(JSON.stringify(PROFILE));
    });
    const { profiles } = setup();

    expect(await profiles(url)).toEqual(UNREACHABLE);
    status = 200;
    expect(await profiles(url)).toMatchObject({ ok: true });
  });

  it('refuses once an expired profile cannot be fetched again', async () => {
    let status = 200;
    const { url } = await serve((_req, res) => {
      res.writeHead(status).end(JSON.stringify(PROFILE));
    });
    const { profiles, advanceSeconds } = setup();
    await profiles(url);
    status = 500;
    advanceSeconds(60);

    expect(await profiles(url)).toEqual(UNREACHABLE);
  });
});
