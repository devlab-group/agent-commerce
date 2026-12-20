/**
 * Exercise the checkout lifecycle against a merchant fixture that owns
 * session state (RFC §2.2). Check that the gateway routes each operation to
 * the right session and returns the fixture's results and refusals.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { validateAcpDocument } from '../../../src/protocols/acp/validation';
import {
  type AcpStack,
  acpFetch,
  COMPLETE_REQUEST,
  CREATE_REQUEST,
  startAcpStack,
  UPDATE_REQUEST,
} from './support/gateway';

let stack: AcpStack;

beforeEach(async () => {
  stack = await startAcpStack({ stateful: true });
});

afterEach(async () => {
  await stack.close();
});

const session = (id: string, action = '') => `/acp/checkout_sessions/${id}${action}`;

// The gateway keeps the fixture's ACP error type and code and supplies its
// own message
function expectRelayed(body: Record<string, unknown>, code: string, merchantMessage: string): void {
  expect(body).toMatchObject({ type: 'invalid_request', code });
  expect(body['message']).not.toBe(merchantMessage);
}

describe('one session through its lifecycle', () => {
  it('§2.2, §4.1-§4.5: creates, updates, reads, completes and reads one session, then refuses to cancel it', async () => {
    const created = await acpFetch(stack, '/acp/checkout_sessions', { body: CREATE_REQUEST });
    const id = String(created.body['id']);
    const updated = await acpFetch(stack, session(id), { body: UPDATE_REQUEST });
    const open = await acpFetch(stack, session(id), { method: 'GET' });
    const completed = await acpFetch(stack, session(id, '/complete'), { body: COMPLETE_REQUEST });
    const done = await acpFetch(stack, session(id), { method: 'GET' });
    const cancel = await acpFetch(stack, session(id, '/cancel'));

    expect(created.status).toBe(201);
    expect(id).toBe('cs_1');
    expect([updated.status, updated.body['id']]).toEqual([200, id]);
    expect([open.status, open.body['status']]).toEqual([200, 'ready_for_payment']);
    expect(completed.status).toBe(200);
    expect(validateAcpDocument('checkoutSessionWithOrder', completed.body)).toBeUndefined();
    expect(completed.body).toMatchObject({
      id,
      status: 'completed',
      order: { checkout_session_id: id },
    });
    expect([done.status, done.body['status']]).toEqual([200, 'completed']);
    expect(cancel.status).toBe(405);
    expectRelayed(cancel.body, 'not_cancelable', 'merchant: session ended');
    expect(stack.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'POST /checkout_sessions',
      'POST /checkout_sessions/cs_1',
      'GET /checkout_sessions/cs_1',
      'POST /checkout_sessions/cs_1/complete',
      'GET /checkout_sessions/cs_1',
      'POST /checkout_sessions/cs_1/cancel',
    ]);
  });

  it('§4.5: cancels an open session once, then answers 405 to a second cancel', async () => {
    const created = await acpFetch(stack, '/acp/checkout_sessions', { body: CREATE_REQUEST });
    const id = String(created.body['id']);
    const canceled = await acpFetch(stack, session(id, '/cancel'));
    const again = await acpFetch(stack, session(id, '/cancel'));

    expect([canceled.status, canceled.body['id'], canceled.body['status']]).toEqual([
      200,
      id,
      'canceled',
    ]);
    expect(again.status).toBe(405);
    expectRelayed(again.body, 'not_cancelable', 'merchant: session ended');
  });

  it.each([
    ['retrieve', 'GET', '', undefined],
    ['update', 'POST', '', UPDATE_REQUEST],
    ['complete', 'POST', '/complete', COMPLETE_REQUEST],
    ['cancel', 'POST', '/cancel', undefined],
  ])(
    '§4.3: answers 404 to %s for a session the merchant never issued',
    async (_op, method, action, body) => {
      const result = await acpFetch(stack, session('cs_unknown', action), {
        method,
        ...(body !== undefined ? { body } : {}),
      });

      expect(result.status).toBe(404);
      expectRelayed(result.body, 'not_found', 'merchant: unknown session');
      expect(stack.calls).toHaveLength(1);
    },
  );
});
