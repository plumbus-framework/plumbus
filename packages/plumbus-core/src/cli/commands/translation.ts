import {
  assertNoSymlinkPath,
  assertScaffoldName,
  assertPathSegment,
  resolveGeneratedPath,
} from '../scaffold-validation.js';
// ── plumbus translation ──
// Manage translation catalogs: scaffold, export, import, status

import type { Command } from 'commander';
import { z } from 'zod';
import { DataValidationError } from '../../errors/index.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { TranslationDefinition } from '../../types/translation.js';
import { computeStatus, formatTranslationStatus } from '../../translations/status.js';
import { discoverResources } from '../discover.js';
import {
  translationTemplate,
  localeFolderTranslationTemplate,
  localeMessagesTemplate,
} from '../templates/resources.js';
import { findPlumbusProjectRoot, resolvePathWithinProject } from '../project-root.js';
import {
  error,
  exists,
  info,
  resolvePath,
  success,
  toKebabCase,
  warn,
  writeFile,
} from '../utils.js';

// ── XLIFF 2.0 Serialization ──

function toXliff(
  namespace: string,
  sourceLocale: string,
  targetLocale: string,
  sourceMessages: Record<string, string>,
  targetMessages: Record<string, string>,
): string {
  const units = Object.keys(sourceMessages)
    .sort()
    .map((key) => {
      const source = escapeXml(sourceMessages[key] ?? '');
      const target = escapeXml(targetMessages[key] ?? '');
      return `    <unit id="${escapeXml(key)}">
      <notes>
        <note category="namespace">${escapeXml(namespace)}</note>
      </notes>
      <segment>
        <source>${source}</source>
        <target>${target}</target>
      </segment>
    </unit>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<xliff xmlns="urn:oasis:names:tc:xliff:document:2.0" version="2.0"
       srcLang="${sourceLocale}" trgLang="${targetLocale}">
  <file id="${namespace}">
${units}
  </file>
</xliff>
`;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXml(str: string): string {
  return str
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

// ── XLIFF 2.0 Parser (simple regex-based for zero-dependency) ──

interface XliffEntry {
  id: string;
  target: string;
}

function parseXliff(xml: string): { targetLocale: string; fileId: string; entries: XliffEntry[] } {
  const trgLangMatch = xml.match(/trgLang="([^"]+)"/);
  const files = [...xml.matchAll(/<file\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/file>/g)];
  const targetLocale = trgLangMatch?.[1];
  const fileId = files[0]?.[1];
  const body = files[0]?.[2];
  if (!targetLocale || !fileId || !body || files.length !== 1) {
    throw new DataValidationError(
      'Expected a single XLIFF file with a namespace and target locale',
    );
  }

  const entries: XliffEntry[] = [];
  // A unit without a translation must never consume the next unit's target.
  for (const unit of body.matchAll(/<unit\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/unit>/g)) {
    const id = unit[1];
    const target = unit[2]?.match(/<target>([\s\S]*?)<\/target>/)?.[1];
    if (id && target !== undefined) {
      entries.push({ id: unescapeXml(id), target: unescapeXml(target) });
    }
  }

  return { targetLocale, fileId, entries };
}

// ── JSON Flattening ──

function flattenToJson(
  definitions: TranslationDefinition[],
  locale: string,
): Record<string, string> {
  const flat: Record<string, string> = {};
  for (const def of definitions) {
    const messages = def.messages[locale];
    if (!messages) continue;
    for (const [key, value] of Object.entries(messages)) {
      flat[`${def.name}.${key}`] = value;
    }
  }
  return flat;
}

const importOutput = '.plumbus/translation-import.json';

interface TranslationImportOptions {
  format?: string;
  file?: string;
  dir?: string;
}

async function importTranslations(opts: TranslationImportOptions) {
  if (Boolean(opts.file) === Boolean(opts.dir)) {
    throw new DataValidationError('Specify exactly one of --file or --dir');
  }
  if (opts.format !== undefined && !['json', 'xliff'].includes(opts.format)) {
    throw new DataValidationError('Expected --format json or xliff');
  }
  const root = findPlumbusProjectRoot();
  if (!root) throw new DataValidationError('Run translation import from a Plumbus project');
  const input = resolvePathWithinProject(opts.file ?? opts.dir ?? '', root);
  assertNoSymlinkPath(input);
  const files = opts.file
    ? [input]
    : fs
        .readdirSync(input)
        .filter((name) => /\.(json|xlf|xliff)$/.test(name))
        .sort()
        .map((name) => path.join(input, name));
  if (!files.length)
    throw new DataValidationError('No importable files found (.json, .xlf or .xliff)');

  const output = resolveGeneratedPath(root, importOutput);
  if (files.includes(output))
    throw new DataValidationError('Import output cannot also be an input file');
  const { translations } = await discoverResources(root, { strict: ['translations'] });
  const merged: Record<string, TranslationDefinition['messages']> = Object.create(null);
  let matched = 0;
  let skipped = 0;

  function merge(
    def: TranslationDefinition | undefined,
    locale: string,
    key: string,
    value: string,
  ) {
    const messages = def?.messages[locale];
    if (
      !def ||
      !def.locales.includes(locale) ||
      !messages ||
      !Object.hasOwn(messages, key) ||
      !value.trim()
    ) {
      skipped++;
      return;
    }
    // Definitions are deeply frozen. Copy each affected locale once, retaining untranslated keys.
    const locales: TranslationDefinition['messages'] = merged[def.name] ?? Object.create(null);
    merged[def.name] = locales;
    locales[locale] ??= { ...messages };
    locales[locale][key] = value;
    matched++;
  }

  for (const file of files) {
    assertNoSymlinkPath(file);
    const format = opts.format ?? (file.endsWith('.json') ? 'json' : 'xliff');
    const content = fs.readFileSync(file, 'utf8');
    if (format === 'xliff') {
      const { fileId, targetLocale, entries } = parseXliff(content);
      const def = translations.find((d) => d.name === fileId);
      for (const { id, target } of entries) merge(def, targetLocale, id, target);
    } else {
      const locale = path.basename(file, path.extname(file));
      const flat = z.record(z.string()).parse(JSON.parse(content));
      // Match exactly the flat identifiers produced by export, including dotted keys.
      const keys = new Map<string, { def: TranslationDefinition; key: string }>();
      for (const def of translations) {
        if (!def.locales.includes(locale)) continue;
        for (const key of Object.keys(def.messages[locale] ?? {})) {
          const id = `${def.name}.${key}`;
          if (keys.has(id)) throw new DataValidationError(`Ambiguous translation key: ${id}`);
          keys.set(id, { def, key });
        }
      }
      for (const [id, value] of Object.entries(flat)) {
        const match = keys.get(id);
        merge(match?.def, locale, match?.key ?? '', value);
      }
    }
  }

  if (!matched)
    throw new DataValidationError('No non-empty translations matched declared locales and keys');
  // Publish only after all inputs validate. Replacing the file also avoids truncating hard links.
  const temporary = `${output}.${crypto.randomUUID()}.tmp`;
  writeFile(temporary, `${JSON.stringify(merged, null, 2)}\n`, true);
  try {
    fs.renameSync(temporary, output);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  success(`Merged ${matched} translation entries into ${importOutput} (${skipped} skipped)`);
  info('Review and apply these messages to app/translations/. Source files are unchanged.');
}

export function registerTranslationCommand(program: Command): void {
  const cmd = program.command('translation').description('Manage translation catalogs');

  // ── plumbus translation new <name> ──
  cmd
    .command('new <name>')
    .description('Scaffold a new translation catalog')
    .option(
      '--locale-folders',
      'Scaffold per-locale message files under en/ and he/ with a thin assembler',
    )
    .action((name: string, opts: { localeFolders?: boolean }) => {
      assertScaffoldName(name);
      const kebab = toKebabCase(name);

      if (opts.localeFolders) {
        const assemblerPath = resolvePath('app', 'translations', `${kebab}.translation.ts`);
        const enPath = resolvePath('app', 'translations', 'en', `${kebab}.messages.ts`);
        const hePath = resolvePath('app', 'translations', 'he', `${kebab}.messages.ts`);

        if (exists(assemblerPath) || exists(enPath) || exists(hePath)) {
          error(`Translation "${kebab}" already exists`);
          process.exit(1);
        }

        writeFile(enPath, localeMessagesTemplate());
        writeFile(hePath, localeMessagesTemplate());
        writeFile(assemblerPath, localeFolderTranslationTemplate(name));
        success(`Created translation (locale folders):`);
        info(`  app/translations/en/${kebab}.messages.ts`);
        info(`  app/translations/he/${kebab}.messages.ts`);
        info(`  app/translations/${kebab}.translation.ts`);
        return;
      }

      const filePath = resolvePath('app', 'translations', `${kebab}.translation.ts`);

      if (exists(filePath)) {
        error(`Translation "${kebab}" already exists`);
        process.exit(1);
      }

      writeFile(filePath, translationTemplate(name));
      success(`Created translation: app/translations/${kebab}.translation.ts`);
    });

  // ── plumbus translation export ──
  cmd
    .command('export')
    .description('Export translations for external translators')
    .option('--format <format>', 'Output format: json or xliff', 'json')
    .option('--locale <locale>', 'Export only this locale (default: all)')
    .option('--out-dir <path>', 'Output directory', '.plumbus/translations')
    .action(async (opts: { format: string; locale?: string; outDir: string }) => {
      const resources = await discoverResources();
      const definitions = resources.translations;

      if (definitions.length === 0) {
        error('No translation definitions found in app/translations/');
        process.exit(1);
      }

      const outDir = resolvePath(opts.outDir);
      const allLocales = [...new Set(definitions.flatMap((d) => d.locales))];
      const targetLocales = opts.locale ? [opts.locale] : allLocales;
      for (const locale of targetLocales) assertPathSegment(locale);
      for (const definition of definitions) assertPathSegment(definition.name);

      if (opts.format === 'xliff') {
        // Export XLIFF 2.0 files: one per target locale per namespace
        const defaultLocale = definitions[0]?.defaultLocale ?? 'en';
        for (const locale of targetLocales) {
          if (locale === defaultLocale) continue; // Source locale doesn't need XLIFF
          for (const def of definitions) {
            const sourceMessages = def.messages[def.defaultLocale] ?? {};
            const targetMessages = def.messages[locale] ?? {};
            const xliff = toXliff(
              def.name,
              def.defaultLocale,
              locale,
              sourceMessages,
              targetMessages,
            );
            const filePath = resolveGeneratedPath(outDir, `${def.name}.${locale}.xlf`);
            writeFile(filePath, xliff);
          }
        }
        success(`Exported XLIFF 2.0 files to ${opts.outDir}/`);
      } else {
        // Export flat JSON: one file per locale
        for (const locale of targetLocales) {
          const flat = flattenToJson(definitions, locale);
          const filePath = resolveGeneratedPath(outDir, `${locale}.json`);
          writeFile(
            filePath,
            `${JSON.stringify(flat, null, 2)}
`,
          );
        }
        success(`Exported JSON files to ${opts.outDir}/`);
      }
    });

  // ── plumbus translation import ──
  cmd
    .command('import')
    .description('Merge translations into a JSON review file without editing app sources')
    .option(
      '--format <format>',
      'Input format: json or xliff (auto-detected from extension if omitted)',
    )
    .option('--file <path>', 'Import a single file')
    .option('--dir <path>', 'Import all files from a directory')
    .action(async (opts: TranslationImportOptions) => {
      try {
        await importTranslations(opts);
      } catch (err) {
        error(`Translation import failed: ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = 1;
      }
    });

  // ── plumbus translation status ──
  cmd
    .command('status')
    .description('Report translation coverage per namespace and locale')
    .option('--json', 'Output as JSON for CI integration')
    .action(async (opts: { json?: boolean }) => {
      const resources = await discoverResources();
      const definitions = resources.translations;

      if (definitions.length === 0) {
        if (opts.json) {
          console.log(JSON.stringify({ namespaces: [], incomplete: 0 }));
        } else {
          info('No translation definitions found in app/translations/');
        }
        return;
      }

      const status = computeStatus(definitions);

      if (opts.json) {
        console.log(JSON.stringify(status, null, 2));
      } else {
        for (const line of formatTranslationStatus(status)) {
          console.log(line);
        }

        if (status.incomplete > 0) {
          warn(`\n${status.incomplete} locale(s) have incomplete translations`);
        } else {
          success('\nAll translations are complete');
        }
      }

      if (status.incomplete > 0) {
        process.exit(1);
      }
    });
}
