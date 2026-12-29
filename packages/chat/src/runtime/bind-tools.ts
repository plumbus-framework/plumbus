// packages/chat/src/runtime/bind-tools.ts
import { createHash } from 'node:crypto';
import type { AITool, CapabilityContract, ExecutionContext } from '@plumbus/core';
import { zodToProviderJsonSchema } from '@plumbus/core/sdk';
import { z } from '@plumbus/core/zod';
import { deepFreeze } from '../internal/deep-freeze.js';
import { capabilityInputSchemaHashV2 } from '../policy/action-schema-hash.js';
import { isConfirmCapability } from './tool-effects.js';

export type BoundToolKind = 'capability' | 'flow';
export type BoundToolMode = 'auto' | 'confirm';

export interface ChatToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface BoundChatTool {
  tool: AITool;
  kind: BoundToolKind;
  mode: BoundToolMode;
  targetName: string;
  /**
   * C4: capability version from CapabilityContract.version when present; otherwise the
   * input-schema hash FALLBACK. For flows, targetVersion is the flow input-schema hash.
   */
  targetVersion: string;
  annotations: ChatToolAnnotations;
  inputSchemaHash: string;
  toolBindingHash: string;
  /** Resolved contract retained only for this in-process turn. Never persisted. */
  capability?: CapabilityContract<any, any>;
}

export interface ChatToolPresentation {
  label?: {
    default: string;
    translationKey?: string;
  };
  confirmation?: {
    schema: z.ZodType<unknown>;
    project(args: { input: unknown; ctx: ExecutionContext }): unknown | Promise<unknown>;
  };
  result?: {
    schema: z.ZodType<unknown>;
    project(args: { result: unknown; ctx: ExecutionContext }): unknown | Promise<unknown>;
  };
}

/** Thrown during binding; `code` is a member of the chat.* error vocabulary (Appendix A.10). */
export class ChatToolBindError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ChatToolBindError';
    this.code = code;
  }
}

/** C9: portable tool-name grammar. */
const PORTABLE_TOOL_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

function validateToolName(name: string): void {
  if (name.startsWith('flow__')) {
    throw new ChatToolBindError(
      'chat.tool_name_invalid',
      `Capability tool name "${name}" must not use the reserved flow__ prefix`,
    );
  }
  if (!PORTABLE_TOOL_NAME.test(name)) {
    throw new ChatToolBindError(
      'chat.tool_name_invalid',
      `Tool name "${name}" violates ^[A-Za-z][A-Za-z0-9_-]{0,63}$`,
    );
  }
}

/**
 * A configured capability is either its canonical registered name
 * (`<domain>.<name>`, which core's runtime resolver looks up) or, for callers that
 * supply their own `resolveCapability`, a bare name. A canonical name is resolved
 * as written; the provider sees the contract's own `name`, which must be portable.
 */
function isCanonicalConfiguredName(name: string): boolean {
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1;
}

function buildAnnotations(cap: CapabilityContract, mode: BoundToolMode): ChatToolAnnotations {
  const e = cap.effects;
  const hasExternal = e.external.length > 0;
  return {
    readOnlyHint: mode === 'auto',
    destructiveHint: mode === 'confirm' && (e.data.length > 0 || hasExternal),
    idempotentHint: false,
    openWorldHint: hasExternal,
  };
}

function computeBindingHash(parts: {
  kind: BoundToolKind;
  targetName: string;
  targetVersion: string;
  mode: BoundToolMode;
  inputSchemaHash: string;
}): string {
  const body = createHash('sha256')
    .update(
      [parts.kind, parts.targetName, parts.targetVersion, parts.mode, parts.inputSchemaHash].join(
        '\0',
      ),
    )
    .digest('hex');
  return `tb1:${body}`;
}

const MAX_SNAPSHOT_DEPTH = 32;

type ZodSnapshotNode =
  | { kind: 'primitive'; value: unknown }
  | { kind: 'function'; ref: unknown }
  | { kind: 'regexp'; source: string; flags: string }
  | { kind: 'date'; time: number }
  | { kind: 'cycle'; refId: number }
  | { kind: 'array'; id: number; items: ZodSnapshotNode[] }
  | { kind: 'object'; id: number; keys: string[]; values: ZodSnapshotNode[] }
  | {
      kind: 'zod';
      id: number;
      schemaRef: object;
      defRef: object;
      defKeys: string[];
      defValues: ZodSnapshotNode[];
      shape?: ZodSnapshotNode;
    };

const UNCACHEABLE_ZOD_TYPE_NAMES = new Set([
  'ZodDefault',
  'ZodCatch',
  'ZodLazy',
  'ZodEffects',
  'ZodPromise',
  'ZodFunction',
]);

function getOwnDataProperty(obj: object, key: string): unknown {
  const desc = Reflect.getOwnPropertyDescriptor(obj, key);
  if (!desc || !('value' in desc)) return undefined;
  return desc.value;
}

function isZodSchemaLike(value: unknown): value is { _def: Record<string, unknown> } {
  if (typeof value !== 'object' || value === null) return false;
  const def = getOwnDataProperty(value, '_def');
  if (typeof def !== 'object' || def === null) return false;
  if (value instanceof z.ZodType) return true;
  const safeParse = getOwnDataProperty(value, 'safeParse');
  const proto = Object.getPrototypeOf(value) as object | null;
  const hasSafeParse =
    typeof safeParse === 'function' ||
    (proto !== null &&
      proto !== Object.prototype &&
      typeof (proto as { safeParse?: unknown }).safeParse === 'function');
  return hasSafeParse && typeof getOwnDataProperty(def, 'typeName') === 'string';
}

function isPlainRecord(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasAccessorDescriptor(obj: object): boolean {
  for (const key of Reflect.ownKeys(obj)) {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (desc && (desc.get !== undefined || desc.set !== undefined)) {
      return true;
    }
  }
  return false;
}

/**
 * Capture a lightweight structural snapshot of a Zod schema graph so cached tool
 * bindings can detect in-place mutations to Zod schemas (which `deepFreeze` skips).
 * Records each visited `ZodObject`'s single `_def.shape()` evaluation in
 * `capturedShapes` so subsequent provider-schema compilation observes the exact
 * same shape objects (preventing double-evaluation drift for `z.late.object()`).
 * Returns `null` for schemas that cannot be safely snapshotted — including
 * dynamic/callable Zod types (`ZodDefault`, `ZodCatch`, `ZodLazy`, `ZodEffects`,
 * `ZodPromise`, `ZodFunction`), object shapes with non-plain prototypes or
 * accessor (getter/setter) descriptors, exotic objects, or excessive depth —
 * forcing fresh compilation on every call.
 */
function captureZodSnapshot(
  value: unknown,
  seen: Map<object, number>,
  depth: number,
  capturedShapes: Map<object, Record<string, unknown>>,
): ZodSnapshotNode | null {
  if (depth > MAX_SNAPSHOT_DEPTH) return null;
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    return { kind: 'primitive', value };
  }
  if (typeof value === 'function') {
    return { kind: 'function', ref: value };
  }
  if (value instanceof RegExp) {
    return { kind: 'regexp', source: value.source, flags: value.flags };
  }
  if (value instanceof Date) {
    return { kind: 'date', time: value.getTime() };
  }

  const existingId = seen.get(value);
  if (existingId !== undefined) {
    return { kind: 'cycle', refId: existingId };
  }
  const id = seen.size;
  seen.set(value, id);

  if (Array.isArray(value)) {
    const items: ZodSnapshotNode[] = [];
    for (let i = 0; i < value.length; i++) {
      const child = captureZodSnapshot(value[i], seen, depth + 1, capturedShapes);
      if (!child) return null;
      items.push(child);
    }
    return { kind: 'array', id, items };
  }

  if (isZodSchemaLike(value)) {
    const def = value._def;
    // Dynamic/callable Zod types (defaults, catch, lazy, effects, promise, function)
    // can produce different schemas or values across calls without changing references.
    if (
      typeof def.typeName !== 'string' ||
      UNCACHEABLE_ZOD_TYPE_NAMES.has(def.typeName) ||
      hasAccessorDescriptor(def)
    ) {
      return null;
    }

    const defKeys = Object.keys(def);
    const defValues: ZodSnapshotNode[] = [];
    for (const key of defKeys) {
      const child = captureZodSnapshot(def[key], seen, depth + 1, capturedShapes);
      if (!child) return null;
      defValues.push(child);
    }

    let shapeSnapshot: ZodSnapshotNode | undefined;
    if (typeof def.shape === 'function') {
      const rawShape = (def.shape as () => unknown)();
      if (typeof rawShape === 'object' && rawShape !== null && !Array.isArray(rawShape)) {
        capturedShapes.set(def, rawShape as Record<string, unknown>);
      }
      if (
        typeof rawShape !== 'object' ||
        rawShape === null ||
        Array.isArray(rawShape) ||
        !isPlainRecord(rawShape) ||
        hasAccessorDescriptor(rawShape)
      ) {
        return null;
      }
      const captured = captureZodSnapshot(rawShape, seen, depth + 1, capturedShapes);
      if (!captured) return null;
      shapeSnapshot = captured;
    }

    return {
      kind: 'zod',
      id,
      schemaRef: value,
      defRef: def,
      defKeys,
      defValues,
      ...(shapeSnapshot ? { shape: shapeSnapshot } : {}),
    };
  }

  if (isPlainRecord(value)) {
    if (hasAccessorDescriptor(value)) return null;
    const keys = Object.keys(value);
    const values: ZodSnapshotNode[] = [];
    for (const key of keys) {
      const child = captureZodSnapshot(value[key], seen, depth + 1, capturedShapes);
      if (!child) return null;
      values.push(child);
    }
    return { kind: 'object', id, keys, values };
  }

  return null;
}

function snapshotsEqual(a: ZodSnapshotNode, b: ZodSnapshotNode): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'primitive':
      return Object.is(a.value, (b as typeof a).value);
    case 'function':
      return a.ref === (b as typeof a).ref;
    case 'regexp': {
      const other = b as typeof a;
      return a.source === other.source && a.flags === other.flags;
    }
    case 'date':
      return Object.is(a.time, (b as typeof a).time);
    case 'cycle':
      return a.refId === (b as typeof a).refId;
    case 'array': {
      const other = b as typeof a;
      if (a.id !== other.id || a.items.length !== other.items.length) return false;
      for (let i = 0; i < a.items.length; i++) {
        const left = a.items[i];
        const right = other.items[i];
        if (!left || !right || !snapshotsEqual(left, right)) return false;
      }
      return true;
    }
    case 'object': {
      const other = b as typeof a;
      if (a.id !== other.id || a.keys.length !== other.keys.length) return false;
      for (let i = 0; i < a.keys.length; i++) {
        const left = a.values[i];
        const right = other.values[i];
        if (a.keys[i] !== other.keys[i] || !left || !right || !snapshotsEqual(left, right)) {
          return false;
        }
      }
      return true;
    }
    case 'zod': {
      const other = b as typeof a;
      if (
        a.id !== other.id ||
        a.schemaRef !== other.schemaRef ||
        a.defRef !== other.defRef ||
        a.defKeys.length !== other.defKeys.length
      ) {
        return false;
      }
      for (let i = 0; i < a.defKeys.length; i++) {
        const left = a.defValues[i];
        const right = other.defValues[i];
        if (a.defKeys[i] !== other.defKeys[i] || !left || !right || !snapshotsEqual(left, right)) {
          return false;
        }
      }
      if ((a.shape === undefined) !== (other.shape === undefined)) return false;
      if (a.shape && other.shape && !snapshotsEqual(a.shape, other.shape)) return false;
      return true;
    }
  }
}

function isNonProxiedBuiltin(value: object): boolean {
  return (
    value instanceof RegExp ||
    value instanceof Date ||
    value instanceof Set ||
    value instanceof Error ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value)
  );
}

/**
 * Create a lightweight read-through view over a Zod schema graph that serves
 * each `ZodObject._def.shape()` call from `capturedShapes` without mutating user
 * schemas. Guarantees that snapshot capture and `zodToProviderJsonSchema`
 * compilation observe the exact same single-read `shape()` result at every depth.
 */
function pinCapturedObjectShapes<T>(
  root: T,
  capturedShapes: Map<object, Record<string, unknown>>,
): T {
  if (capturedShapes.size === 0) return root;
  const proxyCache = new WeakMap<object, unknown>();

  const wrap = <V>(value: V): V => {
    if (value === null || typeof value !== 'object') return value;
    const obj = value as object;
    if (isNonProxiedBuiltin(obj)) return value;

    const existing = proxyCache.get(obj);
    if (existing !== undefined) return existing as V;

    if (Array.isArray(obj)) {
      const clone: unknown[] = [];
      proxyCache.set(obj, clone);
      for (let i = 0; i < obj.length; i++) {
        clone.push(wrap(obj[i]));
      }
      return clone as unknown as V;
    }

    if (obj instanceof Map) {
      const clone = new Map<unknown, unknown>();
      proxyCache.set(obj, clone);
      for (const [k, v] of obj.entries()) {
        clone.set(k, wrap(v));
      }
      return clone as unknown as V;
    }

    const isZodSchema = isZodSchemaLike(obj);
    const isZodDef =
      !isZodSchema &&
      (capturedShapes.has(obj) || typeof getOwnDataProperty(obj, 'typeName') === 'string');

    const getProp = (prop: string | symbol): unknown => {
      if (prop === 'shape') {
        const pinnedDefShape = capturedShapes.get(obj);
        if (pinnedDefShape !== undefined) {
          return () => wrap(pinnedDefShape);
        }
        if (isZodSchema) {
          const pinnedSchemaShape = capturedShapes.get(obj._def);
          if (pinnedSchemaShape !== undefined) {
            return wrap(pinnedSchemaShape);
          }
        }
        if (isZodDef && typeof (obj as { shape?: unknown }).shape === 'function') {
          const shapeFn = (obj as { shape: () => unknown }).shape;
          return () => {
            const memo = capturedShapes.get(obj);
            if (memo !== undefined) return wrap(memo);
            const raw = shapeFn.call(obj);
            if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
              capturedShapes.set(obj, raw as Record<string, unknown>);
            }
            return wrap(raw);
          };
        }
      }

      const raw = Reflect.get(obj, prop, obj);
      if (typeof raw === 'function') {
        if (prop === 'getter' && isZodDef) {
          return () => wrap((raw as () => unknown).call(obj));
        }
        return raw.bind(obj);
      }
      return wrap(raw);
    };

    // Use a mutable shadow target with the same prototype so Proxy traps never
    // violate JS non-configurable/non-writable invariants on frozen schemas.
    const shadow = Object.create(Object.getPrototypeOf(obj)) as object;
    const proxy = new Proxy(shadow, {
      get(_target, prop) {
        return getProp(prop);
      },
      has(_target, prop) {
        return Reflect.has(obj, prop);
      },
      ownKeys() {
        return Reflect.ownKeys(obj);
      },
      getOwnPropertyDescriptor(_target, prop) {
        const desc = Reflect.getOwnPropertyDescriptor(obj, prop);
        if (!desc) return undefined;
        if (desc.get !== undefined || desc.set !== undefined) {
          const getter = desc.get;
          return {
            configurable: true,
            enumerable: desc.enumerable,
            get: getter ? () => wrap(getter.call(obj)) : undefined,
            set: undefined,
          };
        }
        return {
          configurable: true,
          enumerable: desc.enumerable,
          writable: true,
          value: getProp(prop),
        };
      },
      getPrototypeOf() {
        return Object.getPrototypeOf(obj);
      },
    });

    proxyCache.set(obj, proxy);
    return proxy as V;
  };

  return wrap(root);
}

interface CachedCapabilityBinding {
  binding: BoundChatTool;
  inputSnapshot: ZodSnapshotNode;
}

const capabilityBindingCache = new WeakMap<
  CapabilityContract<any, any>,
  Map<string, CachedCapabilityBinding>
>();

/**
 * Only cache deeply frozen contracts (e.g. from `defineCapability`). Unfrozen
 * test stubs may be mutated between calls and must always be compiled fresh.
 */
function isCacheableCapability(cap: CapabilityContract<any, any>): boolean {
  if (!Object.isFrozen(cap)) return false;
  const e = cap.effects;
  if (!e || !Object.isFrozen(e)) return false;
  if (!Object.isFrozen(e.data) || !Object.isFrozen(e.events) || !Object.isFrozen(e.external)) {
    return false;
  }
  if (e.flows !== undefined && !Object.isFrozen(e.flows)) return false;
  if (e.capabilities !== undefined && !Object.isFrozen(e.capabilities)) return false;
  return true;
}

function compileCapabilityBinding(
  cap: CapabilityContract<any, any>,
  targetName: string,
  toolName: string,
  freezeEntry: boolean,
  capturedShapes?: Map<object, Record<string, unknown>>,
): BoundChatTool {
  const inputSchema =
    capturedShapes && capturedShapes.size > 0
      ? pinCapturedObjectShapes(cap.input, capturedShapes)
      : cap.input;
  const { schema } = zodToProviderJsonSchema(inputSchema, { promptName: toolName });
  const inputSchemaHash = capabilityInputSchemaHashV2(schema);
  const mode: BoundToolMode = isConfirmCapability(cap) ? 'confirm' : 'auto';
  const targetVersion = cap.version ?? inputSchemaHash;
  const tool: AITool = {
    name: toolName,
    description: cap.description ?? toolName,
    parameters: schema,
  };
  const annotations = buildAnnotations(cap, mode);
  const entry: BoundChatTool = {
    tool: freezeEntry ? deepFreeze(tool) : tool,
    kind: 'capability',
    mode,
    targetName,
    targetVersion,
    annotations: freezeEntry ? Object.freeze(annotations) : annotations,
    inputSchemaHash,
    toolBindingHash: computeBindingHash({
      kind: 'capability',
      targetName,
      targetVersion,
      mode,
      inputSchemaHash,
    }),
    capability: cap,
  };
  return freezeEntry ? Object.freeze(entry) : entry;
}

function getOrCompileCapabilityBinding(
  cap: CapabilityContract<any, any>,
  targetName: string,
  toolName: string,
): BoundChatTool {
  if (!isCacheableCapability(cap)) {
    return compileCapabilityBinding(cap, targetName, toolName, false);
  }
  let byTarget = capabilityBindingCache.get(cap);
  if (!byTarget) {
    byTarget = new Map();
    capabilityBindingCache.set(cap, byTarget);
  }
  const cacheKey = `${targetName}\0${toolName}`;
  const cached = byTarget.get(cacheKey);
  const capturedShapes = new Map<object, Record<string, unknown>>();
  const inputSnapshot = captureZodSnapshot(cap.input, new Map(), 0, capturedShapes);
  if (cached && inputSnapshot && snapshotsEqual(cached.inputSnapshot, inputSnapshot)) {
    return cached.binding;
  }

  const entry = compileCapabilityBinding(
    cap,
    targetName,
    toolName,
    inputSnapshot !== null,
    capturedShapes,
  );
  if (inputSnapshot) {
    byTarget.set(cacheKey, { binding: entry, inputSnapshot });
  } else {
    byTarget.delete(cacheKey);
  }
  return entry;
}

/**
 * Resolve configured capability names to bound provider tools. Confirm-mode tools
 * are included in the returned list (so Stage 4 can present + execute them); the
 * Stage 3 tool phase itself only presents mode==='auto' tools to the provider.
 */
export function bindChatCapabilityTools(
  ctx: ExecutionContext,
  capabilityNames: string[],
  opts: {
    maxTools: number;
    /** Programmatic runChatTurn callers can supply app contracts explicitly. */
    resolveCapability?: (name: string) => CapabilityContract<any, any> | undefined;
  },
): BoundChatTool[] {
  const resolve = opts.resolveCapability ?? ctx.__runtime?.resolveCapability;
  if (!resolve) {
    throw new ChatToolBindError(
      'chat.tools_runtime_unavailable',
      'ctx.__runtime.resolveCapability is unavailable at bind time',
    );
  }

  const names = capabilityNames.slice(0, opts.maxTools);
  if (capabilityNames.length > opts.maxTools) {
    console.warn(
      `[@plumbus/chat] bindChatCapabilityTools: ${capabilityNames.length} capabilities configured; capping to maxTools=${opts.maxTools}`,
    );
  }

  const bound: BoundChatTool[] = [];
  const toolNames = new Set<string>();
  for (const name of names) {
    const canonical = isCanonicalConfiguredName(name);
    if (!canonical) validateToolName(name);
    const cap = resolve(name);
    if (!cap) {
      throw new ChatToolBindError(
        'chat.tool_unknown_capability',
        canonical
          ? `Configured capability "${name}" cannot be resolved`
          : `Configured capability "${name}" cannot be resolved. The runtime resolves capabilities by canonical name "<domain>.<name>"; list it that way in policy.toolCalling.capabilities`,
      );
    }
    // The provider tool name is the configured bare name, or the capability's own
    // name for a canonical entry. Resolution, execution and pending actions keep
    // using the configured name (targetName).
    const toolName = canonical ? cap.name : name;
    if (canonical) validateToolName(toolName);
    if (toolNames.has(toolName)) {
      throw new ChatToolBindError(
        'chat.tool_name_invalid',
        `Two configured capabilities bind to the same tool name "${toolName}"`,
      );
    }
    toolNames.add(toolName);
    bound.push(getOrCompileCapabilityBinding(cap, name, toolName));
  }
  return bound;
}

/**
 * Resolve a single tool binding for confirm-time hash recompute (Stage 5 /confirm route).
 * Pass `{ bypassCache: true }` to force fresh compilation without reading or writing
 * the binding cache (used by confirmation schema-drift verification).
 */
export async function resolveToolBinding(
  ctx: ExecutionContext,
  kind: BoundToolKind,
  targetName: string,
  opts?: { bypassCache?: boolean },
): Promise<
  { ok: true; inputSchemaHash: string; toolBindingHash: string } | { ok: false; code: string }
> {
  if (kind === 'flow') {
    return { ok: false, code: 'chat.tool_unknown_capability' };
  }
  const resolve = ctx.__runtime?.resolveCapability;
  if (!resolve) {
    return { ok: false, code: 'chat.tools_runtime_unavailable' };
  }
  const cap = resolve(targetName);
  if (!cap) {
    return { ok: false, code: 'chat.tool_unknown_capability' };
  }
  const canonical = isCanonicalConfiguredName(targetName);
  const toolName = canonical ? cap.name : targetName;
  const bound = opts?.bypassCache
    ? compileCapabilityBinding(cap, targetName, toolName, false)
    : getOrCompileCapabilityBinding(cap, targetName, toolName);
  return {
    ok: true,
    inputSchemaHash: bound.inputSchemaHash,
    toolBindingHash: bound.toolBindingHash,
  };
}

// ── Flow tool binding (Stage 6) ──

const FLOW_TOOL_PREFIX = 'flow__';
/** C9: portable, provider-safe tool-name grammar; total length <= 64. */
const FLOW_PORTABLE_TOOL_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/** Schema-only version/binding hash (C4): `v2:` + sha256(input JSON Schema). */
function flowInputSchemaHash(inputSchema: Record<string, unknown>): string {
  return `v2:${createHash('sha256').update(JSON.stringify(inputSchema)).digest('hex')}`;
}

function flowToolBindingHash(parts: {
  providerToolName: string;
  targetName: string;
  targetVersion: string;
  inputSchemaHash: string;
  mode: 'auto' | 'confirm';
}): string {
  const body = createHash('sha256')
    .update(
      JSON.stringify([
        'flow',
        parts.providerToolName,
        parts.targetName,
        parts.targetVersion,
        parts.inputSchemaHash,
        parts.mode,
      ]),
    )
    .digest('hex');
  return `v1:${body}`;
}

export type BindFlowToolResult =
  | { ok: true; bound: BoundChatTool }
  | { ok: false; flowName: string; code: string; message: string };

/**
 * Bind a single registered flow as an AUTO provider tool named
 * `flow__<flowName>`. Flow tools are never bound in confirm mode.
 */
export function bindFlowTool(ctx: ExecutionContext, flowName: string): BindFlowToolResult {
  if (typeof ctx.flows.describe !== 'function') {
    return {
      ok: false,
      flowName,
      code: 'chat.tools_flows_unavailable',
      message: `Flow describe service is unavailable; cannot bind flow "${flowName}".`,
    };
  }

  const desc = ctx.flows.describe(flowName);
  if (!desc) {
    return {
      ok: false,
      flowName,
      code: 'chat.tool_unknown_flow',
      message: `Flow "${flowName}" is not registered.`,
    };
  }

  const providerToolName = `${FLOW_TOOL_PREFIX}${flowName}`;
  if (flowName.length > 57 || !FLOW_PORTABLE_TOOL_NAME.test(providerToolName)) {
    return {
      ok: false,
      flowName,
      code: 'chat.tool_name_invalid',
      message: `Flow tool name "${providerToolName}" violates the portable tool-name grammar (flow names must be <= 57 chars and match [A-Za-z0-9_-]).`,
    };
  }

  if (!desc.parameters) {
    return {
      ok: false,
      flowName,
      code: 'chat.tool_flow_schema_invalid',
      message: `Flow "${flowName}" input schema cannot be exposed as a provider tool.`,
    };
  }

  const inputSchemaHash = flowInputSchemaHash(desc.inputSchema);
  // C4: flows have no `version` field → the input-schema hash IS the targetVersion.
  const targetVersion = inputSchemaHash;

  const tool: AITool = {
    name: providerToolName,
    description: desc.description ?? `Start the "${flowName}" flow.`,
    parameters: desc.parameters,
  };

  const bound: BoundChatTool = {
    tool,
    kind: 'flow',
    mode: 'auto', // flow tools are ALWAYS auto (never confirm)
    targetName: flowName,
    targetVersion,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchemaHash,
    toolBindingHash: flowToolBindingHash({
      providerToolName,
      targetName: flowName,
      targetVersion,
      inputSchemaHash,
      mode: 'auto',
    }),
  };

  return { ok: true, bound };
}

/** Bind every flow name in `autoStartFlows`, collecting per-flow bind errors. */
export function bindFlowTools(
  ctx: ExecutionContext,
  flowNames: readonly string[],
): { tools: BoundChatTool[]; errors: Array<{ flowName: string; code: string; message: string }> } {
  const tools: BoundChatTool[] = [];
  const errors: Array<{ flowName: string; code: string; message: string }> = [];
  for (const flowName of flowNames) {
    const result = bindFlowTool(ctx, flowName);
    if (result.ok) tools.push(result.bound);
    else errors.push({ flowName: result.flowName, code: result.code, message: result.message });
  }
  return { tools, errors };
}
