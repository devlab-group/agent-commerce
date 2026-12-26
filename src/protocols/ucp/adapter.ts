/**
 * Discovery adapter for the Universal Commerce Protocol (UCP).
 *
 * The adapter registers `GET /.well-known/ucp` through `additionalHttpRoutes`
 * so the gateway needs no special routing for the business profile. Requests
 * that reach the adapter's configured mount get a 404.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  AdapterDescriptor,
  AdapterHealth,
  AdapterHttpRoute,
  HttpProtocolAdapter,
  ProtocolAdapterContext,
} from '../../core';
import { PACKAGE_VERSION } from '../../version';
import { UCP_SPEC_VERSION, UCP_WELL_KNOWN_PATH } from './constants';
import { buildUcpProfile, type UcpProfile, type UcpProfileOptions } from './profile';

// UCP requires `public` and a `max-age` of at least 60 seconds. Limit caching
// to five minutes because a platform may still trust a key in a cached profile
// after the merchant removes it.
const PROFILE_CACHE_CONTROL = 'public, max-age=300';

export type UcpAdapterOptions = Omit<UcpProfileOptions, 'publicBaseUrl'>;

export class UcpProtocolAdapter implements HttpProtocolAdapter {
  readonly name = 'ucp' as const;
  readonly mountPath: string;
  readonly descriptor: AdapterDescriptor = {
    name: 'ucp',
    kind: 'protocol',
    implementationVersion: PACKAGE_VERSION,
    supportedSpec: UCP_SPEC_VERSION,
    capabilities: ['well-known discovery'],
    status: 'planned',
  };
  readonly additionalHttpRoutes: readonly AdapterHttpRoute[] = [
    {
      method: 'GET',
      path: UCP_WELL_KNOWN_PATH,
      handleHttp: async (_req, res) => this.handleProfile(res),
    },
  ];

  private context: ProtocolAdapterContext | undefined;
  // Build the profile once at startup so unauthenticated GET requests
  // can't repeatedly trigger the same config and key checks
  private profile: UcpProfile | undefined;

  constructor(private readonly options: UcpAdapterOptions) {
    this.mountPath = options.mountPath;
  }

  async start(context: ProtocolAdapterContext): Promise<void> {
    this.profile = buildUcpProfile({ ...this.options, publicBaseUrl: context.publicBaseUrl });
    this.context = context;
    context.logger.info(
      { mountPath: this.mountPath, discoveryPath: UCP_WELL_KNOWN_PATH },
      'ucp adapter started',
    );
  }

  private handleProfile(res: ServerResponse): void {
    if (this.profile === undefined) {
      writeUcpJson(res, 503, {
        code: 'service_unavailable',
        content: 'The UCP adapter is not running.',
      });
      return;
    }
    writeUcpJson(res, 200, this.profile, { 'cache-control': PROFILE_CACHE_CONTROL });
  }

  async handleHttp(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    writeUcpJson(res, 404, { code: 'not_found', content: 'No UCP operation has this path.' });
  }

  async health(): Promise<AdapterHealth> {
    const checkedAt = this.context?.clock.nowIso() ?? new Date().toISOString();
    return this.profile === undefined
      ? { status: 'fail', detail: 'UCP adapter has not been started.', checkedAt }
      : { status: 'pass', detail: `profile published at ${UCP_WELL_KNOWN_PATH}.`, checkedAt };
  }

  async stop(): Promise<void> {
    this.profile = undefined;
    this.context = undefined;
  }
}

function writeUcpJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

export function createUcpAdapter(options: UcpAdapterOptions): UcpProtocolAdapter {
  return new UcpProtocolAdapter(options);
}
