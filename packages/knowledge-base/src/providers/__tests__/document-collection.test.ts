import { mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { createTestContext } from '@plumbus/core/testing';
import { documentCollection } from '../document-collection.js';

describe('documentCollection', () => {
  const ctx = createTestContext();

  it('reads markdown and filters by frontmatter scope', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-docs-'));
    await writeFile(
      join(dir, 'user.md'),
      '---\naudience: user\nlocale: en\n---\nUser doc body',
      'utf8',
    );
    await writeFile(join(dir, 'admin.md'), '---\naudience: admin\n---\nAdmin only', 'utf8');

    const provider = documentCollection({ root: dir });
    const block = await provider.getBlock(ctx, { audience: 'user', locale: 'en' });
    expect(block).toContain('User doc body');
    expect(block).not.toContain('Admin only');
  });

  it('caches reads across calls', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-docs-cache-'));
    const file = join(dir, 'one.md');
    await writeFile(file, 'cached body', 'utf8');
    const provider = documentCollection({ root: dir });
    await provider.getBlock(ctx, {});
    await writeFile(file, 'mutated body', 'utf8');
    const block = await provider.getBlock(ctx, {});
    expect(block).toContain('cached body');
  });

  it('loads all files unbounded by default and enforces opt-in maxFiles / maxTotalBytes caps', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-docs-bounds-'));
    await writeFile(join(dir, 'a.md'), 'alpha body', 'utf8');
    await writeFile(join(dir, 'b.md'), 'beta body', 'utf8');
    await writeFile(join(dir, 'c.md'), 'gamma body', 'utf8');

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const unbounded = documentCollection({ root: dir });
      const allBlock = await unbounded.getBlock(ctx, {});
      expect(allBlock).toContain('alpha body');
      expect(allBlock).toContain('beta body');
      expect(allBlock).toContain('gamma body');
      expect(warnSpy).not.toHaveBeenCalled();

      const cappedFiles = documentCollection({ root: dir, maxFiles: 1 });
      const block1 = await cappedFiles.getBlock(ctx, {});
      const presentCount = ['alpha body', 'beta body', 'gamma body'].filter((t) =>
        block1.includes(t),
      ).length;
      expect(presentCount).toBe(1);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('maxFiles=1'));

      warnSpy.mockClear();
      const cappedBytes = documentCollection({ root: dir, maxTotalBytes: 12 });
      const block2 = await cappedBytes.getBlock(ctx, {});
      const byteCount = ['alpha body', 'beta body', 'gamma body'].filter((t) =>
        block2.includes(t),
      ).length;
      expect(byteCount).toBe(1);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('maxTotalBytes=12'));
    } finally {
      warnSpy.mockRestore();
    }
  });
});
