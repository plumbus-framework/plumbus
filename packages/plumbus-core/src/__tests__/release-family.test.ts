import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const repositoryRoot = new URL('../../../../', import.meta.url);

function readManifest(name: string): {
  version: string;
  peerDependencies: Record<string, string>;
} {
  return JSON.parse(readFileSync(new URL(`packages/${name}/package.json`, repositoryRoot), 'utf8'));
}

describe('packages integrated into the core 0.9 family', () => {
  it.each([
    'ai-decision-openai',
    'payments',
    'payments-stripe',
  ])('%s requires the beta core family and stays outside legacy release ranges', (name) => {
    const manifest = readManifest(name);
    expect(manifest.version).toMatch(/^0\.4\.0-beta\.\d+$/);
    // Any 0.9 beta floor: a package that needs a later beta (zod 4 is core beta.6) raises it.
    expect(manifest.peerDependencies['@plumbus/core']).toMatch(/^>=0\.9\.0-beta\.\d+ <0\.10\.0$/);
  });

  it('the Stripe provider requires the matching payments family', () => {
    expect(readManifest('payments-stripe').peerDependencies['@plumbus/payments']).toBe(
      '>=0.4.0-beta.0 <0.5.0',
    );
  });

  it('every publication uses the branch-selected npm dist-tag', () => {
    const workflow = readFileSync(new URL('.github/workflows/publish.yml', repositoryRoot), 'utf8');
    const publishCommands = workflow.split('\n').filter((line) => /^\s+pnpm publish\s/.test(line));
    expect(publishCommands.length).toBeGreaterThan(0);
    for (const command of publishCommands) {
      expect(command).toContain('--tag "$DIST_TAG"');
    }
    for (const name of ['ai-decision-openai', 'payments', 'payments-stripe', 'storage']) {
      expect(workflow).toContain(`working-directory: packages/${name}\n`);
    }
  });
});
