import { type Dirent, constants as fsConstants } from 'node:fs';
import { type FileHandle, lstat, open, opendir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { z } from '@plumbus/core/zod';
import type { KnowledgeProvider } from '../types/provider.js';
import type { ScoredBlock } from '../types/result.js';
import type { KnowledgeScope } from '../types/scope.js';
import { KnowledgeError, KnowledgeErrorCode } from '../internal/knowledge-error.js';
import { scopeSpecificityRanker } from '../ranker/scope-specificity.js';
import { type ScopeIndex, cloneScope, createScopeIndex } from '../ranker/scope-index.js';
import { packBlocks } from '../ranker/pack-blocks.js';

interface ParsedDoc {
  text: string;
  scope?: KnowledgeScope;
}

const READ_CONCURRENCY = 16;
/*
 * Default load limits. Before 0.3.2 `documentCollection` had none, so the
 * defaults are chosen so that no collection that was usable before can reach
 * them, while a mis-pointed or hostile `root` can no longer exhaust memory:
 * the cache is bounded by `maxTotalBytes`, and the walk reads one directory
 * at a time up to `maxDepth`, holding at most `maxEntries` entry names. A prompt-grounding collection that
 * reached any of them would already have been unusable (minutes to load,
 * a gigabyte of prompt text held in memory).
 */
/** Default cap on markdown documents loaded (100,000). */
export const DOCUMENT_COLLECTION_DEFAULT_MAX_FILES = 100_000;
/** Default cap on total cached document bytes (1 GiB). */
export const DOCUMENT_COLLECTION_DEFAULT_MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
/**
 * Default per-file cap (64 MiB): a larger markdown file is skipped without
 * being read. A single 64 MiB document cannot fit in any model context.
 */
export const DOCUMENT_COLLECTION_DEFAULT_MAX_FILE_BYTES = 64 * 1024 * 1024;
/**
 * Default cap on walk entries (1,000,000). Only directories and `*.md`
 * entries count, so a root that also holds many other files (a repository
 * checkout with `node_modules` or `.git`) does not reach it.
 */
export const DOCUMENT_COLLECTION_DEFAULT_MAX_ENTRIES = 1_000_000;
/** Default directory depth below `root` the walk descends to (64). */
export const DOCUMENT_COLLECTION_DEFAULT_MAX_DEPTH = 64;

// O_NOFOLLOW: never open a file through a symlink swapped in after the walk.
// O_NONBLOCK: a FIFO named `*.md` must not hang the load.
const OPEN_FLAGS =
  fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

const limitAtLeast = (min: number) =>
  z.union([z.number().min(min), z.literal(Number.POSITIVE_INFINITY)]);

type LimitName = 'maxFiles' | 'maxTotalBytes' | 'maxFileBytes' | 'maxEntries' | 'maxDepth';

/**
 * Resolve one limit option. Valid values are floored; `Number.POSITIVE_INFINITY`
 * removes the limit. Values accepted before 0.3.2 keep their old meaning with
 * a warning instead of a throw: below the minimum (including `-Infinity`)
 * clamps to the minimum. `NaN` uses the default (before it was read as
 * unbounded, which defeated the limit).
 */
function resolveLimit(
  name: LimitName,
  value: number | undefined,
  fallback: number,
  min: number,
  warnOnce: (message: string) => void,
): { value: number; defaulted: boolean } {
  if (value === undefined) return { value: fallback, defaulted: true };
  if (limitAtLeast(min).safeParse(value).success) {
    return { value: Number.isFinite(value) ? Math.floor(value) : value, defaulted: false };
  }
  if (Number.isNaN(value)) {
    warnOnce(`${name} is NaN; using the default ${name}=${fallback}.`);
    return { value: fallback, defaulted: true };
  }
  warnOnce(`${name}=${value} is below ${min}; using ${name}=${min}.`);
  return { value: min, defaulted: false };
}

export function documentCollection(opts: {
  root: string;
  frontmatterParser?: (raw: string) => {
    scope?: KnowledgeScope;
    metadata?: Record<string, unknown>;
  };
  ranker?: (blocks: ScoredBlock[], scope: KnowledgeScope) => ScoredBlock[];
  /**
   * Maximum markdown files loaded from `root` (default: 100,000). The walk
   * stops once reached. Pass `Number.POSITIVE_INFINITY` to opt out.
   */
  maxFiles?: number;
  /**
   * Maximum total UTF-8 bytes cached across all loaded documents (default:
   * 1 GiB). Pass `Number.POSITIVE_INFINITY` to opt out.
   */
  maxTotalBytes?: number;
  /** Maximum bytes of one document; larger files are skipped unread (default: 64 MiB). */
  maxFileBytes?: number;
  /**
   * Maximum directories and `*.md` entries visited while walking `root`
   * (default: 1,000,000). Other files do not count.
   */
  maxEntries?: number;
  /** Maximum directory depth below `root` (default: 64). */
  maxDepth?: number;
  /**
   * Load `*.md` symlinks whose target is outside `root` (default: false).
   * By default they are skipped with a warning, so a link planted in a
   * writable `root` cannot expose files elsewhere. Set `true` only when every
   * link in `root` is trusted; this restores the 0.3.1 behaviour.
   */
  followSymlinksOutsideRoot?: boolean;
  /** Optional cache TTL in ms; when set, reloads from disk after expiry. */
  ttlMs?: number;
}): KnowledgeProvider {
  const factoryRanker = opts.ranker;
  // Each distinct warning is logged once per provider, not on every TTL reload.
  const warned = new Set<string>();
  const warnOnce = (message: string) => {
    if (warned.has(message)) return;
    warned.add(message);
    warn(opts.root, message);
  };
  const resolved = {
    maxFiles: resolveLimit(
      'maxFiles',
      opts.maxFiles,
      DOCUMENT_COLLECTION_DEFAULT_MAX_FILES,
      1,
      warnOnce,
    ),
    maxTotalBytes: resolveLimit(
      'maxTotalBytes',
      opts.maxTotalBytes,
      DOCUMENT_COLLECTION_DEFAULT_MAX_TOTAL_BYTES,
      1,
      warnOnce,
    ),
    maxFileBytes: resolveLimit(
      'maxFileBytes',
      opts.maxFileBytes,
      DOCUMENT_COLLECTION_DEFAULT_MAX_FILE_BYTES,
      1,
      warnOnce,
    ),
    maxEntries: resolveLimit(
      'maxEntries',
      opts.maxEntries,
      DOCUMENT_COLLECTION_DEFAULT_MAX_ENTRIES,
      1,
      warnOnce,
    ),
    maxDepth: resolveLimit(
      'maxDepth',
      opts.maxDepth,
      DOCUMENT_COLLECTION_DEFAULT_MAX_DEPTH,
      0,
      warnOnce,
    ),
  };
  const limits: LoadLimits = {
    maxFiles: resolved.maxFiles.value,
    maxTotalBytes: resolved.maxTotalBytes.value,
    maxFileBytes: resolved.maxFileBytes.value,
    maxEntries: resolved.maxEntries.value,
    maxDepth: resolved.maxDepth.value,
    followSymlinksOutsideRoot: opts.followSymlinksOutsideRoot === true,
    defaulted: {
      maxFiles: resolved.maxFiles.defaulted,
      maxTotalBytes: resolved.maxTotalBytes.defaulted,
      maxFileBytes: resolved.maxFileBytes.defaulted,
      maxEntries: resolved.maxEntries.defaulted,
      maxDepth: resolved.maxDepth.defaulted,
    },
  };
  const ttlMs = opts.ttlMs;
  if (ttlMs !== undefined && !z.number().min(0).safeParse(ttlMs).success) {
    // Kept as before: a negative or NaN TTL makes every call reload from disk.
    warnOnce(`ttlMs=${ttlMs} is not a nonnegative number; documents reload on every call.`);
  }
  let loadPromise: Promise<ScopeIndex> | null = null;
  let cachedIndex: ScopeIndex | null = null;
  let cachedExpiresAt = Number.POSITIVE_INFINITY;

  async function loadIndex(): Promise<ScopeIndex> {
    if (cachedIndex && (ttlMs === undefined || Date.now() < cachedExpiresAt)) return cachedIndex;
    if (!loadPromise) {
      loadPromise = (async () => {
        try {
          const raws = await loadMarkdown(opts.root, limits, warnOnce);
          const blocks: ScoredBlock[] = raws.map((raw, index) => {
            const doc = parseMarkdownDoc(raw, opts.frontmatterParser);
            return {
              text: doc.text,
              score: raws.length - index,
              scope: doc.scope,
            };
          });
          const index = createScopeIndex(blocks);
          cachedIndex = index;
          cachedExpiresAt = ttlMs !== undefined ? Date.now() + ttlMs : Number.POSITIVE_INFINITY;
          loadPromise = null;
          return index;
        } catch (err) {
          loadPromise = null;
          const message = err instanceof Error ? err.message : String(err);
          throw new KnowledgeError(
            KnowledgeErrorCode.documentLoadFailed,
            `failed to load documents from "${opts.root}": ${message}`,
          );
        }
      })();
    }
    return loadPromise;
  }

  return {
    async getBlock(_ctx, scope, { maxTokens, ranker: callRanker } = {}) {
      const index = await loadIndex();
      const activeRanker = factoryRanker ?? callRanker;
      if (!activeRanker || activeRanker === scopeSpecificityRanker) {
        return index.getPacked(scope, maxTokens);
      }
      const filtered = index.filter(scope);
      const ranked = activeRanker(filtered, cloneScope(scope));
      return packBlocks(ranked, maxTokens);
    },
    async getTools() {
      throw new KnowledgeError(KnowledgeErrorCode.tierNotSupported, 'tier 2 getTools');
    },
    async search() {
      throw new KnowledgeError(KnowledgeErrorCode.tierNotSupported, 'tier 3 search');
    },
  };
}

interface LoadLimits {
  maxFiles: number;
  maxTotalBytes: number;
  maxFileBytes: number;
  maxEntries: number;
  maxDepth: number;
  followSymlinksOutsideRoot: boolean;
  /** Which limits are framework defaults (not set by the app). */
  defaulted: Record<LimitName, boolean>;
}

const warn = (root: string, message: string) =>
  console.warn(`[plumbus:knowledge-base] documentCollection("${root}") ${message}`);

/** Warning text when a limit stopped or skipped loading. */
function limitHit(limits: LoadLimits, name: LimitName, what: string): string {
  const value = limits[name];
  if (limits.defaulted[name]) {
    return `${what}: the default ${name}=${value} was reached, so some documents were NOT loaded. Pass ${name} with a higher value (or Number.POSITIVE_INFINITY) to load them.`;
  }
  return `${what}: ${name}=${value} was reached. Raise ${name} if needed.`;
}

function inside(rootReal: string, target: string): boolean {
  const rel = relative(rootReal, target);
  // `..data` (Kubernetes ConfigMap/Secret mounts) is a name inside root, not a parent step.
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

interface WalkedFile {
  path: string;
  /** A followed symlink whose target is outside root (only with followSymlinksOutsideRoot). */
  outsideRoot: boolean;
}

/**
 * Walk `root` one directory at a time (holding only that directory's directory and
 * `*.md` entry names, bounded by `maxEntries`, to visit them in name order), yielding markdown file
 * paths. Directories are entered only when their real path stays inside the
 * root; symlinked files are yielded as their real path when inside the root,
 * or, with `followSymlinksOutsideRoot`, outside it. Only directories and
 * `*.md` entries count towards `maxEntries`.
 */
async function* walkMarkdown(
  rootReal: string,
  limits: LoadLimits,
  counters: { entries: number; entriesCapped: boolean; depthCapped: boolean },
  warnOnce: (message: string) => void,
  dir = rootReal,
  depth = 0,
): AsyncGenerator<WalkedFile> {
  const handle = await opendir(dir).catch(() => null);
  if (!handle) return;
  // Collect this directory's qualifying entries (bounded by the remaining entry budget),
  // then visit them in byte order of their names, the order 0.3.1 loaded documents in
  // (libuv sorts readdir results with strcmp). Load order is the documented tie-breaker
  // and decides which documents survive maxTokens / maxFiles / maxTotalBytes.
  const budget = limits.maxEntries - counters.entries;
  const entries: Dirent[] = [];
  let overBudget = false;
  for await (const entry of handle) {
    if (!entry.isDirectory() && !entry.name.endsWith('.md')) continue;
    if (entries.length >= budget) {
      overBudget = true;
      break;
    }
    entries.push(entry);
  }
  entries.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
  for (const entry of entries) {
    const isDir = entry.isDirectory();
    if (counters.entries >= limits.maxEntries) {
      counters.entriesCapped = true;
      return;
    }
    counters.entries++;
    const path = join(dir, entry.name);
    if (isDir) {
      if (depth >= limits.maxDepth) {
        counters.depthCapped = true;
        continue;
      }
      // Re-check the real path: a directory swapped for a symlink must not lead out.
      const real = await realpath(path).catch(() => null);
      if (!real || !inside(rootReal, real)) continue;
      yield* walkMarkdown(rootReal, limits, counters, warnOnce, path, depth + 1);
      if (counters.entriesCapped) return;
    } else if (entry.isSymbolicLink()) {
      const real = await realpath(path).catch(() => null);
      if (!real) {
        warnOnce(`skipped symlink "${path}": its target does not exist.`);
      } else if (inside(rootReal, real)) {
        yield { path: real, outsideRoot: false };
      } else if (limits.followSymlinksOutsideRoot) {
        yield { path: real, outsideRoot: true };
      } else {
        warnOnce(
          `skipped symlink "${path}" -> "${real}": it points outside root. Set followSymlinksOutsideRoot: true to load links outside root.`,
        );
      }
    } else if (entry.isFile()) {
      yield { path, outsideRoot: false };
    }
  }
  if (overBudget) counters.entriesCapped = true;
}

type Opened = { path: string; handle: FileHandle; size: number } | null;

/**
 * Open a walked path and prove the handle is the file the walk found.
 *
 * `O_NOFOLLOW` covers only the last path component, and Node has no `openat`,
 * so a directory higher up could be swapped for a symlink between the walk
 * and the open. After opening, the path is resolved again: its real path must
 * still be inside the real root (unless it is an opted-in link outside root),
 * and that real path must name the very file the handle holds (same `dev` and
 * `ino`). A swap before the open leaves the handle on a different file, which
 * fails one of the two checks even if the swap is undone afterwards; such
 * files are skipped with a warning.
 */
async function openRegular(
  file: WalkedFile,
  rootReal: string,
  limits: LoadLimits,
  warnOnce: (message: string) => void,
): Promise<Opened> {
  const { path } = file;
  const handle = await open(path, OPEN_FLAGS).catch(() => null);
  if (!handle) return null;
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      await handle.close();
      return null;
    }
    const real = await realpath(path).catch(() => null);
    const allowed = real !== null && (file.outsideRoot || inside(rootReal, real));
    const named = allowed ? await lstat(real).catch(() => null) : null;
    if (!named || named.dev !== st.dev || named.ino !== st.ino) {
      await handle.close();
      warnOnce(`skipped "${path}": it changed or left the root while it was being opened.`);
      return null;
    }
    if (st.size > limits.maxFileBytes) {
      await handle.close();
      warnOnce(limitHit(limits, 'maxFileBytes', `skipped "${path}" (${st.size} bytes)`));
      return null;
    }
    return { path, handle, size: st.size };
  } catch (err) {
    await handle.close().catch(() => undefined);
    throw err;
  }
}

/** Read at most `size + 1` bytes; null when the file grew after it was measured. */
async function readAtMost(handle: FileHandle, size: number): Promise<Buffer | null> {
  const buf = Buffer.alloc(size + 1);
  let offset = 0;
  while (offset < buf.length) {
    const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return offset > size ? null : buf.subarray(0, offset);
}

/**
 * Load markdown documents in walk order without ever holding more than
 * `maxTotalBytes` of document text (plus one byte per in-flight read).
 */
async function loadMarkdown(
  root: string,
  limits: LoadLimits,
  warnOnce: (message: string) => void,
): Promise<string[]> {
  const rootReal = await realpath(root).catch(() => null);
  if (!rootReal) return [];
  const counters = { entries: 0, entriesCapped: false, depthCapped: false };
  const walk = walkMarkdown(rootReal, limits, counters, warnOnce);
  const docs: string[] = [];
  let totalBytes = 0;
  let stopReason: string | null = null;
  const bytesHit = () =>
    limitHit(limits, 'maxTotalBytes', `stopped loading after ${docs.length} documents`);
  try {
    while (stopReason === null) {
      const want = Math.min(READ_CONCURRENCY, limits.maxFiles - docs.length);
      if (want <= 0) {
        if (!(await walk.next()).done) {
          stopReason = limitHit(
            limits,
            'maxFiles',
            `stopped loading after ${docs.length} documents`,
          );
        }
        break;
      }
      const paths: WalkedFile[] = [];
      while (paths.length < want) {
        const next = await walk.next();
        if (next.done) break;
        paths.push(next.value);
      }
      if (paths.length === 0) break;
      const settled = await Promise.allSettled(
        paths.map((file) => openRegular(file, rootReal, limits, warnOnce)),
      );
      const opened = settled.map((r) => (r.status === 'fulfilled' ? r.value : null));
      try {
        const failed = settled.find((r) => r.status === 'rejected');
        if (failed) throw failed.reason;
        // Reserve the byte budget in walk order before reading anything.
        const reserved: Array<{ handle: FileHandle; size: number; path: string }> = [];
        for (const file of opened) {
          if (!file) continue;
          if (totalBytes + file.size > limits.maxTotalBytes) {
            stopReason = limitHit(
              limits,
              'maxTotalBytes',
              `stopped loading after ${docs.length + reserved.length} documents`,
            );
            break;
          }
          totalBytes += file.size;
          reserved.push(file);
        }
        const bodies = await Promise.all(reserved.map((f) => readAtMost(f.handle, f.size)));
        for (const [i, body] of bodies.entries()) {
          const file = reserved[i];
          if (!file) continue;
          if (!body) {
            totalBytes -= file.size;
            warnOnce(`skipped "${file.path}": it grew while it was being read.`);
            continue;
          }
          const text = body.toString('utf8');
          // Invalid UTF-8 decodes to wider replacement characters; keep the budget exact.
          const bytes = Buffer.byteLength(text, 'utf8');
          totalBytes += bytes - file.size;
          if (totalBytes > limits.maxTotalBytes) {
            totalBytes -= bytes;
            stopReason ??= bytesHit();
            continue;
          }
          docs.push(text);
        }
      } finally {
        await Promise.all(opened.map((file) => file?.handle.close().catch(() => undefined)));
      }
    }
  } finally {
    await walk.return(undefined);
  }
  if (stopReason) warnOnce(stopReason);
  if (counters.entriesCapped) {
    warnOnce(limitHit(limits, 'maxEntries', 'stopped walking the directory tree'));
  }
  if (counters.depthCapped) {
    warnOnce(limitHit(limits, 'maxDepth', 'skipped deeper directories'));
  }
  return docs;
}

function parseMarkdownDoc(
  raw: string,
  frontmatterParser?: (rawFm: string) => {
    scope?: KnowledgeScope;
    metadata?: Record<string, unknown>;
  },
): ParsedDoc {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/u.exec(raw);
  if (!fmMatch) {
    return { text: raw.trim() };
  }
  const fmRaw = fmMatch[1] ?? '';
  const body = fmMatch[2] ?? '';
  const parsed = frontmatterParser?.(fmRaw) ?? parseSimpleYamlFrontmatter(fmRaw);
  return { text: body.trim(), scope: parsed.scope };
}

function parseSimpleYamlFrontmatter(raw: string): {
  scope?: KnowledgeScope;
  metadata?: Record<string, unknown>;
} {
  const scope: KnowledgeScope = {};
  for (const line of raw.split('\n')) {
    const m = /^(\w+):\s*(.+)$/u.exec(line.trim());
    if (!m) continue;
    const key = m[1];
    const value = m[2]?.trim();
    if (!key || value === undefined) continue;
    if (key === 'audience' || key === 'locale' || key === 'tenantId') {
      scope[key] = value;
    }
  }
  return { scope: Object.keys(scope).length > 0 ? scope : undefined };
}
