// ── AI spending limits ──
// Hard USD limits: every billable call reserves its maximum cost in PostgreSQL before it is
// sent, and is settled with the actual cost.

export {
  aiSpendEntities,
  aiSpendEntity,
  aiSpendReservationEntity,
  aiSpendReservationTable,
  aiSpendTable,
} from './entities.js';
export { withDecisionSpendLimits, withSpendLimits } from './guard.js';
export {
  createPostgresSpendLimiter,
  type PostgresSpendLimiterOptions,
  sweepAISpendReservations,
} from './postgres-limiter.js';
export type {
  AISpendCall,
  AISpendLimit,
  AISpendLimiter,
  AISpendPrice,
  AISpendReservationRow,
  AISpendScope,
  AISpendStatus,
} from './types.js';
