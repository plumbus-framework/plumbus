import { z } from 'zod';

/** One field-level input validation failure as an MCP tool result reports it. */
export interface McpValidationIssue {
  /** Location of the failing value in the tool arguments (Zod issue path). */
  path: (string | number)[];
  /** Zod issue code, e.g. `invalid_type`, `too_small`, `unrecognized_keys`. */
  code: string;
}

const zodIssueShape = z.object({
  path: z.array(z.union([z.string(), z.number()])),
  code: z.string(),
});

const zodIssuesSchema = z.array(zodIssueShape);

/**
 * Reduce Zod issues (or an executor validation error's `metadata.issues`) to path +
 * code only. Messages, received values and every other issue field are dropped, so a
 * tool result never echoes internal detail. Returns `undefined` when `issues` is not
 * an array of Zod-shaped issues.
 */
export function toMcpValidationIssues(issues: unknown): McpValidationIssue[] | undefined {
  const parsed = zodIssuesSchema.safeParse(issues);
  if (!parsed.success) return undefined;
  return parsed.data.map((issue) => ({ path: [...issue.path], code: issue.code }));
}
