import { defineEntity, field } from '@plumbus/core';

const DESCRIPTION = 'MCP task state for kind:job capabilities exposed via MCP';

/** Columns of every `McpTask` table. */
function baseFields() {
  return {
    id: field.id(),
    // Override the implicit NOT NULL tenant column for authenticated tenantless callers.
    tenantId: field.string({ optional: true, nullable: true }),
    userId: field.string(),
    capabilityName: field.string(),
    capabilityDomain: field.string(),
    status: field.enum(['working', 'input_required', 'completed', 'failed', 'cancelled']),
    statusMessage: field.string({ optional: true }),
    payloadJson: field.json({ optional: true }),
    errorJson: field.json({ optional: true }),
    lastProgressJson: field.json({ optional: true }),
    progressToken: field.string({ optional: true }),
    ttlMs: field.number({ optional: true }),
    createdAt: field.timestamp({ default: () => new Date() }),
    updatedAt: field.timestamp({ default: () => new Date() }),
  };
}

/**
 * Default `McpTask` entity. Stateful HTTP session binding is kept in process memory.
 * Existing tables need tenant_id DROP NOT NULL before accepting tenantless jobs.
 * Generate and apply a migration to add the optional userId/status composite index.
 */
export const mcpTaskEntity = defineEntity({
  name: 'McpTask',
  description: DESCRIPTION,
  tenantScoped: true,
  fields: baseFields(),
  indexes: [['userId', 'status']],
});

/**
 * Opt-in variant for `McpServerConfig.durableTaskSessionBinding: true`: adds the nullable
 * `sessionBinding` column (`sha256:<hex>` of the Streamable HTTP `mcp-session-id` that created
 * the task) so session isolation holds across replicas and restarts, plus composite indexes
 * on `['userId', 'status']` and `['userId', 'sessionBinding']`. Register it **instead of**
 * `mcpTaskEntity` and generate + apply a migration.
 */
export const mcpTaskEntityWithSessionBinding = defineEntity({
  name: 'McpTask',
  description: DESCRIPTION,
  tenantScoped: true,
  fields: {
    ...baseFields(),
    sessionBinding: field.string({ optional: true }),
  },
  indexes: [
    ['userId', 'status'],
    ['userId', 'sessionBinding'],
  ],
});
