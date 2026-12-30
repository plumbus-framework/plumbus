// ── Shared scaffold file writers (ui nextjs + browser-extension) ──

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createErrorService } from '../errors/index.js';
import {
  assertNoSymlinkPath,
  assertPathWithinRoot,
  resolveGeneratedPath,
} from './scaffold-validation.js';
import { writeFile } from './utils.js';

export interface GeneratedFile {
  path: string;
  content: string;
}

export interface ScaffoldWriteResult {
  written: string[];
  skipped: string[];
  overwritten: string[];
}

function ensureSafeDir(dir: string, absRoot: string, verifiedDirs: Set<string>): void {
  if (verifiedDirs.has(dir)) return;

  if (!verifiedDirs.has(absRoot)) {
    if (!fs.existsSync(absRoot)) {
      fs.mkdirSync(absRoot, { recursive: true });
    }
    verifiedDirs.add(absRoot);
  }

  const relDir = path.relative(absRoot, dir);
  if (!relDir) return;

  let current = absRoot;
  for (const segment of relDir.split(path.sep)) {
    current = path.join(current, segment);
    if (verifiedDirs.has(current)) continue;
    try {
      if (fs.lstatSync(current).isSymbolicLink()) {
        throw createErrorService().validation('Generated writes cannot follow symlinks');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        try {
          fs.mkdirSync(current);
        } catch (mkdirErr) {
          if (
            (mkdirErr as NodeJS.ErrnoException).code !== 'EEXIST' ||
            fs.lstatSync(current).isSymbolicLink()
          ) {
            throw mkdirErr;
          }
        }
      } else {
        throw error;
      }
    }
    verifiedDirs.add(current);
  }
}

function isFileContentIdentical(filePath: string, contentBuf: Buffer): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }

  if (stat.isSymbolicLink()) {
    throw createErrorService().validation('Generated writes cannot follow symlinks');
  }
  if (!stat.isFile()) {
    return false;
  }
  if (stat.size !== contentBuf.byteLength) {
    return false;
  }
  if (contentBuf.byteLength === 0) {
    return true;
  }

  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    return fs.readFileSync(fd).equals(contentBuf);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Write generated contract files, skipping disk writes when an existing file
 * is already byte-identical (preserving mtime and avoiding watcher churn).
 */
export function writeGeneratedFiles(outputRoot: string, files: GeneratedFile[]): string[] {
  if (files.length === 0) return [];

  const absRoot = path.resolve(outputRoot);
  let rootChecked = false;
  const verifiedDirs = new Set<string>();
  const written: string[] = [];

  for (const file of files) {
    const fullPath = assertPathWithinRoot(absRoot, file.path);
    if (!rootChecked) {
      assertNoSymlinkPath(absRoot);
      rootChecked = true;
    }
    ensureSafeDir(path.dirname(fullPath), absRoot, verifiedDirs);

    const contentBuf = Buffer.from(file.content, 'utf8');
    if (!isFileContentIdentical(fullPath, contentBuf)) {
      const descriptor = fs.openSync(
        fullPath,
        fs.constants.O_WRONLY |
          fs.constants.O_CREAT |
          fs.constants.O_NOFOLLOW |
          fs.constants.O_TRUNC,
      );
      try {
        fs.writeFileSync(descriptor, contentBuf);
      } finally {
        fs.closeSync(descriptor);
      }
    }
    written.push(path.join(outputRoot, file.path));
  }
  return written;
}

/**
 * Write scaffold/template files with overwrite protection.
 * Files that already exist on disk are skipped unless `force` is true.
 */
export function writeScaffoldFiles(
  outputRoot: string,
  files: GeneratedFile[],
  force?: boolean,
): ScaffoldWriteResult {
  const written: string[] = [];
  const skipped: string[] = [];
  const overwritten: string[] = [];
  const verifiedDirs = new Set<string>();

  for (const file of files) {
    const fullPath = resolveGeneratedPath(outputRoot, file.path, verifiedDirs);
    const existed = fs.existsSync(fullPath);
    if (!force && existed) {
      skipped.push(path.join(outputRoot, file.path));
    } else {
      try {
        writeFile(fullPath, file.content, {
          exclusive: !force,
          verifiedDirs,
          skipSymlinkCheck: true,
        });
      } catch (error) {
        if (!force && (error as NodeJS.ErrnoException).code === 'EEXIST') {
          skipped.push(fullPath);
          continue;
        }
        throw error;
      }
      const rel = path.join(outputRoot, file.path);
      written.push(rel);
      if (existed && force) {
        overwritten.push(rel);
      }
    }
  }

  return { written, skipped, overwritten };
}
