import { generateDrizzleSchema } from '@plumbus/core/sdk';
import { describe, expect, it } from 'vitest';
import {
  paymentDisputeEntity,
  paymentEntities,
  paymentInvoiceEntity,
  paymentPayoutEntity,
  paymentTransferEntity,
} from '../entities/index.js';

const PG_MAX_IDENTIFIER_BYTES = 63;

interface ExtractedIndex {
  name: string;
  columns: string[];
  unique: boolean;
}

function extractDrizzleIndexes(table: object): ExtractedIndex[] {
  const symbols = Object.getOwnPropertySymbols(table);
  const builderSym = symbols.find((sym) => String(sym).includes('ExtraConfigBuilder'));
  const colsSym = symbols.find((sym) => String(sym).includes('ExtraConfigColumns'));
  if (!builderSym || !colsSym) {
    throw new Error('Drizzle table missing ExtraConfigBuilder/ExtraConfigColumns symbols');
  }
  const builder = (table as Record<symbol, (cols: unknown) => unknown[]>)[builderSym];
  const cols = (table as Record<symbol, unknown>)[colsSym];
  if (typeof builder !== 'function') {
    throw new Error('Drizzle ExtraConfigBuilder is not a function');
  }
  const rawIndexes = builder(cols) as Array<{
    config: { name: string; unique?: boolean; columns: Array<{ name: string }> };
  }>;
  return rawIndexes.map((idx) => ({
    name: idx.config.name,
    columns: idx.config.columns.map((col) => col.name),
    unique: idx.config.unique === true,
  }));
}

describe('payments entity Drizzle composite indexes', () => {
  it('generates Drizzle schemas for all payments entities without error', () => {
    for (const entity of paymentEntities) {
      const table = generateDrizzleSchema(entity);
      expect(extractDrizzleIndexes(table).length).toBeGreaterThan(0);
    }
  });

  const cases: Array<{
    entity: (typeof paymentEntities)[number];
    expected: Array<{ name: string; columns: string[] }>;
  }> = [
    {
      entity: paymentDisputeEntity,
      expected: [
        {
          name: 'payment_dispute_merchant_account_id_created_at_idx',
          columns: ['merchant_account_id', 'created_at'],
        },
        {
          name: 'payment_dispute_merchant_account_id_status_created_at_idx',
          columns: ['merchant_account_id', 'status', 'created_at'],
        },
      ],
    },
    {
      entity: paymentPayoutEntity,
      expected: [
        {
          name: 'payment_payout_merchant_account_id_created_at_idx',
          columns: ['merchant_account_id', 'created_at'],
        },
      ],
    },
    {
      entity: paymentTransferEntity,
      expected: [
        {
          name: 'payment_transfer_merchant_account_id_created_at_idx',
          columns: ['merchant_account_id', 'created_at'],
        },
      ],
    },
    {
      entity: paymentInvoiceEntity,
      expected: [
        {
          name: 'payment_invoice_subscription_id_created_at_idx',
          columns: ['subscription_id', 'created_at'],
        },
      ],
    },
  ];

  for (const { entity, expected } of cases) {
    it(`generates composite indexes <= 63 bytes for ${entity.name}`, () => {
      const table = generateDrizzleSchema(entity);
      const indexes = extractDrizzleIndexes(table);
      const byName = new Map(indexes.map((idx) => [idx.name, idx]));

      // Every index on this entity must fit PostgreSQL's 63-byte identifier limit.
      for (const idx of indexes) {
        expect(
          Buffer.byteLength(idx.name, 'utf8'),
          `index "${idx.name}" exceeds ${PG_MAX_IDENTIFIER_BYTES} bytes`,
        ).toBeLessThanOrEqual(PG_MAX_IDENTIFIER_BYTES);
      }

      // Assert exact names, column order, and non-unique status for every added composite index.
      for (const spec of expected) {
        expect(Buffer.byteLength(spec.name, 'utf8')).toBeLessThanOrEqual(PG_MAX_IDENTIFIER_BYTES);
        const found = byName.get(spec.name);
        expect(found, `missing index "${spec.name}" on ${entity.name}`).toBeDefined();
        expect(found?.columns).toEqual(spec.columns);
        expect(found?.unique).toBe(false);
      }
    });
  }

  it('omits superseded and unused PaymentInvoice indexes', () => {
    const table = generateDrizzleSchema(paymentInvoiceEntity);
    const names = new Set(extractDrizzleIndexes(table).map((idx) => idx.name));
    expect(names.has('payment_invoice_subscription_id_created_at_idx')).toBe(true);
    expect(names.has('payment_invoice_subscription_id_idx')).toBe(false);
    expect(names.has('payment_invoice_merchant_account_id_created_at_idx')).toBe(false);
  });
});
