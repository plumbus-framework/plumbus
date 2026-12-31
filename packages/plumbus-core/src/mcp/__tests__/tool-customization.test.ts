import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineCapability } from '../../define/defineCapability.js';
import { McpToolNameConflictError } from '../../errors/index.js';
import { CapabilityRegistry } from '../../execution/capability-registry.js';
import type { CapabilityContract, McpExposureConfig } from '../../types/capability.js';
import { buildMcpManifest } from '../manifest-generator.js';
import { renderSkillFile } from '../skill-generator.js';
import {
  assertUniqueMcpToolNames,
  getMcpToolName,
  isValidMcpToolName,
  resolveMcpToolCapability,
} from '../tool-name.js';
import { toMcpValidationIssues } from '../validation-issues.js';

function tool(
  name: string,
  mcp?: McpExposureConfig,
  extra: Partial<Parameters<typeof defineCapability>[0]> = {},
): CapabilityContract {
  return defineCapability({
    name,
    kind: 'action',
    domain: 'billing',
    description: `${name} tool`,
    exposeAs: ['mcp'],
    input: z.object({ id: z.string() }),
    output: z.object({ ok: z.boolean() }),
    effects: { data: [], events: [], external: [], ai: false },
    handler: async () => ({ ok: true }),
    ...(mcp && { mcp }),
    ...extra,
  }) as unknown as CapabilityContract;
}

function registryOf(...caps: CapabilityContract[]): CapabilityRegistry {
  const registry = new CapabilityRegistry();
  registry.registerAll(caps);
  return registry;
}

describe('defineCapability — mcp.name / title / annotations', () => {
  it('accepts a valid public name, title and annotations, deeply frozen', () => {
    const cap = tool('refund', {
      name: 'issue_refund',
      title: 'Issue a refund',
      annotations: { idempotentHint: true, openWorldHint: false },
    });
    expect(cap.mcp?.name).toBe('issue_refund');
    expect(Object.isFrozen(cap.mcp?.annotations)).toBe(true);
  });

  it.each([
    ['', 'empty'],
    ['has space', 'space'],
    ['emoji🙂', 'non-ASCII'],
    ['a/b', 'slash'],
    ['x'.repeat(129), 'too long'],
  ])('rejects invalid public name %j (%s)', (name) => {
    expect(() => tool('refund', { name })).toThrow(
      expect.objectContaining({
        code: 'validation',
        metadata: expect.objectContaining({ field: 'mcp.name', reason: 'define_validation' }),
      }),
    );
  });

  it('accepts names at the format limits', () => {
    expect(tool('a', { name: 'x'.repeat(128) }).mcp?.name).toHaveLength(128);
    expect(tool('b', { name: 'a.B-c_9' }).mcp?.name).toBe('a.B-c_9');
  });

  it('rejects unknown annotation keys and non-boolean hints', () => {
    expect(() => tool('refund', { annotations: { unknownHint: true } as never })).toThrow(
      'invalid mcp config',
    );
    expect(() => tool('refund', { annotations: { readOnlyHint: 'yes' } as never })).toThrow(
      'invalid mcp config',
    );
    expect(() => tool('refund', { title: '' })).toThrow('invalid mcp config');
  });
});

describe('tool names', () => {
  it('validates the MCP tool-name format', () => {
    expect(isValidMcpToolName('billing.refund')).toBe(true);
    expect(isValidMcpToolName('bad name')).toBe(false);
  });

  it('defaults the public name to the canonical name', () => {
    expect(getMcpToolName(tool('refund'))).toBe('billing.refund');
    expect(getMcpToolName(tool('refund', { name: 'issue_refund' }))).toBe('issue_refund');
  });

  it('resolves both the public and the canonical name; ignores non-MCP capabilities', () => {
    const renamed = tool('refund', { name: 'issue_refund' });
    const hidden = tool('secret', undefined, { exposeAs: [] });
    const registry = registryOf(renamed, hidden);
    expect(resolveMcpToolCapability(registry, 'issue_refund')).toBe(renamed);
    expect(resolveMcpToolCapability(registry, 'billing.refund')).toBe(renamed);
    expect(resolveMcpToolCapability(registry, 'billing.secret')).toBeUndefined();
    expect(resolveMcpToolCapability(registry, 'nope')).toBeUndefined();
  });

  it('refuses a public name equal to another tool’s canonical or public name', () => {
    expect(() => assertUniqueMcpToolNames([tool('a'), tool('b', { name: 'billing.a' })])).toThrow(
      McpToolNameConflictError,
    );
    expect(() =>
      assertUniqueMcpToolNames([tool('a', { name: 'same' }), tool('b', { name: 'same' })]),
    ).toThrow(expect.objectContaining({ metadata: expect.objectContaining({ toolName: 'same' }) }));
    // A tool may set its public name to its own canonical name.
    expect(() => assertUniqueMcpToolNames([tool('a', { name: 'billing.a' })])).not.toThrow();
    // Non-MCP capabilities do not take part.
    expect(() =>
      assertUniqueMcpToolNames([
        tool('a', undefined, { exposeAs: [] }),
        tool('b', { name: 'billing.a' }),
      ]),
    ).not.toThrow();
  });
});

describe('buildMcpManifest — public names, titles, annotations', () => {
  it('emits the public name, canonical name metadata and title', () => {
    const registry = registryOf(tool('refund', { name: 'issue_refund', title: 'Issue a refund' }));
    const [entry] = buildMcpManifest(registry).tools;
    expect(entry).toMatchObject({
      name: 'issue_refund',
      canonicalName: 'billing.refund',
      title: 'Issue a refund',
    });
  });

  it('leaves canonicalName and title out when not customized (output unchanged)', () => {
    const [entry] = buildMcpManifest(registryOf(tool('refund'))).tools;
    expect(entry).not.toHaveProperty('canonicalName');
    expect(entry).not.toHaveProperty('title');
    expect(entry?.annotations).toEqual({ destructiveHint: false, readOnlyHint: false });
  });

  it('merges explicit annotations over the derived ones', () => {
    const registry = registryOf(
      tool(
        'lookup',
        {
          dangerous: true,
          annotations: { readOnlyHint: false, idempotentHint: true, title: 'Look up' },
        },
        { kind: 'query' },
      ),
      tool('wipe', { annotations: { destructiveHint: true, openWorldHint: false } }),
    );
    const byName = Object.fromEntries(
      buildMcpManifest(registry).tools.map((t) => [t.name, t.annotations]),
    );
    // Derived readOnlyHint (query) is overridden; derived destructiveHint (dangerous) kept.
    expect(byName['billing.lookup']).toEqual({
      destructiveHint: true,
      readOnlyHint: false,
      idempotentHint: true,
      title: 'Look up',
    });
    expect(byName['billing.wipe']).toEqual({
      destructiveHint: true,
      readOnlyHint: false,
      openWorldHint: false,
    });
  });

  it('fails when two tools answer to the same name', () => {
    const registry = registryOf(tool('a'), tool('b', { name: 'billing.a' }));
    expect(() => buildMcpManifest(registry)).toThrow(McpToolNameConflictError);
  });

  it('refreshes cached alias index when a capability is registered later', () => {
    const registry = registryOf(tool('first', { name: 'first_alias' }));
    expect(resolveMcpToolCapability(registry, 'first_alias')?.name).toBe('first');
    expect(resolveMcpToolCapability(registry, 'second_alias')).toBeUndefined();

    registry.register(tool('second', { name: 'second_alias' }));
    expect(resolveMcpToolCapability(registry, 'second_alias')?.name).toBe('second');
  });
});

describe('renderSkillFile — public names', () => {
  it('shows the public name, the canonical capability and the title', () => {
    const md = renderSkillFile(tool('refund', { name: 'issue_refund', title: 'Issue a refund' }));
    expect(md.startsWith('# issue_refund\n')).toBe(true);
    expect(md).toContain('## Name\n\nissue_refund\n');
    expect(md).toContain('## Canonical Capability\n\nbilling.refund\n');
    expect(md).toContain('## Title\n\nIssue a refund\n');
  });

  it('omits the canonical section when no public name is set', () => {
    const md = renderSkillFile(tool('refund'));
    expect(md).not.toContain('## Canonical Capability');
    expect(md).not.toContain('## Title');
  });
});

describe('toMcpValidationIssues', () => {
  it('keeps only path and code', () => {
    const parsed = z
      .object({ amount: z.number().positive(), note: z.string() })
      .safeParse({ amount: -1, note: 42 });
    if (parsed.success) throw new Error('expected failure');
    const issues = toMcpValidationIssues(parsed.error.issues);
    expect(issues).toEqual([
      { path: ['amount'], code: 'too_small' },
      { path: ['note'], code: 'invalid_type' },
    ]);
    expect(JSON.stringify(issues)).not.toMatch(/received|message|number/);
  });

  it('returns undefined for anything that is not a list of Zod issues', () => {
    expect(toMcpValidationIssues(undefined)).toBeUndefined();
    expect(toMcpValidationIssues(null)).toBeUndefined();
    expect(toMcpValidationIssues('invalid')).toBeUndefined();
    expect(toMcpValidationIssues({ path: ['a'], code: 'x' })).toBeUndefined();
    expect(toMcpValidationIssues([{ path: 'a', code: 'x' }])).toBeUndefined();
    expect(toMcpValidationIssues([{ path: ['a'], code: 123 }])).toBeUndefined();
    expect(toMcpValidationIssues([{ path: [Number.NaN], code: 'x' }])).toBeUndefined();
    expect(toMcpValidationIssues([{ path: ['a', null], code: 'x' }])).toBeUndefined();
    expect(toMcpValidationIssues([{ path: ['a', true], code: 'x' }])).toBeUndefined();
    expect(toMcpValidationIssues([null])).toBeUndefined();
    expect(toMcpValidationIssues([Object.assign([], { path: ['a'], code: 'x' })])).toBeUndefined();
    // Mixed valid + invalid elements fail the entire list (all-or-nothing parity with z.array)
    expect(
      toMcpValidationIssues([
        { path: ['ok'], code: 'invalid_type' },
        { path: ['bad', {}], code: 'custom' },
      ]),
    ).toBeUndefined();
    // Sparse array
    const sparse = new Array(1);
    expect(toMcpValidationIssues(sparse)).toBeUndefined();
  });

  it('handles empty lists, mixed string/number paths, and clones path arrays', () => {
    expect(toMcpValidationIssues([])).toEqual([]);
    const rawPath: (string | number)[] = ['items', 0, 'qty'];
    const rawIssues = [{ path: rawPath, code: 'too_small', message: 'secret detail' }];
    const result = toMcpValidationIssues(rawIssues);
    expect(result).toEqual([{ path: ['items', 0, 'qty'], code: 'too_small' }]);
    result?.[0]?.path.push('mutated');
    expect(rawPath).toEqual(['items', 0, 'qty']);
  });
});
