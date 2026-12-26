/**
 * Importing `@devlab.group/agent-commerce/ucp` adds `ucp` to `ProtocolName`
 * throughout your TypeScript program. The separate entry point preserves
 * exhaustive checks in programs that omit the import. It needs no peers.
 *
 *   npm install @devlab.group/agent-commerce
 *   import '@devlab.group/agent-commerce/ucp';
 */

// Use the package name here because the declaration build preserves the
// module specifier and consumers can't resolve a path into our source tree
declare module '@devlab.group/agent-commerce' {
  interface ProtocolNames {
    readonly ucp: true;
  }
}

// Keep an export so TypeScript treats the built `.d.ts` as a module.
// Otherwise, the declaration above replaces the package's types.
export { UCP_SPEC_VERSION } from './protocols/ucp/constants';
