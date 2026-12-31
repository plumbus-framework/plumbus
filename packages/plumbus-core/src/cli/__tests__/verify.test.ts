import { mockCap, mockEntity } from '../../governance/__tests__/inventory.js';
import { Command } from 'commander';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FieldClassification, GovernanceSeverity } from '../../types/enums.js';
import {
  registerVerifyCommand,
  ruleCapabilityAccessPolicy,
  ruleCapabilityEffects,
  ruleEncryptedSensitiveFields,
  ruleEntityFieldClassification,
  ruleEntityTenantIsolation,
  runGovernanceRules,
} from '../commands/verify.js';

describe('plumbus verify', () => {
  describe('ruleCapabilityAccessPolicy', () => {
    it.each([undefined, {}])('flags a missing or empty access policy (%j)', (access) => {
      const signals = ruleCapabilityAccessPolicy([mockCap({ access })]);
      expect(signals).toHaveLength(1);
      expect(signals[0]?.severity).toBe(GovernanceSeverity.High);
      expect(signals[0]?.rule).toBe('security.capability-access-policy');
    });

    it('passes capabilities with roles', () => {
      const signals = ruleCapabilityAccessPolicy([mockCap({ access: { roles: ['admin'] } })]);
      expect(signals).toHaveLength(0);
    });

    it('passes public capabilities', () => {
      const signals = ruleCapabilityAccessPolicy([mockCap({ access: { public: true } })]);
      expect(signals).toHaveLength(0);
    });
  });

  describe('ruleCapabilityEffects', () => {
    it('flags capabilities with excessive effects', () => {
      const signals = ruleCapabilityEffects([
        mockCap({
          effects: {
            data: ['a', 'b', 'c', 'd', 'e'],
            events: ['f', 'g', 'h', 'i', 'j'],
            external: ['k'],
            ai: false,
          },
        }),
      ]);
      expect(signals).toHaveLength(1);
      expect(signals[0]?.rule).toBe('architecture.excessive-effects');
    });

    it.each([{ data: [] }, { data: ['User'] }])('passes reasonable data effects $data', ({
      data,
    }) => {
      const signals = ruleCapabilityEffects([
        mockCap({ effects: { data, events: [], external: [], ai: false } }),
      ]);
      expect(signals).toHaveLength(0);
    });
  });

  describe('ruleEntityFieldClassification', () => {
    it('flags sensitive-looking fields without classification', () => {
      const signals = ruleEntityFieldClassification([
        mockEntity({
          fields: {
            id: { type: 'id', options: {} },
            email: { type: 'string', options: {} },
          },
        }),
      ]);
      expect(signals).toHaveLength(1);
      expect(signals[0]?.rule).toBe('privacy.missing-field-classification');
    });

    it('passes classified fields', () => {
      const signals = ruleEntityFieldClassification([
        mockEntity({
          fields: {
            id: { type: 'id', options: {} },
            email: { type: 'string', options: { classification: FieldClassification.Personal } },
          },
        }),
      ]);
      expect(signals).toHaveLength(0);
    });
  });

  describe('ruleEncryptedSensitiveFields', () => {
    it('flags unencrypted sensitive fields', () => {
      const signals = ruleEncryptedSensitiveFields([
        mockEntity({
          fields: {
            ssn: {
              type: 'string',
              options: { classification: FieldClassification.HighlySensitive },
            },
          },
        }),
      ]);
      expect(signals).toHaveLength(1);
      expect(signals[0]?.rule).toBe('privacy.sensitive-field-unencrypted');
    });

    it('passes encrypted sensitive fields', () => {
      const signals = ruleEncryptedSensitiveFields([
        mockEntity({
          fields: {
            ssn: {
              type: 'string',
              options: { classification: FieldClassification.HighlySensitive, encrypted: true },
            },
          },
        }),
      ]);
      expect(signals).toHaveLength(0);
    });
  });

  describe('ruleEntityTenantIsolation', () => {
    it('flags entities without tenant isolation', () => {
      const signals = ruleEntityTenantIsolation([mockEntity()]);
      expect(signals).toHaveLength(1);
      expect(signals[0]?.severity).toBe(GovernanceSeverity.Info);
    });

    it('passes tenant-scoped entities', () => {
      const signals = ruleEntityTenantIsolation([mockEntity({ tenantScoped: true })]);
      expect(signals).toHaveLength(0);
    });
  });

  describe('runGovernanceRules', () => {
    it('returns empty for empty inputs', () => {
      expect(runGovernanceRules([], [])).toHaveLength(0);
    });

    it('aggregates signals from all rules', () => {
      const signals = runGovernanceRules(
        [mockCap()],
        [mockEntity({ fields: { email: { type: 'string', options: {} } } })],
      );
      expect(signals.length).toBeGreaterThan(0);
    });
  });

  describe('verify --json CLI behavior', () => {
    async function verifyJson(source: string) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plumbus-verify-json-'));
      const dir = path.join(tmpDir, 'app', 'capabilities');
      const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(tmpDir);
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const prevExitCode = process.exitCode;
      process.exitCode = undefined;
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'capability.js'), source);
        const program = new Command();
        registerVerifyCommand(program);
        await program.parseAsync(['node', 'plumbus', 'verify', '--json']);

        // Progress messages precede the JSON report on stdout.
        const reports = logSpy.mock.calls.filter(([line]) =>
          String(line).trimStart().startsWith('{'),
        );
        expect(reports).toHaveLength(1);
        return { parsed: JSON.parse(String(reports[0]?.[0])), exitCode: process.exitCode };
      } finally {
        process.exitCode = prevExitCode;
        cwdSpy.mockRestore();
        logSpy.mockRestore();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    it('outputs accurate severity counts and exits 1 when high-severity signals exist', async () => {
      const { parsed, exitCode } = await verifyJson(`export const unprotected = {
          name: 'unprotected',
          kind: 'action',
          domain: 'test',
          effects: { data: [], events: [], external: [], ai: false },
          handler: async () => ({}),
        };`);
      expect(parsed.highCount).toBeGreaterThanOrEqual(1);
      expect(parsed.signals.length).toBeGreaterThanOrEqual(1);
      expect(exitCode).toBe(1);
    });

    it('outputs zero counts and does not exit 1 when no high-severity signals exist', async () => {
      const { parsed, exitCode } = await verifyJson(`export const safe = {
          name: 'safe',
          kind: 'query',
          domain: 'test',
          access: { roles: ['admin'] },
          effects: { data: [], events: [], external: [], ai: false },
          handler: async () => ({}),
        };`);
      expect(parsed.highCount).toBe(0);
      expect(exitCode).toBeUndefined();
    });
  });
});
