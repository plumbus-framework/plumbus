import { describe, expect, it } from 'vitest';
import { ConsumerRegistry, type EventConsumer } from '../consumer-registry.js';

function makeConsumer(id: string, eventTypes: string[], versionConstraint?: string): EventConsumer {
  return {
    id,
    eventTypes,
    versionConstraint,
    handler: async () => {},
  };
}

describe('ConsumerRegistry', () => {
  it('registers and retrieves consumers by event type', () => {
    const reg = new ConsumerRegistry();
    const c = makeConsumer('c1', ['order.created']);
    reg.register(c);
    expect(reg.getConsumers('order.created')).toEqual([c]);
  });

  it('returns empty array for unknown event type', () => {
    const reg = new ConsumerRegistry();
    expect(reg.getConsumers('nothing')).toEqual([]);
  });

  it('throws on duplicate consumer ID', () => {
    const reg = new ConsumerRegistry();
    reg.register(makeConsumer('c1', ['order.created']));
    expect(() => reg.register(makeConsumer('c1', ['order.updated']))).toThrow('already registered');
  });

  it('supports consumer subscribing to multiple event types', () => {
    const reg = new ConsumerRegistry();
    const c = makeConsumer('c1', ['order.created', 'order.updated']);
    reg.register(c);
    expect(reg.getConsumers('order.created')).toEqual([c]);
    expect(reg.getConsumers('order.updated')).toEqual([c]);
  });

  it('getById returns the consumer or undefined', () => {
    const reg = new ConsumerRegistry();
    const c = makeConsumer('c1', ['x']);
    reg.register(c);
    expect(reg.getById('c1')).toBe(c);
    expect(reg.getById('c2')).toBeUndefined();
  });

  it('getAll returns all consumers', () => {
    const reg = new ConsumerRegistry();
    reg.registerAll([makeConsumer('a', ['x']), makeConsumer('b', ['y'])]);
    expect(reg.getAll()).toHaveLength(2);
  });

  it('filters consumers by version constraint — exact', () => {
    const reg = new ConsumerRegistry();
    reg.register(makeConsumer('c1', ['evt'], '1'));
    reg.register(makeConsumer('c2', ['evt'], '2'));
    expect(reg.getConsumers('evt', '1').map((c) => c.id)).toEqual(['c1']);
    expect(reg.getConsumers('evt', '2').map((c) => c.id)).toEqual(['c2']);
  });

  it('filters consumers by version constraint — >=', () => {
    const reg = new ConsumerRegistry();
    reg.register(makeConsumer('old', ['evt'], '1'));
    reg.register(makeConsumer('new', ['evt'], '>=2'));
    expect(reg.getConsumers('evt', '3').map((c) => c.id)).toEqual(['new']);
    expect(reg.getConsumers('evt', '1').map((c) => c.id)).toEqual(['old']);
  });

  it('includes consumers without version constraint', () => {
    const reg = new ConsumerRegistry();
    reg.register(makeConsumer('any', ['evt']));
    reg.register(makeConsumer('v1only', ['evt'], '1'));
    expect(reg.getConsumers('evt', '2').map((c) => c.id)).toEqual(['any']);
    expect(reg.getConsumers('evt', '1').map((c) => c.id)).toEqual(['any', 'v1only']);
  });

  it('supports <=, >, < version constraints accurately', () => {
    const reg = new ConsumerRegistry();
    reg.register(makeConsumer('le2', ['evt'], '<=2'));
    reg.register(makeConsumer('gt2', ['evt'], '>2'));
    reg.register(makeConsumer('lt2', ['evt'], '<2'));
    reg.register(makeConsumer('ge2', ['evt'], '>=2'));

    expect(reg.getConsumers('evt', '1').map((c) => c.id)).toEqual(['le2', 'lt2']);
    expect(reg.getConsumers('evt', '2').map((c) => c.id)).toEqual(['le2', 'ge2']);
    expect(reg.getConsumers('evt', '3').map((c) => c.id)).toEqual(['gt2', 'ge2']);
  });

  it('preserves exact fallback matching for malformed ranges and non-numeric versions', () => {
    const reg = new ConsumerRegistry();
    reg.register(makeConsumer('caret', ['evt'], '^1'));
    reg.register(makeConsumer('star', ['evt'], '*'));
    reg.register(makeConsumer('badGe', ['evt'], '>=abc'));
    reg.register(makeConsumer('floatGe', ['evt'], '>=2.5'));
    reg.register(makeConsumer('ge2', ['evt'], '>=2'));
    reg.register(makeConsumer('exact2', ['evt'], '2'));
    reg.register(makeConsumer('emptyStr', ['evt'], ''));

    // Numeric version "2" matches valid >=2, exact 2, and empty constraint (treated as unconstrained)
    expect(reg.getConsumers('evt', '2').map((c) => c.id)).toEqual(['ge2', 'exact2', 'emptyStr']);

    // Malformed version string falls back to exact string equality
    expect(reg.getConsumers('evt', '^1').map((c) => c.id)).toEqual(['caret', 'emptyStr']);
    expect(reg.getConsumers('evt', '*').map((c) => c.id)).toEqual(['star', 'emptyStr']);
    expect(reg.getConsumers('evt', '>=abc').map((c) => c.id)).toEqual(['badGe', 'emptyStr']);
    expect(reg.getConsumers('evt', '>=2').map((c) => c.id)).toEqual(['ge2', 'emptyStr']);

    // Fractional version "2.5": parseInt("2.5", 10) === 2 matches >=2, but not exact "2"
    expect(reg.getConsumers('evt', '2.5').map((c) => c.id)).toEqual(['ge2', 'emptyStr']);
  });

  it('observes post-registration mutation of consumer.versionConstraint and isolates returned arrays', () => {
    const reg = new ConsumerRegistry();
    const mutable = makeConsumer('m1', ['evt'], '1');
    reg.register(mutable);
    expect(reg.getConsumers('evt', '2')).toEqual([]);

    mutable.versionConstraint = '>=2';
    expect(reg.getConsumers('evt', '2').map((c) => c.id)).toEqual(['m1']);

    const all = reg.getConsumers('evt');
    all.length = 0;
    expect(reg.getConsumers('evt')).toHaveLength(1);
  });
});
