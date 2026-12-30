import * as fs from 'node:fs';
import * as path from 'node:path';
import { createErrorService } from '../errors/index.js';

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
