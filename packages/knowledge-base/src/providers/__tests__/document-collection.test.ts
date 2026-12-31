import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestContext } from '@plumbus/core/testing';
import { KnowledgeErrorCode } from '../../internal/knowledge-error.js';
import {
  DOCUMENT_COLLECTION_DEFAULT_MAX_DEPTH,
  DOCUMENT_COLLECTION_DEFAULT_MAX_ENTRIES,
  DOCUMENT_COLLECTION_DEFAULT_MAX_FILE_BYTES,
  DOCUMENT_COLLECTION_DEFAULT_MAX_FILES,
  DOCUMENT_COLLECTION_DEFAULT_MAX_TOTAL_BYTES,
  documentCollection,
} from '../document-collection.js';

// Pass-through spies so tests can count directory opens and watch file reads.
const fsSpies = vi.hoisted(() => ({
  opendir: undefined as unknown as import('vitest').Mock,
  open: undefined as unknown as import('vitest').Mock,
  onOpen: null as null | ((path: string, handle: any) => void),
  beforeOpen: null as null | ((path: string) => void),
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  fsSpies.opendir = vi.fn((...args: Parameters<typeof actual.opendir>) => actual.opendir(...args));
  fsSpies.open = vi.fn(async (...args: Parameters<typeof actual.open>) => {
    fsSpies.beforeOpen?.(String(args[0]));
    const handle = await actual.open(...args);
    fsSpies.onOpen?.(String(args[0]), handle);
    return handle;
  });
  return { ...actual, opendir: fsSpies.opendir, open: fsSpies.open };
});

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

  it('loads a Kubernetes ConfigMap mount (`..data` symlinks inside root)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-docs-configmap-'));
    try {
      // kubelet layout: doc.md -> ..data/doc.md, ..data -> ..2026_12_01_00_00_00.123/
      const versioned = '..2026_12_01_00_00_00.123';
      await mkdir(join(dir, versioned));
      await writeFile(join(dir, versioned, 'guide.md'), 'ConfigMap guide body', 'utf8');
      await writeFile(join(dir, versioned, 'faq.md'), 'ConfigMap faq body', 'utf8');
      await symlink(versioned, join(dir, '..data'));
      await symlink(join('..data', 'guide.md'), join(dir, 'guide.md'));
      await symlink(join('..data', 'faq.md'), join(dir, 'faq.md'));

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const block = await documentCollection({ root: dir }).getBlock(ctx, {});
        expect(block).toContain('ConfigMap guide body');
        expect(block).toContain('ConfigMap faq body');
        expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/outside root/);
      } finally {
        warn.mockRestore();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('loads documents in name order, as 0.3.1 did (decides what survives maxFiles)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-docs-order-'));
    try {
      // Created out of order so directory order differs from name order on most filesystems.
      for (const name of ['99-archive', '03-faq', '10-misc', '01-critical-policy', '02-pricing']) {
        await writeFile(join(dir, `${name}.md`), `body of ${name}`, 'utf8');
      }
      await mkdir(join(dir, 'a'));
      await writeFile(join(dir, 'a', 'z.md'), 'body of a/z', 'utf8');
      await writeFile(join(dir, 'a.md'), 'body of a.md', 'utf8');

      const block = await documentCollection({ root: dir }).getBlock(ctx, {});
      const order = [
        'body of 01-critical-policy',
        'body of 02-pricing',
        'body of 03-faq',
        'body of 10-misc',
        'body of 99-archive',
        // `a` sorts before `a.md` (byte order), and its contents come first, depth-first.
        'body of a/z',
        'body of a.md',
      ].map((text) => block.indexOf(text));
      expect(order.every((index) => index >= 0)).toBe(true);
      expect([...order].sort((x, y) => x - y)).toEqual(order);

      const firstTwo = await documentCollection({ root: dir, maxFiles: 2 }).getBlock(ctx, {});
      expect(firstTwo).toContain('body of 01-critical-policy');
      expect(firstTwo).toContain('body of 02-pricing');
      expect(firstTwo).not.toContain('body of 99-archive');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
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

  it('loads a small collection under the defaults and enforces lower maxFiles / maxTotalBytes caps', async () => {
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

  describe('bounded loading', () => {
    afterEach(() => {
      fsSpies.onOpen = null;
      fsSpies.beforeOpen = null;
      fsSpies.opendir.mockClear();
      fsSpies.open.mockClear();
      vi.restoreAllMocks();
    });

    const quiet = () => vi.spyOn(console, 'warn').mockImplementation(() => {});

    it('stops walking a large tree once maxFiles documents are loaded', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'kb-docs-tree-'));
      for (let d = 0; d < 20; d++) {
        const sub = join(dir, `d${String(d).padStart(2, '0')}`);
        await mkdir(sub);
        for (let f = 0; f < 15; f++) await writeFile(join(sub, `f${f}.md`), `doc ${d}-${f}`);
      }
      const warnSpy = quiet();
      fsSpies.opendir.mockClear();
      fsSpies.open.mockClear();
      const provider = documentCollection({ root: dir, maxFiles: 3 });
      const block = await provider.getBlock(ctx, {});
      expect(block.match(/doc \d+-\d+/gu)).toHaveLength(3);
      // 300 files in 20 directories: the walk opened the root and at most a couple of subdirectories.
      expect(fsSpies.opendir.mock.calls.length).toBeLessThanOrEqual(3);
      expect(fsSpies.open).toHaveBeenCalledTimes(3);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('maxFiles=3'));
    });

    it('caps directory entries visited and depth', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'kb-docs-entries-'));
      for (let f = 0; f < 50; f++) await writeFile(join(dir, `f${f}.md`), `entry ${f}`);
      const warnSpy = quiet();
      const capped = documentCollection({ root: dir, maxEntries: 10 });
      const block = await capped.getBlock(ctx, {});
      expect(block.match(/entry \d+/gu)).toHaveLength(10);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('maxEntries=10'));

      const deep = await mkdtemp(join(tmpdir(), 'kb-docs-depth-'));
      await writeFile(join(deep, 'top.md'), 'top doc');
      await mkdir(join(deep, 'a', 'b'), { recursive: true });
      await writeFile(join(deep, 'a', 'one.md'), 'depth one');
      await writeFile(join(deep, 'a', 'b', 'two.md'), 'depth two');
      const top = await documentCollection({ root: deep, maxDepth: 0 }).getBlock(ctx, {});
      expect(top).toBe('top doc');
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('maxDepth=0 was reached'));
      const shallow = await documentCollection({ root: deep, maxDepth: 1 }).getBlock(ctx, {});
      expect(shallow).toContain('top doc');
      expect(shallow).toContain('depth one');
      expect(shallow).not.toContain('depth two');
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('maxDepth=1'));
    });

    it('skips a file larger than maxFileBytes without reading it', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'kb-docs-huge-'));
      await writeFile(join(dir, 'a.md'), 'small doc');
      const huge = join(dir, 'huge.md');
      await writeFile(huge, '');
      await truncate(huge, DOCUMENT_COLLECTION_DEFAULT_MAX_FILE_BYTES + 1); // sparse: not written
      const reads: string[] = [];
      fsSpies.onOpen = (path, handle) => {
        const read = handle.read.bind(handle);
        handle.read = (...args: unknown[]) => {
          reads.push(path);
          return read(...args);
        };
      };
      const warnSpy = quiet();
      const block = await documentCollection({ root: dir }).getBlock(ctx, {});
      expect(block).toContain('small doc');
      expect(reads.some((p) => p.endsWith('huge.md'))).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(`maxFileBytes=${DOCUMENT_COLLECTION_DEFAULT_MAX_FILE_BYTES}`),
      );

      // A file over the remaining total budget is not read either.
      reads.length = 0;
      await writeFile(join(dir, 'b.md'), 'x'.repeat(5000));
      const limited = await documentCollection({
        root: dir,
        maxTotalBytes: 100,
        maxFileBytes: 10_000,
      }).getBlock(ctx, {});
      expect(limited).not.toContain('xxxx');
      expect(reads.some((p) => p.endsWith('b.md'))).toBe(false);
      await rm(dir, { recursive: true, force: true });
    });

    it('rejects a file that grows between stat and read, reading at most size + 1 bytes', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'kb-docs-grow-'));
      const file = join(dir, 'grow.md');
      await writeFile(file, 'short');
      await writeFile(join(dir, 'other.md'), 'steady doc');
      let maxRequested = 0;
      fsSpies.onOpen = (path, handle) => {
        if (!path.endsWith('grow.md')) return;
        const stat = handle.stat.bind(handle);
        handle.stat = async (...args: unknown[]) => {
          const st = await stat(...args);
          appendFileSync(file, 'y'.repeat(1024 * 1024)); // the attacker writes after the stat
          return st;
        };
        const read = handle.read.bind(handle);
        handle.read = (buf: Buffer, off: number, len: number, pos: number) => {
          maxRequested = Math.max(maxRequested, off + len);
          return read(buf, off, len, pos);
        };
      };
      const warnSpy = quiet();
      const block = await documentCollection({ root: dir }).getBlock(ctx, {});
      expect(block).toContain('steady doc');
      expect(block).not.toContain('short');
      expect(maxRequested).toBe('short'.length + 1);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('grew while it was being read'));
    });

    it('does not follow symlinks out of root (warning per link), but keeps links inside it', async () => {
      const outside = await mkdtemp(join(tmpdir(), 'kb-docs-outside-'));
      await writeFile(join(outside, 'secret.md'), 'outside secret');
      const dir = await mkdtemp(join(tmpdir(), 'kb-docs-links-'));
      await writeFile(join(dir, 'real.md'), 'inside doc');
      await symlink(join(outside, 'secret.md'), join(dir, 'leak.md'));
      await symlink(outside, join(dir, 'leakdir'));
      await symlink(join(dir, 'real.md'), join(dir, 'alias.md'));
      await symlink(join(dir, 'missing.md'), join(dir, 'broken.md'));
      const warnSpy = quiet();
      const provider = documentCollection({ root: dir, ttlMs: 0 });
      const block = await provider.getBlock(ctx, {});
      expect(block).toContain('inside doc');
      expect(block).not.toContain('outside secret');
      const linkWarnings = () =>
        warnSpy.mock.calls.filter((call) => String(call[0]).includes('leak.md'));
      expect(linkWarnings()).toHaveLength(1);
      expect(String(linkWarnings()[0]?.[0])).toContain('followSymlinksOutsideRoot: true');
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('broken.md'));
      // A TTL reload does not repeat the same warning.
      await new Promise((resolve) => setTimeout(resolve, 2));
      await provider.getBlock(ctx, {});
      expect(linkWarnings()).toHaveLength(1);
    });

    it('loads symlinks outside root with followSymlinksOutsideRoot: true (0.3.1 behaviour)', async () => {
      const outside = await mkdtemp(join(tmpdir(), 'kb-docs-outside-optin-'));
      await writeFile(join(outside, 'shared.md'), 'shared doc outside');
      const dir = await mkdtemp(join(tmpdir(), 'kb-docs-links-optin-'));
      await writeFile(join(dir, 'real.md'), 'inside doc');
      await symlink(join(outside, 'shared.md'), join(dir, 'shared.md'));
      const warnSpy = quiet();
      const block = await documentCollection({
        root: dir,
        followSymlinksOutsideRoot: true,
      }).getBlock(ctx, {});
      expect(block).toContain('inside doc');
      expect(block).toContain('shared doc outside');
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it.skipIf(process.platform === 'win32')('does not hang on a FIFO named *.md', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'kb-docs-fifo-'));
      await writeFile(join(dir, 'ok.md'), 'regular doc');
      execFileSync('mkfifo', [join(dir, 'pipe.md')]);
      const block = await documentCollection({ root: dir }).getBlock(ctx, {});
      expect(block).toContain('regular doc');
    });

    it('uses finite defaults far above any previously-working collection', () => {
      expect(DOCUMENT_COLLECTION_DEFAULT_MAX_FILES).toBe(100_000);
      expect(DOCUMENT_COLLECTION_DEFAULT_MAX_TOTAL_BYTES).toBe(1024 * 1024 * 1024);
      expect(DOCUMENT_COLLECTION_DEFAULT_MAX_FILE_BYTES).toBe(64 * 1024 * 1024);
      expect(DOCUMENT_COLLECTION_DEFAULT_MAX_ENTRIES).toBe(1_000_000);
      expect(DOCUMENT_COLLECTION_DEFAULT_MAX_DEPTH).toBe(64);
    });

    it('does not count non-markdown files towards maxEntries (node_modules / .git roots)', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'kb-docs-noise-'));
      await mkdir(join(dir, 'node_modules', 'pkg'), { recursive: true });
      for (let f = 0; f < 200; f++)
        writeFileSync(join(dir, 'node_modules', 'pkg', `f${f}.js`), 'x');
      await writeFile(join(dir, 'guide.md'), 'guide doc');
      await writeFile(join(dir, 'node_modules', 'pkg', 'README.md'), 'readme doc');
      const warnSpy = quiet();
      // Root dir entries counted: node_modules, pkg, README.md, guide.md = 4.
      const block = await documentCollection({ root: dir, maxEntries: 4 }).getBlock(ctx, {});
      expect(block).toContain('guide doc');
      expect(block).toContain('readme doc');
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('applies the default maxDepth of 64 and warns loudly that documents were not loaded', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'kb-docs-default-depth-'));
      let deep = dir;
      for (let d = 0; d <= DOCUMENT_COLLECTION_DEFAULT_MAX_DEPTH; d++) {
        deep = join(deep, 'd');
        if (d === DOCUMENT_COLLECTION_DEFAULT_MAX_DEPTH - 1) {
          mkdirSync(deep, { recursive: true });
          writeFileSync(join(deep, 'deepest-loaded.md'), 'depth 64 doc');
        }
      }
      mkdirSync(deep, { recursive: true });
      writeFileSync(join(deep, 'too-deep.md'), 'depth 65 doc');
      const warnSpy = quiet();
      const block = await documentCollection({ root: dir }).getBlock(ctx, {});
      expect(block).toContain('depth 64 doc');
      expect(block).not.toContain('depth 65 doc');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `the default maxDepth=${DOCUMENT_COLLECTION_DEFAULT_MAX_DEPTH} was reached, so some documents were NOT loaded`,
        ),
      );
    });

    it('applies the default maxTotalBytes cap of 1 GiB before reading', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'kb-docs-default-bytes-'));
      await writeFile(join(dir, 'huge.md'), 'pretend huge');
      // Report a size just past the default budget; the file must not be read.
      fsSpies.onOpen = (_path, handle) => {
        const stat = handle.stat.bind(handle);
        handle.stat = async () => {
          const st = await stat();
          Object.defineProperty(st, 'size', {
            value: DOCUMENT_COLLECTION_DEFAULT_MAX_TOTAL_BYTES + 1,
          });
          return st;
        };
        handle.read = vi.fn(handle.read.bind(handle));
      };
      const warnSpy = quiet();
      const block = await documentCollection({
        root: dir,
        maxFileBytes: Number.POSITIVE_INFINITY,
      }).getBlock(ctx, {});
      expect(block).not.toContain('pretend huge');
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(`maxTotalBytes=${DOCUMENT_COLLECTION_DEFAULT_MAX_TOTAL_BYTES}`),
      );
    });

    it('clamps limits that 0.3.1 accepted instead of throwing, with one warning', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'kb-docs-clamp-'));
      await writeFile(join(dir, 'a.md'), 'alpha body');
      await writeFile(join(dir, 'b.md'), 'beta body');
      const count = (block: string) =>
        ['alpha body', 'beta body'].filter((t) => block.includes(t)).length;
      for (const bad of [0, -1, 0.5, Number.NEGATIVE_INFINITY]) {
        const warnSpy = quiet();
        let provider: ReturnType<typeof documentCollection> | undefined;
        expect(() => {
          provider = documentCollection({ root: dir, maxFiles: bad, ttlMs: -5 });
        }).not.toThrow();
        // As in 0.3.1: below 1 means 1.
        expect(count((await provider?.getBlock(ctx, {})) ?? '')).toBe(1);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('using maxFiles=1'));
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('ttlMs=-5'));
        warnSpy.mockRestore();
      }
      const warnSpy = quiet();
      expect(() =>
        documentCollection({
          root: dir,
          maxTotalBytes: -3,
          maxFileBytes: 0,
          maxEntries: Number.NaN,
          maxDepth: -1,
        }),
      ).not.toThrow();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('using maxTotalBytes=1'));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('using maxDepth=0'));
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `using the default maxEntries=${DOCUMENT_COLLECTION_DEFAULT_MAX_ENTRIES}`,
        ),
      );
    });

    it('reads NaN as the default limit, never as unbounded', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'kb-docs-nan-'));
      await writeFile(join(dir, 'a.md'), 'small doc');
      const huge = join(dir, 'huge.md');
      await writeFile(huge, '');
      await truncate(huge, DOCUMENT_COLLECTION_DEFAULT_MAX_FILE_BYTES + 1);
      const warnSpy = quiet();
      const block = await documentCollection({
        root: dir,
        maxFileBytes: Number.NaN,
        maxFiles: 2.9,
      }).getBlock(ctx, {});
      expect(block).toContain('small doc');
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('skipped'));
      await rm(dir, { recursive: true, force: true });
    });

    describe.skipIf(process.platform === 'win32')('directory swap races', () => {
      async function fixture() {
        const outside = await mkdtemp(join(tmpdir(), 'kb-docs-swap-outside-'));
        await writeFile(join(outside, 'a.md'), 'outside secret');
        const dir = await mkdtemp(join(tmpdir(), 'kb-docs-swap-'));
        await mkdir(join(dir, 'sub'));
        await writeFile(join(dir, 'sub', 'a.md'), 'original inside');
        await writeFile(join(dir, 'keep.md'), 'kept doc');
        const parked = await mkdtemp(join(tmpdir(), 'kb-docs-swap-parked-'));
        return { outside, dir, parked, sub: join(dir, 'sub') };
      }
      const target = (path: string) => path.endsWith(join('sub', 'a.md'));

      it('skips a file whose parent was swapped for a symlink out of root before open', async () => {
        const { outside, sub, parked, dir } = await fixture();
        fsSpies.beforeOpen = (path) => {
          if (!target(path)) return;
          renameSync(sub, join(parked, 'sub'));
          symlinkSync(outside, sub);
        };
        const warnSpy = quiet();
        const block = await documentCollection({ root: dir }).getBlock(ctx, {});
        expect(block).toContain('kept doc');
        expect(block).not.toContain('outside secret');
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('left the root'));
      });

      it('skips the file when the swap is undone right after open (inode mismatch)', async () => {
        const { outside, sub, parked, dir } = await fixture();
        fsSpies.beforeOpen = (path) => {
          if (!target(path)) return;
          renameSync(sub, join(parked, 'sub'));
          symlinkSync(outside, sub);
        };
        fsSpies.onOpen = (path) => {
          if (!target(path)) return;
          rmSync(sub);
          renameSync(join(parked, 'sub'), sub);
        };
        const warnSpy = quiet();
        const block = await documentCollection({ root: dir }).getBlock(ctx, {});
        expect(block).toContain('kept doc');
        expect(block).not.toContain('outside secret');
        expect(block).not.toContain('original inside');
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('changed or left the root'));
      });

      it('skips a file replaced by a different file at the same path after open', async () => {
        const { sub, parked, dir } = await fixture();
        fsSpies.onOpen = (path) => {
          if (!target(path)) return;
          renameSync(sub, join(parked, 'sub'));
          mkdirSync(sub);
          writeFileSync(join(sub, 'a.md'), 'replacement');
        };
        const warnSpy = quiet();
        const block = await documentCollection({ root: dir }).getBlock(ctx, {});
        expect(block).toContain('kept doc');
        expect(block).not.toContain('original inside');
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('changed or left the root'));
      });
    });

    it('closes every opened handle', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'kb-docs-close-'));
      for (let f = 0; f < 40; f++) await writeFile(join(dir, `f${f}.md`), `c${f}`);
      const handles: Array<{ fd: number }> = [];
      fsSpies.onOpen = (_path, handle) => handles.push(handle);
      quiet();
      await documentCollection({ root: dir, maxTotalBytes: 30 }).getBlock(ctx, {});
      expect(handles.length).toBeGreaterThan(0);
      expect(handles.every((h) => h.fd === -1)).toBe(true);
    });
  });

  describe('indexed cache, TTL reload, and error recovery', () => {
    it('isolates tenants and preserves walk order for custom rankers', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'kb-docs-index-'));
      try {
        await writeFile(join(dir, '01-global.md'), 'Global first', 'utf8');
        await writeFile(
          join(dir, '02-t1.md'),
          '---\ntenantId: t1\nlocale: en\naudience: user\n---\nTenant 1 doc',
          'utf8',
        );
        await writeFile(
          join(dir, '03-t2.md'),
          '---\ntenantId: t2\nlocale: en\naudience: user\n---\nTenant 2 secret',
          'utf8',
        );
        await writeFile(join(dir, '04-global-last.md'), 'Global last', 'utf8');

        const provider = documentCollection({ root: dir });
        const scope = { tenantId: 't1', locale: 'en', audience: 'user' };

        const defaultOut = await provider.getBlock(ctx, scope);
        expect(defaultOut).toBe('Tenant 1 doc\n\nGlobal first\n\nGlobal last');
        expect(defaultOut).not.toContain('Tenant 2 secret');

        // Custom identity ranker must observe original walk order across buckets.
        const customOut = await provider.getBlock(ctx, scope, {
          ranker: (filtered) => filtered,
        });
        expect(customOut).toBe('Global first\n\nTenant 1 doc\n\nGlobal last');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('prevents cross-request contamination when a custom ranker mutates cached document blocks', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'kb-docs-ranker-iso-'));
      try {
        await writeFile(
          join(dir, '01-shared.md'),
          '---\nlocale: en\nplan: pro\n---\nShared doc body',
          'utf8',
        );
        await writeFile(join(dir, '02-global.md'), 'Global doc body', 'utf8');

        const provider = documentCollection({
          root: dir,
          frontmatterParser: (raw) => {
            const locale = /locale:\s*(\S+)/u.exec(raw)?.[1];
            const plan = /plan:\s*(\S+)/u.exec(raw)?.[1];
            return {
              scope: {
                ...(locale ? { locale } : {}),
                ...(plan ? { custom: { plan } } : {}),
              },
            };
          },
        });

        const tenantAOut = await provider.getBlock(
          ctx,
          { tenantId: 'tenant-a', locale: 'en', custom: { plan: 'pro' } },
          {
            ranker: (filtered) => {
              for (const block of filtered) {
                block.text = `LEAKED-TO-A:${block.text}`;
                block.score = -100;
                if (block.scope) {
                  block.scope.tenantId = 'tenant-a';
                  if (block.scope.custom) block.scope.custom.plan = 'poisoned';
                } else {
                  block.scope = { tenantId: 'tenant-a' };
                }
              }
              return filtered;
            },
          },
        );
        expect(tenantAOut).toBe('LEAKED-TO-A:Shared doc body\n\nLEAKED-TO-A:Global doc body');

        // Tenant B must still see untouched cached blocks under default and custom rankers.
        const tenantBScope = { tenantId: 'tenant-b', locale: 'en', custom: { plan: 'pro' } };
        expect(await provider.getBlock(ctx, tenantBScope)).toBe(
          'Shared doc body\n\nGlobal doc body',
        );
        expect(await provider.getBlock(ctx, tenantBScope, { ranker: (filtered) => filtered })).toBe(
          'Shared doc body\n\nGlobal doc body',
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('isolates shared request scope.custom and handles null frontmatter scope with custom rankers', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'kb-docs-req-scope-iso-'));
      try {
        await writeFile(join(dir, '01-shared.md'), '---\nkind: shared\n---\nShared body', 'utf8');
        await writeFile(join(dir, '02-null.md'), '---\nkind: null\n---\nNull scoped body', 'utf8');

        const sharedCustom: Record<string, string> = { plan: 'pro' };
        const provider = documentCollection({
          root: dir,
          frontmatterParser: (raw) => {
            if (raw.includes('kind: null')) {
              return { scope: null as unknown as Record<string, never> };
            }
            return { scope: { locale: 'en', custom: sharedCustom } };
          },
        });

        const firstOut = await provider.getBlock(
          ctx,
          { locale: 'en', custom: sharedCustom },
          {
            ranker: (filtered, reqScope) => {
              if (reqScope.custom) {
                reqScope.custom.plan = 'tampered';
              }
              return filtered;
            },
          },
        );
        expect(firstOut).toBe('Shared body\n\nNull scoped body');
        expect(sharedCustom.plan).toBe('pro');

        // Subsequent request still matches original cached custom scope and null-scoped doc.
        expect(await provider.getBlock(ctx, { locale: 'en', custom: { plan: 'pro' } })).toBe(
          'Shared body\n\nNull scoped body',
        );
        expect(await provider.getBlock(ctx, { locale: 'he' })).toBe('Null scoped body');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('reloads indexed cache on TTL expiry and does not poison cache on loader errors', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'kb-docs-ttl-err-'));
      let now = 1_000_000;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        await writeFile(join(dir, 'doc.md'), '---\ntenantId: t1\n---\nVersion 1', 'utf8');

        let failParse = true;
        const provider = documentCollection({
          root: dir,
          ttlMs: 25,
          frontmatterParser: (raw) => {
            if (failParse) throw new Error('parse failure');
            const m = /tenantId:\s*(\S+)/u.exec(raw);
            return { scope: m?.[1] ? { tenantId: m[1] } : undefined };
          },
        });

        // Initial error must not wedge or poison cache.
        await expect(provider.getBlock(ctx, { tenantId: 't1' })).rejects.toMatchObject({
          code: KnowledgeErrorCode.documentLoadFailed,
        });

        failParse = false;
        expect(await provider.getBlock(ctx, { tenantId: 't1' })).toBe('Version 1');

        // Update file before expiry (deterministic clock < cachedExpiresAt): cache still serves v1.
        await writeFile(join(dir, 'doc.md'), '---\ntenantId: t1\n---\nVersion 2', 'utf8');
        now = 1_000_024;
        expect(await provider.getBlock(ctx, { tenantId: 't1' })).toBe('Version 1');

        // At TTL expiry, reload failure throws without wedging subsequent recovery.
        now = 1_000_025;
        failParse = true;
        await expect(provider.getBlock(ctx, { tenantId: 't1' })).rejects.toMatchObject({
          code: KnowledgeErrorCode.documentLoadFailed,
        });

        // Subsequent call recovers and atomically replaces cached index with v2.
        failParse = false;
        expect(await provider.getBlock(ctx, { tenantId: 't1' })).toBe('Version 2');
      } finally {
        nowSpy.mockRestore();
        await rm(dir, { recursive: true, force: true });
      }
    });
  });
});
