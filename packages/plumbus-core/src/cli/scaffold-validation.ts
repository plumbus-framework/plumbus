import * as fs from 'node:fs';
import * as path from 'node:path';
import { createErrorService } from '../errors/index.js';

const SCAFFOLD_NAME_RE = /^[A-Za-z][A-Za-z0-9]*(?:[ _-][A-Za-z0-9]+)*$/;
const PATH_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export function assertScaffoldName(name: string): void {
  if (typeof name !== 'string' || !SCAFFOLD_NAME_RE.test(name)) {
    throw createErrorService().validation(
      'Invalid scaffold name: use letters, numbers, spaces, hyphens, or underscores',
    );
  }
}

export function assertPathSegment(value: string): void {
  if (typeof value !== 'string' || !PATH_SEGMENT_RE.test(value) || value.includes('..')) {
    throw createErrorService().validation('Invalid generated path segment');
  }
}

/** Reject existing symlinks, including dangling links, anywhere on a write path. */
export function assertNoSymlinkPath(target: string): void {
  const absolute = path.resolve(target);
  const root = path.parse(absolute).root;
  let current = root;
  for (const part of absolute.slice(root.length).split(path.sep)) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink())
        throw createErrorService().validation('Generated writes cannot follow symlinks');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

/**
 * Validate that `filePath` is relative and stays strictly within `absRoot` without
 * checking symlinks (callers verify symlinks separately or via `resolveGeneratedPath`).
 */
export function assertPathWithinRoot(absRoot: string, filePath: string): string {
  const components = filePath.replaceAll('\\', '/').split('/');
  if (
    path.isAbsolute(filePath) ||
    path.win32.isAbsolute(filePath) ||
    components.includes('..') ||
    filePath.includes('\0')
  ) {
    throw createErrorService().validation('Generated path must stay within its output directory');
  }
  const resolved = path.resolve(absRoot, filePath);
  const relative = path.relative(absRoot, resolved);
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw createErrorService().validation('Generated path must stay within its output directory');
  }
  return resolved;
}

export function resolveGeneratedPath(outputRoot: string, filePath: string): string {
  const resolved = assertPathWithinRoot(path.resolve(outputRoot), filePath);
  assertNoSymlinkPath(resolved);
  return resolved;
}
