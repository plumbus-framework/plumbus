import { describe, expect, it } from 'vitest';
import { ErrorDocUrls, ErrorHints } from '../../errors/hints.js';
import {
  clearFlowConditionCache,
  evaluateFlowCondition,
  FLOW_CONDITION_SYNTAX_HINT,
  FlowConditionError,
  getFlowConditionCacheSize,
  normalizeFlowConditionExpression,
} from '../evaluate-condition.js';

describe('evaluateFlowCondition', () => {
  const state = { amount: 150, status: 'paid', nested: { flag: true } };

  it('evaluates numeric comparison on state', () => {
    expect(evaluateFlowCondition('state.amount > 100', state)).toBe(true);
    expect(evaluateFlowCondition('state.amount > 200', state)).toBe(false);
  });

  it('normalizes ctx.state to state', () => {
    expect(evaluateFlowCondition('ctx.state.amount > 100', state)).toBe(true);
    expect(normalizeFlowConditionExpression('ctx.state.amount > 1')).toBe('state.amount > 1');
  });

  it('evaluates string equality', () => {
    expect(evaluateFlowCondition('state.status === "paid"', state)).toBe(true);
    expect(evaluateFlowCondition("state.status === 'pending'", state)).toBe(false);
  });

  it('evaluates boolean logic', () => {
    expect(evaluateFlowCondition('state.amount > 100 && state.status === "paid"', state)).toBe(
      true,
    );
    expect(evaluateFlowCondition('state.amount > 100 || state.status === "pending"', state)).toBe(
      true,
    );
    expect(evaluateFlowCondition('!state.nested.flag', { nested: { flag: false } })).toBe(true);
  });

  it('supports property paths without state prefix', () => {
    expect(evaluateFlowCondition('amount > 100', state)).toBe(true);
  });

  it('returns false for empty expression', () => {
    expect(evaluateFlowCondition('   ', state)).toBe(false);
  });

  it('rejects disallowed syntax', () => {
    expect(() => evaluateFlowCondition('state.items.map(x => x)', state)).toThrow(
      FlowConditionError,
    );
    expect(() => evaluateFlowCondition('new Function("return 1")', state)).toThrow(
      FlowConditionError,
    );
  });

  it('rejects invalid expressions with FlowConditionError', () => {
    expect(() => evaluateFlowCondition('state.amount >', state)).toThrow(FlowConditionError);
  });

  it('exposes centralized hint and doc URL on FlowConditionError', () => {
    try {
      evaluateFlowCondition('state.amount >', state);
    } catch (err) {
      expect(err).toBeInstanceOf(FlowConditionError);
      const error = err as FlowConditionError;
      expect(error.hint).toBe(ErrorHints.flowConditionSyntax);
      expect(error.docUrl).toBe(ErrorDocUrls.flowConditions);
      expect(FLOW_CONDITION_SYNTAX_HINT).toBe(ErrorHints.flowConditionSyntax);
      return;
    }
    expect.fail('expected FlowConditionError');
  });

  it('evaluates cached expressions accurately across different states and all operators', () => {
    clearFlowConditionCache();
    const expr =
      '(state.a >= 10 && state.b <= 20) || (state.c != "off" && state.d !== false && state.e == 5)';

    expect(evaluateFlowCondition(expr, { a: 10, b: 20, c: 'off', d: false, e: 0 })).toBe(true);
    expect(evaluateFlowCondition(expr, { a: 5, b: 20, c: 'on', d: true, e: '5' })).toBe(true);
    expect(evaluateFlowCondition(expr, { a: 5, b: 25, c: 'off', d: true, e: 5 })).toBe(false);
    expect(evaluateFlowCondition(expr, null)).toBe(false);
    expect(evaluateFlowCondition(expr, 'not-an-object')).toBe(false);
    expect(getFlowConditionCacheSize()).toBe(1);
  });

  it('handles spaced member paths without hanging', () => {
    expect(evaluateFlowCondition('state . amount > 100', state)).toBe(true);
    expect(evaluateFlowCondition('state . nested . flag === true', state)).toBe(true);
  });

  it('never caches invalid or adversarial expressions and preserves FlowConditionError details', () => {
    clearFlowConditionCache();
    const badExpressions = [
      'function foo() { return 1 }',
      'eval("1")',
      'import("fs")',
      'require("fs")',
      'state.a; state.b',
      'state.a >',
      '(state.a > 1',
      'state.a > 1 )',
      'state.a @ 1',
      'true || >',
      'false && (state.x ===',
    ];

    for (const bad of badExpressions) {
      expect(() => evaluateFlowCondition(bad, state)).toThrow(FlowConditionError);
    }
    expect(getFlowConditionCacheSize()).toBe(0);
  });

  it('bounds AST cache size to 1,024 entries under >2,000 unique expressions and still evaluates evicted entries', () => {
    clearFlowConditionCache();
    for (let i = 0; i < 2200; i += 1) {
      const result = evaluateFlowCondition(`state.n === ${i}`, { n: i });
      expect(result).toBe(true);
    }
    expect(getFlowConditionCacheSize()).toBeLessThanOrEqual(1024);

    // Early evicted expression still evaluates accurately when re-invoked
    expect(evaluateFlowCondition('state.n === 0', { n: 0 })).toBe(true);
    expect(evaluateFlowCondition('state.n === 0', { n: 99 })).toBe(false);
    expect(getFlowConditionCacheSize()).toBeLessThanOrEqual(1024);
  });

  it('evaluates very long valid expressions without caching them or overflowing the call stack', () => {
    clearFlowConditionCache();
    const longExpr = Array.from({ length: 400 }, (_, i) => `state.k${i} === ${i}`).join(' || ');
    expect(longExpr.length).toBeGreaterThan(4096);
    expect(evaluateFlowCondition(longExpr, { k399: 399 })).toBe(true);
    expect(getFlowConditionCacheSize()).toBe(0);

    const hugeOrChain = Array.from({ length: 20_000 }, () => 'false').join(' || ');
    expect(evaluateFlowCondition(hugeOrChain, {})).toBe(false);
    expect(getFlowConditionCacheSize()).toBe(0);
  });

  it('wraps runtime comparison TypeErrors in FlowConditionError on both cache miss and cache hit, and evaluates boolean operands eagerly', () => {
    clearFlowConditionCache();
    const brokenPrimitive = { x: { valueOf: 1, toString: 1 } };
    // Cache miss
    expect(() => evaluateFlowCondition('state.x > 1', brokenPrimitive)).toThrow(FlowConditionError);
    // Cache hit
    expect(getFlowConditionCacheSize()).toBe(1);
    expect(() => evaluateFlowCondition('state.x > 1', brokenPrimitive)).toThrow(FlowConditionError);
    // Eager boolean evaluation matches original recursive-descent behavior
    expect(() => evaluateFlowCondition('true || state.x > 1', brokenPrimitive)).toThrow(
      FlowConditionError,
    );
    expect(() => evaluateFlowCondition('false && state.x > 1', brokenPrimitive)).toThrow(
      FlowConditionError,
    );
  });
});
