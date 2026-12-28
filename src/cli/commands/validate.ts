import { isCommerceError } from '../../core';
import { type ConfigLoader, loadConfigDynamic } from '../lib/config-client';
import type { Io } from '../lib/io';
import {
  fillEnvFromLocalChainManifest,
  hasChainDeployScript,
  LOCAL_CHAIN_MANIFEST_PATH,
  type ManifestEnvFill,
  unresolvedVariableHint,
} from '../lib/manifest-env';

export interface ValidateOptions {
  readonly configPath?: string;
}

export interface ValidateDeps {
  readonly loadConfig?: ConfigLoader;
  readonly fillEnvFromManifest?: (env: NodeJS.ProcessEnv) => ManifestEnvFill;
  readonly hasChainDeployScript?: () => boolean;
}

/**
 * Formats a config-loading failure into an actionable report.
 *
 * `src/config` reports file, YAML, schema and environment failures as
 * `CommerceError('CONFIG_INVALID')` with structured details, and
 * `config-client` reports a config module that fails to load as
 * `INTERNAL_ERROR`. Nothing here adds a resolved `${ENV}` value: the config
 * error names only the variable.
 *
 * An unresolved variable also gets a hint naming where to set it (see
 * `unresolvedVariableHint`).
 */
export function formatConfigError(
  err: unknown,
  manifestFound = false,
  chainDeploy = hasChainDeployScript(),
): string {
  if (isCommerceError(err)) {
    const lines = [`FAIL  ${err.code}: ${err.message}`];
    if (err.details !== undefined) {
      lines.push(`      details: ${JSON.stringify(err.details)}`);
    }
    const variable = err.details?.['variable'];
    if (typeof variable === 'string') {
      lines.push(`      hint: ${unresolvedVariableHint(variable, manifestFound, chainDeploy)}`);
    }
    return lines.join('\n');
  }
  if (err instanceof Error) {
    return `FAIL  ${err.message}`;
  }
  return `FAIL  ${String(err)}`;
}

/**
 * `agent-commerce validate [--config <path>] [--env-file <path>]`. Exits
 * non-zero on invalid configuration.
 */
export async function runValidate(
  options: ValidateOptions,
  io: Io,
  deps: ValidateDeps = {},
): Promise<number> {
  const loadConfig = deps.loadConfig ?? loadConfigDynamic;
  const fillEnvFromManifest = deps.fillEnvFromManifest ?? fillEnvFromLocalChainManifest;
  const { env, filled, manifestFound } = fillEnvFromManifest(process.env);
  if (filled.length > 0) {
    io.stdout(`using local chain manifest ${LOCAL_CHAIN_MANIFEST_PATH} for ${filled.join(', ')}`);
  }
  try {
    const config = await loadConfig({
      ...(options.configPath !== undefined ? { path: options.configPath } : {}),
      env,
    });
    io.stdout('PASS  Configuration is valid');
    io.stdout(`      merchant: ${config.merchant.name} (${config.merchant.id})`);
    io.stdout(`      resources: ${config.resources.length}`);
    io.stdout(
      `      protocols: http=${config.protocols.http.enabled ? 'on' : 'off'} mcp=${config.protocols.mcp.enabled ? 'on' : 'off'} a2a=${config.protocols.a2a.enabled ? 'on' : 'off'} acp=${config.protocols.acp.enabled ? 'on' : 'off'}${config.protocols.ucp !== undefined ? ' ucp=on' : ''}`,
    );
    const onOff = (enabled: boolean | undefined): string => (enabled === true ? 'on' : 'off');
    io.stdout(
      `      payments: x402=${onOff(config.payments.x402?.enabled)} mpp=${onOff(config.payments.mpp?.enabled)}`,
    );
    io.stdout(`      authorization: ap2=${onOff(config.authorization?.ap2.enabled)}`);
    io.stdout(
      `      integrations: sharpLabs=${onOff(config.integrations?.sharpLabs !== undefined)}`,
    );
    return 0;
  } catch (err) {
    io.stderr(
      formatConfigError(err, manifestFound, (deps.hasChainDeployScript ?? hasChainDeployScript)()),
    );
    return 1;
  }
}
