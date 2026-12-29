import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAppConfig, loadConfig } from '../../config/index.js';
import { resolveDatabaseConnection } from '../../data/connection.js';
import { resolveRuntimeQueues } from '../../runtime/queue-factory.js';
import { getEventsStatus, registerEventsOpsCommands } from '../commands/events-ops.js';

vi.mock('../../config/app-config.js', () => ({ loadAppConfig: vi.fn() }));
vi.mock('../../data/connection.js', () => ({
  resolveDatabaseConnection: vi.fn(),
  closeDatabaseConnection: vi.fn(),
}));
vi.mock('../../runtime/queue-factory.js', { spy: true });

async function run(...args: string[]) {
  const command = new Command();
  registerEventsOpsCommands(command);
  await command.parseAsync(args, { from: 'user' });
}

async function setup(durable: boolean) {
  const config = loadConfig({ env: { QUEUE_BACKEND: 'memory' } });
  vi.mocked(loadAppConfig).mockResolvedValue(config);
  const queues = await resolveRuntimeQueues(config);
  const publish = vi.spyOn(queues.events, 'publish');
  const close = vi.spyOn(queues, 'close');
  vi.mocked(resolveRuntimeQueues).mockResolvedValueOnce({ ...queues, isDurable: durable });
  const row = { id: 'id', eventId: 'event', eventType: 'sample', payload: {} };
  const db = {
    select: vi.fn().mockReturnThis(),
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue([row]),
    delete: vi.fn().mockReturnThis(),
  };
  vi.mocked(resolveDatabaseConnection).mockResolvedValue({ db: db as never });
  return { publish, close, db, config };
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
});
afterEach(() => {
  vi.restoreAllMocks();
});

it('uses the same app configuration for event status and queue depths', async () => {
  const { config } = await setup(false);
  vi.mocked(loadAppConfig).mockClear();
  const status = await getEventsStatus();
  expect(loadAppConfig).toHaveBeenCalledOnce();
  expect(resolveDatabaseConnection).toHaveBeenCalledWith(config.database, {});
  expect(resolveRuntimeQueues).toHaveBeenLastCalledWith(config, { preferInMemory: true });
  expect(status.queueBackend).toBe('memory');
});

describe.each([
  { operation: 'retry', args: ['dead-letter', 'retry', 'id'], id: 'event' },
  { operation: 'replay', args: ['replay', 'id', '--consumer', 'consumer'], id: 'id' },
  {
    operation: 'bulk replay',
    args: ['replay', 'id', '--from', '2026-01-01', '--consumer', 'consumer'],
    id: 'id',
  },
])('events $operation', ({ args, id }) => {
  it('refuses a process-local queue before deleting idempotency or claiming success', async () => {
    const { publish, close, db } = await setup(false);
    await run(...args);
    expect(process.exit).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Redis'));
    expect(console.log).not.toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it('publishes to a durable queue and closes it', async () => {
    const { publish, close, db } = await setup(true);
    await run(...args);
    expect(process.exit).not.toHaveBeenCalled();
    expect(db.delete).toHaveBeenCalledTimes(args.includes('--consumer') ? 1 : 0);
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        id,
        actor: args[0] === 'replay' ? 'outbox-replay' : 'ops-retry',
        eventType: 'sample',
        payload: {},
      }),
    );
    expect(close).toHaveBeenCalledOnce();
  });
});

it('closes the durable queue and reports failure if publication fails', async () => {
  const { publish, close } = await setup(true);
  publish.mockRejectedValueOnce(new Error('publish failed'));
  await run('replay', 'id');
  expect(process.exit).toHaveBeenCalledWith(1);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('publish failed'));
  expect(console.log).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});
