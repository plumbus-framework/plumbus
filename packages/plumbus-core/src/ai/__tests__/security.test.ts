import { describe, expect, it } from 'vitest';
import type { EntityDefinition } from '../../types/entity.js';
import type { FieldDescriptor } from '../../types/fields.js';
import { type AISecurityConfig, buildAISecurityConfig, checkPromptSecurity } from '../security.js';

function makeEntity(name: string, fields: Record<string, FieldDescriptor>): EntityDefinition {
  return { name, fields };
}

describe('AI Security Boundaries', () => {
  const entities: EntityDefinition[] = [
    makeEntity('User', {
      name: { type: 'string', options: { classification: 'public' } },
      email: { type: 'string', options: { classification: 'personal' } },
      ssn: { type: 'string', options: { classification: 'highly_sensitive' } },
      salary: { type: 'number', options: { classification: 'sensitive' } },
    }),
    makeEntity('Order', {
      orderId: { type: 'id', options: { classification: 'internal' } },
      total: { type: 'number', options: { classification: 'internal' } },
    }),
  ];

  it('returns safe when no classified fields match', () => {
    const result = checkPromptSecurity({ query: 'hello', context: 'world' }, { entities });
    expect(result.safe).toBe(true);
    expect(result.warnings).toHaveLength(0);
    expect(result.redactedInput).toBeUndefined();
  });

  it('warns on sensitive fields', () => {
    const result = checkPromptSecurity(
      { salary: 50000, name: 'Alice' },
      { entities, warnThreshold: 'sensitive' },
    );
    expect(result.safe).toBe(false);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]?.field).toBe('salary');
    expect(result.warnings[0]?.classification).toBe('sensitive');
  });

  it('redacts highly_sensitive fields', () => {
    const result = checkPromptSecurity(
      { ssn: '123-45-6789', name: 'Alice' },
      { entities, redactThreshold: 'highly_sensitive' },
    );
    expect(result.safe).toBe(false);
    expect(result.redactedInput).toBeDefined();
    expect(result.redactedInput?.ssn).toBe('[REDACTED]');
    expect(result.redactedInput?.name).toBe('Alice');
  });

  it('handles custom warn and redact thresholds', () => {
    const config: AISecurityConfig = {
      entities,
      warnThreshold: 'personal',
      redactThreshold: 'sensitive',
    };
    const result = checkPromptSecurity({ email: 'a@b.com', salary: 50000 }, config);
    expect(result.warnings).toHaveLength(2); // email (personal) + salary (sensitive)
    expect(result.redactedInput).toBeDefined();
    expect(result.redactedInput?.salary).toBe('[REDACTED]');
    expect(result.redactedInput?.email).toBe('a@b.com'); // personal < sensitive redact threshold
  });

  it('warns and redacts classified fields nested inside arrays of arrays', () => {
    const result = checkPromptSecurity(
      { data: [[{ ssn: '123-45-6789', name: 'Alice' }]] },
      { entities, redactThreshold: 'highly_sensitive', warnThreshold: 'highly_sensitive' },
    );
    expect(result.safe).toBe(false);
    expect(result.warnings.some((w) => w.field === 'data[0][0].ssn')).toBe(true);
    expect(result.redactedInput?.data).toEqual([[{ ssn: '[REDACTED]', name: 'Alice' }]]);
  });

  it('warns and redacts classified fields nested inside arrays', () => {
    const result = checkPromptSecurity(
      { users: [{ ssn: '123-45-6789', name: 'Alice' }] },
      { entities, redactThreshold: 'highly_sensitive', warnThreshold: 'highly_sensitive' },
    );
    expect(result.safe).toBe(false);
    expect(result.warnings.some((w) => w.field === 'users[0].ssn')).toBe(true);
    expect(result.redactedInput?.users).toEqual([{ ssn: '[REDACTED]', name: 'Alice' }]);
  });

  it('returns safe with no entities configured', () => {
    const result = checkPromptSecurity({ ssn: '123', salary: 50000 });
    expect(result.safe).toBe(true);
  });

  it('picks highest classification when field name appears in multiple entities', () => {
    const entities2: EntityDefinition[] = [
      makeEntity('A', {
        field1: { type: 'string', options: { classification: 'internal' } },
      }),
      makeEntity('B', {
        field1: { type: 'string', options: { classification: 'sensitive' } },
      }),
    ];
    const result = checkPromptSecurity(
      { field1: 'value' },
      { entities: entities2, warnThreshold: 'sensitive' },
    );
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]?.classification).toBe('sensitive');
  });

  it('refreshes cached classification rules if entities array is mutated in place', () => {
    const mutableEntities: EntityDefinition[] = [
      makeEntity('Doc', {
        title: { type: 'string', options: { classification: 'public' } },
      }),
    ];
    expect(checkPromptSecurity({ secretCode: 'xyz' }, { entities: mutableEntities }).safe).toBe(
      true,
    );

    mutableEntities.push(
      makeEntity('Secret', {
        secretCode: { type: 'string', options: { classification: 'highly_sensitive' } },
      }),
    );
    const afterMutation = checkPromptSecurity({ secretCode: 'xyz' }, { entities: mutableEntities });
    expect(afterMutation.safe).toBe(false);
    expect(afterMutation.redactedInput?.secretCode).toBe('[REDACTED]');
  });

  it('detects sensitive fields in nested objects', () => {
    const result = checkPromptSecurity(
      { user: { ssn: '123-45-6789', name: 'Alice' } },
      { entities },
    );
    expect(result.safe).toBe(false);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]?.field).toBe('user.ssn');
    expect(result.warnings[0]?.classification).toBe('highly_sensitive');
  });

  it('redacts sensitive fields in nested objects', () => {
    const result = checkPromptSecurity(
      { user: { ssn: '123-45-6789', name: 'Alice' } },
      { entities, redactThreshold: 'highly_sensitive' },
    );
    expect(result.redactedInput).toBeDefined();
    expect((result.redactedInput?.user as Record<string, unknown>).ssn).toBe('[REDACTED]');
    expect((result.redactedInput?.user as Record<string, unknown>).name).toBe('Alice');
  });

  it('detects sensitive fields at multiple nesting levels', () => {
    const result = checkPromptSecurity(
      { salary: 50000, details: { user: { ssn: '123-45-6789' } } },
      { entities, warnThreshold: 'sensitive' },
    );
    expect(result.warnings).toHaveLength(2);
    const fields = result.warnings.map((w) => w.field);
    expect(fields).toContain('salary');
    expect(fields).toContain('details.user.ssn');
  });

  it('blocks classified fields when mode is block', () => {
    const result = checkPromptSecurity(
      { salary: 50000 },
      { entities, mode: 'block', warnThreshold: 'sensitive' },
    );
    expect(result.safe).toBe(false);
    expect(result.blocked).toBe(true);
    expect(result.redactedInput).toBeUndefined();
  });

  it('defaults mode to redact and still redacts highly_sensitive fields', () => {
    const result = checkPromptSecurity({ ssn: '123-45-6789' }, { entities });
    expect(result.blocked).toBeFalsy();
    expect(result.redactedInput?.ssn).toBe('[REDACTED]');
  });

  it('skips cloning clean inputs that require no redaction (even with non-cloneable values)', () => {
    // A function value would throw DataCloneError if structuredClone ran unconditionally.
    const result = checkPromptSecurity({ safeField: 'hello', helper: () => 'ok' }, { entities });
    expect(result.safe).toBe(true);
    expect(result.redactedInput).toBeUndefined();
  });

  it('copy-on-write redaction keeps caller input immutable and preserves untouched siblings (including non-cloneable values)', () => {
    const untouchedSibling = { id: 'keep', helper: () => 'ok' };
    const input = {
      user: { ssn: '123-45-6789', name: 'Alice' },
      untouched: untouchedSibling,
      list: [{ name: 'clean' }, { ssn: '999-99-9999' }],
    };

    const result = checkPromptSecurity(input, { entities, mode: 'redact' });

    expect(result.safe).toBe(false);
    expect(result.blocked).toBe(false);
    expect(result.redactedInput).toBeDefined();
    // Caller input is completely unmutated
    expect(input.user.ssn).toBe('123-45-6789');
    expect(input.list[1]?.ssn).toBe('999-99-9999');
    // Redacted output has masked values and keeps untouched subtrees intact
    expect((result.redactedInput?.user as Record<string, unknown>).ssn).toBe('[REDACTED]');
    expect((result.redactedInput?.user as Record<string, unknown>).name).toBe('Alice');
    expect(result.redactedInput?.untouched).toBe(untouchedSibling);
    expect(result.redactedInput?.list).toEqual([{ name: 'clean' }, { ssn: '[REDACTED]' }]);
  });

  it('respects block mode even when redactThreshold is lower than warnThreshold', () => {
    const blocked = checkPromptSecurity(
      { salary: 50000, ssn: '123-45-6789' },
      { entities, mode: 'block', warnThreshold: 'highly_sensitive', redactThreshold: 'sensitive' },
    );
    expect(blocked.blocked).toBe(true);
    expect(blocked.redactedInput).toBeUndefined();

    const notBlocked = checkPromptSecurity(
      { salary: 50000 },
      { entities, mode: 'block', warnThreshold: 'highly_sensitive', redactThreshold: 'sensitive' },
    );
    expect(notBlocked.blocked).toBe(false);
    expect(notBlocked.redactedInput?.salary).toBe('[REDACTED]');
  });

  it('buildAISecurityConfig returns undefined without overrides', () => {
    expect(buildAISecurityConfig(entities)).toBeUndefined();
  });

  it('buildAISecurityConfig merges entity registry with overrides', () => {
    const config = buildAISecurityConfig(entities, { mode: 'block' });
    expect(config?.mode).toBe('block');
    expect(config?.entities).toEqual(entities);
    expect(config?.warnThreshold).toBe('sensitive');
  });
});
