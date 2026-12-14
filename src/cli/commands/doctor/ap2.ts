// Doctor checks for AP2 settings, trust, receipt signing, replay storage and gated resources

// Read AP2 constants and support metadata directly to keep the optional peers
// `jose`, `@sd-jwt/core` and `canonicalize` out of the static CLI imports
import {
  AP2_CHECKOUT_MANDATE_VCT,
  AP2_CHECKOUT_PROFILE,
  AP2_SPEC_VERSION,
} from '../../../authorization/ap2/constants';
import { parseReceiptSigningKey } from '../../../authorization/ap2/receipt-key';
import type { EnabledAp2Config } from '../../../authorization/ap2/types';
import { isRecord } from '../../../core/is-record';
import ap2Record from '../../../support/ap2.json' with { type: 'json' };
import { exclusionNames, featureStatus } from '../../../support/claims';
import type { GatewayConfig } from '../../lib/config-client';
import { type LegacyState, legacyStoreCheck } from './storage';
import {
  type DoctorCheck,
  SKIPPED_CONFIG_INVALID,
  type Undetermined,
  undeterminedField,
} from './types';

const RECEIPTS_STATUS = featureStatus(ap2Record, 'checkout-receipts');
const STALE = '; the gateway may be running an older config - restart it';

/** Discovery response and diagnostic context for the running gateway */
export interface Ap2LiveDocument {
  /** Parsed discovery body, if available */
  readonly body: Record<string, unknown> | undefined;
  readonly gatewayUrl: string;
  readonly liveCause: Undetermined | undefined;
}

interface LiveReceiptKey {
  readonly issuer: string;
  readonly kids: readonly string[];
}

// An absent authorization or AP2 entry means no key was published.
// An invalid entry, including missing receipt fields, is unreadable.
function liveReceiptKey(body: Record<string, unknown>): LiveReceiptKey | 'unreadable' | undefined {
  const authorization = body['authorization'];
  if (authorization === undefined) return undefined;
  if (!isRecord(authorization)) return 'unreadable';
  const ap2 = authorization['ap2'];
  if (ap2 === undefined) return undefined;
  const receipts = isRecord(ap2) ? ap2['receipts'] : undefined;
  if (!isRecord(receipts)) return 'unreadable';
  const { issuer, keys } = receipts;
  const kids = Array.isArray(keys)
    ? keys.map((key) => (isRecord(key) ? key['kid'] : undefined))
    : [];
  return typeof issuer === 'string' &&
    kids.length > 0 &&
    kids.every((kid): kid is string => typeof kid === 'string')
    ? { issuer, kids }
    : 'unreadable';
}

// Compare the configured issuer and public key thumbprint with discovery
function receiptsCheck(ap2: EnabledAp2Config, live: Ap2LiveDocument): DoctorCheck {
  const name = 'AP2 receipts';
  const published = live.body === undefined ? 'unreadable' : liveReceiptKey(live.body);
  const at = `the gateway at ${live.gatewayUrl}`;
  const settings = ap2.receipts;
  if (settings === undefined) {
    if (published !== undefined && published !== 'unreadable') {
      return {
        name,
        status: 'FAIL',
        detail: `${at} signs Checkout Receipts as ${published.issuer}, but local config does not enable authorization.ap2.receipts${STALE}`,
      };
    }
    // The gateway may still sign receipts when doctor cannot read its receipt metadata
    if (published === 'unreadable' && live.body !== undefined) {
      return {
        name,
        status: 'WARN',
        detail: `Doctor could not read the Checkout Receipt metadata from ${at}. Local config has authorization.ap2.receipts disabled. If the gateway is running an older config, restart it.`,
      };
    }
    return {
      name,
      status: 'INFO',
      detail: `Checkout Receipts are disabled (${RECEIPTS_STATUS}). AP2 v${AP2_SPEC_VERSION} requires a receipt for each accepted or rejected Checkout Mandate. To sign receipts, configure authorization.ap2.receipts.`,
    };
  }
  // Derive the public kid from the validated local signing key
  const { kid } = parseReceiptSigningKey(
    settings.signingKey,
    ap2.trust,
    'authorization.ap2.receipts.signingKey',
  );
  const local = `iss=${settings.issuer}, kid=${kid}`;
  // The gateway answered discovery, so warn about its unreadable receipt metadata
  if (published === 'unreadable' && live.body !== undefined) {
    return {
      name,
      status: 'WARN',
      detail: `Doctor could not read the Checkout Receipt metadata from ${at}. Local config enables Checkout Receipts (${RECEIPTS_STATUS}), ${local}.`,
    };
  }
  if (published === 'unreadable') {
    return {
      name,
      status: 'INFO',
      detail: `Checkout Receipts enabled (${RECEIPTS_STATUS}), ${local} from local config; the gateway's receipt key could not be read`,
      ...undeterminedField(live.liveCause),
    };
  }
  if (published === undefined) {
    return {
      name,
      status: 'FAIL',
      detail: `Local config enables Checkout Receipts, but ${at} publishes no receipt key${STALE}`,
    };
  }
  // The running gateway can still advertise settings from before a config change
  if (published.issuer !== settings.issuer || !published.kids.includes(kid)) {
    return {
      name,
      status: 'FAIL',
      detail: `${at} signs Checkout Receipts as iss=${published.issuer}, kid=${published.kids.join(' ')}, but local config gives ${local}${STALE}`,
    };
  }
  return {
    name,
    status: 'PASS',
    detail: `Checkout Receipts (${RECEIPTS_STATUS}) - ${local}`,
  };
}

// Issuer ids and how many keys each carries. Never a key
function describeIssuers(
  label: string,
  issuers: readonly { readonly issuer: string; readonly keys: readonly unknown[] }[],
): string {
  const described = issuers
    .map(
      (entry) => `${entry.issuer} (${entry.keys.length} key${entry.keys.length === 1 ? '' : 's'})`,
    )
    .join(', ');
  return `${label} issuers: ${described}`;
}

export function ap2Checks(
  config: GatewayConfig | undefined,
  legacy: LegacyState,
  live: Ap2LiveDocument,
): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  // 5d. AP2 authorization, from config and the pins. Verification keys are
  // public but still trust policy nobody asked this report to print, so only
  // issuer ids and key counts appear.
  const ap2 = config?.authorization?.ap2;
  if (config === undefined) {
    checks.push({ name: 'AP2', status: 'WARN', ...SKIPPED_CONFIG_INVALID });
  } else if (ap2 === undefined || !ap2.enabled) {
    checks.push({ name: 'AP2', status: 'INFO', detail: 'disabled' });
  } else {
    checks.push({
      name: 'AP2',
      status: 'PASS',
      detail: `${ap2Record.status} · spec ${AP2_SPEC_VERSION} · mode ${ap2.mode} · ${AP2_CHECKOUT_MANDATE_VCT} · profile ${AP2_CHECKOUT_PROFILE} · clock skew ${ap2.clockSkewSeconds}s · mandate aud ${ap2.requireMandateAudience === true ? 'required' : 'optional'} · mandate exp ${ap2.requireMandateExpiry === true ? 'required' : 'optional'}`,
    });

    // Two lists, reported separately: signing the merchant's checkout
    // documents must not read as the power to issue mandates
    checks.push({
      name: 'AP2 trust',
      status: 'PASS',
      detail: `${describeIssuers('mandate', ap2.trust.mandateIssuers)} · ${describeIssuers('checkout', ap2.trust.checkoutIssuers)}`,
    });

    checks.push(receiptsCheck(ap2, live));

    checks.push(
      legacyStoreCheck(
        'AP2 replay store',
        'ap2-replay',
        ap2.replay?.path,
        legacy,
        'mandate holds in the receipt database',
      ),
    );

    // Resource ids, so an operator can see exactly which purchases now need a
    // mandate. An empty list means AP2 is configured and gating nothing.
    const gated = config.resources.filter((resource) =>
      resource.authorization?.required.includes('ap2'),
    );
    checks.push({
      name: 'AP2 resources',
      status: gated.length > 0 ? 'PASS' : 'WARN',
      detail:
        gated.length > 0
          ? gated.map((resource) => resource.id).join(', ')
          : 'AP2 is enabled but no resource requires it, so every purchase settles without a mandate',
    });

    checks.push({
      name: 'AP2 unsupported',
      status: 'INFO',
      detail: exclusionNames(ap2Record).join(', '),
    });
  }
  return checks;
}
