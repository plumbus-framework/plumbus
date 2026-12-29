import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';

export async function appWithServer(source: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'plumbus-load-extensions-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'app'));
  await writeFile(join(root, 'app', 'server.js'), source);
  return root;
}
