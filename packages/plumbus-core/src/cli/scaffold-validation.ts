import * as fs from 'node:fs';
import * as path from 'node:path';
import { createErrorService } from '../errors/index.js';

const SCAFFOLD_NAME_REGEX = /^[A-Za-z][A-Za-z0-9]*(?:[ _-][A-Za-z0-9]+)*$/;
const PATH_SEGMENT_REGEX = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export function assertScaffoldName(name: string): void {
  if (typeof name !== 'string' || !SCAFFOLD_NAME_REGEX.test(name)) {
    throw createErrorService().validation(
      'Invalid scaffold name: use letters, numbers, spaces, hyphens, or underscores',
    );
  }
}

export function assertPathSegment(value: string): void {
  if (typeof value !== 'string' || !PATH_SEGMENT_REGEX.test(value) || value.includes('..')) {
    throw createErrorService().validation('Invalid generated path segment');
  }
}

/**
 * Reject existing symlinks, including dangling links, anywhere on a write path.
 * When `verifiedDirs` is supplied (scoped to a single generation pass), already-verified
 * existing ancestor directories are not re-statted, while any uncached ancestor directory
 * and the target path itself are always checked with `lstatSync`.
 */
export function assertNoSymlinkPath(target: string, verifiedDirs?: Set<string>): void {
  const absolute = path.resolve(target);
  const dir = path.dirname(absolute);

  if (!verifiedDirs?.has(dir)) {
    const root = path.parse(dir).root;
    let current = root;
    const parts = dir.slice(root.length).split(path.sep);
    for (const part of parts) {
      if (!part) continue;
      current = path.join(current, part);
      if (verifiedDirs?.has(current)) continue;
      try {
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink()) {
          throw createErrorService().validation('Generated writes cannot follow symlinks');
        }
        if (verifiedDirs && stat.isDirectory()) {
          verifiedDirs.add(current);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        break;
      }
    }
  }

  if (absolute !== dir) {
    try {
      if (fs.lstatSync(absolute).isSymbolicLink()) {
        throw createErrorService().validation('Generated writes cannot follow symlinks');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

export function resolveGeneratedPath(
  outputRoot: string,
  filePath: string,
  verifiedDirs?: Set<string>,
): string {
  const components = filePath.replaceAll('\\', '/').split('/');
  if (
    path.isAbsolute(filePath) ||
    path.win32.isAbsolute(filePath) ||
    components.includes('..') ||
    filePath.includes('\0')
  ) {
    throw createErrorService().validation('Generated path must stay within its output directory');
  }
  const resolved = path.resolve(outputRoot, filePath);
  const relative = path.relative(path.resolve(outputRoot), resolved);
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  )
    throw createErrorService().validation('Generated path must stay within its output directory');
  assertNoSymlinkPath(resolved, verifiedDirs);
  return resolved;
}
