/**
 * Emits voice CLI dist files that tsc -b cannot reliably refresh in this package
 * (TS5055 dist overwrite). Required for LiveKit child-process bootstrap:
 * dist/cli/voice-agent-bootstrap.js
 * and dist/ai/derive-ledger-usage.js (ledger usage mapper).
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const esbuildBin = join(packageRoot, 'node_modules', '.bin', 'esbuild');
const esbuildCmd = existsSync(esbuildBin) ? esbuildBin : 'esbuild';

const entries = [
  'src/cli/voice-worker-definitions.ts',
  'src/cli/voice-cli.ts',
  'src/cli/voice-build.ts',
  'src/runtime/resource-context.ts',
  'src/runtime/voice-runtime.ts',
  'src/cli/mcp-serve-context.ts',
  'src/cli/voice-serve-context.ts',
  'src/cli/voice-agent-bootstrap.ts',
  'src/cli/commands/voice.ts',
  'src/ai/derive-ledger-usage.ts',
];

const result = spawnSync(
  esbuildCmd,
  [
    ...entries,
    '--outbase=src',
    '--outdir=dist',
    '--format=esm',
    '--platform=node',
    '--packages=external',
  ],
  { cwd: packageRoot, stdio: 'inherit' },
);

if (result.status !== 0) {
  if (result.error) {
    console.error('build-voice-cli: failed to run esbuild:', result.error.message);
  }
  process.exit(result.status ?? 1);
}

const deriveDecl = spawnSync(
  'npx',
  [
    'tsc',
    'src/ai/derive-ledger-usage.ts',
    '--declaration',
    '--emitDeclarationOnly',
    '--outDir',
    'dist/ai',
    '--module',
    'nodenext',
    '--moduleResolution',
    'nodenext',
    '--target',
    'ES2022',
    '--skipLibCheck',
    '--strict',
  ],
  { cwd: packageRoot, stdio: 'inherit' },
);

if (deriveDecl.status !== 0) {
  if (deriveDecl.error) {
    console.error('build-voice-cli: failed to emit derive-ledger-usage declarations:', deriveDecl.error.message);
  }
  process.exit(deriveDecl.status ?? 1);
}
