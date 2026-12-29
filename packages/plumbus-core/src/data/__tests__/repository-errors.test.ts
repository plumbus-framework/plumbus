import { describe, expect, it } from 'vitest';
import { field } from '../../fields/index.js';
import type { EntityDefinition } from '../../types/entity.js';
import {
  DataForbiddenError,
  DataInternalError,
  DataValidationError,
} from '../../errors/data-errors.js';
import { createRepository } from '../repository.js';
import { generateDrizzleSchema } from '../schema-generator.js';
import { makeMockDb } from './repository-fixtures.js';

function makeEntity(overrides: Partial<EntityDefinition> = {}): EntityDefinition {
  return {
    name: 'Document',
    fields: { id: field.id(), title: field.string({ required: true }) },
    ...overrides,
  };
}

describe('repository structured errors', () => {
  it('throws DataForbiddenError without tenantId on tenant-scoped create', async () => {
    const entity = makeEntity({ tenantScoped: true });
    const repo = createRepository({
      entity,
      table: generateDrizzleSchema(entity),
      db: makeMockDb([]) as never,
      auth: { userId: 'u1', roles: [], scopes: [], provider: 'test' },
    });

    const result = repo.create({ title: 'x' });
    await expect(result).rejects.toBeInstanceOf(DataForbiddenError);
    await expect(result).rejects.toMatchObject({
      code: 'forbidden',
      message: expect.stringContaining('requires auth.tenantId'),
    });
  });

  it('throws DataInternalError when RETURNING is empty on create', async () => {
    const entity = makeEntity();
    const db = makeMockDb([]);
    const repo = createRepository({
      entity,
      table: generateDrizzleSchema(entity),
      db: db as never,
      auth: {
        userId: 'u1',
        roles: [],
        scopes: [],
        provider: 'test',
        tenantId: 't1',
      },
    });

    await expect(repo.create({ title: 'x' } as never)).rejects.toBeInstanceOf(DataInternalError);
  });

  function encryptedRepository() {
    const entity = makeEntity({
      fields: {
        id: field.id(),
        title: field.string({ required: true }),
        secret: field.string({ encrypted: true }),
      },
    });
    const key = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8');
    return createRepository({
      entity,
      table: generateDrizzleSchema(entity),
      db: makeMockDb([]) as never,
      auth: {
        userId: 'u1',
        roles: [],
        scopes: [],
        provider: 'test',
        tenantId: 't1',
      },
      encryptionKey: key,
    });
  }

  it.each([
    { filter: 'equality', query: { secret: 'plain' }, options: {} },
    { filter: 'in', query: {}, options: { in: { secret: ['plain'] } } },
    { filter: 'notEq', query: {}, options: { notEq: { secret: 'plain' } } },
    { filter: 'search', query: {}, options: { search: { columns: ['secret'], term: 'plain' } } },
    { filter: 'orderBy', query: {}, options: { orderBy: 'secret' } },
    { filter: 'dateFilters', query: {}, options: { dateFilters: { secret: { gte: new Date() } } } },
  ])('rejects an encrypted field in $filter', async ({ query, options }) => {
    await expect(encryptedRepository().findMany(query, options)).rejects.toBeInstanceOf(
      DataValidationError,
    );
  });
});
