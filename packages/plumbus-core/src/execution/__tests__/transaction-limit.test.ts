import { describe, expect, it } from 'vitest';
import {
  createTransactionLimit,
  databaseTransactionLimit,
  limitTransactionOf,
} from '../transaction-limit.js';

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

describe('limitTransactionOf', () => {
  it('lets work inside an open transaction open another one while every slot is taken', async () => {
    const limit = createTransactionLimit(1);
    const outer = limitTransactionOf(limit);
    const result = await outer.transaction(() =>
      outer.run(async () => {
        // This one has not opened its transaction, but the outer one has.
        const middle = limitTransactionOf(limit);
        return middle.run(() => limitTransactionOf(limit).transaction(async () => 'nested'));
      }),
    );
    expect(result).toBe('nested');
  });

  it('makes nested work wait when no transaction around it is open, or only on another pool', async () => {
    const limit = createTransactionLimit(1);
    const taken = pendingWork();
    const holding = limit(() => taken.done);
    const order: string[] = [];
    const nested = (name: string) =>
      limitTransactionOf(limit).transaction(async () => {
        order.push(name);
      });
    const unopened = limitTransactionOf(limit).run(() => nested('unopened'));
    const other = limitTransactionOf(createTransactionLimit(1));
    const otherPool = other.transaction(() => other.run(() => nested('other pool')));
    await tick();
    expect(order).toEqual([]);
    taken.finish();
    await Promise.all([holding, unopened, otherPool]);
    expect(order).toEqual(['unopened', 'other pool']);
  });

  it('makes work that outlives the transaction wait for a slot of its own', async () => {
    const limit = createTransactionLimit(1);
    const gate = pendingWork();
    const taken = pendingWork();
    let ran = false;
    let leftover: Promise<void> | undefined;
    const outer = limitTransactionOf(limit);
    await outer.transaction(() =>
      outer.run(async () => {
        leftover = gate.done.then(() =>
          limitTransactionOf(limit).transaction(async () => {
            ran = true;
          }),
        );
      }),
    );
    const holding = limit(() => taken.done);
    gate.finish();
    await tick();
    expect(ran).toBe(false);
    taken.finish();
    await Promise.all([holding, leftover]);
    expect(ran).toBe(true);
  });
});
