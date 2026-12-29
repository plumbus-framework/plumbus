import * as fs from 'node:fs';
import * as path from 'node:path';
import { createErrorService } from '../errors/index.js';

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
