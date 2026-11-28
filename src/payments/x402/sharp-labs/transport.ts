// Send JSON to Sharp Labs over pooled connections with a deadline and response size limit
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';

// Cap buffered response bodies before parsing JSON
const MAX_ANSWER_BYTES = 64 * 1024;
// Retire idle sockets before the expected server timeout to reduce reuse races
const IDLE_SOCKET_MS = 55_000;

/** An HTTP status with a parsed body if available, or a transport failure */
export type Answer =
  | { readonly kind: 'answer'; readonly status: number; readonly body: unknown }
  | { readonly kind: 'too-large' | 'timeout' | 'network' };

/**
 * Wrap a valid JSON integer literal for `JSON.stringify` to preserve its
 * digits exactly. For a token with 18 decimals, about 0.009 tokens in base
 * units reaches JavaScript's safe integer limit.
 */
export function jsonInteger(digits: string): unknown {
  // Supply the `JSON.rawJSON` signature for the project's ES2023 typings
  return (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON(digits);
}

export interface Transport {
  /** Return request failures as answer kinds. Skip parsing redirect bodies */
  post(path: string, body: unknown, idempotencyKey: string, timeoutMs: number): Promise<Answer>;
  /** Closes the pooled sockets */
  close(): void;
}

export function createTransport(baseUrl: string, apiKey: string): Transport {
  const base = new URL(baseUrl);
  const secure = base.protocol === 'https:';
  const agent = secure
    ? new HttpsAgent({ keepAlive: true, timeout: IDLE_SOCKET_MS })
    : new HttpAgent({ keepAlive: true, timeout: IDLE_SOCKET_MS });
  const send = secure ? httpsRequest : httpRequest;
  // A proxy may serve the API under a path prefix
  const prefix = base.pathname.replace(/\/+$/, '');

  function post(path: string, body: unknown, idempotencyKey: string, timeoutMs: number) {
    const data = JSON.stringify(body);
    return new Promise<Answer>((resolve) => {
      let done = false;
      const finish = (answer: Answer) => {
        if (done) return;
        done = true;
        resolve(answer);
      };
      const req = send(
        // Attach the path to the origin, keeping a leading `//` in the path
        new URL(`${base.origin}${prefix}${path}`),
        {
          method: 'POST',
          agent,
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            authorization: `Bearer ${apiKey}`,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(data),
            'idempotency-key': idempotencyKey,
          },
        },
        (res) => read(res, req.destroy.bind(req), finish),
      );
      req.on('error', (error) =>
        finish({ kind: error.name === 'AbortError' ? 'timeout' : 'network' }),
      );
      req.end(data);
    });
  }

  return { post, close: () => agent.destroy() };
}

// Return redirects by status without requesting their destination
function read(res: IncomingMessage, abort: () => void, finish: (answer: Answer) => void): void {
  const status = res.statusCode ?? 0;
  if (status >= 300 && status < 400) {
    res.resume();
    finish({ kind: 'answer', status, body: undefined });
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  res.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_ANSWER_BYTES) {
      finish({ kind: 'too-large' });
      abort();
      return;
    }
    chunks.push(chunk);
  });
  res.on('end', () =>
    finish({ kind: 'answer', status, body: parseJson(Buffer.concat(chunks).toString('utf8')) }),
  );
  // Report a network failure if the response stream errors before the request finishes
  res.on('error', () => finish({ kind: 'network' }));
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
