import * as path from 'node:path';
import { createErrorService } from '../errors/index.js';
import { assertNoSymlinkPath } from './symlink-guard.js';

export { assertNoSymlinkPath };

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
