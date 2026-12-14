/**
 * Incremental partial-JSON parser and structured text delta streamer for
 * `@plumbus/chat`. Enables token-level `message.delta` streaming from
 * structured JSON outputs without exposing raw JSON syntax to clients.
 */
import type { ChatDefinition, ChatStreamDeltasConfig } from '../types/chat.js';

/**
 * Return the end index of `fragment` with any trailing incomplete escape sequence
 * (`\` or `\uXXX`) excluded so closing the string with `"` produces valid JSON.
 */
function safeStringEndIndex(fragment: string, start: number, end: number): number {
  if (end <= start) return end;
  // Count trailing backslashes at `end - 1`.
  let trailingSlashes = 0;
  for (let i = end - 1; i >= start && fragment.charCodeAt(i) === 92 /* \\ */; i--) {
    trailingSlashes++;
  }
  if (trailingSlashes % 2 === 1) {
    return end - 1;
  }
  // Check for partial \uXXXX escape (1 to 4 hex digits missing) within the last 5 chars.
  const lookbackStart = Math.max(start, end - 5);
  for (let i = end - 1; i >= lookbackStart; i--) {
    if (
      fragment.charCodeAt(i) === 92 /* \\ */ &&
      i + 1 < end &&
      fragment.charCodeAt(i + 1) === 117 /* u */
    ) {
      let hexCount = 0;
      let allHex = true;
      for (let j = i + 2; j < end; j++) {
        const c = fragment.charCodeAt(j);
        const isHex = (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
        if (!isHex) {
          allHex = false;
          break;
        }
        hexCount++;
      }
      if (allHex && hexCount < 4) {
        // Only strip when the backslash itself is unescaped (odd run of backslashes).
        let slashes = 0;
        for (let k = i; k >= start && fragment.charCodeAt(k) === 92; k--) {
          slashes++;
        }
        if (slashes % 2 === 1) {
          return i;
        }
      }
      break;
    }
  }
  return end;
}

function isWhitespaceCode(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13;
}

function trimEndIndex(str: string, end: number): number {
  let i = end;
  while (i > 0 && isWhitespaceCode(str.charCodeAt(i - 1))) {
    i--;
  }
  return i;
}

const COMPLETE_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const PARTIAL_LIT_TAIL_RE =
  /([:,[])\s*(?:true|false|null|[a-zA-Z]+|-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d*)?|-)$/;
const DANGLING_KEY_TAIL_RE = /(?:,\s*)?"(?:[^"\\]|\\.)*"\s*:\s*$/;

interface LexerState {
  stack: Array<'{' | '['>;
  inString: boolean;
  escaped: boolean;
  stringStart: number;
  cursor: number;
}

function createLexerState(): LexerState {
  return {
    stack: [],
    inString: false,
    escaped: false,
    stringStart: -1,
    cursor: 0,
  };
}

function advanceLexer(raw: string, state: LexerState): void {
  const len = raw.length;
  let { inString, escaped, stringStart, cursor } = state;
  const { stack } = state;
  for (; cursor < len; cursor++) {
    const ch = raw.charCodeAt(cursor);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === 92 /* \\ */) {
        escaped = true;
      } else if (ch === 34 /* " */) {
        inString = false;
        stringStart = -1;
      }
      continue;
    }
    if (ch === 34 /* " */) {
      inString = true;
      stringStart = cursor;
    } else if (ch === 123 /* { */) {
      stack.push('{');
    } else if (ch === 91 /* [ */) {
      stack.push('[');
    } else if (ch === 125 /* } */ || ch === 93 /* ] */) {
      stack.pop();
    }
  }
  state.inString = inString;
  state.escaped = escaped;
  state.stringStart = stringStart;
  state.cursor = cursor;
}

/**
 * Repair a JSON prefix using its current lexer state and parse it into a JS value.
 * Operates only on the tail when stripping incomplete keys/literals/commas so
 * scanning stays bounded instead of re-walking the entire buffer.
 */
function repairAndParse(raw: string, startOffset: number, state: LexerState): unknown {
  const len = raw.length;
  if (startOffset >= len) return undefined;

  // Fast path: balanced containers and not inside a string — might be complete JSON.
  if (!state.inString && state.stack.length === 0) {
    try {
      return JSON.parse(startOffset === 0 ? raw : raw.slice(startOffset));
    } catch {
      // Fall through to best-effort prefix repair.
    }
  }

  let end = len;
  let closeQuote = false;

  // If we ended mid-string, decide whether that string is an object key or a value.
  if (state.inString && state.stringStart >= startOffset) {
    const beforeEnd = trimEndIndex(raw, state.stringStart);
    const prevCode = beforeEnd > startOffset ? raw.charCodeAt(beforeEnd - 1) : -1;
    const top = state.stack[state.stack.length - 1];
    const isObjectKey = top === '{' && (prevCode === 123 /* { */ || prevCode === 44) /* , */;
    if (isObjectKey) {
      // Drop the incomplete key (and its preceding comma, if any).
      end = prevCode === 44 ? beforeEnd - 1 : beforeEnd;
    } else {
      end = safeStringEndIndex(raw, state.stringStart + 1, len);
      closeQuote = true;
    }
  }

  let candidate: string;
  if (closeQuote) {
    candidate = `${raw.slice(startOffset, end)}"`;
  } else {
    // Clean trailing incomplete syntax outside strings on the tail only.
    end = trimEndIndex(raw, end);
    for (let pass = 0; pass < 4; pass++) {
      const prevEnd = end;
      // Strip trailing comma quickly without regex.
      if (end > startOffset && raw.charCodeAt(end - 1) === 44 /* , */) {
        end = trimEndIndex(raw, end - 1);
      }
      // Inspect a bounded tail window for partial primitives (at most ~64 chars).
      const litWindowStart = Math.max(startOffset, end - 64);
      const litTail = raw.slice(litWindowStart, end);
      const partialLit = PARTIAL_LIT_TAIL_RE.exec(litTail);
      if (partialLit) {
        const matchedVal = litTail.slice(partialLit.index + 1).trim();
        const isCompleteJsonPrimitive =
          matchedVal === 'true' ||
          matchedVal === 'false' ||
          matchedVal === 'null' ||
          COMPLETE_NUMBER_RE.test(matchedVal);
        if (!isCompleteJsonPrimitive) {
          end = trimEndIndex(raw, litWindowStart + partialLit.index + 1);
        }
      }
      // Strip dangling `"key":` with no value inside an object (scan backwards from `:`).
      if (end > startOffset && raw.charCodeAt(end - 1) === 58 /* : */) {
        // Find matching opening quote of the key backwards (handles arbitrarily long keys safely).
        const keyEnd = trimEndIndex(raw, end - 1);
        if (keyEnd > startOffset && raw.charCodeAt(keyEnd - 1) === 34 /* " */) {
          // Walk backwards to the unescaped opening quote of the key string.
          let keyStart = keyEnd - 2;
          while (keyStart >= startOffset) {
            if (raw.charCodeAt(keyStart) === 34 /* " */) {
              let slashes = 0;
              for (let s = keyStart - 1; s >= startOffset && raw.charCodeAt(s) === 92; s--) {
                slashes++;
              }
              if (slashes % 2 === 0) break;
            }
            keyStart--;
          }
          if (keyStart >= startOffset && raw.charCodeAt(keyStart) === 34) {
            const beforeKey = trimEndIndex(raw, keyStart);
            end =
              beforeKey > startOffset && raw.charCodeAt(beforeKey - 1) === 44 /* , */
                ? trimEndIndex(raw, beforeKey - 1)
                : beforeKey;
          }
        } else {
          // Fallback regex on bounded tail if malformed spacing exists.
          const keyWindowStart = Math.max(startOffset, end - 256);
          const keyTail = raw.slice(keyWindowStart, end);
          const danglingKey = DANGLING_KEY_TAIL_RE.exec(keyTail);
          if (danglingKey) {
            end = trimEndIndex(raw, keyWindowStart + danglingKey.index);
          }
        }
      }
      if (end > startOffset && raw.charCodeAt(end - 1) === 44 /* , */) {
        end = trimEndIndex(raw, end - 1);
      }
      if (end === prevEnd) break;
    }
    candidate = raw.slice(startOffset, end);
  }

  // Close all open containers in LIFO order.
  if (state.stack.length > 0) {
    let closers = '';
    for (let i = state.stack.length - 1; i >= 0; i--) {
      closers += state.stack[i] === '{' ? '}' : ']';
    }
    candidate += closers;
  }

  try {
    return JSON.parse(candidate);
  } catch {
    return undefined;
  }
}

/**
 * Attempt to parse a possibly-incomplete JSON object/array prefix into a
 * JavaScript value by closing open strings and container stacks and dropping
 * incomplete trailing object keys, colons, commas, or literals.
 *
 * Returns `undefined` when the prefix cannot be repaired into valid JSON yet.
 */
export function parsePartialJson(raw: string): unknown {
  let startOffset = 0;
  while (startOffset < raw.length && isWhitespaceCode(raw.charCodeAt(startOffset))) {
    startOffset++;
  }
  if (startOffset >= raw.length) return undefined;

  const state = createLexerState();
  state.cursor = startOffset;
  advanceLexer(raw, state);
  return repairAndParse(raw, startOffset, state);
}

/**
 * Decode a JSON string slice `[from, to)` incrementally without re-scanning earlier bytes.
 * Returns `{ decoded, nextPos }` where `nextPos <= to` stops before any incomplete trailing
 * escape sequence (`\` or `\uXXX`) so the next chunk completes it cleanly.
 */
function decodeJsonStringIncremental(
  raw: string,
  from: number,
  to: number,
): { decoded: string; nextPos: number } {
  const safeEnd = safeStringEndIndex(raw, from, to);
  if (safeEnd <= from) return { decoded: '', nextPos: from };

  // Fast path: no backslash in the new slice — return slice directly with zero allocations.
  const firstSlash = raw.indexOf('\\', from);
  if (firstSlash === -1 || firstSlash >= safeEnd) {
    return { decoded: raw.slice(from, safeEnd), nextPos: safeEnd };
  }

  let out = '';
  let segStart = from;
  let i = firstSlash;
  while (i < safeEnd) {
    if (raw.charCodeAt(i) !== 92 /* \\ */) {
      i++;
      continue;
    }
    if (i > segStart) {
      out += raw.slice(segStart, i);
    }
    const next = raw.charCodeAt(i + 1);
    switch (next) {
      case 34 /* " */:
        out += '"';
        i += 2;
        break;
      case 92 /* \ */:
        out += '\\';
        i += 2;
        break;
      case 47 /* / */:
        out += '/';
        i += 2;
        break;
      case 98 /* b */:
        out += '\b';
        i += 2;
        break;
      case 102 /* f */:
        out += '\f';
        i += 2;
        break;
      case 110 /* n */:
        out += '\n';
        i += 2;
        break;
      case 114 /* r */:
        out += '\r';
        i += 2;
        break;
      case 116 /* t */:
        out += '\t';
        i += 2;
        break;
      case 117 /* u */:
        {
          const codeUnit = Number.parseInt(raw.slice(i + 2, i + 6), 16);
          if (!Number.isNaN(codeUnit)) {
            out += String.fromCharCode(codeUnit);
          }
          i += 6;
          break;
        }
      default:
        // Invalid escape sequence: stop before it and let fallback handle if needed.
        return { decoded: out, nextPos: i };
    }
    segStart = i;
  }
  if (segStart < safeEnd) {
    out += raw.slice(segStart, safeEnd);
  }
  return { decoded: out, nextPos: safeEnd };
}

export interface StructuredTextStreamer {
  /** Feed a raw JSON stream chunk; returns the new monotonic prose suffix (or `''`). */
  push(chunk: string): string;
  /**
   * End of stream: run any repair+parse that `push` deferred (see
   * {@link FREE_REPARSE_CHARS}) and return the remaining prose suffix (or `''`).
   * After it, `emitted()` equals what an every-chunk reparse would have emitted.
   */
  flush(): string;
  /** All prose emitted so far across previous `push` / `flush` calls. */
  emitted(): string;
}

/**
 * Re-parse budget for the paths that repair and parse the whole accumulated
 * buffer (custom `extractText` / `answerOf`, and the `gate` check before it
 * opens). Up to this many buffered characters they re-parse on every chunk;
 * beyond it, only once the buffer has grown by 1/{@link REPARSE_GROWTH_DIVISOR}
 * since the last parse. Parse sizes then grow geometrically, so the total work
 * stays linear in the output size instead of quadratic in the number of deltas.
 */
export const FREE_REPARSE_CHARS = 4096;
export const REPARSE_GROWTH_DIVISOR = 8;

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

  const usesDefaultAnswerField = !opts.extractText && !chat.answerOf;

  let rawBuffer = '';
  let startOffset = -1;
  let emittedText = '';
  let gateOpened = !opts.gate;
  const lexer = createLexerState();
  // Buffer length at the last whole-buffer repair+parse (see FREE_REPARSE_CHARS).
  let parsedLength = 0;

  /** Is a whole-buffer repair+parse due now? Always on `flush`, else by growth. */
  function reparseDue(force: boolean): boolean {
    const len = rawBuffer.length;
    if (len === parsedLength) return false;
    if (force || len <= FREE_REPARSE_CHARS) return true;
    return len - parsedLength >= Math.ceil(parsedLength / REPARSE_GROWTH_DIVISOR);
  }

  function parseBuffer(): unknown {
    parsedLength = rawBuffer.length;
    return repairAndParse(rawBuffer, startOffset, lexer);
  }

  // Incremental O(1)/chunk state for default top-level `"answer"` string streaming.
  // Tracks where the top-level `"answer": "..."` value begins and ends so we stream
  // decoded bytes directly without ever calling `JSON.parse()` on every token.
  let topLevelExpect: 'key' | 'colon' | 'value' | 'comma' = 'key';
  let topLevelKey: string | null = null;
  let answerValueStart = -1;
  let answerValueEnd = -1;
  let answerDecodePos = -1;
  let answerValueClosed = false;
  let answerScanCursor = 0;

  function advanceDefaultAnswerTracker(): void {
    if (startOffset < 0) return;
    if (answerValueClosed) {
      if (!gateOpened) advanceLexer(rawBuffer, lexer);
      return;
    }
    const len = rawBuffer.length;
    let i = Math.max(answerScanCursor, startOffset);
    // Advance the shared lexer state simultaneously? Keep answer tracker synced via a
    // lightweight depth counter from startOffset so we track exact top-level key/value slots.
    while (i < len) {
      const ch = rawBuffer.charCodeAt(i);
      if (answerValueStart >= 0 && !answerValueClosed) {
        // Currently inside top-level `"answer"` string value!
        if (lexer.escaped) {
          lexer.escaped = false;
        } else if (ch === 92 /* \\ */) {
          lexer.escaped = true;
        } else if (ch === 34 /* " */) {
          lexer.inString = false;
          lexer.stringStart = -1;
          answerValueEnd = i;
          answerValueClosed = true;
          topLevelExpect = 'comma';
          i++;
          break;
        }
        i++;
        continue;
      }

      if (lexer.inString) {
        if (lexer.escaped) {
          lexer.escaped = false;
        } else if (ch === 92 /* \\ */) {
          lexer.escaped = true;
        } else if (ch === 34 /* " */) {
          const strEnd = i;
          const strStart = lexer.stringStart;
          lexer.inString = false;
          lexer.stringStart = -1;
          if (lexer.stack.length === 1 && lexer.stack[0] === '{') {
            if (topLevelExpect === 'key') {
              const rawKey = rawBuffer.slice(strStart + 1, strEnd);
              try {
                topLevelKey = rawKey.includes('\\')
                  ? (JSON.parse(`"${rawKey}"`) as string)
                  : rawKey;
              } catch {
                topLevelKey = rawKey;
              }
              topLevelExpect = 'colon';
            } else if (topLevelExpect === 'value') {
              topLevelExpect = 'comma';
            }
          }
        }
        i++;
        continue;
      }

      if (isWhitespaceCode(ch)) {
        i++;
        continue;
      }

      if (ch === 34 /* " */) {
        lexer.inString = true;
        lexer.stringStart = i;
        if (
          lexer.stack.length === 1 &&
          lexer.stack[0] === '{' &&
          topLevelExpect === 'value' &&
          topLevelKey === 'answer'
        ) {
          answerValueStart = i + 1;
          answerDecodePos = i + 1;
        }
        i++;
        continue;
      }

      if (ch === 123 /* { */ || ch === 91 /* [ */) {
        const openingRoot = lexer.stack.length === 0;
        lexer.stack.push(ch === 123 ? '{' : '[');
        if (openingRoot && ch === 123) {
          topLevelExpect = 'key';
        }
        i++;
        continue;
      }

      if (ch === 125 /* } */ || ch === 93 /* ] */) {
        lexer.stack.pop();
        if (lexer.stack.length === 1 && lexer.stack[0] === '{' && topLevelExpect === 'value') {
          topLevelExpect = 'comma';
        }
        i++;
        continue;
      }

      if (lexer.stack.length === 1 && lexer.stack[0] === '{') {
        if (ch === 58 /* : */ && topLevelExpect === 'colon') {
          topLevelExpect = 'value';
        } else if (ch === 44 /* , */) {
          topLevelExpect = 'key';
          topLevelKey = null;
        }
      }
      i++;
    }
    answerScanCursor = i;
    lexer.cursor = i;
  }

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

  function step(force: boolean): string {
    if (startOffset < 0) {
      let idx = 0;
      while (idx < rawBuffer.length && isWhitespaceCode(rawBuffer.charCodeAt(idx))) {
        idx++;
      }
      if (idx >= rawBuffer.length) return '';
      startOffset = idx;
      lexer.cursor = idx;
      answerScanCursor = idx;
    }

    // O(1)/chunk fast path for default top-level `"answer"` string streaming.
    if (usesDefaultAnswerField) {
      // Once the answer string has closed and gate is open, nothing more can be emitted.
      if (answerValueClosed && gateOpened && answerDecodePos >= answerValueEnd) {
        return '';
      }
      advanceDefaultAnswerTracker();
      if (!gateOpened && opts.gate) {
        if (!reparseDue(force)) return '';
        const partial = parseBuffer();
        if (partial === undefined || partial === null || typeof partial !== 'object') {
          return '';
        }
        let allowed = false;
        try {
          allowed = opts.gate(partial) === true;
        } catch {
          allowed = false;
        }
        if (!allowed) return '';
        gateOpened = true;
      }
      if (answerValueStart < 0) return '';
      const decodeEnd = answerValueClosed ? answerValueEnd : rawBuffer.length;
      if (decodeEnd <= answerDecodePos) return '';
      const { decoded, nextPos } = decodeJsonStringIncremental(
        rawBuffer,
        answerDecodePos,
        decodeEnd,
      );
      answerDecodePos = nextPos;
      if (!decoded) return '';
      emittedText += decoded;
      return decoded;
    }

    // General path for custom `extractText` / `answerOf`: incremental lexer + tail repair.
    advanceLexer(rawBuffer, lexer);
    if (!reparseDue(force)) return '';
    const partial = parseBuffer();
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
  }

  return {
    push(chunk: string): string {
      if (!chunk) return '';
      rawBuffer += chunk;
      return step(false);
    },
    flush(): string {
      return step(true);
    },
    emitted(): string {
      return emittedText;
    },
  };
}
