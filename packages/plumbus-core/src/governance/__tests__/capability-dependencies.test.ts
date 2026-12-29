import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { CapabilityContract } from '../../types/capability.js';
import { CapabilityKind } from '../../types/enums.js';
import {
  ruleCircularCapabilityDependency,
  ruleDeepCapabilityChain,
  ruleJobCapabilityDependency,
  ruleMissingCapabilityDependency,
  ruleNonCanonicalCapabilityReference,
} from '../rules/capability-dependencies.js';

function cap(name: string, domain: string, deps: string[] = []): CapabilityContract {
  return {
    name,
    kind: 'action',
    domain,
    input: z.object({}),
    output: z.object({}),
    effects: { data: [], events: [], external: [], ai: false, capabilities: deps },
    handler: async () => ({}),
  } as CapabilityContract;
}

describe('capability dependency governance rules', () => {
  it('missing-capability-dependency detects unknown targets', () => {
    const signals = ruleMissingCapabilityDependency.evaluate({
      capabilities: [cap('a', 'orders', ['billing.missing'])],
      entities: [],
      flows: [],
      events: [],
      prompts: [],
    });
    expect(signals).toHaveLength(1);
    expect(signals[0]?.rule).toBe('architecture.missing-capability-dependency');
  });

  it('circular-capability-dependency detects declared cycles', () => {
    const signals = ruleCircularCapabilityDependency.evaluate({
      capabilities: [cap('a', 'orders', ['billing.b']), cap('b', 'billing', ['orders.a'])],
      entities: [],
      flows: [],
      events: [],
      prompts: [],
    });
    expect(signals.length).toBeGreaterThan(0);
    expect(signals[0]?.rule).toBe('architecture.circular-capability-dependency');
  });

  it('non-canonical-capability-reference flags short names', () => {
    const signals = ruleNonCanonicalCapabilityReference.evaluate({
      capabilities: [cap('a', 'orders', ['chargeCard'])],
      entities: [],
      flows: [],
      events: [],
      prompts: [],
    });
    expect(signals).toHaveLength(1);
    expect(signals[0]?.rule).toBe('architecture.non-canonical-capability-reference');
  });

  it('deep-capability-chain flags depth >= 3', () => {
    const signals = ruleDeepCapabilityChain.evaluate({
      capabilities: [
        cap('a', 'orders', ['billing.b']),
        cap('b', 'billing', ['reports.c']),
        cap('c', 'reports', ['audit.d']),
        cap('d', 'audit', []),
      ],
      entities: [],
      flows: [],
      events: [],
      prompts: [],
    });
    expect(signals.length).toBeGreaterThan(0);
    expect(signals[0]?.rule).toBe('architecture.deep-capability-chain');
  });

  it('deep-capability-chain computes exact depths for diamond DAGs and cyclic graphs without poisoning memo', () => {
    // Diamond DAG: a -> b -> d, a -> c -> x -> d, d -> e
    // Depths: e=1, d=2, b=3, x=3, c=4, a=5 -> flagged: a, b, c, x (4 nodes)
    const diamondSignals = ruleDeepCapabilityChain.evaluate({
      capabilities: [
        cap('a', 'app', ['app.b', 'app.c']),
        cap('b', 'app', ['app.d']),
        cap('c', 'app', ['app.x']),
        cap('x', 'app', ['app.d']),
        cap('d', 'app', ['app.e']),
        cap('e', 'app', []),
      ],
      entities: [],
      flows: [],
      events: [],
      prompts: [],
    });
    expect(diamondSignals.map((s) => s.affectedComponent).sort()).toEqual([
      'capability:app.a',
      'capability:app.b',
      'capability:app.c',
      'capability:app.x',
    ]);

    // 2-node cycle: a <-> b (depth 2 < 3 -> neither flagged)
    const cycle2Signals = ruleDeepCapabilityChain.evaluate({
      capabilities: [cap('a', 'app', ['app.b']), cap('b', 'app', ['app.a'])],
      entities: [],
      flows: [],
      events: [],
      prompts: [],
    });
    expect(cycle2Signals).toHaveLength(0);

    // 3-node cycle: a -> b -> c -> a (depth 3 for ALL 3 nodes -> all 3 flagged)
    const cycle3Signals = ruleDeepCapabilityChain.evaluate({
      capabilities: [
        cap('a', 'app', ['app.b']),
        cap('b', 'app', ['app.c']),
        cap('c', 'app', ['app.a']),
      ],
      entities: [],
      flows: [],
      events: [],
      prompts: [],
    });
    expect(cycle3Signals.map((s) => s.affectedComponent).sort()).toEqual([
      'capability:app.a',
      'capability:app.b',
      'capability:app.c',
    ]);

    // Cycle with acyclic branch: a <-> b, a -> c -> d -> depths: d=1, c=2, a=3, b=4
    const hybridSignals = ruleDeepCapabilityChain.evaluate({
      capabilities: [
        cap('a', 'app', ['app.b', 'app.c']),
        cap('b', 'app', ['app.a']),
        cap('c', 'app', ['app.d']),
        cap('d', 'app', []),
      ],
      entities: [],
      flows: [],
      events: [],
      prompts: [],
    });
    expect(hybridSignals.map((s) => s.affectedComponent).sort()).toEqual([
      'capability:app.a',
      'capability:app.b',
    ]);
  });

  it('deep-capability-chain flags r -> [b, a], a -> b as depth 3', () => {
    const signals = ruleDeepCapabilityChain.evaluate({
      capabilities: [
        cap('r', 'app', ['app.b', 'app.a']),
        cap('a', 'app', ['app.b']),
        cap('b', 'app', []),
      ],
      entities: [],
      flows: [],
      events: [],
      prompts: [],
    });
    expect(signals.map((s) => s.affectedComponent)).toEqual(['capability:app.r']);
  });

  it('deep-capability-chain finishes dense 12-node fully-connected cyclic graph in <50ms', () => {
    const nodeNames = Array.from({ length: 12 }, (_, i) => `n${i}`);
    const capabilities = nodeNames.map((name) =>
      cap(
        name,
        'clique',
        nodeNames.filter((other) => other !== name).map((other) => `clique.${other}`),
      ),
    );
    const start = performance.now();
    const signals = ruleDeepCapabilityChain.evaluate({
      capabilities,
      entities: [],
      flows: [],
      events: [],
      prompts: [],
    });
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(50);
    expect(signals).toHaveLength(12);
  });

  it('job-capability-dependency flags synchronous job invoke declarations', () => {
    const job = {
      ...cap('generateReport', 'reports'),
      kind: CapabilityKind.Job,
    } as ReturnType<typeof cap>;
    const signals = ruleJobCapabilityDependency.evaluate({
      capabilities: [cap('createOrder', 'orders', ['reports.generateReport']), job],
      entities: [],
      flows: [],
      events: [],
      prompts: [],
    });
    expect(signals).toHaveLength(1);
    expect(signals[0]?.rule).toBe('architecture.job-capability-dependency');
  });
});
