/** One field-level input validation failure as an MCP tool result reports it. */
export interface McpValidationIssue {
  /** Location of the failing value in the tool arguments (Zod issue path). */
  path: (string | number)[];
  /** Zod issue code, e.g. `invalid_type`, `too_small`, `unrecognized_keys`. */
  code: string;
}

function isIssueObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !(value instanceof Map) &&
    !(value instanceof Set) &&
    !(value instanceof Promise)
  );
}

/**
 * Reduce Zod issues (or an executor validation error's `metadata.issues`) to path +
 * code only. Messages, received values and every other issue field are dropped, so a
 * tool result never echoes internal detail. Returns `undefined` when `issues` is not
 * an array of Zod-shaped issues.
 */
export function toMcpValidationIssues(issues: unknown): McpValidationIssue[] | undefined {
  if (!Array.isArray(issues)) return undefined;
  const result = new Array<McpValidationIssue>(issues.length);
  for (let i = 0; i < issues.length; i += 1) {
    const item = issues[i];
    if (!isIssueObject(item)) return undefined;
    const code = item.code;
    const rawPath = item.path;
    if (typeof code !== 'string' || !Array.isArray(rawPath)) return undefined;
    const path = new Array<string | number>(rawPath.length);
    for (let j = 0; j < rawPath.length; j += 1) {
      const segment = rawPath[j];
      if (typeof segment !== 'string' && (typeof segment !== 'number' || Number.isNaN(segment))) {
        return undefined;
      }
      path[j] = segment;
    }
    result[i] = { path, code };
  }
  return result;
}
