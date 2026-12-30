// ── Translations Module ──
// Server-side translation registry and resolver.
// Provides ICU MessageFormat interpolation for backend use
// (capability error messages, flow status, etc.)
//
// Key exports: TranslationRegistry, createTranslationResolver, computeStatus

import type { TranslationDefinition, TranslationService } from '../types/translation.js';

export type { LocaleStatus, NamespaceStatus, TranslationStatus } from './status.js';
export { computeStatus, formatTranslationStatus } from './status.js';

type TranslationParams = Record<string, string | number>;
type CompiledTemplate = string | ((params: TranslationParams) => string);
type PluralBranch = string | ((numStr: string) => string);

type IcuToken =
  | string
  | {
      readonly kind: 'param';
      readonly paramName: string;
      readonly rawMatch: string;
    }
  | {
      readonly kind: 'plural';
      readonly paramName: string;
      readonly rawMatch: string;
      readonly branchMap: Record<string, PluralBranch>;
      readonly hasExact: boolean;
    }
  | {
      readonly kind: 'select';
      readonly paramName: string;
      readonly rawMatch: string;
      readonly branchMap: Record<string, string>;
    };

interface CompiledEntry {
  readonly raw: string;
  compiled: CompiledTemplate | undefined;
}

interface RegistryState {
  readonly namespaces: Map<string, TranslationDefinition>;
  readonly localeCache: Map<string, Map<string, CompiledEntry>>;
  readonly defaultFallbackCache: Map<string, CompiledEntry>;
  readonly knownLocales: Set<string>;
  version: number;
}

const REGISTRY_STATES = new WeakMap<TranslationRegistry, RegistryState>();

const ICU_BLOCK_RE = /\{(\w+),\s*(plural|select),\s*((?:[^{}]|\{[^{}]*\})*)\}/g;
const BRANCH_RE = /(=-?\d+|\w+)\s*\{([^}]*)\}/g;
const SIMPLE_PARAM_RE = /\{(\w+)\}/g;

/** A parameter's value, including inherited ones (class getters) but not `Object.prototype`'s. */
function readParam(params: TranslationParams, name: string): TranslationParams[string] | undefined {
  return Object.hasOwn(params, name) || !(name in Object.prototype) ? params[name] : undefined;
}

function compilePluralBranch(text: string): PluralBranch {
  if (text.indexOf('#') === -1) {
    return text;
  }
  const parts = text.split('#');
  if (parts.length === 2) {
    const prefix = parts[0] ?? '';
    const suffix = parts[1] ?? '';
    return (numStr: string) => prefix + numStr + suffix;
  }
  return (numStr: string) => parts.join(numStr);
}

function pushSimpleTokens(tokens: IcuToken[], segment: string): void {
  let lastIndex = 0;
  SIMPLE_PARAM_RE.lastIndex = 0;
  let match = SIMPLE_PARAM_RE.exec(segment);
  while (match !== null) {
    if (match.index > lastIndex) {
      tokens.push(segment.slice(lastIndex, match.index));
    }
    const paramName = match[1];
    if (paramName !== undefined) {
      tokens.push({ kind: 'param', paramName, rawMatch: match[0] });
    }
    lastIndex = match.index + match[0].length;
    match = SIMPLE_PARAM_RE.exec(segment);
  }
  if (lastIndex < segment.length) {
    tokens.push(segment.slice(lastIndex));
  }
}

function compileSimpleOnly(template: string): CompiledTemplate {
  const literals: string[] = [];
  const paramNames: string[] = [];
  const rawMatches: string[] = [];

  let lastIndex = 0;
  SIMPLE_PARAM_RE.lastIndex = 0;
  let match = SIMPLE_PARAM_RE.exec(template);
  while (match !== null) {
    literals.push(template.slice(lastIndex, match.index));
    paramNames.push(match[1] ?? '');
    rawMatches.push(match[0]);
    lastIndex = match.index + match[0].length;
    match = SIMPLE_PARAM_RE.exec(template);
  }

  const count = paramNames.length;
  if (count === 0) {
    return template;
  }
  literals.push(template.slice(lastIndex));

  if (count === 1) {
    const l0 = literals[0] ?? '';
    const l1 = literals[1] ?? '';
    const p0 = paramNames[0] ?? '';
    const r0 = rawMatches[0] ?? '';
    return (params: TranslationParams) => {
      const v0 = readParam(params, p0);
      return l0 + (v0 !== undefined ? String(v0) : r0) + l1;
    };
  }

  if (count === 2) {
    const l0 = literals[0] ?? '';
    const l1 = literals[1] ?? '';
    const l2 = literals[2] ?? '';
    const p0 = paramNames[0] ?? '';
    const p1 = paramNames[1] ?? '';
    const r0 = rawMatches[0] ?? '';
    const r1 = rawMatches[1] ?? '';
    return (params: TranslationParams) => {
      const v0 = readParam(params, p0);
      const v1 = readParam(params, p1);
      return (
        l0 + (v0 !== undefined ? String(v0) : r0) + l1 + (v1 !== undefined ? String(v1) : r1) + l2
      );
    };
  }

  if (count === 3) {
    const l0 = literals[0] ?? '';
    const l1 = literals[1] ?? '';
    const l2 = literals[2] ?? '';
    const l3 = literals[3] ?? '';
    const p0 = paramNames[0] ?? '';
    const p1 = paramNames[1] ?? '';
    const p2 = paramNames[2] ?? '';
    const r0 = rawMatches[0] ?? '';
    const r1 = rawMatches[1] ?? '';
    const r2 = rawMatches[2] ?? '';
    return (params: TranslationParams) => {
      const v0 = readParam(params, p0);
      const v1 = readParam(params, p1);
      const v2 = readParam(params, p2);
      return (
        l0 +
        (v0 !== undefined ? String(v0) : r0) +
        l1 +
        (v1 !== undefined ? String(v1) : r1) +
        l2 +
        (v2 !== undefined ? String(v2) : r2) +
        l3
      );
    };
  }

  return (params: TranslationParams) => {
    let out = literals[0] ?? '';
    for (let i = 0; i < count; i++) {
      const p = paramNames[i] ?? '';
      const v = readParam(params, p);
      out += (v !== undefined ? String(v) : (rawMatches[i] ?? '')) + (literals[i + 1] ?? '');
    }
    return out;
  };
}

/**
 * Compile an ICU MessageFormat template into a reusable renderer.
 * Handles:
 * - Static strings (no `{`): returned directly with zero runtime parsing
 * - Simple placeholders: {name} → value
 * - Plural rules: {count, plural, one {# item} other {# items}}
 * - Select: {gender, select, male {He} female {She} other {They}}
 *
 * The `#` symbol inside plural branches is replaced with the numeric value.
 */
function compileTemplate(template: string): CompiledTemplate {
  if (template.indexOf('{') === -1) {
    return template;
  }

  ICU_BLOCK_RE.lastIndex = 0;
  let match = ICU_BLOCK_RE.exec(template);
  if (match === null) {
    return compileSimpleOnly(template);
  }

  const tokens: IcuToken[] = [];
  let lastIndex = 0;

  while (match !== null) {
    if (match.index > lastIndex) {
      pushSimpleTokens(tokens, template.slice(lastIndex, match.index));
    }
    const rawMatch = match[0];
    const paramName = match[1] ?? '';
    const type = match[2];
    const branchesStr = match[3] ?? '';

    if (type === 'plural') {
      const branchMap = Object.create(null) as Record<string, PluralBranch>;
      let hasExact = false;
      BRANCH_RE.lastIndex = 0;
      let bm = BRANCH_RE.exec(branchesStr);
      while (bm !== null) {
        const bKey = bm[1];
        const bVal = bm[2];
        if (bKey && bVal !== undefined) {
          if (bKey.charCodeAt(0) === 61) {
            hasExact = true;
          }
          branchMap[bKey] = compilePluralBranch(bVal);
        }
        bm = BRANCH_RE.exec(branchesStr);
      }
      tokens.push({ kind: 'plural', paramName, rawMatch, branchMap, hasExact });
    } else {
      const branchMap = Object.create(null) as Record<string, string>;
      BRANCH_RE.lastIndex = 0;
      let bm = BRANCH_RE.exec(branchesStr);
      while (bm !== null) {
        const bKey = bm[1];
        const bVal = bm[2];
        if (bKey && bVal !== undefined) {
          branchMap[bKey] = bVal;
        }
        bm = BRANCH_RE.exec(branchesStr);
      }
      tokens.push({ kind: 'select', paramName, rawMatch, branchMap });
    }

    lastIndex = match.index + rawMatch.length;
    match = ICU_BLOCK_RE.exec(template);
  }

  if (lastIndex < template.length) {
    pushSimpleTokens(tokens, template.slice(lastIndex));
  }

  const tokenCount = tokens.length;
  return (params: TranslationParams) => {
    let out = '';
    for (let i = 0; i < tokenCount; i++) {
      const tok = tokens[i];
      if (tok === undefined) continue;
      if (typeof tok === 'string') {
        out += tok;
      } else if (tok.kind === 'param') {
        const v = readParam(params, tok.paramName);
        out += v !== undefined ? String(v) : tok.rawMatch;
      } else if (tok.kind === 'plural') {
        const v = readParam(params, tok.paramName);
        if (v === undefined) {
          out += tok.rawMatch;
        } else {
          const num = typeof v === 'number' ? v : Number.parseInt(String(v), 10);
          const category = num === 0 ? 'zero' : num === 1 ? 'one' : num === 2 ? 'two' : 'other';
          const branch =
            (tok.hasExact ? tok.branchMap[`=${num}`] : undefined) ??
            tok.branchMap[category] ??
            tok.branchMap.other;
          if (branch === undefined) {
            out += String(num);
          } else if (typeof branch === 'string') {
            out += branch;
          } else {
            out += branch(String(num));
          }
        }
      } else {
        const v = readParam(params, tok.paramName);
        if (v === undefined) {
          out += tok.rawMatch;
        } else {
          const sv = String(v);
          const branch = tok.branchMap[sv] ?? tok.branchMap.other;
          out += branch !== undefined ? branch : sv;
        }
      }
    }
    return out;
  };
}

function getLocaleMap(state: RegistryState, locale: string): Map<string, CompiledEntry> {
  let map = state.localeCache.get(locale);
  if (map !== undefined) {
    return map;
  }
  if (!state.knownLocales.has(locale)) {
    return state.defaultFallbackCache;
  }
  map = new Map<string, CompiledEntry>();
  state.localeCache.set(locale, map);
  return map;
}

function resolveAndCache(
  state: RegistryState,
  localeMap: Map<string, CompiledEntry>,
  locale: string,
  key: string,
): CompiledEntry | undefined {
  const dotIndex = key.indexOf('.');
  if (dotIndex === -1) {
    return undefined;
  }

  const namespace = key.substring(0, dotIndex);
  const definition = state.namespaces.get(namespace);
  if (!definition) {
    return undefined;
  }

  const messageKey = key.substring(dotIndex + 1);
  const localeMessages = Object.hasOwn(definition.messages, locale)
    ? definition.messages[locale]
    : undefined;
  let template =
    localeMessages && Object.hasOwn(localeMessages, messageKey)
      ? localeMessages[messageKey]
      : undefined;

  if (template === undefined) {
    const fallback = Object.hasOwn(definition.messages, definition.defaultLocale)
      ? definition.messages[definition.defaultLocale]
      : undefined;
    template = fallback && Object.hasOwn(fallback, messageKey) ? fallback[messageKey] : undefined;
    if (template === undefined) {
      return undefined;
    }
  }

  const entry: CompiledEntry = { raw: template, compiled: undefined };
  // `defineTranslation` freezes its catalogs. One built by hand may still change, so it is read
  // again every time.
  const defaultMessages = definition.messages[definition.defaultLocale];
  if (
    Object.isFrozen(definition) &&
    Object.isFrozen(definition.messages) &&
    (!localeMessages || Object.isFrozen(localeMessages)) &&
    (!defaultMessages || Object.isFrozen(defaultMessages))
  ) {
    localeMap.set(key, entry);
  }
  return entry;
}

function renderEntry(entry: CompiledEntry, params?: TranslationParams): string {
  if (!params) {
    return entry.raw;
  }
  let compiled = entry.compiled;
  if (compiled === undefined) {
    compiled = compileTemplate(entry.raw);
    entry.compiled = compiled;
  }
  return typeof compiled === 'string' ? compiled : compiled(params);
}

/**
 * Registry that holds multiple translation definitions (namespaces)
 * and resolves keys at runtime.
 */
export class TranslationRegistry {
  private readonly state: RegistryState;

  constructor() {
    this.state = {
      namespaces: new Map<string, TranslationDefinition>(),
      localeCache: new Map<string, Map<string, CompiledEntry>>(),
      defaultFallbackCache: new Map<string, CompiledEntry>(),
      knownLocales: new Set<string>(),
      version: 0,
    };
    REGISTRY_STATES.set(this, this.state);
  }

  private invalidateCache(): void {
    this.state.version++;
    this.state.localeCache.clear();
    this.state.defaultFallbackCache.clear();
    this.state.knownLocales.clear();
    for (const def of this.state.namespaces.values()) {
      for (const locale of def.locales) {
        this.state.knownLocales.add(locale);
      }
      for (const locale of Object.getOwnPropertyNames(def.messages)) {
        this.state.knownLocales.add(locale);
      }
    }
  }

  /** Register a translation definition (namespace) */
  register(definition: TranslationDefinition): void {
    this.state.namespaces.set(definition.name, definition);
    this.invalidateCache();
  }

  /** Register multiple definitions at once */
  registerAll(definitions: TranslationDefinition[]): void {
    if (this.register !== DEFAULT_REGISTRY_REGISTER) {
      for (const def of definitions) {
        this.register(def);
      }
      return;
    }
    for (const def of definitions) {
      this.state.namespaces.set(def.name, def);
    }
    this.invalidateCache();
  }

  /**
   * Resolve a translated string.
   *
   * @param locale - Target locale (e.g. "he")
   * @param key - Dot-namespaced key: "namespace.messageKey" (e.g. "errors.projectNotFound")
   *              or plain key if namespace is provided separately
   * @param params - ICU interpolation params
   */
  t(locale: string, key: string, params?: Record<string, string | number>): string {
    const localeMap = getLocaleMap(this.state, locale);
    const entry = localeMap.get(key) ?? resolveAndCache(this.state, localeMap, locale, key);
    if (entry === undefined) {
      return key;
    }
    return renderEntry(entry, params);
  }

  /** Get all registered namespace names */
  getNamespaces(): string[] {
    return Array.from(this.state.namespaces.keys());
  }

  /** Get a specific definition by name */
  getDefinition(name: string): TranslationDefinition | undefined {
    return this.state.namespaces.get(name);
  }

  /** Get all registered definitions */
  getAllDefinitions(): TranslationDefinition[] {
    return Array.from(this.state.namespaces.values());
  }

  /** Union of all locale codes declared on registered translation definitions. */
  getSupportedLocales(): string[] {
    const locales = new Set<string>();
    for (const def of this.state.namespaces.values()) {
      for (const locale of def.locales) {
        locales.add(locale);
      }
    }
    return Array.from(locales);
  }
}

const DEFAULT_REGISTRY_REGISTER = TranslationRegistry.prototype.register;
const DEFAULT_REGISTRY_T = TranslationRegistry.prototype.t;

/**
 * Create a translation resolver from a set of translation definitions.
 * Returns an object with a `t(locale, key, params?)` method.
 */
export function createTranslationResolver(definitions: TranslationDefinition[]): {
  t(locale: string, key: string, params?: Record<string, string | number>): string;
} {
  const registry = new TranslationRegistry();
  registry.registerAll(definitions);
  return {
    t: (locale, key, params) => registry.t(locale, key, params),
  };
}

/**
 * Create a locale-bound TranslationService from a registry.
 * Used to inject into ExecutionContext — the locale is resolved once per request.
 */
export function createTranslationService(
  registry: TranslationRegistry,
  locale: string,
): TranslationService {
  const state = registry instanceof TranslationRegistry ? REGISTRY_STATES.get(registry) : undefined;
  if (!state || registry.t !== DEFAULT_REGISTRY_T) {
    return {
      locale,
      t: (key, params) => registry.t(locale, key, params),
    };
  }

  let cachedVersion = state.version;
  let localeMap = getLocaleMap(state, locale);

  return {
    locale,
    t(key, params) {
      if (registry.t !== DEFAULT_REGISTRY_T) {
        return registry.t(locale, key, params);
      }
      if (cachedVersion !== state.version) {
        cachedVersion = state.version;
        localeMap = getLocaleMap(state, locale);
      }
      const entry = localeMap.get(key) ?? resolveAndCache(state, localeMap, locale, key);
      if (entry === undefined) {
        return key;
      }
      return renderEntry(entry, params);
    },
  };
}
