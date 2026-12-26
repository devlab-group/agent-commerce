/**
 * UCP requires a version check on every request. Use the calling platform's
 * profile to match capabilities for the requested operation.
 */
import {
  UCP_EXTENSIONS,
  UCP_SPEC_VERSION,
  type UcpExtension,
  type UcpRoot,
  ucpCapabilityName,
} from './constants';
import type { UcpProfile, UcpRegistry } from './profile';

export type UcpNegotiation =
  | {
      readonly ok: true;
      /** Response field listing the version and capabilities both sides support */
      readonly ucp: { readonly version: string; readonly capabilities: UcpRegistry };
      readonly extensions: readonly UcpExtension[];
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly body: Readonly<Record<string, unknown>>;
    };

/**
 * Validate `platform` against the `platformProfile` schema before calling.
 * Supply `continueUrl` to give the buyer a way to finish on the merchant's
 * site if negotiation fails.
 *
 * The adapter advertises one version per capability. Both profiles must list
 * the operation's root capability at that version. Only checkout can include
 * shared extensions, and neither extension declares a `requires` constraint.
 */
export function negotiateUcp(
  business: UcpProfile,
  platform: UcpProfile,
  root: UcpRoot,
  continueUrl?: string,
): UcpNegotiation {
  const fallback = continueUrl === undefined ? {} : { continue_url: continueUrl };

  if (platform.ucp.version !== UCP_SPEC_VERSION) {
    return {
      ok: false,
      status: 422,
      body: {
        code: 'version_unsupported',
        content: `Protocol version ${platform.ucp.version} is not supported. This business supports version ${UCP_SPEC_VERSION}.`,
        ...fallback,
      },
    };
  }

  const shared = (capability: UcpRoot | UcpExtension): boolean => {
    const name = ucpCapabilityName(capability);
    return [business, platform].every((profile) =>
      profile.ucp.capabilities?.[name]?.some((entry) => entry.version === UCP_SPEC_VERSION),
    );
  };

  if (!shared(root)) {
    // UCP reports incompatible capabilities as a business error in an HTTP 200 response
    return {
      ok: false,
      status: 200,
      body: {
        ucp: { version: UCP_SPEC_VERSION, status: 'error', capabilities: {} },
        messages: [
          {
            type: 'error',
            code: 'capabilities_incompatible',
            content: `This operation needs ${ucpCapabilityName(root)} version ${UCP_SPEC_VERSION}, which this business and the platform do not both support.`,
            severity: 'unrecoverable',
          },
        ],
        ...fallback,
      },
    };
  }

  const extensions = root === 'checkout' ? UCP_EXTENSIONS.filter(shared) : [];
  return {
    ok: true,
    ucp: {
      version: UCP_SPEC_VERSION,
      capabilities: Object.fromEntries(
        [root, ...extensions].map((name) => [
          ucpCapabilityName(name),
          [{ version: UCP_SPEC_VERSION }],
        ]),
      ),
    },
    extensions,
  };
}
