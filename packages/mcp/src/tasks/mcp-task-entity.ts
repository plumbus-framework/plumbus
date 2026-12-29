import { defineEntity, field } from '@plumbus/core';

const DESCRIPTION = 'MCP task state for kind:job capabilities exposed via MCP';

/** Columns of every `McpTask` table (unchanged since the entity was introduced). */
function baseFields() {
  return {
    id: field.id(),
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
 * Default `McpTask` entity. Its columns are unchanged, so existing deployments keep working
 * without migrating; generate and apply a migration to add the `['userId', 'status']`
 * composite index. Stateful-HTTP session binding is kept in process memory.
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
