import { readFile } from 'node:fs/promises';
import { type CapabilityContract, isApiExposed } from '@plumbus/core';
import { resolveExposure } from '../manifest/resolve.js';
import type { ApiManifest, ApiManifestEntry, ApiManifestFinding } from '../manifest/types.js';
import { FixturePathEscapeError, resolveContainedFixturePath } from './fixture-path.js';

const FIXTURE_VALIDATION_CONCURRENCY = 16;

function indexManifestEntries(manifest: ApiManifest): Map<string, ApiManifestEntry> {
  const byCapability = new Map<string, ApiManifestEntry>();
  for (const entry of manifest.expose) {
    if (!byCapability.has(entry.capability)) {
      byCapability.set(entry.capability, entry);
    }
  }
  return byCapability;
}

interface FixtureCheckTask {
  slotIndex: number;
  cap: CapabilityContract;
  capabilityKey: string;
  operationId: string | undefined;
  resolvedPath: string;
}

export async function validateTestFixtures(
  capabilities: CapabilityContract[],
  appRoot: string,
  manifest?: ApiManifest,
): Promise<ApiManifestFinding[]> {
  const manifestEntries = manifest ? indexManifestEntries(manifest) : undefined;
  const slotFindings: (ApiManifestFinding | undefined)[] = [];
  const tasks: FixtureCheckTask[] = [];

  for (const cap of capabilities) {
    if (!isApiExposed(cap)) {
      continue;
    }

    const capabilityKey = `${cap.domain}.${cap.name}`;
    const entry = manifestEntries?.get(capabilityKey);
    const resolved = manifest ? resolveExposure(cap, entry) : cap.api;
    const fixture = resolved?.test?.safeReply?.fixture;
    if (!fixture) {
      continue;
    }

    const operationId = resolved?.operationId ?? cap.api?.operationId;
    const slotIndex = slotFindings.length;
    slotFindings.push(undefined);

    let resolvedPath: string;
    try {
      resolvedPath = resolveContainedFixturePath(appRoot, fixture);
    } catch (err) {
      const message =
        err instanceof FixturePathEscapeError ? err.message : 'Fixture path is not allowed';
      slotFindings[slotIndex] = {
        code: 'test.fixture-path-escape',
        message: `${message} for ${capabilityKey}`,
        capability: capabilityKey,
        operationId,
      };
      continue;
    }

    tasks.push({
      slotIndex,
      cap,
      capabilityKey,
      operationId,
      resolvedPath,
    });
  }

  if (tasks.length > 0) {
    let nextTaskIndex = 0;
    const workerCount = Math.min(FIXTURE_VALIDATION_CONCURRENCY, tasks.length);

    const runWorker = async (): Promise<void> => {
      while (nextTaskIndex < tasks.length) {
        const task = tasks[nextTaskIndex++];
        if (!task) {
          break;
        }
        try {
          const raw = await readFile(task.resolvedPath, 'utf8');
          const data = JSON.parse(raw) as unknown;
          const parsed = task.cap.output.safeParse(data);
          if (!parsed.success) {
            slotFindings[task.slotIndex] = {
              code: 'test.fixture-schema-mismatch',
              message: `Safe-reply fixture does not match output schema for ${task.capabilityKey}`,
              capability: task.capabilityKey,
              operationId: task.operationId,
            };
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          slotFindings[task.slotIndex] = {
            code: 'test.fixture-read-failed',
            message: `Could not read safe-reply fixture for ${task.capabilityKey}: ${message}`,
            capability: task.capabilityKey,
            operationId: task.operationId,
          };
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  }

  const findings: ApiManifestFinding[] = [];
  for (const finding of slotFindings) {
    if (finding !== undefined) {
      findings.push(finding);
    }
  }
  return findings;
}
