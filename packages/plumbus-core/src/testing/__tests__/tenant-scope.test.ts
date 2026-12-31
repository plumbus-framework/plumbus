import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineCapability } from '../../define/defineCapability.js';
import { defineEntity } from '../../define/defineEntity.js';
import { DataForbiddenError } from '../../errors/index.js';
import { field } from '../../fields/index.js';
import { createTestContext } from '../context.js';
import { runCapability } from '../run-capability.js';
import { assertTenantIsolation } from '../security.js';

const Invoice = defineEntity({
  name: 'Invoice',
  description: 'An invoice',
  tenantScoped: true,
  fields: { id: field.id(), number: field.string() },
});
const Currency = defineEntity({
  name: 'Currency',
  description: 'A shared currency',
  tenantScoped: false,
  fields: { id: field.id(), number: field.string() },
});

const data = {
  Invoice: [
    { id: '1', tenantId: 't-1', number: 'A' },
    { id: '2', tenantId: 't-2', number: 'B' },
  ],
  Currency: [{ id: 'eur', number: 'EUR' }],
};
const entities = [Invoice, Currency];

function contextFor(tenantId: string | undefined) {
  return createTestContext({ auth: { tenantId }, data, entities, enforceTenantScope: true });
}

function repo(ctx: ReturnType<typeof createTestContext>, name: string) {
  const found = ctx.data[name];
  if (!found) throw new Error(`no ${name}`);
  return found;
}

const listInvoices = (tenantScoped: boolean) =>
  defineCapability({
    name: 'listInvoices',
    domain: 'billing',
    kind: 'query',
    description: 'List invoices',
    access: { roles: ['admin'], tenantScoped },
    input: z.object({}),
    output: z.object({ numbers: z.array(z.string()) }),
    effects: { data: ['Invoice'], events: [], external: [], ai: false },
    handler: async (ctx) => ({
      numbers: ((await ctx.data.Invoice?.findMany()) ?? []).map((row) => String(row.number)),
    }),
  });

afterEach(() => vi.restoreAllMocks());

describe('enforceTenantScope', () => {
  it('hides other tenants from every read', async () => {
    const invoices = repo(contextFor('t-1'), 'Invoice');
    expect((await invoices.findMany()).map((row) => row.id)).toEqual(['1']);
    expect(await invoices.findById('2')).toBeNull();
    expect(await invoices.count()).toBe(1);
    expect(await invoices.aggregate({}, { count: true })).toEqual([{ count: 1 }]);
    expect(await invoices.findMany({ tenantId: 't-2' })).toEqual([]);
  });

  it('refuses to change other tenants’ rows', async () => {
    const invoices = repo(contextFor('t-1'), 'Invoice');
    await expect(invoices.update('2', { number: 'X' })).rejects.toThrow();
    expect(await invoices.updateWhere?.('2', {}, { number: 'X' })).toEqual({
      matched: false,
      row: null,
    });
    await invoices.delete('2');
    await expect(invoices.create({ id: '2', number: 'X' })).rejects.toThrow(/Failed to create/);
  });

  it('refuses tenant changes in both update paths', async () => {
    const invoices = repo(contextFor('t-1'), 'Invoice');
    await expect(invoices.update('1', { tenantId: 't-2' })).rejects.toBeInstanceOf(
      DataForbiddenError,
    );
    await expect(invoices.updateWhere?.('1', {}, { tenantId: null })).rejects.toBeInstanceOf(
      DataForbiddenError,
    );
    expect(await invoices.findById('1')).toMatchObject({ tenantId: 't-1' });
  });

  it('stamps created rows with the caller’s tenant, whatever the handler passes', async () => {
    const invoices = repo(contextFor('t-1'), 'Invoice');
    expect(await invoices.create({ number: 'C', tenantId: 't-2' })).toMatchObject({
      tenantId: 't-1',
    });
  });

  it('refuses a caller without a tenant, but not for shared entities', async () => {
    const ctx = contextFor(undefined);
    await expect(repo(ctx, 'Invoice').findMany()).rejects.toBeInstanceOf(DataForbiddenError);
    expect(await repo(ctx, 'Currency').findMany()).toHaveLength(1);
  });

  it('refuses test rows production could not hold, and a missing entities option', () => {
    expect(() =>
      createTestContext({
        entities,
        enforceTenantScope: true,
        data: { Invoice: [{ id: '1', number: 'A' }] },
      }),
    ).toThrow(/without tenantId/);
    expect(() => createTestContext({ data, enforceTenantScope: true })).toThrow(/needs entities/);
  });

  it('is off by default, so existing tests see every row', async () => {
    const ctx = createTestContext({ auth: { tenantId: 't-1' }, data, entities });
    expect(await repo(ctx, 'Invoice').findMany()).toHaveLength(2);
  });

  it('lets a capability declared tenantScoped: false cross tenants, as the server does', async () => {
    const options = { auth: { roles: ['admin'], tenantId: 't-1' }, data, entities };
    const scoped = await runCapability(
      listInvoices(true),
      {},
      { ...options, enforceTenantScope: true },
    );
    const global = await runCapability(
      listInvoices(false),
      {},
      { ...options, enforceTenantScope: true },
    );
    expect(scoped).toEqual({ success: true, data: { numbers: ['A'] } });
    expect(global).toEqual({ success: true, data: { numbers: ['A', 'B'] } });
  });
});

describe('assertTenantIsolation', () => {
  it('keeps tenants apart when entities are given', async () => {
    const { sameTenantResult, crossTenantResult } = await assertTenantIsolation(
      listInvoices(true),
      {},
      't-1',
      { data, entities },
    );
    expect(sameTenantResult).toEqual({ success: true, data: { numbers: ['A'] } });
    expect(crossTenantResult).toEqual({ success: true, data: { numbers: [] } });
  });

  it('warns that data without entities proves nothing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await assertTenantIsolation(listInvoices(true), {}, 't-1', { data });
    expect(warn.mock.calls[0]?.[0]).toContain('proves nothing');
  });
});

describe('data whose entity is not declared', () => {
  it('is refused under enforceTenantScope, seeded or only accessed', async () => {
    expect(() =>
      createTestContext({ data, entities: [Currency], enforceTenantScope: true }),
    ).toThrow(/"Invoice" is not in entities/);
    const ctx = createTestContext({
      data: { Currency: data.Currency },
      entities: [Currency],
      enforceTenantScope: true,
    });
    await expect(repo(ctx, 'Invoice').findMany()).rejects.toThrow(/"Invoice" is not in entities/);
    expect(await repo(ctx, 'Currency').findMany()).toHaveLength(1);
  });
});
