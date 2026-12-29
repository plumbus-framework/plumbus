// ── Safe flow condition evaluator ──
// Parses a small expression language against flow state (no eval / Function).

import { ErrorDocUrls, ErrorHints } from '../errors/hints.js';

/** Supported flow condition syntax (documented in docs/core-concepts/flows.md). */
export const FLOW_CONDITION_SYNTAX_HINT = ErrorHints.flowConditionSyntax;

export class FlowConditionError extends Error {
  readonly reason = 'unsupported_flow_expression' as const;
  readonly hint = FLOW_CONDITION_SYNTAX_HINT;
  readonly docUrl = ErrorDocUrls.flowConditions;

  constructor(
    message: string,
    readonly expression: string,
  ) {
    super(message);
    this.name = 'FlowConditionError';
  }
}

/**
 * Normalize legacy/doc examples: `ctx.state.foo` → `state.foo`
 */
export function normalizeFlowConditionExpression(expression: string): string {
  return expression.trim().replace(/\bctx\.state\b/g, 'state');
}

type CompareOp = '===' | '!==' | '==' | '!=' | '>=' | '<=' | '>' | '<';

type ConditionNode =
  | { readonly kind: 'or'; readonly operands: readonly ConditionNode[] }
  | { readonly kind: 'and'; readonly operands: readonly ConditionNode[] }
  | { readonly kind: 'not'; readonly arg: ConditionNode }
  | {
      readonly kind: 'cmp';
      readonly op: CompareOp;
      readonly left: ConditionNode;
      readonly right: ConditionNode;
    }
  | { readonly kind: 'lit'; readonly value: string | number | boolean }
  | { readonly kind: 'path'; readonly parts: readonly string[] };

const CONDITION_AST_CACHE_MAX = 1024;
const CONDITION_AST_CACHE_MAX_EXPR_LENGTH = 4096;
const conditionAstCache = new Map<string, ConditionNode>();

/** @internal Exposed for bounded-cache regression tests. */
export function getFlowConditionCacheSize(): number {
  return conditionAstCache.size;
}

/** @internal Exposed for isolated cache tests. */
export function clearFlowConditionCache(): void {
  conditionAstCache.clear();
}

function compileFlowCondition(expression: string): ConditionNode {
  const normalized = normalizeFlowConditionExpression(expression);
  if (/\bfunction\b|\bnew\b|\beval\b|\bimport\b|\brequire\b|[;{}]/.test(normalized)) {
    throw new FlowConditionError(
      `Flow condition contains disallowed syntax. ${FLOW_CONDITION_SYNTAX_HINT}`,
      expression,
    );
  }

  try {
    const parser = new ConditionParser(normalized);
    const ast = parser.parseExpression();
    parser.assertConsumed();
    return ast;
  } catch (err) {
    if (err instanceof FlowConditionError) {
      throw err;
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new FlowConditionError(
      `Invalid flow condition: ${detail}. ${FLOW_CONDITION_SYNTAX_HINT}`,
      expression,
    );
  }
}

function evalCompiledCondition(ast: ConditionNode, state: unknown, expression: string): boolean {
  const stateRoot =
    state !== null && typeof state === 'object' ? (state as Record<string, unknown>) : {};
  try {
    return Boolean(evalNode(ast, stateRoot));
  } catch (err) {
    if (err instanceof FlowConditionError) {
      throw err;
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new FlowConditionError(
      `Invalid flow condition: ${detail}. ${FLOW_CONDITION_SYNTAX_HINT}`,
      expression,
    );
  }
}

/**
 * Evaluate a boolean flow condition against flow state.
 * Returns false on empty expression. Throws FlowConditionError on invalid syntax.
 */
export function evaluateFlowCondition(expression: string, state: unknown): boolean {
  const cached = conditionAstCache.get(expression);
  if (cached !== undefined) {
    return evalCompiledCondition(cached, state, expression);
  }

  const trimmed = expression.trim();
  if (trimmed.length === 0) {
    return false;
  }

  const ast = compileFlowCondition(expression);

  if (expression.length <= CONDITION_AST_CACHE_MAX_EXPR_LENGTH) {
    if (conditionAstCache.size >= CONDITION_AST_CACHE_MAX) {
      const oldest = conditionAstCache.keys().next().value;
      if (oldest !== undefined) {
        conditionAstCache.delete(oldest);
      }
    }
    conditionAstCache.set(expression, ast);
  }

  return evalCompiledCondition(ast, state, expression);
}

type Token =
  | { type: 'ident'; value: string }
  | { type: 'number'; value: number }
  | { type: 'string'; value: string }
  | { type: 'bool'; value: boolean }
  | { type: 'op'; value: string }
  | { type: 'paren'; value: '(' | ')' }
  | { type: 'eof' };

class ConditionParser {
  private pos = 0;
  private readonly tokens: Token[];

  constructor(private readonly source: string) {
    this.tokens = tokenize(source);
  }

  parseExpression(): ConditionNode {
    return this.parseOr();
  }

  assertConsumed(): void {
    const tok = this.tokens[this.pos];
    if (tok && tok.type !== 'eof') {
      throw new FlowConditionError(
        `Unexpected token after expression in flow condition`,
        this.source,
      );
    }
  }

  private parseOr(): ConditionNode {
    const first = this.parseAnd();
    if (!this.matchOp('||')) {
      return first;
    }
    const operands: ConditionNode[] = [first, this.parseAnd()];
    while (this.matchOp('||')) {
      operands.push(this.parseAnd());
    }
    return { kind: 'or', operands };
  }

  private parseAnd(): ConditionNode {
    const first = this.parseNot();
    if (!this.matchOp('&&')) {
      return first;
    }
    const operands: ConditionNode[] = [first, this.parseNot()];
    while (this.matchOp('&&')) {
      operands.push(this.parseNot());
    }
    return { kind: 'and', operands };
  }

  private parseNot(): ConditionNode {
    if (this.matchOp('!')) {
      return { kind: 'not', arg: this.parseNot() };
    }
    return this.parseComparison();
  }

  private parseComparison(): ConditionNode {
    const left = this.parsePrimary();
    const op = this.peekOp();
    if (
      op === '===' ||
      op === '!==' ||
      op === '==' ||
      op === '!=' ||
      op === '>=' ||
      op === '<=' ||
      op === '>' ||
      op === '<'
    ) {
      this.pos += 1;
      const right = this.parsePrimary();
      return { kind: 'cmp', op, left, right };
    }
    return left;
  }

  private parsePrimary(): ConditionNode {
    const tok = this.tokens[this.pos];
    if (!tok) {
      throw new FlowConditionError('Unexpected end of expression', this.source);
    }

    if (tok.type === 'paren' && tok.value === '(') {
      this.pos += 1;
      const inner = this.parseExpression();
      this.expectParen(')');
      return inner;
    }

    if (tok.type === 'number' || tok.type === 'string' || tok.type === 'bool') {
      this.pos += 1;
      return { kind: 'lit', value: tok.value };
    }

    if (tok.type === 'ident') {
      this.pos += 1;
      const path = this.readMemberPath(tok.value);
      const normalizedParts = path[0] === 'state' ? path.slice(1) : path;
      return { kind: 'path', parts: normalizedParts };
    }

    throw new FlowConditionError(`Unexpected token in condition`, this.source);
  }

  private readMemberPath(first: string): string[] {
    const parts = first.split('.');
    while (this.peekDotIdent()) {
      this.pos += 1;
      const next = this.tokens[this.pos];
      if (next?.type === 'ident') {
        parts.push(...next.value.split('.'));
        this.pos += 1;
      }
    }
    return parts;
  }

  private peekDotIdent(): boolean {
    const dot = this.tokens[this.pos];
    const ident = this.tokens[this.pos + 1];
    return dot?.type === 'op' && dot.value === '.' && ident?.type === 'ident';
  }

  private matchOp(value: string): boolean {
    const tok = this.tokens[this.pos];
    if (tok?.type === 'op' && tok.value === value) {
      this.pos += 1;
      return true;
    }
    return false;
  }

  private peekOp(): string | undefined {
    const tok = this.tokens[this.pos];
    return tok?.type === 'op' ? tok.value : undefined;
  }

  private expectParen(closing: ')'): void {
    const tok = this.tokens[this.pos];
    if (tok?.type === 'paren' && tok.value === closing) {
      this.pos += 1;
      return;
    }
    throw new FlowConditionError(`Expected "${closing}"`, this.source);
  }
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  const ops = ['===', '!==', '==', '!=', '>=', '<=', '&&', '||', '!', '>', '<', '.'];

  while (i < source.length) {
    const ch = source[i];
    if (ch === undefined) break;

    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    if (ch === '(' || ch === ')') {
      tokens.push({ type: 'paren', value: ch });
      i += 1;
      continue;
    }

    let matchedOp: string | undefined;
    for (const op of ops) {
      if (source.startsWith(op, i)) {
        matchedOp = op;
        break;
      }
    }
    if (matchedOp) {
      tokens.push({ type: 'op', value: matchedOp });
      i += matchedOp.length;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let value = '';
      while (i < source.length && source[i] !== quote) {
        value += source[i];
        i += 1;
      }
      i += 1;
      tokens.push({ type: 'string', value });
      continue;
    }

    if (/[0-9]/.test(ch)) {
      let num = ch;
      i += 1;
      while (i < source.length && /[0-9.]/.test(source[i] ?? '')) {
        num += source[i];
        i += 1;
      }
      tokens.push({ type: 'number', value: Number(num) });
      continue;
    }

    if (/[a-zA-Z_$]/.test(ch)) {
      let ident = ch;
      i += 1;
      while (i < source.length && /[a-zA-Z0-9_$.]/.test(source[i] ?? '')) {
        ident += source[i];
        i += 1;
      }
      if (ident === 'true') tokens.push({ type: 'bool', value: true });
      else if (ident === 'false') tokens.push({ type: 'bool', value: false });
      else tokens.push({ type: 'ident', value: ident });
      continue;
    }

    throw new FlowConditionError(`Invalid character "${ch}" in condition`, source);
  }

  tokens.push({ type: 'eof' });
  return tokens;
}

function evalNode(node: ConditionNode, state: Record<string, unknown>): unknown {
  switch (node.kind) {
    case 'or': {
      // Evaluate iteratively (avoiding deep recursion on long chains) and eagerly
      // across all operands so evaluation errors match the original recursive-descent
      // evaluator semantics.
      let result = false;
      for (let i = 0; i < node.operands.length; i += 1) {
        const rhs = evalNode(node.operands[i] as ConditionNode, state);
        result = result || Boolean(rhs);
      }
      return result;
    }
    case 'and': {
      let result = true;
      for (let i = 0; i < node.operands.length; i += 1) {
        const rhs = evalNode(node.operands[i] as ConditionNode, state);
        result = result && Boolean(rhs);
      }
      return result;
    }
    case 'not':
      return !evalNode(node.arg, state);
    case 'cmp':
      return compareValues(evalNode(node.left, state), evalNode(node.right, state), node.op);
    case 'lit':
      return node.value;
    case 'path': {
      let current: unknown = state;
      const parts = node.parts;
      for (let i = 0; i < parts.length; i += 1) {
        if (current === null || typeof current !== 'object') {
          return undefined;
        }
        current = (current as Record<string, unknown>)[parts[i] as string];
      }
      return current;
    }
  }
}

function compareValues(left: unknown, right: unknown, op: CompareOp): boolean {
  switch (op) {
    case '===':
      return left === right;
    case '!==':
      return left !== right;
    case '==':
      // biome-ignore lint/suspicious/noDoubleEquals: intentional loose equality for flow conditions
      return left == right;
    case '!=':
      // biome-ignore lint/suspicious/noDoubleEquals: intentional loose equality for flow conditions
      return left != right;
    case '>':
      return Number(left) > Number(right);
    case '<':
      return Number(left) < Number(right);
    case '>=':
      return Number(left) >= Number(right);
    case '<=':
      return Number(left) <= Number(right);
    default:
      return false;
  }
}
