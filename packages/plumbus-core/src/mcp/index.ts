// ── MCP codegen ──
// Manifest and skill file generation from capability contracts.

export { isMcpEligible, isMcpExposed } from './exposure.js';
export {
  buildMcpManifest,
  type BuildMcpManifestOptions,
  type BuildMcpToolDefinitionOptions,
  buildMcpToolDefinition,
  type McpManifest,
  type McpToolAnnotations,
  type McpToolDefinition,
} from './manifest-generator.js';
export {
  declaresMcpIdempotencyKeyField,
  hasMcpIdempotencyArgument,
  injectMcpIdempotencyArgument,
  MCP_IDEMPOTENCY_KEY_ARGUMENT,
  MCP_IDEMPOTENCY_META_KEY,
  mcpIdempotencyKeyDescription,
} from './idempotency-argument.js';
export { zodToMcpInputSchema, zodToMcpOutputSchema } from '../schema/mcp-json-schema.js';
export { renderSkillFile } from './skill-generator.js';
export {
  assertUniqueMcpToolNames,
  getMcpToolName,
  isValidMcpToolName,
  MCP_TOOL_NAME_PATTERN,
  resolveMcpToolCapability,
} from './tool-name.js';
export { type McpValidationIssue, toMcpValidationIssues } from './validation-issues.js';
