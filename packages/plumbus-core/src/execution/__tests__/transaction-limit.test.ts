import { describe, expect, it } from 'vitest';
import { createTransactionLimit, databaseTransactionLimit } from '../transaction-limit.js';

/** Work that stays open until `finish` is called. */
function pendingWork() {
  let finish = () => {};
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return { done, finish };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('createTransactionLimit', () => {
  it('runs at most `max` at once and starts the others in order', async () => {
    const limit = createTransactionLimit(2);
    const work = Array.from({ length: 5 }, () => pendingWork());
    const started: number[] = [];
    const all = work.map(({ done }, i) =>
      limit(async () => {
        started.push(i);
        await done;
        return i;
      }),
    );
    await tick();
    expect(started).toEqual([0, 1]);
    work[1]?.finish();
    await tick();
    expect(started).toEqual([0, 1, 2]);
    for (const { finish } of work) finish();
    expect(await Promise.all(all)).toEqual([0, 1, 2, 3, 4]);
    expect(started).toEqual([0, 1, 2, 3, 4]);
  });

  it('frees the slot when the work fails', async () => {
    const limit = createTransactionLimit(1);
    const failing = limit(async () => {
      throw new Error('rolled back');
    });
    const next = limit(async () => 'ran');
    await expect(failing).rejects.toThrow('rolled back');
    expect(await next).toBe('ran');
    await expect(
      limit(() => {
        throw new Error('sync');
      }),
    ).rejects.toThrow('sync');
    expect(await limit(async () => 'again')).toBe('again');
  });

  it('lets a transaction open another one while every slot is taken', async () => {
    const limit = createTransactionLimit(1);
    expect(await limit(() => limit(() => limit(async () => 'nested')))).toBe('nested');
  });

  it('makes work that outlives its transaction wait for a slot of its own', async () => {
    const limit = createTransactionLimit(1);
    const gate = pendingWork();
    const holder = pendingWork();
    const order: string[] = [];
    let leftover: Promise<void> | undefined;
    await limit(async () => {
      leftover = gate.done.then(() =>
        limit(async () => {
          order.push('leftover');
        }),
      );
    });
    const holding = limit(async () => {
      order.push('holder');
      await holder.done;
    });
    gate.finish();
    await tick();
    expect(order).toEqual(['holder']);
    holder.finish();
    await Promise.all([holding, leftover]);
    expect(order).toEqual(['holder', 'leftover']);
  });
});

describe('databaseTransactionLimit', () => {
  /** What drizzle returns for a postgres.js client, which is a function, or a node-postgres pool. */
  const database = (client: unknown) => ({ $client: client });
  const postgresJs = (max: unknown) => Object.assign(() => {}, { options: { max } });

  async function peakOf(limits: ReturnType<typeof databaseTransactionLimit>[]): Promise<number> {
    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        limits[i % limits.length]?.(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await tick();
          active -= 1;
        }),
      ),
    );
    return peak;
  }

  it('leaves one connection of the pool free', async () => {
    expect(await peakOf([databaseTransactionLimit(database(postgresJs(10)))])).toBe(9);
    expect(await peakOf([databaseTransactionLimit(database({ options: { max: 4 } }))])).toBe(3);
    expect(await peakOf([databaseTransactionLimit(database(postgresJs(1)))])).toBe(1);
  });

  it('is shared by everything that uses the same client, and only by that', async () => {
    const client = postgresJs(3);
    const first = databaseTransactionLimit(database(client));
    const second = databaseTransactionLimit(database(client));
    expect(await peakOf([first, second])).toBe(2);
    const other = databaseTransactionLimit(database(postgresJs(3)));
    expect(await peakOf([first, other])).toBe(4);
  });

  it('does not limit a database whose pool size is unknown', () => {
    for (const db of [undefined, {}, database(null), database({}), database(postgresJs('10'))]) {
      expect(databaseTransactionLimit(db)).toBeUndefined();
    }
  });
});
