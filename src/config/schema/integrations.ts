// Normalize optional advisory integrations
import { CommerceError } from '../../core';
import { requireX402Network, resolveDeploymentMode } from '../../payments/x402/networks';
import { checkSharpLabsOptions } from '../../payments/x402/sharp-labs/options';
import type { RawConfig } from './raw';
import type { GatewayConfig } from './types';
import { toBoolean, toNumber } from './values';

const AT = 'integrations.sharpLabs';

/** Omit the integrations block unless Sharp Labs scoring is enabled */
export function normalizeIntegrations(
  raw: RawConfig['integrations'],
  x402: GatewayConfig['payments']['x402'],
): GatewayConfig['integrations'] {
  const sharp = raw?.sharpLabs;
  if (sharp === undefined || !toBoolean(sharp.enabled, `${AT}.enabled`)) return undefined;
  const invalid = (message: string, path: string) =>
    new CommerceError('CONFIG_INVALID', message, { details: { path } });
  if (x402 === undefined || !x402.enabled) {
    throw invalid(
      `${AT}.enabled is true, but payments.x402 is not enabled; Sharp Labs scores x402 EIP-3009 payments only`,
      `${AT}.enabled`,
    );
  }
  if (sharp.apiKey === undefined) {
    throw invalid(`${AT}.apiKey is required when Sharp Labs is enabled`, `${AT}.apiKey`);
  }
  const profile = (network: string) =>
    requireX402Network(network, 'payments.x402.network', x402.networks);
  const offers = [...(x402.options ?? [x402]), ...Object.values(x402.resourceOptions ?? {}).flat()];
  const timeoutMs =
    sharp.timeoutMs !== undefined ? toNumber(sharp.timeoutMs, `${AT}.timeoutMs`) : undefined;
  const { url, timeoutMs: checkedTimeout } = checkSharpLabsOptions(
    {
      apiKey: sharp.apiKey,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(sharp.url !== undefined ? { url: sharp.url } : {}),
    },
    {
      deploymentMode: resolveDeploymentMode(profile(x402.network)),
      maxTimeoutSeconds: x402.maxTimeoutSeconds,
      scoresAnOffer: offers.some(
        (offer) =>
          profile(offer.network).family === 'evm' && offer.assetTransferMethod !== 'permit2',
      ),
    },
    AT,
  );
  return { sharpLabs: { apiKey: sharp.apiKey, timeoutMs: checkedTimeout, url } };
}
