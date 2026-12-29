// A pending provider id doubles as a compare-and-set lease. Webhooks still find
// the row by reference and replace the whole placeholder when they settle it.
import type { ExecutionContext } from '@plumbus/core';
import { ErrorCode, isPlumbusError } from '@plumbus/core';
import type { ChargeCollection, PaymentProvider } from '../types/provider.js';
import { isPendingProviderId, PENDING_PROVIDER_ID, stableUuid, type TypedRepo } from './repos.js';

const LEASE_MS = 15 * 60_000;
// Leave headroom before Stripe may prune an idempotency key after 24 hours.
const REPLAY_MS = 23 * 60 * 60_000;

/** JSON columns can reorder keys. Only the digest goes into the placeholder. */
export function fingerprint(input: unknown): string {
  return stableUuid(
    JSON.stringify(input, (_, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : value,
    ),
  );
}

function requestInProgress(ctx: ExecutionContext) {
  return ctx.errors.conflict('Payment creation is in progress. Retry with the same requestId.', {
    reason: 'payments_request_in_progress',
    retryable: true,
  });
}

/** A rejected row awaiting deletion is never a successful deduplication hit. */
export function creationPending(ctx: ExecutionContext, providerId: string) {
  // A live cleanup still owns its row. Older rejected:<id> markers had
  // no lease, so recovery must also accept them after a deployment.
  if (
    providerId.startsWith('rejected:') &&
    Number(providerId.split(':')[4]) > ctx.time.now().getTime()
  ) {
    throw requestInProgress(ctx);
  }
  return isPendingProviderId(providerId);
}

/**
 * Claim an unsent or abandoned row, then keep the same reference and request
 * fingerprint across uncertain outcomes. A live sender owns the lease until it
 * finishes, a webhook settles the row, or the lease expires after a crash.
 */
export async function runPendingCreation<
  T extends { id: string; createdAt?: Date; provider: string; livemode: boolean },
  Result,
  Outcome,
>(
  ctx: ExecutionContext,
  repository: (ctx: ExecutionContext) => TypedRepo<T>,
  row: T,
  args: {
    provider: PaymentProvider;
    insert: boolean;
    placeholder: string;
    setId: (value: string) => Partial<T>;
    input: unknown;
    send: () => Promise<Result>;
    complete: (result: Result, basis: Partial<T>) => Promise<Outcome>;
    kind: ChargeCollection | 'transfer';
  },
): Promise<Outcome> {
  const repo = repository(ctx);
  if (!repo.updateWhere) {
    throw ctx.errors.internal('Payment creation requires conditional repository updates');
  }
  if (
    !args.insert &&
    (row.provider !== args.provider.id || row.livemode !== (await args.provider.resolveLivemode()))
  ) {
    throw ctx.errors.conflict('Cannot resume a payment on another provider or mode', {
      reason: 'payments_reconciliation_required',
    });
  }
  const hash = fingerprint(args.input);
  // Persist the provider parameters' fingerprint even if a crash intervenes
  // between inserting the row and claiming it. Legacy placeholders have no hash.
  const unsent = `${PENDING_PROVIDER_ID}${row.id}:${hash}`;
  const placeholder = args.insert ? unsent : args.placeholder;
  if (args.insert) {
    try {
      await repo.create({ ...row, ...args.setId(unsent) });
    } catch (err) {
      if (await repo.findById(row.id)) throw requestInProgress(ctx);
      throw err;
    }
  }
  const now = ctx.time.now().getTime();
  const [, , priorHash, first, until] = placeholder.split(':');
  // Older saved-card recovery generated a random key on every retry. The
  // original key cannot deduplicate a debit accepted under one of those keys.
  const rejectedBefore = placeholder.startsWith('rejected:');
  if (!priorHash && !rejectedBefore && args.kind === 'saved_method') {
    throw ctx.errors.conflict('Reconcile this legacy saved-card payment with the provider', {
      reason: 'payments_reconciliation_required',
    });
  }
  if (priorHash && priorHash !== hash) {
    throw ctx.errors.conflict('Cannot retry a payment with different provider parameters', {
      reason: 'payments_request_id_reused',
    });
  }
  if (Number(until) > now) throw requestInProgress(ctx);
  // A legacy placeholder might have reached the provider before an upgrade.
  const legacyStart =
    !priorHash && !rejectedBefore && row.createdAt ? new Date(row.createdAt).getTime() : now;
  const started = first ? Number(first) : legacyStart;
  if (!Number.isFinite(started) || now - started >= REPLAY_MS) {
    throw ctx.errors.conflict('Reconcile this payment with the provider before retrying', {
      reason: 'payments_reconciliation_required',
    });
  }

  const pending = `${unsent}:${started}`;
  const basis = args.setId(`${pending}:${now + LEASE_MS}`);
  if (!(await repo.updateWhere(row.id, args.setId(placeholder), basis)).matched) {
    throw requestInProgress(ctx);
  }
  let accepted = false;
  try {
    const result = await args.send();
    accepted = true;
    return await args.complete(result, basis);
  } catch (err) {
    // A validation failure on a later attempt cannot disprove an earlier
    // success. Invoices can also fail partway through several provider calls.
    const rejected =
      !accepted &&
      priorHash &&
      !first &&
      isPlumbusError(err) &&
      err.code === ErrorCode.Validation &&
      !err.metadata?.retryable &&
      (args.kind !== 'invoice' || err.metadata?.reason === 'payments_provider_customer_missing');
    if (!rejected) {
      await repo.updateWhere(row.id, basis, args.setId(pending));
      throw err;
    }

    // Keep the conditional claim and delete in one transaction when possible.
    // Only the cleanup owner may remove a row, never a losing sender.
    const cleanup = async (target: TypedRepo<T>) => {
      if (!target.updateWhere)
        throw ctx.errors.internal('Payment cleanup requires conditional updates');
      const marker = args.setId(
        `rejected:${row.id}:${hash}::${ctx.time.now().getTime() + LEASE_MS}`,
      );
      if (!(await target.updateWhere(row.id, basis, marker)).matched) return;
      try {
        await target.delete(row.id);
      } catch (deleteError) {
        // A nontransactional store can fail after the claim. Release it for
        // immediate same-request recovery. A crash leaves a bounded lease.
        await target.updateWhere(row.id, marker, args.setId(unsent));
        throw deleteError;
      }
    };
    const transaction = ctx.__runtime?.withTransaction;
    if (transaction) {
      await transaction(({ data }) => cleanup(repository({ ...ctx, data })));
    } else {
      await cleanup(repo);
    }
    throw err;
  }
}
