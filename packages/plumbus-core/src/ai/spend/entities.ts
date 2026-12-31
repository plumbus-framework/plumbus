import { generateDrizzleSchema } from '../../data/index.js';
import { defineEntity } from '../../define/defineEntity.js';
import type { DecimalSize } from '../../fields/exact-decimal.js';
import { field } from '../../fields/index.js';

/** USD with ten decimals: fine enough for one token of the cheapest models. */
export const USD: DecimalSize = Object.freeze({ precision: 20, scale: 10 });

/** One row per limit, scope and period: what was spent and what is held for running calls. */
export const aiSpendEntity = defineEntity({
  name: 'PlumbusAiSpend',
  description: 'AI spend and reservations per spending limit, scope and period',
  tenantScoped: false,
  fields: {
    id: field.id(),
    limitKey: field.string({ required: true, classification: 'internal' }),
    limitName: field.string({ required: true, classification: 'internal' }),
    spentUsd: field.decimal({ ...USD, required: true, default: '0.0000000000' }),
    reservedUsd: field.decimal({ ...USD, required: true, default: '0.0000000000' }),
  },
  indexes: [{ columns: ['limitKey'], unique: true }],
});

/**
 * One row per billable attempt. `reserved`: not sent yet. `dispatched`: sent, cost not known;
 * its maximum stays held. `settled`: replaced by the actual cost. `released`: not billed.
 */
export const aiSpendReservationEntity = defineEntity({
  name: 'PlumbusAiSpendReservation',
  description: 'Reservations of AI spend, one per billable provider call',
  tenantScoped: false,
  fields: {
    id: field.id(),
    status: field.enum(['reserved', 'dispatched', 'settled', 'released'], { required: true }),
    limitKeys: field.json({ required: true, classification: 'internal' }),
    maxUsd: field.decimal({ ...USD, required: true }),
    actualUsd: field.decimal({ ...USD }),
    provider: field.string({ required: true, classification: 'internal' }),
    model: field.string({ required: true, classification: 'internal' }),
    operation: field.string({ required: true, classification: 'internal' }),
    ownerTenantId: field.string({ classification: 'internal' }),
    actor: field.string({ classification: 'internal' }),
    runId: field.string({ classification: 'internal' }),
    dispatchedAt: field.timestamp(),
    settledAt: field.timestamp(),
  },
  indexes: [
    ['status', 'createdAt'],
    ['status', 'dispatchedAt'],
    ['status', 'settledAt'],
  ],
});

/**
 * Entities behind {@link createPostgresSpendLimiter}. Add them to the app's entities, so
 * `plumbus migrate` creates their tables; apps that do not use spending limits get none.
 */
export const aiSpendEntities = Object.freeze([aiSpendEntity, aiSpendReservationEntity]);

export const aiSpendTable = generateDrizzleSchema(aiSpendEntity);
export const aiSpendReservationTable = generateDrizzleSchema(aiSpendReservationEntity);
