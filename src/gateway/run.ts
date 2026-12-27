/**
 * Concrete startup shared by `main.ts` and `agent-commerce start`.
 *
 * Await enabled rail, AP2 and MCP imports before opening the receipt store,
 * so missing startup peers leave no database behind. Solana and NEAR loads
 * begin during provider construction, but their errors surface in health
 * checks or requests. Store failures abort startup; adapter start failures
 * are isolated. `createGateway` accepts injected implementations without
 * importing this module.
 */
import type { Ap2AuthorizationProvider } from '../authorization/ap2';
import { loadConfig } from '../config';
import type { X402OptionConfig } from '../config/schema';
import type { ProtocolAdapter, ReceiptStore } from '../core';
import { CommerceError, isCommerceError } from '../core';
import { createA2aAdapter } from '../protocols/a2a';
import { createAcpAdapter } from '../protocols/acp';
import { createUcpAdapter } from '../protocols/ucp/adapter';
import { createSqliteReceiptStore } from '../storage/receipts';

import { createGatewayLogger } from './logger';
import { importOptionalPeer } from './optional-peer';
import { createConfiguredPaymentProviders } from './payment-providers';
import { createGateway } from './server';

/** Options for `runGateway` */
export interface RunGatewayOptions {
  /** Config file path; defaults to `AGENT_COMMERCE_CONFIG`, then `./config.yaml` */
  readonly configPath?: string;
}

// The host a presenter needs, without the credential a provider puts in the path
function rpcOrigin(rpcUrl: string): string {
  try {
    return new URL(rpcUrl).origin;
  } catch {
    return '[unparseable rpcUrl]';
  }
}

/** Starts the gateway and registers SIGTERM and SIGINT shutdown handlers */
export async function runGateway(options: RunGatewayOptions = {}): Promise<void> {
  const config = await loadConfig(
    options.configPath !== undefined ? { path: options.configPath } : {},
  );

  const { core: logger } = createGatewayLogger({ name: config.merchant.id });

  const paymentProviders = await createConfiguredPaymentProviders(
    config.payments,
    logger,
    config.integrations,
  );
  const ap2 = config.authorization?.ap2;
  const ap2Module = ap2?.enabled
    ? await importOptionalPeer('authorization.ap2', () => import('../authorization/ap2'))
    : undefined;
  const mcp = config.protocols.mcp;
  const mcpModule = mcp.enabled
    ? await importOptionalPeer('protocols.mcp', () => import('../protocols/mcp'))
    : undefined;

  // Import configured legacy files during init. Acquired write locks stay
  // held until the store closes, blocking writers on those files.
  const acp = config.protocols.acp;
  const ap2Replay = ap2?.enabled ? ap2.replay?.path : undefined;
  const acpIdempotency = acp.enabled ? acp.idempotency.path : undefined;
  const store: ReceiptStore = createSqliteReceiptStore({
    path: config.storage.receipts.path,
    logger,
    legacyStores: {
      ...(ap2Replay !== undefined ? { ap2Replay } : {}),
      ...(acpIdempotency !== undefined ? { acpIdempotency } : {}),
      enabled: { ap2: ap2?.enabled === true, acp: acp.enabled },
    },
  });
  try {
    await store.init();
  } catch (error) {
    await store.close();
    throw error;
  }

  // Built only when enabled; mandates are held in the receipt store
  const authorizationProviders: Ap2AuthorizationProvider[] = [];
  if (ap2?.enabled && ap2Module !== undefined) {
    authorizationProviders.push(
      ap2Module.createAp2AuthorizationProvider({ config: ap2, logger, store }),
    );
  }

  // Config validation already rejects a paid resource with no enabled rail;
  // this catches the two drifting apart before the first purchase attempt
  const paidWithoutProvider = config.resources.filter(
    (resource) =>
      resource.pricing.type !== 'free' &&
      !resource.paymentMethods.some((method) =>
        paymentProviders.some((provider) => provider.name === method),
      ),
  );
  if (paidWithoutProvider.length > 0) {
    throw new CommerceError(
      'CONFIG_INVALID',
      `Paid resources have no enabled payment provider: ${paidWithoutProvider
        .map((r) => r.id)
        .join(', ')}. Enable the rail in payments, or make the resource free.`,
    );
  }

  const protocolAdapters: ProtocolAdapter[] = [];
  if (mcpModule !== undefined) {
    // The registry's `server.json` defines `version` as `Implementation.version`:
    // a listed server reports the listing's name and version at `initialize`
    protocolAdapters.push(
      mcpModule.createMcpAdapter({
        mountPath: mcp.mountPath,
        ...(mcp.registry !== undefined
          ? { serverName: mcp.registry.name, serverVersion: mcp.registry.version }
          : {}),
      }),
    );
  }
  if (config.protocols.a2a.enabled) {
    protocolAdapters.push(
      createA2aAdapter({
        mountPath: config.protocols.a2a.mountPath,
        // The Agent Card names the merchant, not the software: a client
        // picking between agents is choosing whose resources to buy
        agentName: config.merchant.name,
        store,
        ...(config.protocols.a2a.tasks !== undefined ? { tasks: config.protocols.a2a.tasks } : {}),
      }),
    );
  }

  if (acp.enabled) {
    protocolAdapters.push(
      createAcpAdapter({
        mountPath: acp.mountPath,
        token: acp.auth.token,
        operations: acp.checkout.operations,
        idempotency: acp.idempotency,
        store,
        ...(acp.discovery !== undefined ? { discovery: acp.discovery } : {}),
      }),
    );
  }

  if (config.protocols.ucp !== undefined) {
    const { idempotency, ...options } = config.protocols.ucp;
    protocolAdapters.push(
      createUcpAdapter({ ...options, retentionHours: idempotency.retentionHours, store }),
    );
  }

  const gateway = await createGateway({
    config,
    store,
    paymentProviders,
    authorizationProviders,
    protocolAdapters,
    logger,
  });

  const { url } = await gateway.listen();

  logger.info(
    {
      url,
      merchant: config.merchant.id,
      resources: config.resources.length,
      protocols: protocolAdapters.map((adapter) => adapter.name),
      payments: paymentProviders.map((provider) => provider.name),
      authorization: authorizationProviders.map((provider) => provider.name),
    },
    'gateway listening',
  );

  // Printed, not only logged, so a presenter sees the settlement destination
  // without reading JSON logs. Public values only, never the facilitator signer.
  const { x402, mpp } = config.payments;
  if (x402?.enabled) {
    console.log('');
    console.log('  x402 settlement');
    // Print each offer's RPC origin only: URLs may contain API keys, and
    // pino's REDACT_PATHS does not protect console.log
    const printOffer = (option: X402OptionConfig, indent = '') => {
      console.log(`${indent}    network      ${option.network}  via ${rpcOrigin(option.rpcUrl)}`);
      const domain = option.assetName ? ` (${option.assetName} v${option.assetVersion})` : '';
      const method = option.assetTransferMethod === 'permit2' ? ' via Permit2' : '';
      console.log(`${indent}    asset        ${option.asset}${domain}${method}`);
      console.log(
        `${indent}    pays to      ${option.payTo}   <- merchant-controlled, not the gateway`,
      );
    };
    for (const option of x402.options ?? [x402]) printOffer(option);
    for (const [id, list] of Object.entries(x402.resourceOptions ?? {})) {
      console.log(`    resource     ${id} (its own offers)`);
      for (const option of list) printOffer(option, '  ');
    }
    console.log(`    facilitator  ${x402.facilitator.mode}`);
    console.log('');
  }
  if (mpp?.enabled) {
    console.log('');
    console.log('  MPP settlement (charge, evm, authorization)');
    console.log(`    network      ${mpp.network}  via ${rpcOrigin(mpp.rpcUrl)}`);
    console.log(`    asset        ${mpp.asset} (${mpp.assetName} v${mpp.assetVersion})`);
    console.log(`    pays to      ${mpp.recipient}   (merchant-controlled; not gateway-owned)`);
    console.log(`    facilitator  ${mpp.facilitator.mode}`);
    console.log('');
  }

  // The first signal waits for in-flight requests and A2A background tasks
  // without a time limit.
  // A second exits immediately with status 1, skipping cleanup as a crash would.
  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) {
      logger.warn({ signal }, 'second signal, exiting without waiting for in-flight requests');
      process.exit(1);
    }
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    void (async () => {
      try {
        await gateway.close();
        for (const provider of authorizationProviders) provider.close();
        await store.close();
        process.exit(0);
      } catch (error) {
        logger.error({ err: String(error) }, 'unclean shutdown');
        process.exit(1);
      }
    })();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

/** Prints typed startup errors as `CODE: message` and other errors with a startup label */
export function printStartupError(error: unknown): void {
  // Typed errors retain their authored message and details
  if (isCommerceError(error)) {
    console.error(`\n  ${error.code}: ${error.message}\n`);
    if (error.details) console.error(`  ${JSON.stringify(error.details)}\n`);
  } else {
    console.error('\n  Gateway failed to start:', error instanceof Error ? error.message : error);
    console.error('');
  }
}
