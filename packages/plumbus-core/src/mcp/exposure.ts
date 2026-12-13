import type { CapabilityContract } from '../types/capability.js';

/** True when the capability is exposed as an MCP tool (`exposeAs: ['mcp']` only). */
export function isMcpExposed(cap: CapabilityContract): boolean {
  return cap.exposeAs?.includes('mcp') ?? false;
}

/**
 * True when the capability can be listed **and** called as an MCP tool: it is
 * MCP-exposed and is not an event handler (event handlers have no caller surface).
 * `tools/list`, `tools/call` and the generated manifest all use this one check,
 * so a tool that is never listed can never be called.
 */
export function isMcpEligible(cap: CapabilityContract): boolean {
  return isMcpExposed(cap) && cap.kind !== 'eventHandler';
}
