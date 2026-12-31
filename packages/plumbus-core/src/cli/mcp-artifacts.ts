import * as path from 'node:path';
import { CapabilityRegistry } from '../execution/index.js';
import { buildMcpManifest, isMcpExposed, renderSkillFile } from '../mcp/index.js';
import type { CapabilityContract } from '../types/capability.js';
import { assertPathSegment } from './scaffold-validation.js';
import { type GeneratedFile, writeGeneratedFiles } from './scaffold-write.js';
import { toKebabCase } from './utils.js';

export function collectMcpTools(capabilities: CapabilityContract[]) {
  const registry = new CapabilityRegistry();
  registry.registerAll(capabilities.filter(isMcpExposed));
  return { registry, manifest: buildMcpManifest(registry) };
}

export function generateMcpArtifacts(capabilities: CapabilityContract[]): GeneratedFile[] {
  const { registry, manifest } = collectMcpTools(capabilities);
  const generated = [{ path: 'mcp-manifest.json', content: JSON.stringify(manifest, null, 2) }];
  for (const cap of registry.getAll()) {
    assertPathSegment(cap.domain);
    assertPathSegment(cap.name);
    const skillPath = path.join('skills', cap.domain, `${toKebabCase(cap.name)}.md`);
    generated.push({ path: skillPath, content: renderSkillFile(cap) });
  }
  return generated;
}

export function writeMcpArtifacts(outputDir: string, capabilities: CapabilityContract[]): string[] {
  const files = generateMcpArtifacts(capabilities);
  writeGeneratedFiles(outputDir, files);
  return files.map((file) => file.path);
}
