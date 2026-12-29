import { describe, expect, it } from 'vitest';
import { assertTransition, FlowStatus, isTerminal, isValidTransition } from '../state-machine.js';

describe('FlowStateMachine', () => {
  it.each([
    [FlowStatus.Created, FlowStatus.Running, true],
    [FlowStatus.Created, FlowStatus.Cancelled, true],
    [FlowStatus.Running, FlowStatus.Waiting, true],
    [FlowStatus.Running, FlowStatus.Completed, true],
    [FlowStatus.Running, FlowStatus.Failed, true],
    [FlowStatus.Waiting, FlowStatus.Running, true],
    [FlowStatus.Completed, FlowStatus.Running, false],
    [FlowStatus.Failed, FlowStatus.Running, false],
    [FlowStatus.Created, FlowStatus.Completed, false],
  ] as const)('isValidTransition(%s, %s) is %s', (from, to, expected) => {
    expect(isValidTransition(from, to)).toBe(expected);
  });

  describe('assertTransition', () => {
    it('does not throw for valid transitions', () => {
      expect(() => assertTransition(FlowStatus.Created, FlowStatus.Running)).not.toThrow();
    });

    it('throws for invalid transitions', () => {
      expect(() => assertTransition(FlowStatus.Completed, FlowStatus.Running)).toThrow(
        'Invalid flow status transition',
      );
    });
  });

  it.each([
    [FlowStatus.Completed, true],
    [FlowStatus.Failed, true],
    [FlowStatus.Cancelled, true],
    [FlowStatus.Running, false],
    [FlowStatus.Waiting, false],
    [FlowStatus.Created, false],
  ] as const)('isTerminal(%s) is %s', (status, expected) => {
    expect(isTerminal(status)).toBe(expected);
  });
});
