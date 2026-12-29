import * as path from 'node:path';
import { CapabilityRegistry } from '../execution/index.js';
import { buildMcpManifest, isMcpExposed, renderSkillFile } from '../mcp/index.js';
import type { CapabilityContract } from '../types/capability.js';
import { assertPathSegment, resolveGeneratedPath } from './scaffold-validation.js';
import { toKebabCase, writeFile } from './utils.js';

export function collectMcpTools(capabilities: CapabilityContract[]) {
  const registry = new CapabilityRegistry();
  registry.registerAll(capabilities.filter(isMcpExposed));
  return { registry, manifest: buildMcpManifest(registry) };
}

export function writeMcpArtifacts(outputDir: string, capabilities: CapabilityContract[]): string[] {
  const { registry, manifest } = collectMcpTools(capabilities);
  writeFile(path.join(outputDir, 'mcp-manifest.json'), JSON.stringify(manifest, null, 2));
  const generated = ['mcp-manifest.json'];
  for (const cap of registry.getAll()) {
    assertPathSegment(cap.domain);
    assertPathSegment(cap.name);
    const skillPath = path.join('skills', cap.domain, `${toKebabCase(cap.name)}.md`);
    writeFile(resolveGeneratedPath(outputDir, skillPath), renderSkillFile(cap));
    generated.push(skillPath);
  }
  return generated;
}
