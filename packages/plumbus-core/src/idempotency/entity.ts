import { generateDrizzleSchema } from '../data/index.js';
import { defineEntity } from '../define/defineEntity.js';
import { field } from '../fields/index.js';

/**
 * Opt-in entity backing {@link createPostgresIdempotencyStore}. Apps that want durable,
 * cross-instance idempotency add it to their entity list (like `mcpTaskEntity`), so
 * `plumbus migrate` creates the `plumbus_idempotency_key` table. It is not part of the
 * framework's built-in tables: apps that do not register it get no table and no drift warning.
 *
 * One row per store key (canonical capability, tenant, user, caller key). `status` is
 * `in_flight` while the first call runs (its lease is refreshed by a heartbeat) and
 * `completed` once a successful result is stored. `leaseToken` identifies the claim that holds
 * an in-flight row; completing or releasing the row requires it.
 */
export const idempotencyEntity = defineEntity({
  name: 'PlumbusIdempotencyKey',
  description:
    'Idempotency claims and stored results for retried capability calls (HTTP, MCP, in-process)',
  tenantScoped: false,
  fields: {
    id: field.id(),
    storeKey: field.string({ required: true, classification: 'internal' }),
    capability: field.string({ required: true, classification: 'internal' }),
    principalUserId: field.string({ classification: 'internal' }),
    principalTenantId: field.string({ classification: 'internal' }),
    payloadHash: field.string({ required: true, classification: 'internal' }),
    status: field.enum(['in_flight', 'completed'], { required: true }),
    result: field.json({ classification: 'personal' }),
    correlationId: field.string({ classification: 'internal' }),
    leaseToken: field.string({ classification: 'internal' }),
    leaseExpiresAt: field.timestamp(),
    expiresAt: field.timestamp(),
  },
  indexes: [{ columns: ['storeKey'], unique: true }, ['expiresAt'], ['leaseExpiresAt']],
});

/** Drizzle table generated from {@link idempotencyEntity} (`plumbus_idempotency_key`). */
export const idempotencyKeysTable = generateDrizzleSchema(idempotencyEntity);
