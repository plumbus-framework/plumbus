import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { discoverSeedFiles } from '../seed.js';

describe('discoverSeedFiles', () => {
  it('returns empty array for non-existent directory', () => {
    const result = discoverSeedFiles('/non/existent/path');

    expect(result).toEqual([]);
  });

  it('discovers .ts seed files and sorts them', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plumbus-seed-'));
    try {
      fs.writeFileSync(path.join(tmpDir, '002-data.ts'), '');
      fs.writeFileSync(path.join(tmpDir, '001-users.ts'), '');
      fs.writeFileSync(path.join(tmpDir, 'README.md'), '');

      const result = discoverSeedFiles(tmpDir);

      expect(result).toHaveLength(2);
      expect(result[0]).toContain('001-users.ts');
      expect(result[1]).toContain('002-data.ts');
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it('excludes .d.ts and .test.ts files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plumbus-seed-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'seed.ts'), '');
      fs.writeFileSync(path.join(tmpDir, 'seed.d.ts'), '');
      fs.writeFileSync(path.join(tmpDir, 'seed.test.ts'), '');

      const result = discoverSeedFiles(tmpDir);

      expect(result).toHaveLength(1);
      expect(result[0]).toContain('seed.ts');
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });
});
