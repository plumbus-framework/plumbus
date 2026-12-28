/** A module under `app/` that could not be imported, so its exports are missing. */
export interface DiscoveryFailure {
  /** What the directory holds: `capability`, `entity`, `flow`, … */
  kind: string;
  /** Path of the module, relative to its directory (`app/capabilities`, …). */
  file: string;
  /** Class of the error the import threw (`SyntaxError`, `Error`, …). */
  errorName: string;
  /** `error.code`, when it has one (`ERR_MODULE_NOT_FOUND`, …). */
  errorCode?: string;
  /** Where it was thrown or could not be parsed: `file:line` or `file:line:column`. */
  at?: string;
  /**
   * The error message, only with `PLUMBUS_DISCOVERY_ERROR_DETAILS=true`. Any message can quote
   * a secret: the module's own, and the loader's, which repeats the specifier it was given.
   */
  message?: string;
}

const MAX_MESSAGE_LENGTH = 500;

/** Set to `true` to see error messages. For development: they can contain secrets. */
export const DISCOVERY_ERROR_DETAILS_ENV = 'PLUMBUS_DISCOVERY_ERROR_DETAILS';

/** Codes that say what is wrong. Any other could be data of the module's own. */
const KNOWN_CODES = new Set([
  'ERR_MODULE_NOT_FOUND',
  'MODULE_NOT_FOUND',
  'ERR_PACKAGE_PATH_NOT_EXPORTED',
  'ERR_UNSUPPORTED_DIR_IMPORT',
  'ERR_UNKNOWN_FILE_EXTENSION',
  'ERR_REQUIRE_ESM',
  'ERR_REQUIRE_CYCLE_MODULE',
  'ERR_INVALID_URL',
  'ERR_INVALID_ARG_TYPE',
  'ERR_INVALID_ARG_VALUE',
  'ENOENT',
  'EACCES',
  'ECONNREFUSED',
]);

const STACK_FRAME = /^\s+at (?:.*\()?((?:file:\/\/)?\/[^()]+?:\d+:\d+)\)?$/;
const PARSE_POSITION = /^((?:file:\/\/)?\/\S+:\d+)$/;

/** The position in a stack, taken only from lines of that exact form: never from the message. */
function positionOf(error: Error): string | undefined {
  // A module can be imported with a query, which is data: only its path and position are kept.
  return rawPositionOf(error)?.replace(/[?#].*?((?::\d+){1,2})$/, '$1');
}

function rawPositionOf(error: Error): string | undefined {
  const lines = (error.stack ?? '').split('\n');
  // A syntax error starts with the position, before the message.
  const parsed = PARSE_POSITION.exec(lines[0] ?? '')?.[1];
  if (parsed !== undefined) return parsed;
  const messageLines = error.message.split('\n').length;
  for (const line of lines.slice(messageLines)) {
    const frame = STACK_FRAME.exec(line)?.[1];
    if (frame !== undefined) return frame;
  }
  return undefined;
}

/** Describe a failed import without repeating anything the module may have read. */
export function describeDiscoveryFailure(
  kind: string,
  file: string,
  error: unknown,
): DiscoveryFailure {
  if (!(error instanceof Error)) return { kind, file, errorName: typeof error };
  const rawCode = (error as { code?: unknown }).code;
  const errorCode = typeof rawCode === 'string' && KNOWN_CODES.has(rawCode) ? rawCode : undefined;
  const at = positionOf(error);
  return {
    kind,
    file,
    errorName: error.constructor.name,
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(at !== undefined ? { at } : {}),
    ...(process.env[DISCOVERY_ERROR_DETAILS_ENV]?.trim().toLowerCase() === 'true'
      ? { message: error.message.slice(0, MAX_MESSAGE_LENGTH) }
      : {}),
  };
}

/** One line for a log: what was skipped, and why. */
export function formatDiscoveryFailure(failure: DiscoveryFailure): string {
  const code = failure.errorCode !== undefined ? ` [${failure.errorCode}]` : '';
  const at = failure.at !== undefined ? ` at ${failure.at}` : '';
  const reason =
    failure.message !== undefined
      ? `: ${failure.message}`
      : ` (message withheld, it can contain secrets; ${DISCOVERY_ERROR_DETAILS_ENV}=true shows it)`;
  return `Unable to load ${failure.kind} module "${failure.file}"; it is skipped and everything it exports is missing. ${failure.errorName}${code}${at}${reason}`;
}
