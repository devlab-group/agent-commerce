/**
 * The single execution path every protocol adapter converges on. The order is a
 * security boundary; do not reorder:
 *
 * 1. resolve resource (RESOURCE_NOT_FOUND)
 * 2. strip reserved input fields, validate input and the backend request shape
 *    (INPUT_INVALID, or BACKEND_ERROR for an illegal configured header)
 * 3. resolve price
 * 4. free: straight to the backend
 * 5. for a paid request, validate retry support and resolve payment and
 *    authorization providers. If the proof is missing or names an unoffered
 *    rail, return the offers that could be built. Otherwise check for a stored
 *    response to the same proof, then build the requirement, let the provider
 *    select the offer if supported, and verify the proof on that rail. Claim
 *    any retry key before reserving authorization and replay identities. The
 *    claim can also return a stored response.
 * 6. settle before calling the backend, or call the backend first and settle
 *    only if it succeeds. Finalize authorization according to the outcome
 *    (BACKEND_TIMEOUT / BACKEND_ERROR)
 * 7. persist receipt, finish the retry claim, emit events, return outcome
 */

import type { AuthorizationRecord } from '../../domain/authorization';
import type { PaymentMethodName } from '../../domain/common';
import type { PaymentResult } from '../../domain/payment';
import type { CommerceReceipt } from '../../domain/receipt';
import type { CanonicalRequest, ExecutionOutcome, ExecutionPipeline } from '../../domain/request';
import { type CommerceResource, DEFAULT_BACKEND_TIMEOUT_MS } from '../../domain/resource';
import {
  AUTHORIZATION_RECEIPT_DETAIL,
  AUTHORIZATION_RECEIPT_METADATA_KEY,
  RESERVED_INPUT_FIELDS,
} from '../../domain/wire';
import { CommerceError, toCommerceError } from '../../errors';
import type { BackendResponse } from '../../interfaces/backend';
import { isRecord } from '../../is-record';
import { validateBackendRequestShape } from '../backend-request';
import { createFlow, type Flow, failuresOf } from '../journal';
import { settlesAfterBackend } from '../settlement-order';
import { compileJsonSchema, type Validator } from '../validation';
import { createPaymentAdmission, offeredProviders } from './admission';
import { createAuthorizeAndReserve } from './authorization';
import { withProvider } from './challenge';
import {
  type AuthorizationHold,
  type CreateExecutionPipelineOptions,
  createPipelineContext,
  issueFinalReceipt,
  type SettleArgs,
} from './context';
import { assertLifecycles } from './lifecycle';
import { createRetryGate } from './retry';
import { createSettlement } from './settlement';

export type { CreateExecutionPipelineOptions } from './context';

export function createExecutionPipeline(
  options: CreateExecutionPipelineOptions,
): ExecutionPipeline {
  assertLifecycles(
    options.paymentProviders,
    Object.keys(options.scorers ?? {}) as PaymentMethodName[],
  );
  const validators = new Map<string, Validator>();

  function getValidator(resource: CommerceResource): Validator {
    const cached = validators.get(resource.id);
    if (cached) return cached;
    const compiled = compileJsonSchema(resource.inputSchema);
    validators.set(resource.id, compiled);
    return compiled;
  }

  const ctx = createPipelineContext(options);
  const { safeEmit, safePersist, recordStep, buildEvent } = ctx;
  const { settle, abandonSettlement } = createSettlement(ctx);
  const retryGate = createRetryGate(ctx);
  const admitPayment = createPaymentAdmission(ctx, createAuthorizeAndReserve(ctx), retryGate);

  async function execute(request: CanonicalRequest): Promise<ExecutionOutcome> {
    const pipelineStart = options.clock.monotonicMs();

    // 1. resolve resource
    const resource = options.resources.get(request.resourceId);
    // Same code and message as an unknown id: a caller on a protocol the
    // resource is not exposed via must not learn that it exists
    if (!resource?.exposedVia.includes(request.protocol)) {
      throw new CommerceError(
        'RESOURCE_NOT_FOUND',
        `Resource "${request.resourceId}" was not found`,
        {
          requestId: request.requestId,
          resourceId: request.resourceId,
        },
      );
    }

    // Allocate one ID per resolved execution for events, returned outcomes and
    // receipts. Only paid executions that reach replay reservation can open a
    // journal row.
    const flow = createFlow(request, options.ids.next('txn'));

    await safeEmit(
      buildEvent(flow, {
        type: 'resource.requested',
        resourceId: resource.id,
        adapter: request.protocol,
      }),
    );

    // 2. strip reserved gateway fields, then validate input
    const strippedInput = stripReservedFields(request.input);
    const validation = getValidator(resource)(strippedInput);
    if (!validation.valid) {
      throw new CommerceError(
        'INPUT_INVALID',
        `Input for resource "${resource.id}" failed validation`,
        {
          requestId: request.requestId,
          resourceId: resource.id,
          details: { errors: validation.errors },
        },
      );
    }
    const validInput = validation.value;

    // Before pricing, so a request the backend cannot receive fails before
    // payment (see validateBackendRequestShape)
    validateBackendRequestShape(
      resource.handler,
      validInput,
      { requestId: request.requestId, resourceId: resource.id },
      request.backendHeaders,
    );

    // 3. resolve price
    if (resource.pricing.type === 'dynamic') {
      // Config validation rejects this at load; this is defense in depth
      throw new CommerceError(
        'CONFIG_INVALID',
        `Resource "${resource.id}" uses unsupported dynamic pricing`,
        {
          requestId: request.requestId,
          resourceId: resource.id,
        },
      );
    }

    // Authorization gates settlement, so on a free resource nothing would read
    // the proof. Config refuses this at load; this is defense in depth.
    if (resource.pricing.type !== 'fixed' && (resource.authorization?.required.length ?? 0) > 0) {
      throw new CommerceError(
        'CONFIG_INVALID',
        `Resource "${resource.id}" requires authorization but is not a paid resource`,
        {
          requestId: request.requestId,
          resourceId: resource.id,
        },
      );
    }

    // When several rails have providers, label payment errors with the rail the proof names
    const offered = offeredProviders(options.paymentProviders, resource.paymentMethods);
    const chosen =
      offered.length > 1
        ? offered.find((provider) => provider.name === request.payment?.method)?.name
        : undefined;
    const named = (error: unknown) => (chosen !== undefined ? withProvider(error, chosen) : error);

    let settleArgs: SettleArgs | undefined;
    if (resource.pricing.type === 'fixed') {
      let admission: Awaited<ReturnType<typeof admitPayment>>;
      try {
        admission = await admitPayment(
          flow,
          request,
          resource,
          resource.pricing,
          validInput,
          pipelineStart,
        );
      } catch (error) {
        throw named(error);
      }
      if (admission.kind !== 'admitted') return admission;
      settleArgs = admission.settleArgs;
    }

    try {
      return await settleAndDeliver(flow, resource, validInput, settleArgs, pipelineStart);
    } catch (error) {
      if (settleArgs?.retry !== undefined) await retryGate.finishFailed(flow, settleArgs.retry);
      throw named(error);
    } finally {
      // Attempt the final journal step after settleAndDeliver returns or throws.
      // A failure is logged after the outcome and event snapshots are built, so
      // it cannot appear in those snapshots.
      await recordStep(flow, { kind: 'completed', ...failuresOf(flow) });
    }
  }

  async function settleAndDeliver(
    flow: Flow,
    resource: CommerceResource,
    validInput: unknown,
    settleArgs: SettleArgs | undefined,
    pipelineStart: number,
  ): Promise<ExecutionOutcome> {
    const { request } = flow;
    const authorization: AuthorizationRecord | undefined = settleArgs?.hold?.record;
    let paymentResult: PaymentResult | undefined;
    let deferredSettlement: SettleArgs | undefined;
    if (settleArgs !== undefined) {
      if (settlesAfterBackend(settleArgs.requirement)) {
        deferredSettlement = settleArgs;
      } else {
        paymentResult = await settle(settleArgs);
      }
    }

    // 6. call backend
    await recordStep(flow, {
      kind: 'backend-dispatched',
      deadlineAt: backendDeadline(options.clock.now(), resource),
    });
    const backendStart = options.clock.monotonicMs();
    const idempotencyKey = request.idempotencyKey ?? settleArgs?.merchantKey;
    let backendResponse: BackendResponse;
    try {
      backendResponse = await options.backend.call(resource.handler, {
        requestId: request.requestId,
        resourceId: resource.id,
        input: validInput,
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        ...(request.backendHeaders !== undefined ? { backendHeaders: request.backendHeaders } : {}),
      });
    } catch (error) {
      const commerceError = toCommerceError(error, 'BACKEND_ERROR', 'Backend call failed');
      await recordStep(flow, {
        kind: 'backend-result',
        status: backendErrorStatus(commerceError),
        errorCode: commerceError.code,
      });
      const backendFailed = (data: Record<string, unknown> = {}) =>
        safeEmit(
          buildEvent(flow, {
            type: 'backend.failed',
            resourceId: resource.id,
            adapter: request.protocol,
            status: 'error',
            durationMs: Math.round(options.clock.monotonicMs() - backendStart),
            data: { code: commerceError.code, ...data },
          }),
        );

      if (deferredSettlement !== undefined) {
        await backendFailed();
        await abandonSettlement(deferredSettlement, commerceError.code);
        throw commerceError;
      }

      if (paymentResult !== undefined) {
        // Payment settled before the backend failed. Include its details and
        // any settlement reference in the buyer's error. Attempt to save the
        // merchant's undelivered receipt before backend.failed so that event
        // can report a failed save.
        const authorizationReceipt = await finalReceipt(flow, settleArgs?.hold, false);
        const failedReceipt: CommerceReceipt = {
          id: options.ids.next('receipt'),
          requestId: request.requestId,
          resourceId: resource.id,
          deliveredAt: options.clock.nowIso(),
          backendStatus: backendErrorStatus(commerceError),
          protocol: request.protocol,
          payment: paymentResult,
          ...(authorization !== undefined
            ? {
                authorization: withReceipt(
                  authorization,
                  settleArgs?.hold?.receipts !== undefined,
                  authorizationReceipt,
                ),
              }
            : {}),
          metadata: { delivered: false, backendErrorCode: commerceError.code },
          transactionId: flow.transactionId,
        };
        await saveReceipt(flow, failedReceipt, 'saveReceipt(backend-failed-after-settlement)');
        await backendFailed(failuresOf(flow));

        throw new CommerceError(
          'BACKEND_ERROR',
          'Payment settled but the backend call failed; the payment was not refunded automatically',
          {
            requestId: request.requestId,
            resourceId: resource.id,
            cause: commerceError,
            details: {
              payment: {
                status: paymentResult.status,
                provider: paymentResult.provider,
                amount: paymentResult.amount,
                currency: paymentResult.currency,
                ...(paymentResult.network !== undefined ? { network: paymentResult.network } : {}),
                ...(paymentResult.externalReference !== undefined
                  ? { externalReference: paymentResult.externalReference }
                  : {}),
                ...(paymentResult.payer !== undefined ? { payer: paymentResult.payer } : {}),
                ...(typeof paymentResult.metadata?.['amountBaseUnits'] === 'string'
                  ? { amountBaseUnits: paymentResult.metadata['amountBaseUnits'] }
                  : {}),
                ...(typeof paymentResult.metadata?.['receipt'] === 'string'
                  ? { receipt: paymentResult.metadata['receipt'] }
                  : {}),
              },
              ...(authorizationReceipt !== undefined
                ? { [AUTHORIZATION_RECEIPT_DETAIL]: authorizationReceipt }
                : {}),
            },
          },
        );
      }

      await backendFailed();
      throw commerceError;
    }
    await recordStep(flow, { kind: 'backend-result', status: backendResponse.status });

    await safeEmit(
      buildEvent(flow, {
        type: 'backend.called',
        resourceId: resource.id,
        adapter: request.protocol,
        status: 'ok',
        durationMs: backendResponse.durationMs,
        data: { status: backendResponse.status },
      }),
    );

    // Hold the backend response until settlement succeeds. A refusal or
    // uncertain outcome throws before delivery.
    if (deferredSettlement !== undefined) {
      paymentResult = await settle(deferredSettlement);
    }
    const authorizationReceipt = await finalReceipt(flow, settleArgs?.hold, true);

    // 7. persist receipt, emit final event, return outcome
    const receipt: CommerceReceipt = {
      id: options.ids.next('receipt'),
      requestId: request.requestId,
      resourceId: resource.id,
      deliveredAt: options.clock.nowIso(),
      backendStatus: backendResponse.status,
      durationMs: backendResponse.durationMs,
      protocol: request.protocol,
      ...(paymentResult !== undefined ? { payment: paymentResult } : {}),
      ...(authorization !== undefined
        ? {
            authorization: withReceipt(
              authorization,
              settleArgs?.hold?.receipts !== undefined,
              authorizationReceipt,
            ),
          }
        : {}),
      transactionId: flow.transactionId,
    };

    await saveReceipt(flow, receipt, 'saveReceipt');
    if (settleArgs?.retry !== undefined) {
      await retryGate.finishDelivered(
        flow,
        settleArgs.retry,
        settleArgs.verification,
        backendResponse,
        receipt,
      );
    }

    const totalDurationMs = Math.round(options.clock.monotonicMs() - pipelineStart);
    const failures = failuresOf(flow);

    await safeEmit(
      buildEvent(flow, {
        type: 'resource.delivered',
        resourceId: resource.id,
        adapter: request.protocol,
        status: 'ok',
        durationMs: totalDurationMs,
        ...(failures.persistenceFailures !== undefined ? { data: failures } : {}),
      }),
    );

    return {
      kind: 'delivered',
      requestId: request.requestId,
      transactionId: flow.transactionId,
      resourceId: resource.id,
      backendStatus: backendResponse.status,
      body: backendResponse.body,
      headers: backendResponse.headers,
      ...(paymentResult !== undefined ? { payment: paymentResult } : {}),
      receipt,
      durationMs: totalDurationMs,
      ...failures,
    };
  }

  // Complete the deferred hold update unless the issuer reports a failed write.
  // Preserve the purchase outcome and track any receipt storage failure.
  async function finalReceipt(
    flow: Flow,
    hold: AuthorizationHold | undefined,
    delivered: boolean,
  ): Promise<string | undefined> {
    if (hold?.receipts === undefined) return undefined;
    const issued = await issueFinalReceipt(
      hold.receipts,
      hold.reservationId,
      { requestId: flow.request.requestId, transactionId: flow.transactionId, delivered },
      options.logger,
    );
    if (issued.storeFailed) {
      if (!flow.persistenceFailures.includes(RECEIPT_STORE_FAILURE)) {
        flow.persistenceFailures.push(RECEIPT_STORE_FAILURE);
      }
    } else if (flow.receiptPending) {
      await recordStep(flow, { kind: 'hold', hold: 'consumed' });
    }
    return issued.receipt;
  }

  async function saveReceipt(flow: Flow, receipt: CommerceReceipt, label: string): Promise<void> {
    if (await safePersist(flow, () => options.store.saveReceipt(receipt), label, 'receipt')) {
      await recordStep(flow, { kind: 'receipt', receiptId: receipt.id });
    }
  }

  return { execute };
}

// Tracks the authorization receipt write. The `receipt` code tracks the commerce receipt
const RECEIPT_STORE_FAILURE = 'authorization-receipt';

// Reserve `signedReceipt` for the pipeline. With an issuer, use `null` when
// no receipt was signed so redelivery skips the 2.11.0 `receipt` fallback.
function withReceipt(
  record: AuthorizationRecord,
  hasIssuer: boolean,
  receipt: string | undefined,
): AuthorizationRecord {
  const { [AUTHORIZATION_RECEIPT_METADATA_KEY]: _, ...metadata } = record.metadata ?? {};
  if (hasIssuer) {
    return {
      ...record,
      metadata: { ...metadata, [AUTHORIZATION_RECEIPT_METADATA_KEY]: receipt ?? null },
    };
  }
  return record.metadata === undefined ? record : { ...record, metadata };
}

// Add a scheduling margin to the backend timeout when setting the journal's
// waiting deadline; a missing result before then may still be in progress
const BACKEND_DEADLINE_MARGIN_MS = 5_000;

function backendDeadline(dispatchedAt: Date, resource: CommerceResource): string {
  const timeoutMs = resource.handler.timeoutMs ?? DEFAULT_BACKEND_TIMEOUT_MS;
  return new Date(dispatchedAt.getTime() + timeoutMs + BACKEND_DEADLINE_MARGIN_MS).toISOString();
}

// The status the backend returned, which backend-http.ts puts on
// `details.status` for a non-2xx or redirect response. 0 means no status is
// known, as after a timeout, a transport failure or an unreadable or oversized
// body.
function backendErrorStatus(error: CommerceError): number {
  const status = error.details?.['status'];
  return typeof status === 'number' ? status : 0;
}

const RESERVED_INPUT_KEYS: readonly string[] = [...RESERVED_INPUT_FIELDS, '__proto__'];

function stripReservedFields(input: unknown): unknown {
  if (!isRecord(input)) return input;
  // Object.hasOwn, not `in`, which also matches inherited names
  if (!RESERVED_INPUT_KEYS.some((key) => Object.hasOwn(input, key))) return input;
  const rest: Record<string, unknown> = {};
  for (const key of Object.keys(input)) {
    // "__proto__" is dropped too: assigning it would call the inherited setter
    // and replace `rest`'s prototype instead of creating a data property.
    // validation.ts's own-property lookups are the primary control.
    if (!RESERVED_INPUT_KEYS.includes(key)) rest[key] = input[key];
  }
  return rest;
}
