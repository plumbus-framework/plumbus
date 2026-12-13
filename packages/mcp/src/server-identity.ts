import type { Implementation } from '@modelcontextprotocol/sdk/types.js';
import type { AuthContext } from '@plumbus/core';
import { createErrorService } from '@plumbus/core/errors';
import { z } from '@plumbus/core/zod';
import type { McpServerIdentity, McpServerInstructions } from './types.js';

const httpUrl = z.string().refine((value) => {
  if (!URL.canParse(value)) return false;
  const protocol = new URL(value).protocol;
  return protocol === 'http:' || protocol === 'https:';
}, 'must be an absolute http(s) URL');

const identitySchema = z
  .object({
    name: z.string().min(1).optional(),
    version: z.string().min(1).optional(),
    title: z.string().min(1).optional(),
    websiteUrl: httpUrl.optional(),
    icons: z
      .array(
        z
          .object({
            src: z.string().min(1),
            mimeType: z.string().min(1).optional(),
            sizes: z.array(z.string().min(1)).optional(),
          })
          .strict(),
      )
      .optional(),
    instructions: z
      .union([
        z.string(),
        z.custom<Exclude<McpServerInstructions, string>>((value) => typeof value === 'function', {
          message: 'must be a string or a function',
        }),
      ])
      .optional(),
  })
  .strict();

/** Validated identity, cached per input object (stateless HTTP builds a server per request). */
const validated = new WeakMap<McpServerIdentity, McpServerIdentity>();

/** Validate `config.server`; throws a structured validation error naming each bad field. */
export function validateMcpServerIdentity(
  identity: McpServerIdentity | undefined,
): McpServerIdentity {
  if (identity === undefined) return {};
  const cached = validated.get(identity);
  if (cached) return cached;
  const parsed = identitySchema.safeParse(identity);
  if (!parsed.success) {
    throw createErrorService().validation('Invalid MCP server identity (McpServerConfig.server)', {
      field: 'server',
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }
  const result = parsed.data as McpServerIdentity;
  validated.set(identity, result);
  return result;
}

/**
 * The `serverInfo` sent in `initialize`. Explicit `name` / `version` (the historical
 * `createMcpServer` options) win over the configured identity.
 */
export function buildServerInfo(
  identity: McpServerIdentity,
  overrides: { name?: string; version?: string },
  defaults: { name: string; version: string },
): Implementation {
  return {
    name: overrides.name ?? identity.name ?? defaults.name,
    version: overrides.version ?? identity.version ?? defaults.version,
    ...(identity.title !== undefined && { title: identity.title }),
    ...(identity.websiteUrl !== undefined && { websiteUrl: identity.websiteUrl }),
    ...(identity.icons !== undefined && {
      icons: identity.icons.map((icon) => ({
        ...icon,
        ...(icon.sizes && { sizes: [...icon.sizes] }),
      })),
    }),
  };
}

/** Static instructions (a string), or `undefined` when none or a per-caller function is set. */
export function staticInstructions(identity: McpServerIdentity): string | undefined {
  return typeof identity.instructions === 'string' ? identity.instructions : undefined;
}

/**
 * Resolve the instructions for one caller. A string is returned as is; a function is
 * called with `auth`. A function that throws, or returns anything but a string, yields
 * `undefined` (logged to stderr) so `initialize` never fails because of it.
 */
export async function resolveMcpServerInstructions(
  identity: McpServerIdentity,
  auth: AuthContext,
): Promise<string | undefined> {
  const { instructions } = identity;
  if (instructions === undefined || typeof instructions === 'string') return instructions;
  try {
    const value = await instructions(auth);
    if (value === undefined || typeof value === 'string') return value;
    console.error('[plumbus:mcp] server.instructions returned a non-string; sending none');
    return undefined;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[plumbus:mcp] server.instructions threw; sending no instructions: ${msg}`);
    return undefined;
  }
}
