import { describe, expect, it, vi } from 'vitest';
import {
  createStatementAdmission,
  MAX_PREPARED_STATEMENT_LENGTH,
  usePreparedStatements,
} from '../prepared-statements.js';

describe('createStatementAdmission', () => {
  it('prepares a statement from its second use on', () => {
    const admit = createStatementAdmission();
    expect([1, 2, 3].map((value) => admit('SELECT $1', [value]))).toEqual([false, true, true]);
  });

  it('treats the same text with other parameter types as another statement', () => {
    const admit = createStatementAdmission();
    for (const args of [['a'], [true], [1n], [new Date(0)], [new Uint8Array()], [[true]]]) {
      admit('SELECT $1', args);
    }
    // A string and a number are both sent untyped; a boolean and a list of booleans share a type.
    expect(admit('SELECT $1', [7])).toBe(true);
    expect(admit('SELECT $1', [{ type: 1184, value: 'x' }])).toBe(true);
    expect(admit('SELECT $1', [{ type: 3802, value: {} }])).toBe(false);
  });

  it('stops at the limit and keeps the statements it already prepares', () => {
    const admit = createStatementAdmission(2);
    for (const text of ['a', 'a', 'b', 'b']) admit(text, [1]);
    expect([admit('c', [1]), admit('c', [1]), admit('c', [1])]).toEqual([false, false, false]);
    expect([admit('a', [1]), admit('b', [1])]).toEqual([true, true]);
  });

  it('leaves room for repeated statements however many are used once', () => {
    const admit = createStatementAdmission(3);
    for (let index = 0; index < 100; index += 1) admit(`one-off ${index}`, [1]);
    admit('repeated', [1]);
    expect(admit('repeated', [1])).toBe(true);
  });

  it('still prepares up to the limit when more statements than that take turns', () => {
    const admit = createStatementAdmission(3);
    const round = () => [1, 2, 3, 4, 5].map((n) => admit(`statement ${n}`, [1]));
    round();
    round();
    expect(round()).toEqual([true, true, true, false, false]);
  });

  it('never prepares a very long text', () => {
    const admit = createStatementAdmission();
    const text = 'x'.repeat(MAX_PREPARED_STATEMENT_LENGTH + 1);
    expect([admit(text, [1]), admit(text, [1])]).toEqual([false, false]);
  });
});

describe('usePreparedStatements', () => {
  function fakeClient() {
    const calls = vi.fn();
    const client = { unsafe: (...args: unknown[]) => calls(...args), begin: vi.fn() };
    return { calls, client: usePreparedStatements(client as never) as unknown as typeof client };
  }

  it('passes a query without parameters through with exactly the arguments it was given', () => {
    const { calls, client } = fakeClient();
    const options = { prepare: false };
    client.unsafe('SELECT 1');
    client.unsafe('SELECT 1', []);
    client.unsafe('SELECT 1', [], options);
    client.unsafe('SELECT 1', options);
    expect(calls.mock.calls).toEqual([
      ['SELECT 1'],
      ['SELECT 1', []],
      ['SELECT 1', [], options],
      ['SELECT 1', options],
    ]);
  });

  it('keeps the other options of a query it prepares', () => {
    const { calls, client } = fakeClient();
    client.unsafe('SELECT $1', [1], { prepare: false });
    client.unsafe('SELECT $1', [1], { prepare: false, simple: false });
    expect(calls.mock.calls[0]).toEqual(['SELECT $1', [1], { prepare: false }]);
    expect(calls.mock.calls[1]?.[2]).toMatchObject({ prepare: true, simple: false });
  });
});
