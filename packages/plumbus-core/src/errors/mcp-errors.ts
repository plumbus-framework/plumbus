import { ErrorCode } from '../types/enums.js';
import { PlumbusError } from './plumbus-error.js';

/**
 * Two MCP tools answer to the same name: a public `mcp.name` equals another tool's
 * public or canonical name. Raised when the manifest is built and when an MCP server
 * is created, so a misconfigured app fails at startup. Code `validation`;
 * `metadata.reason === 'mcp_tool_name_conflict'`.
 */
export class McpToolNameConflictError extends PlumbusError {
  constructor(toolName: string, capabilities: readonly [string, string]) {
    super(
      ErrorCode.Validation,
      `MCP tool name "${toolName}" is used by both "${capabilities[0]}" and "${capabilities[1]}". Public tool names (mcp.name) must be unique across every MCP tool's public and canonical names.`,
      { reason: 'mcp_tool_name_conflict', toolName, capabilities: [...capabilities] },
    );
    this.name = 'McpToolNameConflictError';
  }
}
