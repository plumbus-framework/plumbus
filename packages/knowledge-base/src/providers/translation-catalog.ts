import type { ExecutionContext, TranslationDefinition } from '@plumbus/core';
import { createTranslationResolver } from '@plumbus/core';
import type { KnowledgeProvider } from '../types/provider.js';
import { KnowledgeError, KnowledgeErrorCode } from '../internal/knowledge-error.js';
import { estimateTokens } from '../ranker/pack-blocks.js';

interface PrecomputedEntry {
  key: string;
  fullKey: string;
}

interface PrecomputedNamespace {
  ns: string;
  /** Last matching definition in `opts.definitions` (matches `TranslationRegistry.registerAll`). */
  resolverDef: TranslationDefinition | undefined;
  /** True when namespace itself contains `.` and must defer to `staticResolver.t`. */
  hasDot: boolean;
  entries: PrecomputedEntry[];
}

interface PrecomputedPlan {
  /** First namespace in `opts.namespaces` with zero keys, or null if all namespaces have keys. */
  missingNamespace: string | null;
  namespaces: PrecomputedNamespace[];
  totalEntries: number;
}

export function translationCatalog(opts: {
  namespaces: string[];
  keyFilter?: (key: string) => boolean;
  /** Static definitions for namespace/key enumeration; values prefer live `ctx.translations` when locale matches. */
  definitions?: TranslationDefinition[];
  /**
   * Override catalog resolution. When omitted, defaults to reading from `ctx.translations`
   * (locale-bound `t(key)`) using `definitions` for key lists, or `keysByNamespace` when
   * definitions are not passed.
   */
  getCatalog?: (locale: string, ctx: ExecutionContext) => Record<string, Record<string, string>>;
  /** Explicit keys per namespace when `definitions` are not available (tests / custom catalogs). */
  keysByNamespace?: Record<string, string[]>;
}): KnowledgeProvider {
  const customGetCatalog = opts.getCatalog;
  const hasDefinitions = opts.definitions !== undefined;
  const staticResolver = opts.definitions ? createTranslationResolver(opts.definitions) : null;
  const definitions = opts.definitions ? [...opts.definitions] : undefined;
  let cached: { source: readonly unknown[]; plan: PrecomputedPlan } | null = null;
  // Key lists are read on every request: an application may change them in place.
  const currentPlan = (): PrecomputedPlan => {
    const source = planSource(opts);
    if (source === null) return buildPrecomputedPlan(opts.namespaces, opts, definitions);
    if (
      cached?.source.length !== source.length ||
      source.some((item, i) => item !== cached?.source[i])
    ) {
      cached = { source, plan: buildPrecomputedPlan(opts.namespaces, opts, definitions) };
    }
    return cached.plan;
  };

  return {
    async getBlock(ctx, scope, { maxTokens } = {}) {
      const locale = scope.locale ?? 'en';
      const bounded = maxTokens !== undefined && maxTokens > 0;

      if (customGetCatalog) {
        const catalog = customGetCatalog(locale, ctx);
        const namespaces = opts.namespaces;
        for (const ns of namespaces) {
          if (!catalog[ns]) {
            throw new KnowledgeError(
              KnowledgeErrorCode.translationUnavailable,
              `namespace "${ns}" unavailable for locale "${locale}"`,
            );
          }
        }

        if (bounded && maxTokens < 1) {
          return '';
        }

        const parts: string[] = [];
        let used = 0;

        for (const ns of namespaces) {
          const block = catalog[ns];
          if (!block) continue;
          for (const [key, value] of Object.entries(block)) {
            if (opts.keyFilter && !opts.keyFilter(key)) continue;
            const text = `${key}: ${value}`;
            if (bounded) {
              const blockTokens = estimateTokens(text);
              const separatorTokens = parts.length > 0 ? 1 : 0;
              if (used + separatorTokens + blockTokens > maxTokens) {
                return parts.join('\n\n');
              }
              used += separatorTokens + blockTokens;
            }
            parts.push(text);
            if (bounded && used + 2 > maxTokens) {
              return parts.join('\n\n');
            }
          }
        }
        return parts.join('\n\n');
      }

      const plan = currentPlan();

      const useLive = ctx.translations.locale === locale;

      if (!useLive && !hasDefinitions) {
        if (hasFilteredKeysBeforeMissing(plan.namespaces, opts)) {
          throw new KnowledgeError(
            KnowledgeErrorCode.translationUnavailable,
            `locale "${locale}" does not match ctx.translations.locale "${ctx.translations.locale}" and no definitions were provided for fallback`,
          );
        }
        if (plan.missingNamespace !== null) {
          throw new KnowledgeError(
            KnowledgeErrorCode.translationUnavailable,
            `no keys for namespace "${plan.missingNamespace}" — pass definitions, keysByNamespace, or getCatalog`,
          );
        }
        return '';
      }

      if (plan.missingNamespace !== null) {
        throw new KnowledgeError(
          KnowledgeErrorCode.translationUnavailable,
          `no keys for namespace "${plan.missingNamespace}" — pass definitions, keysByNamespace, or getCatalog`,
        );
      }

      if (plan.totalEntries === 0) return '';

      if (bounded) {
        return packPrecomputedBounded(
          plan.namespaces,
          opts,
          ctx,
          locale,
          useLive,
          staticResolver,
          maxTokens,
        );
      }

      return packPrecomputedUnbounded(plan.namespaces, opts, ctx, locale, useLive, staticResolver);
    },
    async getTools() {
      throw new KnowledgeError(KnowledgeErrorCode.tierNotSupported, 'tier 2 getTools');
    },
    async search() {
      throw new KnowledgeError(KnowledgeErrorCode.tierNotSupported, 'tier 3 search');
    },
  };
}

/**
 * Everything a plan is built from, to compare by identity, or null when a definition is not
 * frozen (`defineTranslation` freezes) and its messages may therefore change unnoticed.
 */
function planSource(opts: {
  namespaces: string[];
  definitions?: TranslationDefinition[];
  keysByNamespace?: Record<string, string[]>;
}): unknown[] | null {
  const source: unknown[] = [...opts.namespaces, null];
  for (const def of opts.definitions ?? []) {
    if (!Object.isFrozen(def) || !Object.isFrozen(def.messages)) return null;
    for (const locale of Object.keys(def.messages)) {
      if (!Object.isFrozen(def.messages[locale])) return null;
    }
    source.push(def);
  }
  if (opts.keysByNamespace) {
    for (const ns of opts.namespaces) {
      const keys = opts.keysByNamespace[ns];
      source.push(keys);
      for (const key of keys ?? []) source.push(key);
    }
  }
  return source;
}

function hasFilteredKeysBeforeMissing(
  namespaces: readonly PrecomputedNamespace[],
  opts: { keyFilter?: (key: string) => boolean },
): boolean {
  for (let g = 0; g < namespaces.length; g++) {
    const group = namespaces[g];
    if (!group) continue;
    const entries = group.entries;
    if (!opts.keyFilter) {
      if (entries.length > 0) return true;
      continue;
    }
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (entry && (!opts.keyFilter || opts.keyFilter(entry.key))) return true;
    }
  }
  return false;
}

function buildPrecomputedPlan(
  namespaces: readonly string[],
  opts: {
    definitions?: TranslationDefinition[];
    keysByNamespace?: Record<string, string[]>;
  },
  /** The definitions the static resolver was created with. */
  resolverDefinitions: readonly TranslationDefinition[] | undefined,
): PrecomputedPlan {
  const firstDefByName = new Map<string, TranslationDefinition>();
  const lastDefByName = new Map<string, TranslationDefinition>();
  if (opts.definitions) {
    for (const def of opts.definitions) {
      if (!firstDefByName.has(def.name)) {
        firstDefByName.set(def.name, def);
      }
    }
  }
  for (const def of resolverDefinitions ?? []) lastDefByName.set(def.name, def);

  const precomputedNamespaces: PrecomputedNamespace[] = [];
  let missingNamespace: string | null = null;
  let totalEntries = 0;

  for (const ns of namespaces) {
    const rawKeys = listNamespaceKeys(ns, firstDefByName, opts.keysByNamespace);
    if (rawKeys.length === 0) {
      if (missingNamespace === null) {
        missingNamespace = ns;
      }
      continue;
    }

    if (missingNamespace !== null) {
      continue;
    }

    const entries: PrecomputedEntry[] = rawKeys.map((key) => ({
      key,
      fullKey: `${ns}.${key}`,
    }));

    precomputedNamespaces.push({
      ns,
      resolverDef: lastDefByName.get(ns),
      hasDot: ns.includes('.'),
      entries,
    });
    totalEntries += entries.length;
  }

  return {
    missingNamespace,
    namespaces: precomputedNamespaces,
    totalEntries,
  };
}

function normalizeKeyOrder(keys: readonly string[]): string[] {
  if (keys.length <= 1) return [...keys];
  return Object.keys(Object.fromEntries(keys.map((k) => [k, true])));
}

function listNamespaceKeys(
  namespace: string,
  firstDefByName: Map<string, TranslationDefinition>,
  keysByNamespace?: Record<string, string[]>,
): string[] {
  const explicit = keysByNamespace?.[namespace];
  if (explicit) {
    return normalizeKeyOrder(explicit);
  }

  const def = firstDefByName.get(namespace);
  if (!def) return [];

  const keys: string[] = [];
  for (const loc of Object.keys(def.messages)) {
    const messages = def.messages[loc];
    if (messages) {
      for (const key of Object.keys(messages)) {
        keys.push(key);
      }
    }
  }
  return normalizeKeyOrder(keys);
}

function packPrecomputedBounded(
  namespaces: readonly PrecomputedNamespace[],
  opts: { keyFilter?: (key: string) => boolean },
  ctx: ExecutionContext,
  locale: string,
  useLive: boolean,
  staticResolver: ReturnType<typeof createTranslationResolver> | null,
  maxTokens: number,
): string {
  // Every formatted entry `${key}: ${value}` is at least 2 chars (1 token), and any subsequent
  // entry adds a 1-token `\n\n` separator plus at least 1 token (>= 2 tokens total).
  if (maxTokens < 1) return '';

  const parts: string[] = [];
  let used = 0;

  if (useLive) {
    for (let g = 0; g < namespaces.length; g++) {
      const group = namespaces[g];
      if (!group) continue;
      const entries = group.entries;
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry || (opts.keyFilter && !opts.keyFilter(entry.key))) continue;
        const text = `${entry.key}: ${ctx.translations.t(entry.fullKey)}`;
        const blockTokens = estimateTokens(text);
        const separatorTokens = parts.length > 0 ? 1 : 0;
        if (used + separatorTokens + blockTokens > maxTokens) {
          return parts.join('\n\n');
        }
        used += separatorTokens + blockTokens;
        parts.push(text);
        if (used + 2 > maxTokens) {
          return parts.join('\n\n');
        }
      }
    }
    return parts.join('\n\n');
  }

  for (let g = 0; g < namespaces.length; g++) {
    const group = namespaces[g];
    if (!group) continue;
    const entries = group.entries;
    if (group.hasDot && staticResolver) {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry || (opts.keyFilter && !opts.keyFilter(entry.key))) continue;
        const text = `${entry.key}: ${staticResolver.t(locale, entry.fullKey)}`;
        const blockTokens = estimateTokens(text);
        const separatorTokens = parts.length > 0 ? 1 : 0;
        if (used + separatorTokens + blockTokens > maxTokens) {
          return parts.join('\n\n');
        }
        used += separatorTokens + blockTokens;
        parts.push(text);
        if (used + 2 > maxTokens) {
          return parts.join('\n\n');
        }
      }
      continue;
    }

    const def = group.resolverDef;
    const defaultMessages = def?.messages[def.defaultLocale];
    const messages = def ? (def.messages[locale] ?? defaultMessages) : undefined;

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry || (opts.keyFilter && !opts.keyFilter(entry.key))) continue;
      const value = messages
        ? (messages[entry.key] ?? defaultMessages?.[entry.key] ?? entry.fullKey)
        : entry.fullKey;
      const text = `${entry.key}: ${value}`;
      const blockTokens = estimateTokens(text);
      const separatorTokens = parts.length > 0 ? 1 : 0;
      if (used + separatorTokens + blockTokens > maxTokens) {
        return parts.join('\n\n');
      }
      used += separatorTokens + blockTokens;
      parts.push(text);
      if (used + 2 > maxTokens) {
        return parts.join('\n\n');
      }
    }
  }

  return parts.join('\n\n');
}

function packPrecomputedUnbounded(
  namespaces: readonly PrecomputedNamespace[],
  opts: { keyFilter?: (key: string) => boolean },
  ctx: ExecutionContext,
  locale: string,
  useLive: boolean,
  staticResolver: ReturnType<typeof createTranslationResolver> | null,
): string {
  const parts: string[] = [];

  if (useLive) {
    for (let g = 0; g < namespaces.length; g++) {
      const group = namespaces[g];
      if (!group) continue;
      const entries = group.entries;
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry || (opts.keyFilter && !opts.keyFilter(entry.key))) continue;
        parts.push(`${entry.key}: ${ctx.translations.t(entry.fullKey)}`);
      }
    }
    return parts.join('\n\n');
  }

  for (let g = 0; g < namespaces.length; g++) {
    const group = namespaces[g];
    if (!group) continue;
    const entries = group.entries;
    if (group.hasDot && staticResolver) {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry || (opts.keyFilter && !opts.keyFilter(entry.key))) continue;
        parts.push(`${entry.key}: ${staticResolver.t(locale, entry.fullKey)}`);
      }
      continue;
    }

    const def = group.resolverDef;
    const defaultMessages = def?.messages[def.defaultLocale];
    const messages = def ? (def.messages[locale] ?? defaultMessages) : undefined;

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry || (opts.keyFilter && !opts.keyFilter(entry.key))) continue;
      const value = messages
        ? (messages[entry.key] ?? defaultMessages?.[entry.key] ?? entry.fullKey)
        : entry.fullKey;
      parts.push(`${entry.key}: ${value}`);
    }
  }

  return parts.join('\n\n');
}
