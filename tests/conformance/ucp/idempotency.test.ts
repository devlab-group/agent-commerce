/**
 * Count merchant calls when a platform retries a checkout change. Two
 * identical responses could hide a second call that placed another order.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IdempotencyScope, ReceiptStore } from '../../../src/core';
import {
  COMPLETE_REQUEST,
  CREATE_REQUEST,
  UPDATE_REQUEST,
} from '../../unit/protocols-ucp/fixtures';
import {
  CHECKOUT,
  COMPLETED,
  type StartUcpStackOptions,
  startUcpStack,
  type UcpRequestInit,
  type UcpStack,
  ucpFetch,
} from './support/gateway';

// The adapter accepts keys as short as 22 characters
const KEY = 'abcdefghijklmnopqrstuv';

let stacks: UcpStack[];
let dir: string;

beforeEach(() => {
  stacks = [];
  dir = mkdtempSync(join(tmpdir(), 'agent-commerce-ucp-claims-'));
});

afterEach(async () => {
  for (const stack of stacks) await stack.close();
  rmSync(dir, { recursive: true, force: true });
});

async function start(options?: StartUcpStackOptions): Promise<UcpStack> {
  const stack = await startUcpStack(options);
  stacks.push(stack);
  return stack;
}

const complete = (stack: UcpStack, init: UcpRequestInit = {}) =>
  ucpFetch(stack, '/checkout-sessions/chk_1/complete', {
    key: KEY,
    body: COMPLETE_REQUEST,
    ...init,
  });

function gate(): { readonly until: Promise<void>; readonly open: () => void } {
  let open = (): void => {};
  const until = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { until, open };
}

describe('a key that was used before', () => {
  it.each([
    ['create', 'POST', '', CREATE_REQUEST, 201],
    ['update', 'PUT', '/chk_1', UPDATE_REQUEST, 200],
    ['complete', 'POST', '/chk_1/complete', COMPLETE_REQUEST, 200],
    ['cancel', 'POST', '/chk_1/cancel', undefined, 200],
  ])(
    'replays the stored %s answer without calling the merchant',
    async (_name, method, path, body, status) => {
      const stack = await start();
      const send = () => ucpFetch(stack, `/checkout-sessions${path}`, { method, body, key: KEY });
      const first = await send();
      stack.nextReply({ status: 200, body: { ...CHECKOUT, id: 'another' } });
      const second = await send();

      expect(first.status).toBe(status);
      expect(second.status).toBe(status);
      expect(second.body).toEqual(first.body);
      expect(second.headers.get('cache-control')).toBe('no-store');
      expect(stack.calls).toHaveLength(1);
    },
  );

  it('is refused with another body, even when only a space differs', async () => {
    const stack = await start();
    const raw = JSON.stringify(COMPLETE_REQUEST);
    await complete(stack, { raw });
    const respaced = await complete(stack, { raw: `${raw} ` });
    const same = await complete(stack, { raw });

    expect(respaced.status).toBe(409);
    expect(respaced.body['code']).toBe('idempotency_conflict');
    expect(same.status).toBe(200);
    expect(stack.calls).toHaveLength(1);
  });

  it('runs again on another checkout, another operation and for another platform', async () => {
    const stack = await start();
    await complete(stack);
    await ucpFetch(stack, '/checkout-sessions/chk_2/complete', {
      key: KEY,
      body: COMPLETE_REQUEST,
    });
    await ucpFetch(stack, '/checkout-sessions/chk_1/cancel', { key: KEY });
    stack.nextReply({ status: 200, body: { ...COMPLETED, id: 'chk_other' } });
    const other = await complete(stack, { platform: 'other' });

    expect(other.body['id']).toBe('chk_other');
    expect(stack.calls.map(({ path }) => path)).toEqual([
      '/checkouts/chk_1/complete',
      '/checkouts/chk_2/complete',
      '/checkouts/chk_1/cancel',
      '/checkouts/chk_1/complete',
    ]);
    // Each call gets a distinct merchant key derived from the same platform key
    const merchantKeys = stack.calls.map(({ headers }) => headers['idempotency-key']);
    expect(new Set(merchantKeys).size).toBe(4);
    for (const key of merchantKeys) expect(key).toMatch(/^[0-9a-f]{64}$/);
  });
});

it('without a key, runs every request and gives the merchant none', async () => {
  const stack = await start();
  await complete(stack, { key: undefined } as never);
  await complete(stack, { key: undefined } as never);

  expect(stack.calls).toHaveLength(2);
  expect(stack.calls[0]?.headers).not.toHaveProperty('idempotency-key');
});

it('answers 503 with Retry-After while the first request runs, then replays it', async () => {
  const stack = await start();
  const { until, open } = gate();
  stack.nextReply({ status: 200, body: COMPLETED, until });
  const first = complete(stack);
  await vi.waitFor(() => expect(stack.calls).toHaveLength(1));
  const duplicate = await complete(stack);
  open();
  await first;
  const retry = await complete(stack);

  expect(duplicate.status).toBe(503);
  expect(duplicate.body['code']).toBe('request_in_progress');
  expect(duplicate.headers.get('retry-after')).toBe('1');
  expect(retry.body).toEqual((await first).body);
  expect(stack.calls).toHaveLength(1);
});

describe('after a failure', () => {
  it.each([
    ['answered 500', { status: 500, body: {} }],
    ['answered 503', { status: 503, body: {}, headers: { 'retry-after': '1' } }],
    ['answered 401', { status: 401, body: {} }],
    ['answered with something that is not UCP', { status: 200, body: { ok: true } }],
    ['answered with an unexpected 2xx', { status: 202, body: COMPLETED }],
  ])('never runs the request again when the merchant %s', async (_label, reply) => {
    const stack = await start();
    stack.nextReply(reply);
    const first = await complete(stack);
    const retry = await complete(stack);

    expect(first.status).toBe(500);
    expect(first.body['code']).toBe('merchant_error');
    expect(first.headers.get('retry-after')).toBeNull();
    expect(retry.status).toBe(500);
    expect(retry.body['code']).toBe('outcome_unknown');
    expect(retry.headers.get('retry-after')).toBeNull();
    expect(stack.calls).toHaveLength(1);
  });

  it('never runs the request again when the merchant did not answer in time', async () => {
    const stack = await start({ backendTimeoutMs: 50 });
    const { until, open } = gate();
    stack.nextReply({ status: 200, body: COMPLETED, until });
    const first = await complete(stack);
    const retry = await complete(stack);
    open();

    expect([first.status, first.body['code']]).toEqual([500, 'merchant_error']);
    expect([retry.status, retry.body['code']]).toEqual([500, 'outcome_unknown']);
    expect(stack.calls).toHaveLength(1);
  });

  it('runs the request again after a merchant 429, under the same merchant key', async () => {
    const stack = await start();
    stack.nextReply({ status: 429, body: {}, headers: { 'retry-after': '7' } });
    const limited = await complete(stack);
    const retry = await complete(stack);

    expect([limited.status, limited.body['code']]).toEqual([429, 'rate_limited']);
    expect(limited.headers.get('retry-after')).toBe('7');
    expect(retry.status).toBe(200);
    expect(stack.calls).toHaveLength(2);
    expect(stack.calls[1]?.headers['idempotency-key']).toBe(
      stack.calls[0]?.headers['idempotency-key'],
    );
  });

  it('replays a refusal the merchant decided on', async () => {
    const stack = await start();
    stack.nextReply({ status: 409, body: { detail: 'already completed' } });
    const first = await complete(stack);
    const retry = await complete(stack);

    expect(first.status).toBe(200);
    expect(first.body['messages']).toEqual([
      expect.objectContaining({ code: 'conflict', severity: 'recoverable' }),
    ]);
    expect(retry.body).toEqual(first.body);
    expect(stack.calls).toHaveLength(1);
  });

  it('marks the request unresolved when the adapter itself fails after the call', async () => {
    // At this depth JSON.parse succeeds, but JSON.stringify fails during credential removal
    const depth = 200_000;
    const stack = await start();
    const unusable = {
      status: 200,
      body: `{"note":${'['.repeat(depth)}${']'.repeat(depth)}}`,
      headers: { 'content-type': 'application/json' },
    };
    stack.nextReply(unusable);
    const first = await complete(stack);
    const retry = await complete(stack);
    stack.nextReply(unusable);
    const read = await ucpFetch(stack, '/checkout-sessions/chk_1', { method: 'GET' });

    expect([read.status, read.body['code']]).toEqual([500, 'internal_error']);
    expect([first.status, first.body['code']]).toEqual([500, 'internal_error']);
    expect([retry.status, retry.body['code']]).toEqual([500, 'outcome_unknown']);
    expect(stack.calls).toHaveLength(2);
  });
});

describe('the store', () => {
  it('refuses with 503, before the merchant is called, when it cannot claim a key', async () => {
    const stack = await start({
      storeOverrides: () => ({
        claimIdempotencyKey: () => Promise.reject(new Error('disk full at /var/lib/secret')),
      }),
    });
    const result = await complete(stack);

    expect(result.status).toBe(503);
    expect(result.headers.get('retry-after')).toBe('5');
    expect(result.body).toEqual({
      code: 'service_unavailable',
      content: 'Idempotency keys cannot be checked right now.',
    });
    expect(stack.calls).toEqual([]);
  });

  it("still delivers the merchant's answer when it cannot be stored, and refuses the retry", async () => {
    const stack = await start({
      storeOverrides: () => ({
        updateIdempotencyKey: () => Promise.reject(new Error('disk full')),
      }),
    });
    const first = await complete(stack);
    const retry = await complete(stack);

    expect(first.status).toBe(200);
    expect(first.body['status']).toBe('completed');
    expect([retry.status, retry.body['code']]).toEqual([503, 'request_in_progress']);
    expect(stack.calls).toHaveLength(1);
  });

  it.each([
    [undefined, 48],
    [24, 24],
  ])('keeps a key for the configured time (%s -> %s hours)', async (retentionHours, hours) => {
    const claimed: { scope: IdempotencyScope; expiresAt: string }[] = [];
    const stack = await start({
      ...(retentionHours !== undefined ? { retentionHours } : {}),
      storeOverrides: (store: ReceiptStore) => ({
        claimIdempotencyKey: async (scope, fingerprint, expiresAt) => {
          claimed.push({ scope, expiresAt });
          return (await store.claimIdempotencyKey?.(scope, fingerprint, expiresAt)) as never;
        },
      }),
    });
    const before = Date.now();
    await complete(stack);
    const after = Date.now();

    const expiry = Date.parse(claimed[0]?.expiresAt ?? '') - hours * 3_600_000;
    expect(expiry).toBeGreaterThanOrEqual(before);
    expect(expiry).toBeLessThanOrEqual(after);
    // ACP recovery picks up endpoints starting with `/`, so UCP needs its own prefix
    expect(claimed[0]?.scope).toEqual({
      deployment: 'http://127.0.0.1:8080',
      endpoint: 'ucp:google:/checkout-sessions/chk_1/complete',
      key: KEY,
    });
  });
});

it('after a restart, replays finished requests and never reruns an interrupted one', async () => {
  const storePath = join(dir, 'receipts.sqlite');
  const before = await start({ storePath });
  const finished = await complete(before);
  const { until, open } = gate();
  before.nextReply({ status: 200, body: { ...CHECKOUT, status: 'canceled' }, until });
  const interrupted = ucpFetch(before, '/checkout-sessions/chk_1/cancel', { key: KEY });
  await vi.waitFor(() => expect(before.calls).toHaveLength(2));

  // Reopen the database before the merchant replies to simulate a crash
  // with a claim still in flight. Profile URLs change between servers, but
  // the platform IDs that scope the keys stay the same.
  const after = await start({ storePath });
  const replayed = await complete(after);
  const cancel = await ucpFetch(after, '/checkout-sessions/chk_1/cancel', { key: KEY });
  open();
  await interrupted;

  expect(replayed.body).toEqual(finished.body);
  expect([cancel.status, cancel.body['code']]).toEqual([500, 'outcome_unknown']);
  expect(after.calls).toEqual([]);
});
