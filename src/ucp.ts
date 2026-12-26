/**
 * The experimental UCP adapter handles checkouts and retrieves orders.
 * It requires no peer dependencies.
 *
 * Importing `@devlab.group/agent-commerce/ucp` adds `ucp` to `ProtocolName`
 * throughout your TypeScript program. Programs that skip this import can
 * keep their existing exhaustive checks.
 *
 *   npm install @devlab.group/agent-commerce
 *   import { createUcpAdapter } from '@devlab.group/agent-commerce/ucp';
 */

// Use the package name here because the declaration build preserves the
// module specifier and consumers can't resolve a path into our source tree
declare module '@devlab.group/agent-commerce' {
  interface ProtocolNames {
    readonly ucp: true;
  }
}

// Keep at least one export so the generated `.d.ts` is a module. Otherwise,
// the declaration above would replace the package's types.
export { createUcpAdapter, type UcpAdapterOptions } from './protocols/ucp/adapter';
export { UCP_SPEC_VERSION } from './protocols/ucp/constants';
