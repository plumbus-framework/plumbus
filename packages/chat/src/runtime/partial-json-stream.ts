/**
 * Incremental partial-JSON parser and structured text delta streamer for
 * `@plumbus/chat`. Enables token-level `message.delta` streaming from
 * structured JSON outputs without exposing raw JSON syntax to clients.
 */
import type { ChatDefinition, ChatStreamDeltasConfig } from '../types/chat.js';

/**
 * Strip a trailing incomplete escape sequence from an unclosed JSON string
 * fragment so closing it with `"` produces valid JSON.
 */
function trimTrailingIncompleteEscape(fragment: string): string {
  // Partial \uXXXX escape at the end of the buffer (1 to 4 hex digits missing).
  const unicodeMatch = /\\u[0-9a-fA-F]{0,3}$/.exec(fragment);
  if (unicodeMatch) {
    // Only strip when the backslash itself is unescaped (odd run of backslashes).
    let slashes = 0;
    for (let i = unicodeMatch.index; i >= 0 && fragment[i] === '\\'; i--) {
      slashes++;
    }
    if (slashes % 2 === 1) {
      return fragment.slice(0, unicodeMatch.index);
    }
  }
  // Trailing lone backslash (odd count of consecutive backslashes at end).
  let trailingSlashes = 0;
  for (let i = fragment.length - 1; i >= 0 && fragment[i] === '\\'; i--) {
    trailingSlashes++;
  }
  if (trailingSlashes % 2 === 1) {
    return fragment.slice(0, -1);
  }
  return fragment;
}

/**
 * Attempt to parse a possibly-incomplete JSON object/array prefix into a
 * JavaScript value by closing open strings and container stacks and dropping
 * incomplete trailing object keys, colons, commas, or literals.
 *
 * Returns `undefined` when the prefix cannot be repaired into valid JSON yet.
 */
export function parsePartialJson(raw: string): unknown {
  const trimmed = raw.trimStart();
  if (trimmed.length === 0) return undefined;

  // Fast path: already complete JSON.
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to best-effort prefix repair.
  }

  const stack: Array<'{' | '['> = [];
  let inString = false;
  let escaped = false;
  let stringStart = -1;
  // Track the start index of the current object key (or comma before it) so an
  // incomplete `"key"` / `"key":` / `"key": <partial>` entry can be dropped cleanly.
  let out = '';

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i] ?? '';
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
        stringStart = -1;
      }
      out += ch;
      continue;
    }

    if (ch === '"') {
      inString = true;
      stringStart = out.length;
      out += ch;
    } else if (ch === '{' || ch === '[') {
      stack.push(ch);
      out += ch;
    } else if (ch === '}' || ch === ']') {
      stack.pop();
      out += ch;
    } else {
      out += ch;
    }
  }

  // If we ended mid-string, decide whether that string is an object key or a value.
  if (inString && stringStart >= 0) {
    const beforeString = out.slice(0, stringStart).trimEnd();
    const prevChar = beforeString[beforeString.length - 1];
    const top = stack[stack.length - 1];
    const isObjectKey = top === '{' && (prevChar === '{' || prevChar === ',');
    if (isObjectKey) {
      // Drop the incomplete key (and its preceding comma, if any).
      out = prevChar === ',' ? beforeString.slice(0, -1) : beforeString;
    } else {
      out = `${trimTrailingIncompleteEscape(out)}"`;
    }
  }

  // Clean trailing incomplete syntax outside strings:
  // - partial boolean/null/number literal at the end (e.g. `tru`, `12.`, `1e+`, `-`)
  // - dangling `"key":` with no value
  // - trailing comma
  let candidate = out.trimEnd();
  for (let pass = 0; pass < 4; pass++) {
    const prev = candidate;
    // Strip trailing partial literal (identifier prefix or incomplete number) after `:` or `,` or `[`.
    const partialLit =
      /([:,[])\s*(?:true|false|null|[a-zA-Z]+|-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d*)?|-)$/.exec(
        candidate,
      );
    if (partialLit) {
      const matchedVal = candidate.slice((partialLit.index ?? 0) + 1).trim();
      const isCompleteJsonPrimitive =
        matchedVal === 'true' ||
        matchedVal === 'false' ||
        matchedVal === 'null' ||
        /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(matchedVal);
      if (!isCompleteJsonPrimitive) {
        candidate = candidate.slice(0, (partialLit.index ?? 0) + 1).trimEnd();
      }
    }
    // Strip dangling `"key":` with no value inside an object.
    const danglingKey = /(?:,\s*)?"(?:[^"\\]|\\.)*"\s*:\s*$/.exec(candidate);
    if (danglingKey) {
      candidate = candidate.slice(0, danglingKey.index).trimEnd();
    }
    // Strip trailing comma.
    if (candidate.endsWith(',')) {
      candidate = candidate.slice(0, -1).trimEnd();
    }
    if (candidate === prev) break;
  }

  // Close all open containers in LIFO order.
  for (let i = stack.length - 1; i >= 0; i--) {
    candidate += stack[i] === '{' ? '}' : ']';
  }

  try {
    return JSON.parse(candidate);
  } catch {
    return undefined;
  }
}

export interface StructuredTextStreamer {
  /** Feed a raw JSON stream chunk; returns the new monotonic prose suffix (or `''`). */
  push(chunk: string): string;
  /** All prose emitted so far across previous `push` calls. */
  emitted(): string;
}

/**
 * Create a structured-output text streamer for a chat definition when
 * `chat.streamDeltas` is enabled. Returns `null` when incremental delta
 * streaming is not enabled on the chat.
 */
export function createStructuredTextStreamer(
  chat: Pick<ChatDefinition, 'streamDeltas' | 'answerOf'>,
): StructuredTextStreamer | null {
  const cfg = chat.streamDeltas;
  if (!cfg) return null;
  const opts: ChatStreamDeltasConfig = cfg === true ? {} : cfg;

  let rawBuffer = '';
  let emittedText = '';
  let gateOpened = false;

  const extract = (partial: unknown): string | null => {
    if (opts.extractText) {
      try {
        return opts.extractText(partial);
      } catch {
        return null;
      }
    }
    if (chat.answerOf) {
      try {
        const text = chat.answerOf(partial);
        return typeof text === 'string' ? text : null;
      } catch {
        return null;
      }
    }
    if (partial !== null && typeof partial === 'object') {
      const answer = (partial as { answer?: unknown }).answer;
      return typeof answer === 'string' ? answer : null;
    }
    return null;
  };

  return {
    push(chunk: string): string {
      if (!chunk) return '';
      rawBuffer += chunk;
      const partial = parsePartialJson(rawBuffer);
      if (partial === undefined || partial === null || typeof partial !== 'object') {
        return '';
      }
      if (!gateOpened) {
        if (opts.gate) {
          let allowed = false;
          try {
            allowed = opts.gate(partial) === true;
          } catch {
            allowed = false;
          }
          if (!allowed) return '';
        }
        gateOpened = true;
      }
      const next = extract(partial);
      if (next === null || next.length <= emittedText.length) return '';
      if (!next.startsWith(emittedText)) return '';
      const delta = next.slice(emittedText.length);
      emittedText = next;
      return delta;
    },
    emitted(): string {
      return emittedText;
    },
  };
}
