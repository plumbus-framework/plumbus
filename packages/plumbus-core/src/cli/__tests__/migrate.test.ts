import { beforeEach, describe, expect, it, vi } from 'vitest';

// ── Mocks ──

// node:fs must be mocked via vi.mock for ESM
const mockMkdirSync = vi.fn((_p: string, _o?: any) => undefined as any);
const mockWriteFileSync = vi.fn((_p: string, _d: string, _o?: any) => {});
const mockExistsSync = vi.fn((_p: string) => false);
const mockReaddirSync = vi.fn((_p: string): string[] => []);
const mockReadFileSync = vi.fn((_p: string, _o?: any) => '{}');

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    mkdirSync: (p: string, o?: any) => mockMkdirSync(p, o),
    writeFileSync: (p: string, d: string, o?: any) => mockWriteFileSync(p, d, o),
    existsSync: (p: string) => mockExistsSync(p),
    readdirSync: (p: string) => mockReaddirSync(p),
    readFileSync: (p: string, o?: any) => mockReadFileSync(p, o),
    default: {
      ...actual,
      mkdirSync: (p: string, o?: any) => mockMkdirSync(p, o),
      writeFileSync: (p: string, d: string, o?: any) => mockWriteFileSync(p, d, o),
      existsSync: (p: string) => mockExistsSync(p),
      readdirSync: (p: string) => mockReaddirSync(p),
      readFileSync: (p: string, o?: any) => mockReadFileSync(p, o),
    },
  };
});

vi.mock('../discover.js', () => ({
  discoverResources: vi.fn(async () => ({
    capabilities: [],
    entities: [
      Object.freeze({
        name: 'TestEntity',
        fields: [
          { name: 'id', type: 'id', required: true },
          { name: 'title', type: 'string', required: true },
        ],
        tenantScoped: true,
      }),
    ],
    flows: [],
    events: [],
    prompts: [],
  })),
}));

vi.mock('../../config/app-config.js', () => ({
  loadAppConfig: vi.fn(() => ({
    database: {
      host: 'localhost',
      port: 5432,
      database: 'test_db',
      user: 'postgres',
      password: '',
    },
  })),
}));

vi.mock('../../data/migration.js', () => ({
  collectSchemas: vi.fn(() => ({
    test_entities: { _: 'mock_table' },
  })),
  applyMigrations: vi.fn(async () => ({ applied: 1, tags: ['0001_migration'] })),
  reconcileMigrationHistory: vi.fn(async () => ({
    adopted: 1,
    alreadyApplied: 0,
    adoptedTags: ['0001_migration'],
  })),
  readPendingMigrations: vi.fn(async () => []),
  rollbackLastMigration: vi.fn(async () => ({
    status: 'rolled_back',
    rolledBack: '0001_init',
    tag: '0001_init',
    hash: 'abc123',
  })),
}));

vi.mock('../../data/drift-inspector.js', () => ({
  FRAMEWORK_TABLE_NAMES: [
    'audit_records',
    'event_outbox',
    'event_idempotency',
    'event_dead_letter',
    'flow_executions',
    'flow_dead_letter',
    'flow_schedules',
    'documents',
    'document_chunks',
  ],
  getExistingFrameworkTables: vi.fn(async () => []),
  inspectFrameworkDrift: vi.fn(async () => ({
    hasDrift: false,
    existingFrameworkTables: [],
    missingFrameworkTables: [],
    tables: [],
  })),
  formatDriftReport: vi.fn(() => ['No drift detected']),
  extractUnconditionalCreateTableNames: vi.fn(() => []),
}));

vi.mock('drizzle-kit/api', () => ({
  generateDrizzleJson: vi.fn((_schemas: unknown, _prevId?: string) => ({
    id: 'snapshot-1',
    tables: { test_entities: {} },
  })),
  generateMigration: vi.fn(async () => ['CREATE TABLE "test_entities" ("id" uuid PRIMARY KEY);']),
  pushSchema: vi.fn(async () => ({
    hasDataLoss: false,
    warnings: [],
    statementsToExecute: ['CREATE TABLE ...'],
    apply: vi.fn(async () => {}),
  })),
}));

const mockDrizzleExecute = vi.fn(async () => []);
vi.mock('drizzle-orm/postgres-js', () => ({
  drizzle: vi.fn(() => ({ execute: mockDrizzleExecute })),
}));

vi.mock('postgres', () => ({
  default: vi.fn(() => {
    const sql = Object.assign(
      vi.fn(async () => []),
      { end: vi.fn(async () => {}), unsafe: vi.fn(async () => {}) },
    );
    return sql;
  }),
}));

import { Command } from 'commander';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { generateDrizzleJson, generateMigration, pushSchema } from 'drizzle-kit/api';
import {
  extractUnconditionalCreateTableNames,
  getExistingFrameworkTables,
  inspectFrameworkDrift,
} from '../../data/drift-inspector.js';
import {
  applyMigrations,
  collectSchemas,
  readPendingMigrations,
  reconcileMigrationHistory,
  rollbackLastMigration,
} from '../../data/migration.js';
import { registerDbCommand, registerMigrateCommand } from '../commands/migrate.js';
import { discoverResources } from '../discover.js';

// ── Helpers ──

function createTestProgram() {
  const program = new Command();
  program.exitOverride(); // Throw instead of process.exit
  registerMigrateCommand(program);
  registerDbCommand(program);
  return program;
}

beforeEach(() => {
  const previous = process.exitCode;
  process.exitCode = undefined;
  return () => {
    process.exitCode = previous;
  };
});

describe('plumbus migrate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // Reset fs mocks to safe defaults
    mockExistsSync.mockReturnValue(false);
    mockReaddirSync.mockReturnValue([]);
    mockReadFileSync.mockReturnValue('{}');
  });

  it.each([
    'apply',
    'push',
    'rollback',
    'reconcile',
  ])('fails %s on connection errors', async (command) => {
    vi.mocked(postgres).mockImplementationOnce(() => {
      throw new Error('connection failed');
    });
    await createTestProgram().parseAsync(['node', 'plumbus', 'migrate', command, '--json']);
    expect(process.exitCode).toBe(1);
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining('Could not connect to database'),
    );
  });

  it.each([
    'apply',
    'push',
  ])('signals database creation failure for %s --create-db', async (command) => {
    vi.mocked(postgres).mockImplementationOnce(() => {
      throw new Error('creation failed');
    });
    await createTestProgram().parseAsync([
      'node',
      'plumbus',
      'migrate',
      command,
      '--create-db',
      '--json',
    ]);
    expect(process.exitCode).toBe(1);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('creation failed'));
    expect(applyMigrations).not.toHaveBeenCalled();
    expect(pushSchema).not.toHaveBeenCalled();
  });

  it('signals SQL failure in human-readable mode and closes the connection', async () => {
    mockExistsSync.mockReturnValue(true);
    vi.mocked(applyMigrations).mockRejectedValueOnce(new Error('statement failed'));
    await createTestProgram().parseAsync(['node', 'plumbus', 'migrate', 'apply']);
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('statement failed'));
    expect(vi.mocked(postgres).mock.results[0]?.value.end).toHaveBeenCalledOnce();
  });

  describe('migrate generate', () => {
    it('discovers entities and generates migration SQL', async () => {
      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'migrate', 'generate']);
      expect(discoverResources).toHaveBeenCalled();
      expect(collectSchemas).toHaveBeenCalled();
      expect(generateDrizzleJson).toHaveBeenCalled();
      expect(generateMigration).toHaveBeenCalled();
    });

    it('prepends CREATE EXTENSION IF NOT EXISTS "pg_trgm" with breakpoint when trigram index is generated', async () => {
      vi.mocked(discoverResources).mockResolvedValueOnce({
        capabilities: [],
        entities: [
          {
            name: 'Doc',
            fields: {
              id: { type: 'id', options: {} },
              body: { type: 'string', options: {} },
            },
            indexes: [{ columns: ['body'], method: 'gin', opclass: 'gin_trgm_ops' }],
          } as any,
        ],
        flows: [],
        events: [],
        prompts: [],
        translations: [],
      } as any);
      vi.mocked(generateMigration).mockResolvedValueOnce([
        'CREATE INDEX "doc_body_gin_12345678_idx" ON "doc" USING gin ("body" gin_trgm_ops);',
      ]);

      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'migrate', 'generate']);

      const sqlWrite = mockWriteFileSync.mock.calls.find(
        ([filePath]) => typeof filePath === 'string' && filePath.endsWith('.sql'),
      );
      expect(sqlWrite).toBeDefined();
      const writtenSql = String(sqlWrite?.[1] ?? '');
      expect(writtenSql).toMatch(
        /^CREATE EXTENSION IF NOT EXISTS "pg_trgm";\n--> statement-breakpoint\nCREATE INDEX IF NOT EXISTS /,
      );
    });

    it('warns when no entities are found', async () => {
      vi.mocked(collectSchemas).mockReturnValueOnce({});
      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'migrate', 'generate']);
      expect(generateMigration).not.toHaveBeenCalled();
    });

    it('outputs JSON when --json is passed', async () => {
      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'migrate', 'generate', '--json']);
      const output = vi
        .mocked(console.log)
        .mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('"status"'));
      expect(output).toBeDefined();
      const parsed = JSON.parse(output?.[0] as string);
      expect(parsed.status).toBe('generated');
      expect(process.exitCode).toBeUndefined();
      expect(parsed.statements).toBe(1);
    });

    it('reports no changes when migration is empty', async () => {
      vi.mocked(generateMigration).mockResolvedValueOnce([]);
      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'migrate', 'generate', '--json']);
      const output = vi
        .mocked(console.log)
        .mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('"no_changes"'));
      expect(output).toBeDefined();
      expect(process.exitCode).toBeUndefined();
    });

    it('writes migration file and snapshot to drizzle/', async () => {
      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'migrate', 'generate']);
      // Should create drizzle/meta/ directory
      expect(mockMkdirSync).toHaveBeenCalled();
      // Should write migration SQL + snapshot + journal
      expect(mockWriteFileSync).toHaveBeenCalledTimes(3);
    });
  });

  describe('migrate apply', () => {
    it('applies pending migrations', async () => {
      mockExistsSync.mockReturnValue(true);
      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'migrate', 'apply']);
      expect(applyMigrations).toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    });

    it('warns when no drizzle/ folder exists', async () => {
      mockExistsSync.mockReturnValue(false);
      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'migrate', 'apply', '--json']);
      const output = vi
        .mocked(console.log)
        .mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('"no_migrations"'));
      expect(output).toBeDefined();
      expect(process.exitCode).toBeUndefined();
    });

    it('aborts with drift error when framework tables already exist', async () => {
      mockExistsSync.mockReturnValue(true);
      vi.mocked(readPendingMigrations).mockResolvedValueOnce([
        {
          tag: '0001_init',
          hash: 'abc123',
          statements: ['CREATE TABLE "event_outbox" ("id" uuid PRIMARY KEY);'],
          rawSql: 'CREATE TABLE "event_outbox" ("id" uuid PRIMARY KEY);',
          folderMillis: 1000,
        },
      ]);
      vi.mocked(getExistingFrameworkTables).mockResolvedValueOnce(['event_outbox']);
      vi.mocked(extractUnconditionalCreateTableNames).mockReturnValueOnce(['event_outbox']);

      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'migrate', 'apply', '--json']);

      expect(applyMigrations).not.toHaveBeenCalled();
      const output = vi
        .mocked(console.log)
        .mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('"drift"'));
      expect(output).toBeDefined();
      const parsed = JSON.parse(output?.[0] as string);
      expect(parsed.status).toBe('drift');
      expect(process.exitCode).toBe(1);
      expect(parsed.conflictingTables).toContain('event_outbox');
      expect(parsed.error).toContain('plumbus migrate reconcile');
    });
  });

  describe('migrate reconcile', () => {
    it('reconciles migration history when the live schema is already in sync', async () => {
      mockExistsSync.mockReturnValue(true);
      vi.mocked(pushSchema).mockResolvedValueOnce({
        hasDataLoss: false,
        warnings: [],
        statementsToExecute: [],
        apply: vi.fn(async () => {}),
      });

      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'migrate', 'reconcile', '--json']);

      expect(reconcileMigrationHistory).toHaveBeenCalled();
      const output = vi
        .mocked(console.log)
        .mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('"reconciled"'));
      expect(output).toBeDefined();
      const parsed = JSON.parse(output?.[0] as string);
      expect(parsed.status).toBe('reconciled');
      expect(process.exitCode).toBeUndefined();
      expect(parsed.adopted).toBe(1);
    });

    it('supports dry-run mode', async () => {
      mockExistsSync.mockReturnValue(true);
      vi.mocked(pushSchema).mockResolvedValueOnce({
        hasDataLoss: false,
        warnings: [],
        statementsToExecute: [],
        apply: vi.fn(async () => {}),
      });
      vi.mocked(readPendingMigrations).mockResolvedValueOnce([
        {
          tag: '0002_migration',
          hash: 'def456',
          statements: ['ALTER TABLE "test_entities" ADD COLUMN "slug" text;'],
          rawSql: 'ALTER TABLE "test_entities" ADD COLUMN "slug" text;',
          folderMillis: 2000,
        },
      ]);

      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'migrate', 'reconcile', '--dry-run', '--json']);

      expect(reconcileMigrationHistory).not.toHaveBeenCalled();
      const output = vi
        .mocked(console.log)
        .mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('"dry_run"'));
      expect(output).toBeDefined();
      const parsed = JSON.parse(output?.[0] as string);
      expect(parsed.status).toBe('dry_run');
      expect(process.exitCode).toBeUndefined();
      expect(parsed.wouldAdopt).toBe(1);
    });

    it('refuses to reconcile when schema diff still exists', async () => {
      mockExistsSync.mockReturnValue(true);
      vi.mocked(pushSchema).mockResolvedValueOnce({
        hasDataLoss: false,
        warnings: [],
        statementsToExecute: ['ALTER TABLE "test_entities" ADD COLUMN "slug" text;'],
        apply: vi.fn(async () => {}),
      });

      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'migrate', 'reconcile', '--json']);

      expect(reconcileMigrationHistory).not.toHaveBeenCalled();
      const output = vi
        .mocked(console.log)
        .mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('"schema_mismatch"'));
      expect(output).toBeDefined();
      const parsed = JSON.parse(output?.[0] as string);
      expect(parsed.status).toBe('schema_mismatch');
      expect(process.exitCode).toBe(1);
      expect(parsed.statementCount).toBe(1);
    });
  });

  describe('migrate push', () => {
    it('uses pushSchema to diff and apply against the database', async () => {
      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'migrate', 'push']);
      expect(discoverResources).toHaveBeenCalled();
      expect(collectSchemas).toHaveBeenCalled();
      expect(pushSchema).toHaveBeenCalled();
    });

    it('warns when no entities found', async () => {
      vi.mocked(collectSchemas).mockReturnValueOnce({});
      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'migrate', 'push', '--json']);
      const output = vi
        .mocked(console.log)
        .mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('"no_entities"'));
      expect(output).toBeDefined();
    });

    it('reports no changes when pushSchema returns no statements', async () => {
      vi.mocked(pushSchema).mockResolvedValueOnce({
        hasDataLoss: false,
        warnings: [],
        statementsToExecute: [],
        apply: vi.fn(async () => {}),
      });
      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'migrate', 'push', '--json']);
      const output = vi
        .mocked(console.log)
        .mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('"no_changes"'));
      expect(output).toBeDefined();
      expect(process.exitCode).toBeUndefined();
    });

    it('outputs JSON with statement count', async () => {
      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'migrate', 'push', '--json']);
      const output = vi
        .mocked(console.log)
        .mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('"pushed"'));
      expect(output).toBeDefined();
      const parsed = JSON.parse(output?.[0] as string);
      expect(parsed.status).toBe('pushed');
      expect(process.exitCode).toBeUndefined();
      expect(parsed.statements).toBe(1);
    });

    it('aborts with drift error when framework tables have drift', async () => {
      vi.mocked(inspectFrameworkDrift).mockResolvedValueOnce({
        hasDrift: true,
        existingFrameworkTables: ['event_outbox'],
        missingFrameworkTables: [],
        tables: [
          {
            tableName: 'event_outbox',
            exists: true,
            columnDrifts: [{ column: 'correlation_id', kind: 'missing_in_db', expected: 'text' }],
          },
        ],
      });

      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'migrate', 'push', '--json']);

      expect(pushSchema).not.toHaveBeenCalled();
      const output = vi
        .mocked(console.log)
        .mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('"drift"'));
      expect(output).toBeDefined();
      const parsed = JSON.parse(output?.[0] as string);
      expect(parsed.status).toBe('drift');
      expect(process.exitCode).toBe(1);
    });

    it('normalizes TTY prompt errors from Drizzle', async () => {
      vi.mocked(pushSchema).mockRejectedValueOnce(
        new Error('Cannot read properties of undefined (reading setRawMode)'),
      );

      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'migrate', 'push', '--json']);

      const output = vi
        .mocked(console.log)
        .mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('"drizzleError"'));
      expect(output).toBeDefined();
      const parsed = JSON.parse(output?.[0] as string);
      expect(parsed.error).toContain('interactive resolution');
      expect(process.exitCode).toBe(1);
      expect(parsed.error).toContain('plumbus migrate reconcile');
    });

    it('ensures required PostgreSQL extensions before pushSchema and surfaces privilege hint on failure', async () => {
      const trgmResources = {
        capabilities: [],
        entities: [
          {
            name: 'Doc',
            fields: {
              id: { type: 'id', options: {} },
              body: { type: 'string', options: {} },
            },
            indexes: [{ columns: ['body'], method: 'gin', opclass: 'gin_trgm_ops' }],
          } as any,
        ],
        flows: [],
        events: [],
        prompts: [],
        translations: [],
      } as any;

      vi.mocked(discoverResources).mockResolvedValueOnce(trgmResources);
      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'migrate', 'push', '--json']);

      expect(mockDrizzleExecute).toHaveBeenCalledTimes(1);
      expect(pushSchema).toHaveBeenCalledTimes(1);

      vi.clearAllMocks();
      vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(discoverResources).mockResolvedValueOnce(trgmResources);
      mockDrizzleExecute.mockRejectedValueOnce(new Error('permission denied to create extension'));

      const program2 = createTestProgram();
      await program2.parseAsync(['node', 'plumbus', 'migrate', 'push', '--json']);

      expect(pushSchema).not.toHaveBeenCalled();
      const errOut = vi
        .mocked(console.log)
        .mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('pg_trgm'));
      expect(errOut?.[0]).toContain('managed PostgreSQL');
    });
  });

  describe('migrate rollback', () => {
    it('rolls back the last migration', async () => {
      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'migrate', 'rollback']);
      expect(rollbackLastMigration).toHaveBeenCalled();
    });

    it('outputs JSON when --json is passed', async () => {
      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'migrate', 'rollback', '--json']);
      const output = vi
        .mocked(console.log)
        .mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('"rolled_back"'));
      expect(output).toBeDefined();
      const parsed = JSON.parse(output?.[0] as string);
      expect(parsed.tag).toBe('0001_init');
      // Machine-readable counterpart to the human warning below.
      expect(parsed.schemaReverted).toBe(false);
    });

    it('warns that the schema was not reverted', async () => {
      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'migrate', 'rollback']);
      const warning = vi
        .mocked(console.log)
        .mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('⚠'));
      expect(warning?.[0]).toContain('the schema was not reverted');
    });

    it('reports nothing to roll back on an empty history', async () => {
      vi.mocked(rollbackLastMigration).mockResolvedValueOnce({
        status: 'no_migrations',
        rolledBack: null,
        tag: null,
        hash: null,
      });
      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'migrate', 'rollback']);
      const output = vi
        .mocked(console.log)
        .mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('No migrations'));
      expect(output).toBeDefined();
      expect(process.exitCode).toBeUndefined();
    });
  });
});

describe('plumbus db', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it.each(['create', 'reset'])('signals database %s failures', async (command) => {
    vi.mocked(postgres).mockImplementationOnce(() => {
      throw new Error('maintenance connection failed');
    });
    await createTestProgram().parseAsync(['node', 'plumbus', 'db', command, '--json']);
    expect(process.exitCode).toBe(1);
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining('maintenance connection failed'),
    );
  });

  it('fails reset when it cannot reconnect to apply migrations', async () => {
    mockExistsSync.mockReturnValue(true);
    vi.mocked(drizzle).mockImplementationOnce(() => {
      throw new Error('connection failed');
    });
    await createTestProgram().parseAsync(['node', 'plumbus', 'db', 'reset', '--json']);
    expect(process.exitCode).toBe(1);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"status": "error"'));
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('"status": "reset"'));
  });

  describe('db create', () => {
    it('creates the application database', async () => {
      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'db', 'create', '--json']);
      const output = vi
        .mocked(console.log)
        .mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('"database"'));
      expect(output).toBeDefined();
      const parsed = JSON.parse(output?.[0] as string);
      expect(parsed.database).toBe('test_db');
      expect(process.exitCode).toBeUndefined();
    });

    it('creates test database when --test is passed', async () => {
      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'db', 'create', '--test', '--json']);
      const output = vi
        .mocked(console.log)
        .mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('"testDatabase"'));
      expect(output).toBeDefined();
      const parsed = JSON.parse(output?.[0] as string);
      expect(parsed.testDatabase).toBe('test_db_test');
    });
  });

  describe('db reset', () => {
    it('drops and recreates the database', async () => {
      mockExistsSync.mockReturnValue(false);
      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'db', 'reset', '--json']);
      const output = vi
        .mocked(console.log)
        .mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('"reset"'));
      expect(output).toBeDefined();
      const parsed = JSON.parse(output?.[0] as string);
      expect(parsed.database).toBe('test_db');
      expect(process.exitCode).toBeUndefined();
    });

    it('resets test database when --test is passed', async () => {
      mockExistsSync.mockReturnValue(false);
      const program = createTestProgram();
      await program.parseAsync(['node', 'plumbus', 'db', 'reset', '--test', '--json']);
      const output = vi
        .mocked(console.log)
        .mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('"reset"'));
      expect(output).toBeDefined();
      const parsed = JSON.parse(output?.[0] as string);
      expect(parsed.database).toBe('test_db_test');
    });
  });
});
