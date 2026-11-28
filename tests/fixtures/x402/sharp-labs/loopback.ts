/**
 * Loopback server that records requests to Sharp Labs' `/v2/score` and
 * `/v1/outcomes`. By default it returns the sandbox score fixture and
 * accepts outcome reports.
 */
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import scoreAnswer from './score-answer.json' with { type: 'json' };

export type SharpPath = '/v2/score' | '/v1/outcomes';

export interface SharpRequest {
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  /** Raw request body for checking integers before JSON parsing can round them */
  readonly raw: string;
  /** The parsed JSON body */
  readonly body: Record<string, unknown>;
}

/** Handle a request. Leave the response open to simulate a hang */
export type Responder = (request: SharpRequest, res: ServerResponse) => void;

export interface LoopbackSharp {
  readonly url: string;
  /** Every request, in arrival order */
  readonly requests: readonly SharpRequest[];
  /** TCP connections accepted since the fake started */
  connections(): number;
  received(path: SharpPath): SharpRequest[];
  /** Set the handler for a path until replaced */
  respond(path: SharpPath, responder: Responder): void;
  /** Drops open connections, ending any request left hanging */
  close(): Promise<void>;
}

export const SCORE_ANSWER = scoreAnswer;

export const json =
  (status: number, body: unknown): Responder =>
  (_request, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

export async function startLoopbackSharp(): Promise<LoopbackSharp> {
  const requests: SharpRequest[] = [];
  const responders = new Map<string, Responder>([
    ['/v2/score', json(200, scoreAnswer)],
    ['/v1/outcomes', json(201, { outcomeId: 'out_1', replayed: false })],
  ]);
  let connections = 0;

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const path = (req.url ?? '').split('?')[0] ?? '';
    const raw = Buffer.concat(chunks).toString('utf8');
    const request = {
      path,
      headers: req.headers,
      raw,
      body: JSON.parse(raw || '{}') as Record<string, unknown>,
    };
    requests.push(request);
    const responder = responders.get(path);
    if (responder === undefined) {
      res.writeHead(404).end();
      return;
    }
    responder(request, res);
  });
  server.on('connection', () => {
    connections += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    connections: () => connections,
    received: (path) => requests.filter((request) => request.path === path),
    respond: (path, responder) => {
      responders.set(path, responder);
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
