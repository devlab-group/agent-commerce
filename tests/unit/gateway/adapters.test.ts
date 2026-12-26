import * as http from 'node:http';
import * as net from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type {
  Clock,
  EventSink,
  ExecutionPipeline,
  HttpProtocolAdapter,
  IdGenerator,
  Logger,
  ProtocolAdapter,
  ProtocolAdapterContext,
  ResourceRegistry,
} from '../../../src/core';
import {
  type AdapterRuntime,
  getAdapterHealth,
  MOUNT_BODY_LIMIT_BYTES,
  MOUNT_MAX_CONCURRENT_REQUESTS,
  startAndMountAdapters,
  stopAdapters,
} from '../../../src/gateway/adapters';
import { readCappedBody } from '../../../src/protocols/http';
import { createFakeHttpAdapter, createFakeProtocolAdapter } from './helpers';

const NOOP_LOGGER: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => NOOP_LOGGER,
};

const clock: Clock = {
  now: () => new Date('2026-01-01T00:00:00.000Z'),
  nowIso: () => '2026-01-01T00:00:00.000Z',
  monotonicMs: () => 0,
};

function fakeContext(): ProtocolAdapterContext {
  return {
    pipeline: {
      execute: async () => {
        throw new Error('unused');
      },
    } as unknown as ExecutionPipeline,
    resources: {
      get: () => undefined,
      list: () => [],
      listExposedVia: () => [],
      has: () => false,
    } as ResourceRegistry,
    events: { emit: async () => {} } as EventSink,
    logger: NOOP_LOGGER,
    clock,
    ids: { next: () => 'id' } as IdGenerator,
    publicBaseUrl: 'http://localhost:8080',
  };
}

describe('startAndMountAdapters / adapter isolation', () => {
  it('records a start failure without throwing and without mounting routes', async () => {
    const server = Fastify({ logger: false });
    const bad = createFakeProtocolAdapter({
      name: 'http',
      start: async () => {
        throw new Error('cannot bind port');
      },
    });

    const runtimes = await startAndMountAdapters({
      server,
      adapters: [bad],
      context: fakeContext(),
      logger: NOOP_LOGGER,
      clock,
    });

    const [runtime] = runtimes;
    expect(runtimes).toHaveLength(1);
    expect(runtime?.startFailure?.status).toBe('fail');
    if (runtime === undefined) return;
    const health = await getAdapterHealth(runtime, clock);
    expect(health.status).toBe('fail');
    await server.close();
  });

  it('mounts a successfully-started HttpProtocolAdapter at its mountPath', async () => {
    const server = Fastify({ logger: false });
    const adapter = createFakeHttpAdapter({ mountPath: '/mcp' });

    const runtimes = await startAndMountAdapters({
      server,
      adapters: [adapter],
      context: fakeContext(),
      logger: NOOP_LOGGER,
      clock,
    });
    await server.ready();

    expect(runtimes).toHaveLength(1);
    expect(runtimes[0]?.startFailure).toBeUndefined();

    const res = await server.inject({ method: 'GET', url: '/mcp' });
    expect(res.statusCode).toBe(200);
    expect(res.payload).toBe('fake-adapter-response');

    const nested = await server.inject({ method: 'GET', url: '/mcp/sub/path' });
    expect(nested.statusCode).toBe(200);

    await server.close();
  });

  it('a POST body of any content type reaches the adapter intact (regression: Fastify must not drain it first)', async () => {
    // The raw stream Fastify hands the adapter must still hold the body.
    // Fastify's built-in JSON and text parsers match before '*', so each needs
    // its own no-op. The MCP-over-gateway integration test checks this end to
    // end; this one needs no MCP round trip.
    const server = Fastify({ logger: false });
    const sentBody = JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 1 });
    let seenBody = '';
    const adapter = createFakeHttpAdapter({
      mountPath: '/mcp',
      handleHttp: async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        seenBody = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      },
    });

    await startAndMountAdapters({
      server,
      adapters: [adapter],
      context: fakeContext(),
      logger: NOOP_LOGGER,
      clock,
    });
    await server.ready();

    for (const contentType of ['application/json', 'text/plain', 'application/octet-stream']) {
      seenBody = '';
      const res = await server.inject({
        method: 'POST',
        url: '/mcp',
        headers: { 'content-type': contentType },
        payload: sentBody,
      });

      expect(res.statusCode, contentType).toBe(200);
      expect(seenBody, contentType).toBe(sentBody);
    }

    await server.close();
  });

  it('destroys the connection once a CHUNKED (no Content-Length) body exceeds the mount limit', async () => {
    // An oversized body over a real socket with no Content-Length, so Node's
    // client uses chunked transfer-encoding, which a Content-Length check misses
    const server = Fastify({ logger: false });
    let receivedBytes = 0;
    let handlerCompleted = false;
    const adapter = createFakeHttpAdapter({
      mountPath: '/mcp',
      handleHttp: async (req, res) => {
        try {
          for await (const chunk of req) receivedBytes += (chunk as Buffer).length;
          handlerCompleted = true;
        } catch {
          // Expected once the server destroys the socket mid-body
        }
        if (!res.headersSent) res.writeHead(200);
        res.end();
      },
    });

    await startAndMountAdapters({
      server,
      adapters: [adapter],
      context: fakeContext(),
      logger: NOOP_LOGGER,
      clock,
    });
    await server.listen({ port: 0, host: '127.0.0.1' });
    const address = server.server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;

    const totalToSend = MOUNT_BODY_LIMIT_BYTES * 4; // well over the cap
    const chunkSize = 64 * 1024;
    const chunk = Buffer.alloc(chunkSize, 'x');

    const clientError = await new Promise<Error | undefined>((resolve) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: { 'content-type': 'application/json' }, // no Content-Length -> chunked
      });
      let resolved = false;
      const finish = (err?: Error): void => {
        if (resolved) return;
        resolved = true;
        resolve(err);
      };
      req.on('error', (err) => finish(err));
      req.on('response', (res) => {
        res.resume();
        res.on('end', () => finish(undefined));
      });

      let written = 0;
      const writeMore = (): void => {
        if (written >= totalToSend) {
          req.end();
          return;
        }
        written += chunkSize;
        const ok = req.write(chunk, (err) => {
          if (err) finish(err);
        });
        if (ok) setImmediate(writeMore);
        else req.once('drain', writeMore);
      };
      writeMore();
    });

    // The server must have cut the connection before the full body arrived:
    // either the client saw a socket error or the handler never finished reading
    expect(clientError !== undefined || !handlerCompleted).toBe(true);
    expect(receivedBytes).toBeLessThan(totalToSend);

    await server.close();
  });

  describe('a chunked body whose socket bytes pass the limit', () => {
    let counts = { started: 0, exited: 0, dispatched: 0 };

    // Apply the built-in adapters' byte limit to the body after HTTP framing
    async function listen(): Promise<{ port: number; server: FastifyInstance }> {
      const own = { started: 0, exited: 0, dispatched: 0 };
      counts = own;
      const server = Fastify({ logger: false });
      const adapter = createFakeHttpAdapter({
        mountPath: '/mcp',
        handleHttp: async (req, res) => {
          own.started += 1;
          const read = await readCappedBody(req, MOUNT_BODY_LIMIT_BYTES);
          own.exited += 1;
          if (read.kind === 'ok') own.dispatched += 1;
          if (!res.headersSent) res.writeHead(read.kind === 'ok' ? 200 : 413);
          res.end();
        },
      });
      await startAndMountAdapters({
        server,
        adapters: [adapter],
        context: fakeContext(),
        logger: NOOP_LOGGER,
        clock,
      });
      await server.listen({ port: 0, host: '127.0.0.1' });
      return { port: (server.server.address() as net.AddressInfo).port, server };
    }

    // Send headers first so the mount starts counting before the raw body
    // arrives. Return the status line and socket so the caller can end the upload.
    async function chunked(
      port: number,
      body: string,
    ): Promise<{ status: string; socket: net.Socket }> {
      const socket = net.connect(port, '127.0.0.1');
      socket.on('error', () => {});
      await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
      const before = counts.started;
      socket.write('POST /mcp HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n');
      await vi.waitFor(() => expect(counts.started).toBe(before + 1));
      let received = '';
      const status = new Promise<string>((resolve) => {
        socket.on('data', (data) => {
          received += data.toString('latin1');
          if (received.includes('\r\n')) resolve(received.split('\r\n')[0] as string);
        });
        socket.on('close', () => resolve(received.split('\r\n')[0] ?? ''));
      });
      socket.write(body);
      return { status: await status, socket };
    }

    const frame = (size: number): string => `${size.toString(16)}\r\n${'x'.repeat(size)}\r\n`;

    // Frame 255 KiB as 1 KiB chunks so the decoded body fits and the final
    // chunk pushes the socket count past the limit
    it('runs a complete request whose body fits the limit', async () => {
      const { port, server } = await listen();
      const { status, socket } = await chunked(port, `${frame(1024).repeat(255)}0\r\n\r\n`);
      socket.destroy();

      expect(status).toBe('HTTP/1.1 200 OK');
      expect(counts.dispatched).toBe(1);
      await server.close();
    });

    // Omit the final zero-length chunk so the socket count crosses the limit
    // while the adapter is still reading the body
    it('releases the reader it refuses, which keeps the mount answering', async () => {
      const { port, server } = await listen();
      for (let i = 0; i <= MOUNT_MAX_CONCURRENT_REQUESTS; i += 1) {
        const { status, socket } = await chunked(port, frame(100).repeat(2600));
        socket.destroy();
        expect(status).toBe('HTTP/1.1 413 Payload Too Large');
      }

      await vi.waitFor(() => expect(counts.exited).toBe(MOUNT_MAX_CONCURRENT_REQUESTS + 1));
      const { status, socket } = await chunked(port, `${frame(2)}0\r\n\r\n`);
      socket.destroy();
      expect(status).toBe('HTTP/1.1 200 OK');
      expect(counts.dispatched).toBe(1);
      await server.close();
    });

    // Stopping mid-body can leave Node's keep-alive socket paused and stall later requests
    it('answers every request on a keep-alive connection after uploads over the cap', async () => {
      const { port, server } = await listen();
      const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
      const send = (size: number) =>
        new Promise<number>((resolve, reject) => {
          const req = http.request(
            {
              port,
              host: '127.0.0.1',
              method: 'POST',
              path: '/mcp',
              agent,
              headers: { 'content-length': size },
            },
            (res) => {
              res.resume();
              res.on('end', () => resolve(res.statusCode ?? 0));
            },
          );
          req.setTimeout(3_000, () => req.destroy(new Error(`no answer to a ${size}-byte upload`)));
          req.on('error', reject);
          req.end(Buffer.alloc(size, 0x78));
        });
      const over = MOUNT_BODY_LIMIT_BYTES + 300_000;

      const statuses: number[] = [];
      for (const size of [over, over, over, 2]) statuses.push(await send(size));

      expect(statuses).toEqual([413, 413, 413, 200]);
      expect(counts.dispatched).toBe(1);
      agent.destroy();
      await server.close();
    });

    it('never runs a request it refused, even when the client then finishes the body', async () => {
      const { port, server } = await listen();
      const { status, socket } = await chunked(port, frame(100).repeat(2600));
      socket.write('0\r\n\r\n');
      socket.end();

      await vi.waitFor(() => expect(counts.exited).toBe(1));
      expect(status).toBe('HTTP/1.1 413 Payload Too Large');
      expect(counts.dispatched).toBe(0);
      await server.close();
    });

    // Keep the client's write side open after the server's FIN so the test
    // can exercise the rest of the close sequence
    async function overLimit(port: number) {
      const socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
      const events: string[] = [];
      let received = '';
      socket.on('data', (data) => {
        received += data.toString('latin1');
      });
      socket.on('end', () => events.push('end'));
      socket.on('error', (error: NodeJS.ErrnoException) => events.push(`error ${error.code}`));
      const closed = new Promise<void>((resolve) => socket.on('close', () => resolve()));
      await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
      socket.write('POST /mcp HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n');
      await vi.waitFor(() => expect(counts.started).toBe(1));
      socket.write(frame(100).repeat(2600));
      return { socket, events, closed, received: () => received };
    }

    it('closes a refusal in stages: Connection: close, a FIN, and no reset while the client still sends', async () => {
      const { port, server } = await listen();
      const upload = await overLimit(port);
      await vi.waitFor(() => expect(upload.events).toContain('end'));
      // Keep writing after the server's FIN to detect a premature reset
      for (let i = 0; i < 10; i += 1) {
        upload.socket.write(Buffer.alloc(16 * 1024, 'x'));
        await new Promise((resolve) => setImmediate(resolve));
      }
      upload.socket.end();
      await upload.closed;

      expect(upload.received()).toMatch(/^HTTP\/1\.1 413 Payload Too Large\r\n/);
      expect(upload.received().toLowerCase()).toContain('\r\nconnection: close\r\n');
      expect(upload.events).toEqual(['end']);
      expect(counts.dispatched).toBe(0);
      await server.close();
    });

    // Leave the client's write side open to test whether the grace period
    // expires and releases the blocked reader
    it('closes a refused connection the client keeps open, which frees its slot', async () => {
      const { port, server } = await listen();
      const upload = await overLimit(port);

      await vi.waitFor(() => expect(counts.exited).toBe(1), { timeout: 5_000 });
      expect(upload.events).toEqual(['end']);
      upload.socket.destroy();
      await server.close();
    });
  });

  it('sends a 413 naming the limit before destroying the connection, instead of a bare reset', async () => {
    const server = Fastify({ logger: false });
    const adapter = createFakeHttpAdapter({
      mountPath: '/mcp',
      handleHttp: async (req, res) => {
        try {
          for await (const _chunk of req) {
            // never resolves before the cap fires; draining is the point
          }
        } catch {
          // Expected once the server destroys the socket
        }
        if (!res.headersSent) res.writeHead(200);
        res.end();
      },
    });

    await startAndMountAdapters({
      server,
      adapters: [adapter],
      context: fakeContext(),
      logger: NOOP_LOGGER,
      clock,
    });
    await server.listen({ port: 0, host: '127.0.0.1' });
    const address = server.server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;

    const totalToSend = MOUNT_BODY_LIMIT_BYTES * 4;
    const chunkSize = 64 * 1024;
    const chunk = Buffer.alloc(chunkSize, 'x');

    const attempt = (): Promise<{ status: number | undefined; body: string }> =>
      new Promise((resolve) => {
        const req = http.request({
          host: '127.0.0.1',
          port,
          path: '/mcp',
          method: 'POST',
          headers: { 'content-type': 'application/json' },
        });
        let body = '';
        req.on('error', () => resolve({ status: undefined, body }));
        req.on('response', (res) => {
          res.setEncoding('utf8');
          res.on('data', (c: string) => {
            body += c;
          });
          res.on('end', () => resolve({ status: res.statusCode, body }));
          res.on('error', () => resolve({ status: res.statusCode, body }));
        });

        let written = 0;
        const writeMore = (): void => {
          if (written >= totalToSend) {
            req.end();
            return;
          }
          written += chunkSize;
          const ok = req.write(chunk, () => {});
          if (ok) setImmediate(writeMore);
          else req.once('drain', writeMore);
        };
        writeMore();
      });

    // Check the full 413 on every attempt, including the limit in the body
    for (let i = 0; i < 20; i += 1) {
      const result = await attempt();
      expect(result.status).toBe(413);
      const parsed = JSON.parse(result.body) as { error?: { message?: string } };
      expect(parsed.error?.message).toContain(String(MOUNT_BODY_LIMIT_BYTES));
    }

    await server.close();
  });

  it('caps in-flight /mcp requests at MOUNT_MAX_CONCURRENT_REQUESTS, returning 503 GATEWAY_BUSY with Retry-After past it', async () => {
    const server = Fastify({ logger: false });
    let entered = 0;
    const releasers: Array<() => void> = [];
    const adapter = createFakeHttpAdapter({
      mountPath: '/mcp',
      handleHttp: async (_req, res) => {
        entered += 1;
        await new Promise<void>((resolve) => releasers.push(resolve));
        res.writeHead(200);
        res.end('{}');
      },
    });

    await startAndMountAdapters({
      server,
      adapters: [adapter],
      context: fakeContext(),
      logger: NOOP_LOGGER,
      clock,
    });

    // Fill the cap: MOUNT_MAX_CONCURRENT_REQUESTS requests that all block
    // inside handleHttp until released below
    const inFlightResponses = Array.from({ length: MOUNT_MAX_CONCURRENT_REQUESTS }, () =>
      server.inject({ method: 'POST', url: '/mcp', payload: '{}' }),
    );
    await vi.waitFor(() => expect(entered).toBe(MOUNT_MAX_CONCURRENT_REQUESTS));

    // The next one is rejected at once, without entering handleHttp
    const busy = await server.inject({ method: 'POST', url: '/mcp', payload: '{}' });
    expect(entered).toBe(MOUNT_MAX_CONCURRENT_REQUESTS);
    expect(busy.statusCode).toBe(503);
    expect(busy.headers['retry-after']).toBeDefined();
    const body = JSON.parse(busy.body) as { code?: string; retryable?: boolean };
    expect(body.code).toBe('GATEWAY_BUSY');
    expect(body.retryable).toBe(true);

    // All of them complete once released, so the counter is not pinned at the
    // cap by requests that never finish
    for (const release of releasers) release();
    const settled = await Promise.all(inFlightResponses);
    for (const res of settled) expect(res.statusCode).toBe(200);

    // Every finished request freed its slot, so the mount serves again
    const next = server.inject({ method: 'POST', url: '/mcp', payload: '{}' });
    await vi.waitFor(() => expect(entered).toBe(MOUNT_MAX_CONCURRENT_REQUESTS + 1));
    releasers.at(-1)?.();
    expect((await next).statusCode).toBe(200);

    await server.close();
  });

  describe('an adapter that answers its own busy refusal', () => {
    const ROUTE = '/.well-known/fake.json';

    // Hold every slot on the mount until `release` finishes the requests
    // and closes the server
    async function filled(
      refuseBusy: NonNullable<HttpProtocolAdapter['refuseBusy']>,
      logger: Logger = NOOP_LOGGER,
      listen = false,
    ) {
      const server = Fastify({ logger: false });
      let entered = 0;
      const releasers: Array<() => void> = [];
      const blocking = async (_req: http.IncomingMessage, res: http.ServerResponse) => {
        entered += 1;
        await new Promise<void>((resolve) => releasers.push(resolve));
        res.writeHead(200);
        res.end('{}');
      };
      const adapter = createFakeHttpAdapter({
        mountPath: '/acp',
        handleHttp: blocking,
        additionalHttpRoutes: [{ method: 'GET', path: ROUTE, handleHttp: blocking }],
        refuseBusy,
      });
      await startAndMountAdapters({
        server,
        adapters: [adapter],
        context: fakeContext(),
        logger,
        clock,
      });
      if (listen) await server.listen({ port: 0, host: '127.0.0.1' });
      const inFlight = Array.from({ length: MOUNT_MAX_CONCURRENT_REQUESTS }, () =>
        server.inject({ method: 'POST', url: '/acp/x', payload: '{}' }),
      );
      await vi.waitFor(() => expect(entered).toBe(MOUNT_MAX_CONCURRENT_REQUESTS));
      return {
        server,
        entered: () => entered,
        release: async () => {
          for (const release of releasers) release();
          await Promise.all(inFlight);
          await server.close();
        },
      };
    }

    // Exercise the busy response on the mount or the adapter's fixed route
    async function refused(
      url: string,
      refuseBusy: NonNullable<HttpProtocolAdapter['refuseBusy']>,
      logger: Logger = NOOP_LOGGER,
    ) {
      const { server, entered, release } = await filled(refuseBusy, logger);
      const busy = await server.inject(
        url === ROUTE ? { method: 'GET', url } : { method: 'POST', url, payload: '{}' },
      );
      const enteredWhenRefused = entered();
      await release();
      return { busy, enteredWhenRefused };
    }

    // Echo the request URL and retry delay so the test can check both arguments
    const answering: NonNullable<HttpProtocolAdapter['refuseBusy']> = (req, res, seconds) => {
      res.writeHead(503, { 'content-type': 'application/x-fake', 'retry-after': String(seconds) });
      res.end(`busy ${req.url}`);
    };

    it.each([
      ['the mount', '/acp/x'],
      ['a fixed route', ROUTE],
    ])('sends its answer on %s, without entering the handler', async (_label, url) => {
      const { busy, enteredWhenRefused } = await refused(url, answering);

      expect(busy.statusCode).toBe(503);
      expect(busy.headers['content-type']).toBe('application/x-fake');
      expect(busy.headers['retry-after']).toBe('1');
      expect(busy.body).toBe(`busy ${url}`);
      expect(enteredWhenRefused).toBe(MOUNT_MAX_CONCURRENT_REQUESTS);
    });

    it.each([
      [
        'throws',
        () => {
          throw new Error('broken refusal');
        },
        ['Protocol adapter busy refusal threw'],
      ],
      ['writes nothing', () => {}, []],
    ])('falls back to the GATEWAY_BUSY envelope when it %s', async (_label, refuseBusy, logged) => {
      const error = vi.fn();
      const logger: Logger = { ...NOOP_LOGGER, error, child: () => logger };
      const { busy } = await refused('/acp/x', refuseBusy, logger);

      expect(busy.statusCode).toBe(503);
      expect(busy.headers['retry-after']).toBe('1');
      expect(JSON.parse(busy.body)).toMatchObject({ code: 'GATEWAY_BUSY', retryable: true });
      expect(error.mock.calls.map(([, message]) => message)).toEqual(logged);
    });

    // Use a real socket to check whether the refusal sends the terminating
    // chunk (`0\r\n\r\n`) or closes the connection mid-response
    async function refusedOverSocket(refuseBusy: NonNullable<HttpProtocolAdapter['refuseBusy']>) {
      const { server, release } = await filled(refuseBusy, NOOP_LOGGER, true);
      const port = (server.server.address() as net.AddressInfo).port;
      const socket = net.connect(port, '127.0.0.1');
      const seen = { received: '', closed: false };
      socket.on('data', (data) => {
        seen.received += data.toString('latin1');
      });
      socket.on('close', () => {
        seen.closed = true;
      });
      socket.on('error', () => {});
      socket.write('POST /acp/x HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}');
      return { seen, socket, release };
    }

    it('ends a refusal that returns without ending its response', async () => {
      const { seen, socket, release } = await refusedOverSocket((_req, res) => {
        res.writeHead(503, { 'content-type': 'text/plain' });
        res.write('busy');
      });

      await vi.waitFor(() => expect(seen.received.endsWith('0\r\n\r\n')).toBe(true));
      expect(seen.received).toMatch(/^HTTP\/1\.1 503 [\s\S]*\r\n\r\n4\r\nbusy\r\n0\r\n\r\n$/);
      socket.destroy();
      await release();
    });

    // The mount checks capacity before applying the body limit. Even a
    // refusal that requests keep-alive must stop parsing the unread body.
    const keepingAlive: NonNullable<HttpProtocolAdapter['refuseBusy']> = (_req, res, seconds) => {
      res.writeHead(503, { connection: 'keep-alive', 'retry-after': String(seconds) });
      res.end('busy');
    };

    it.each([
      ['its own answer', answering, 'close'],
      ['the GATEWAY_BUSY envelope', () => {}, 'close'],
      ['an answer that asks for keep-alive', keepingAlive, 'keep-alive'],
    ])(
      'closes the connection after %s instead of reading the upload',
      async (_label, refuseBusy, connection) => {
        const { server, release } = await filled(refuseBusy, NOOP_LOGGER, true);
        const port = (server.server.address() as net.AddressInfo).port;
        // Let the client continue writing after the server sends FIN
        const socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
        const events: string[] = [];
        let received = '';
        socket.on('data', (data) => {
          received += data.toString('latin1');
        });
        socket.on('end', () => events.push('end'));
        socket.on('error', (error: NodeJS.ErrnoException) => events.push(`error ${error.code}`));
        const closed = new Promise<void>((resolve) => socket.on('close', () => resolve()));
        const chunk = `4000\r\n${'x'.repeat(0x4000)}\r\n`;
        socket.write(
          `POST /acp/x HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n${chunk}`,
        );

        await vi.waitFor(() => expect(events).toContain('end'));
        // Continue the upload to check that the connection closes without a reset
        for (let i = 0; i < 10; i += 1) {
          socket.write(chunk);
          await new Promise((resolve) => setImmediate(resolve));
        }
        socket.end();
        await closed;

        expect(received).toMatch(/^HTTP\/1\.1 503 /);
        expect(received.toLowerCase()).toContain(`\r\nconnection: ${connection}\r\n`);
        expect(events).toEqual(['end']);
        await release();
      },
    );

    it('closes the connection when the refusal throws after sending headers', async () => {
      const { seen, release } = await refusedOverSocket((_req, res) => {
        res.writeHead(503, { 'content-type': 'text/plain' });
        res.write('busy');
        throw new Error('half-written refusal');
      });

      await vi.waitFor(() => expect(seen.closed).toBe(true));
      // A missing terminating chunk tells the client the response is incomplete
      expect(seen.received.endsWith('0\r\n\r\n')).toBe(false);
      await release();
    });
  });

  describe('an adapter that answers its own oversized-body refusal', () => {
    const ROUTE = '/.well-known/fake-upload';
    interface Answer {
      status: number | undefined;
      contentType: string | undefined;
      body: string;
      complete: boolean;
    }

    // Flush headers, then send 64 KiB chunks until the response starts
    function upload(port: number, path: string): Promise<Answer> {
      return new Promise((resolve) => {
        const req = http.request({ host: '127.0.0.1', port, path, method: 'POST' });
        const answer: Answer = {
          status: undefined,
          contentType: undefined,
          body: '',
          complete: false,
        };
        let answered = false;
        req.on('error', () => resolve(answer));
        req.on('response', (res) => {
          answered = true;
          answer.status = res.statusCode;
          answer.contentType = res.headers['content-type'];
          res.setEncoding('utf8');
          res.on('data', (c: string) => {
            answer.body += c;
          });
          res.on('end', () => resolve({ ...answer, complete: true }));
          res.on('error', () => resolve(answer));
          res.on('close', () => resolve(answer));
        });
        req.flushHeaders();
        const chunk = Buffer.alloc(64 * 1024, 'x');
        let written = 0;
        const writeMore = (): void => {
          if (answered || req.destroyed) return;
          if (written >= MOUNT_BODY_LIMIT_BYTES * 4) {
            req.end();
            return;
          }
          written += chunk.length;
          if (req.write(chunk, () => {})) setImmediate(writeMore);
          else req.once('drain', writeMore);
        };
        setImmediate(writeMore);
      });
    }

    async function oversized(
      path: string,
      refuseTooLarge: NonNullable<HttpProtocolAdapter['refuseTooLarge']>,
      options: { logger?: Logger; startResponse?: boolean } = {},
    ): Promise<Answer> {
      const server = Fastify({ logger: false });
      const draining = async (req: http.IncomingMessage, res: http.ServerResponse) => {
        if (options.startResponse === true) {
          res.writeHead(200);
          res.write('started');
        }
        try {
          for await (const _chunk of req) {
            // Keep reading until the mount cuts the connection
          }
        } catch {
          // The socket closes when the upload passes the limit
        }
        if (!res.headersSent) res.writeHead(200);
        res.end();
      };
      const adapter = createFakeHttpAdapter({
        mountPath: '/acp',
        handleHttp: draining,
        additionalHttpRoutes: [{ method: 'POST', path: ROUTE, handleHttp: draining }],
        refuseTooLarge,
      });
      await startAndMountAdapters({
        server,
        adapters: [adapter],
        context: fakeContext(),
        logger: options.logger ?? NOOP_LOGGER,
        clock,
      });
      await server.listen({ port: 0, host: '127.0.0.1' });
      const address = server.server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      const answer = await upload(port, path);
      await server.close();
      return answer;
    }

    // Return the request URL and byte limit to verify both hook arguments
    const answering: NonNullable<HttpProtocolAdapter['refuseTooLarge']> = (req, res, maxBytes) => {
      res.writeHead(413, { 'content-type': 'application/x-fake' });
      res.end(`too large ${req.url} ${maxBytes}`);
    };

    it.each([
      ['the mount', '/acp/x'],
      ['a fixed route', ROUTE],
    ])('sends its answer on %s', async (_label, path) => {
      const answer = await oversized(path, answering);

      expect(answer).toEqual({
        status: 413,
        contentType: 'application/x-fake',
        body: `too large ${path} ${MOUNT_BODY_LIMIT_BYTES}`,
        complete: true,
      });
    });

    it.each([
      [
        'throws',
        () => {
          throw new Error('broken refusal');
        },
        ['Protocol adapter oversized-body refusal threw'],
      ],
      ['writes nothing', () => {}, []],
    ])('falls back to the JSON-RPC 413 when it %s', async (_label, refuseTooLarge, logged) => {
      const error = vi.fn();
      const logger: Logger = { ...NOOP_LOGGER, error, child: () => logger };
      const answer = await oversized('/acp/x', refuseTooLarge, { logger });

      expect([answer?.status, answer?.complete]).toEqual([413, true]);
      expect(JSON.parse(answer?.body ?? '{}')).toMatchObject({
        jsonrpc: '2.0',
        error: { code: -32600, message: expect.stringContaining(String(MOUNT_BODY_LIMIT_BYTES)) },
      });
      expect(error.mock.calls.map(([, message]) => message)).toEqual(logged);
    });

    // Use a large response to exercise the wait for buffered bytes to flush
    it('closes the connection only once a long answer is written', async () => {
      const long = 'x'.repeat(8 * 1024 * 1024);
      const answer = await oversized('/acp/x', (_req, res) => {
        res.writeHead(413, { 'content-type': 'application/x-fake' });
        res.end(long);
      });

      expect([answer?.status, answer?.complete, answer?.body.length]).toEqual([
        413,
        true,
        long.length,
      ]);
    });

    it('is not asked once the adapter has started its own response', async () => {
      const refuseTooLarge = vi.fn();
      const warn = vi.fn();
      const logger: Logger = { ...NOOP_LOGGER, warn, child: () => logger };
      const answer = await oversized('/acp/x', refuseTooLarge, { logger, startResponse: true });

      // This status comes from the response already in progress
      expect(answer?.status).toBe(200);
      expect(warn.mock.calls.map(([, message]) => message)).toEqual([
        'Request body exceeded the mount body limit; connection closed',
      ]);
      expect(refuseTooLarge).not.toHaveBeenCalled();
    });
  });

  it("does not leak a socket 'close' listener per request on a keep-alive connection", async () => {
    // Under keep-alive, the normal mode for an MCP client, every request adds
    // listeners to the same socket. N requests over one server-side socket must
    // leave the listener count flat, not growing toward MaxListenersExceeded.
    const server = Fastify({ logger: false });
    const adapter = createFakeHttpAdapter({
      mountPath: '/mcp',
      handleHttp: async (_req, res) => {
        res.writeHead(200);
        res.end('{}');
      },
    });

    await startAndMountAdapters({
      server,
      adapters: [adapter],
      context: fakeContext(),
      logger: NOOP_LOGGER,
      clock,
    });

    let serverSocket: import('node:net').Socket | undefined;
    server.server.on('connection', (socket) => {
      serverSocket = socket;
    });

    await server.listen({ port: 0, host: '127.0.0.1' });
    const address = server.server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;

    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const REQUEST_COUNT = 20;
    for (let i = 0; i < REQUEST_COUNT; i++) {
      await new Promise<void>((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port, path: '/mcp', method: 'GET', agent },
          (res) => {
            res.resume();
            res.on('end', resolve);
          },
        );
        req.on('error', reject);
        req.end();
      });
    }

    expect(serverSocket).toBeDefined();
    expect(serverSocket?.listenerCount('close')).toBe(1);

    agent.destroy();
    await server.close();
  });

  it('getAdapterHealth falls back to fail when health() itself throws', async () => {
    const adapter = createFakeProtocolAdapter({
      health: async () => {
        throw new Error('health check exploded');
      },
    });
    const runtime: AdapterRuntime = { adapter };
    const health = await getAdapterHealth(runtime, clock);
    expect(health.status).toBe('fail');
    expect(health.detail).toContain('health check exploded');
  });

  it('a handleHttp that throws still results in a response and does not crash the server', async () => {
    const server = Fastify({ logger: false });
    const adapter = createFakeHttpAdapter({
      mountPath: '/broken',
      handleHttp: async () => {
        throw new Error('adapter transport bug');
      },
    });

    await startAndMountAdapters({
      server,
      adapters: [adapter],
      context: fakeContext(),
      logger: NOOP_LOGGER,
      clock,
    });
    await server.ready();

    const res = await server.inject({ method: 'GET', url: '/broken' });
    expect(res.statusCode).toBe(500);
    await server.close();
  });

  it('supports a mountPath with a trailing slash', async () => {
    const server = Fastify({ logger: false });
    const adapter = createFakeHttpAdapter({ mountPath: '/mcp/' });
    await startAndMountAdapters({
      server,
      adapters: [adapter],
      context: fakeContext(),
      logger: NOOP_LOGGER,
      clock,
    });
    await server.ready();
    const res = await server.inject({ method: 'GET', url: '/mcp/nested' });
    expect(res.statusCode).toBe(200);
    await server.close();
  });

  it('does not try to write a second response when handleHttp throws after already sending headers', async () => {
    const server = Fastify({ logger: false });
    const adapter = createFakeHttpAdapter({
      mountPath: '/mcp',
      handleHttp: async (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('partial');
        throw new Error('boom after headers sent');
      },
    });
    await startAndMountAdapters({
      server,
      adapters: [adapter],
      context: fakeContext(),
      logger: NOOP_LOGGER,
      clock,
    });
    await server.ready();
    const res = await server.inject({ method: 'GET', url: '/mcp' });
    // The response still completes with the 200 the adapter wrote, not a
    // synthetic 500, because headers were sent before the throw
    expect(res.statusCode).toBe(200);
    await server.close();
  });

  it('getAdapterHealth tolerates a non-Error value thrown by health()', async () => {
    const adapter = createFakeProtocolAdapter({
      health: async () => {
        throw 'plain string failure';
      },
    });
    const health = await getAdapterHealth({ adapter }, clock);
    expect(health.status).toBe('fail');
    expect(health.detail).toBe('plain string failure');
  });

  it('stopAdapters calls stop() on every adapter and tolerates one throwing', async () => {
    const stopped: string[] = [];
    const good = createFakeProtocolAdapter({
      name: 'http',
      stop: async () => {
        stopped.push('good');
      },
    });
    const bad = createFakeProtocolAdapter({
      name: 'mcp',
      stop: async () => {
        throw new Error('stop failed');
      },
    });
    await stopAdapters([{ adapter: good }, { adapter: bad }], NOOP_LOGGER);
    expect(stopped).toEqual(['good']);
  });
});

describe('adapter-owned additional HTTP routes', () => {
  // A protocol whose spec pins a discovery URL outside its own mount
  function cardAdapter(overrides: Partial<HttpProtocolAdapter> = {}): HttpProtocolAdapter {
    return createFakeHttpAdapter({
      name: 'a2a',
      mountPath: '/fake',
      additionalHttpRoutes: [
        {
          method: 'GET',
          path: '/.well-known/fake-card.json',
          handleHttp: async (_req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{"card":true}');
          },
        },
      ],
      ...overrides,
    });
  }

  async function mount(adapters: readonly ProtocolAdapter[]): Promise<FastifyInstance> {
    const server = Fastify({ logger: false });
    await startAndMountAdapters({
      server,
      adapters,
      context: fakeContext(),
      logger: NOOP_LOGGER,
      clock,
    });
    await server.ready();
    return server;
  }

  it('mounts the primary mount and the fixed route', async () => {
    const server = await mount([cardAdapter()]);

    expect((await server.inject({ method: 'GET', url: '/fake' })).payload).toBe(
      'fake-adapter-response',
    );
    const card = await server.inject({ method: 'GET', url: '/.well-known/fake-card.json' });
    expect(card.statusCode).toBe(200);
    expect(card.payload).toBe('{"card":true}');

    await server.close();
  });

  it('scopes a fixed route to its declared method', async () => {
    const server = await mount([cardAdapter()]);
    const res = await server.inject({ method: 'POST', url: '/.well-known/fake-card.json' });
    expect(res.statusCode).toBe(404);
    await server.close();
  });

  it('hands a POST body to a fixed route unconsumed, like the mount', async () => {
    const sent = JSON.stringify({ hello: 'world' });
    let seen = '';
    const adapter = cardAdapter({
      additionalHttpRoutes: [
        {
          method: 'POST',
          path: '/.well-known/fake-card.json',
          handleHttp: async (req, res) => {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(chunk as Buffer);
            seen = Buffer.concat(chunks).toString('utf8');
            res.writeHead(200);
            res.end();
          },
        },
      ],
    });
    const server = await mount([adapter]);

    const res = await server.inject({
      method: 'POST',
      url: '/.well-known/fake-card.json',
      headers: { 'content-type': 'application/json' },
      payload: sent,
    });
    expect(res.statusCode).toBe(200);
    expect(seen).toBe(sent);

    await server.close();
  });

  it('isolates a throwing fixed-route handler, leaving the mount serving', async () => {
    const adapter = cardAdapter({
      additionalHttpRoutes: [
        {
          method: 'GET',
          path: '/.well-known/fake-card.json',
          handleHttp: async () => {
            throw new Error('card generation blew up');
          },
        },
      ],
    });
    const server = await mount([adapter]);

    expect(
      (await server.inject({ method: 'GET', url: '/.well-known/fake-card.json' })).statusCode,
    ).toBe(500);
    expect((await server.inject({ method: 'GET', url: '/fake' })).statusCode).toBe(200);

    await server.close();
  });

  it('mounts no fixed route for an adapter that failed to start', async () => {
    const server = Fastify({ logger: false });
    const runtimes = await startAndMountAdapters({
      server,
      adapters: [
        cardAdapter({
          start: async () => {
            throw new Error('nope');
          },
        }),
        createFakeHttpAdapter({ name: 'mcp', mountPath: '/mcp' }),
      ],
      context: fakeContext(),
      logger: NOOP_LOGGER,
      clock,
    });
    await server.ready();

    expect(runtimes[0]?.startFailure?.status).toBe('fail');
    expect(
      (await server.inject({ method: 'GET', url: '/.well-known/fake-card.json' })).statusCode,
    ).toBe(404);
    expect((await server.inject({ method: 'GET', url: '/fake' })).statusCode).toBe(404);
    // The healthy adapter is untouched by its neighbor's failure
    expect((await server.inject({ method: 'GET', url: '/mcp' })).statusCode).toBe(200);

    await server.close();
  });

  // Fastify would only fail server.ready() with an FST_ERR_DUPLICATED_ROUTE
  // naming no adapter
  it('rejects two adapters claiming the same fixed route, before either starts', async () => {
    const server = Fastify({ logger: false });
    const started: string[] = [];
    const first = cardAdapter({ start: async () => void started.push('a2a') });
    const second = createFakeHttpAdapter({
      name: 'mcp',
      mountPath: '/mcp',
      start: async () => void started.push('mcp'),
      additionalHttpRoutes: [
        {
          method: 'GET',
          path: '/.well-known/fake-card.json',
          handleHttp: async (_req, res) => {
            res.end();
          },
        },
      ],
    });

    await expect(
      startAndMountAdapters({
        server,
        adapters: [first, second],
        context: fakeContext(),
        logger: NOOP_LOGGER,
        clock,
      }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    expect(started).toEqual([]);

    await server.close();
  });

  it('rejects a fixed route swallowed by another adapter mount wildcard', async () => {
    const server = Fastify({ logger: false });
    const nested = createFakeHttpAdapter({
      name: 'mcp',
      mountPath: '/mcp',
      additionalHttpRoutes: [
        {
          method: 'GET',
          path: '/fake/card',
          handleHttp: async (_req, res) => {
            res.end();
          },
        },
      ],
    });

    await expect(
      startAndMountAdapters({
        server,
        adapters: [cardAdapter(), nested],
        context: fakeContext(),
        logger: NOOP_LOGGER,
        clock,
      }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

    await server.close();
  });

  it('allows an adapter to serve a fixed route under its own mount', async () => {
    const server = await mount([
      cardAdapter({
        additionalHttpRoutes: [
          {
            method: 'GET',
            path: '/fake/card',
            handleHttp: async (_req, res) => {
              res.writeHead(200);
              res.end('own-sub-route');
            },
          },
        ],
      }),
    ]);

    expect((await server.inject({ method: 'GET', url: '/fake/card' })).payload).toBe(
      'own-sub-route',
    );
    await server.close();
  });
});
