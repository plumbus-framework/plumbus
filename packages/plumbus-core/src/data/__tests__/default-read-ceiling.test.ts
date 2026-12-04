import { afterEach, describe, expect, it } from 'vitest';
import { DataReadCeilingError } from '../../errors/index.js';
import { createInMemoryRepository } from '../../testing/context.js';
import { configuredDefaultReadCeiling, setDefaultReadCeiling } from '../default-read-ceiling.js';
import {
  DEFAULT_READ_CEILING,
  DEFAULT_READ_CEILING_MODE,
  defaultReadCeilingPolicy,
} from '../read-ceiling.js';
import { EntityRegistry } from '../registry.js';

afterEach(() => setDefaultReadCeiling());

describe('setDefaultReadCeiling', () => {
  it('changes the shared default policy in place, for repositories that already hold it', () => {
    const held = new EntityRegistry().getReadCeiling();
    expect(held).toBe(defaultReadCeilingPolicy());
    setDefaultReadCeiling({ maxRows: 7, mode: 'error' });
    expect({ maxRows: held.maxRows, mode: held.mode }).toEqual({ maxRows: 7, mode: 'error' });
    expect(new EntityRegistry().getReadCeiling()).toBe(held);
    expect(configuredDefaultReadCeiling()).toEqual({ maxRows: 7, mode: 'error' });
  });

  it('puts the framework defaults back for a field left out, and for no argument', () => {
    setDefaultReadCeiling({ maxRows: 3, mode: 'error' });
    setDefaultReadCeiling({ mode: 'error' });
    expect(defaultReadCeilingPolicy().maxRows).toBe(DEFAULT_READ_CEILING);
    expect(defaultReadCeilingPolicy().mode).toBe('error');
    setDefaultReadCeiling();
    expect(defaultReadCeilingPolicy().mode).toBe(DEFAULT_READ_CEILING_MODE);
    expect(configuredDefaultReadCeiling()).toEqual({});
  });

  it('keeps the policy object and its reporter: only rows and mode change', () => {
    const before = defaultReadCeilingPolicy();
    const report = before.report;
    setDefaultReadCeiling({ maxRows: 2 });
    expect(defaultReadCeilingPolicy()).toBe(before);
    expect(before.report).toBe(report);
  });

  it('refuses a ceiling that is not a whole number of at least 1, and an unknown mode, changing nothing', () => {
    setDefaultReadCeiling({ maxRows: 5, mode: 'error' });
    for (const maxRows of [0, -1, 1.5, Number.NaN]) {
      expect(() => setDefaultReadCeiling({ maxRows })).toThrow(RangeError);
    }
    expect(() => setDefaultReadCeiling({ mode: 'strict' as never })).toThrow(RangeError);
    expect(configuredDefaultReadCeiling()).toEqual({ maxRows: 5, mode: 'error' });
    expect(defaultReadCeilingPolicy().maxRows).toBe(5);
  });

  it('bounds a repository built without a policy of its own', async () => {
    const repository = createInMemoryRepository([
      { title: 'a' },
      { title: 'b' },
      { title: 'c' },
      { title: 'd' },
    ]);
    setDefaultReadCeiling({ maxRows: 3, mode: 'error' });
    await expect(repository.findMany({})).rejects.toBeInstanceOf(DataReadCeilingError);
    setDefaultReadCeiling({ maxRows: 4, mode: 'error' });
    await expect(repository.findMany({})).resolves.toHaveLength(4);
  });
});
