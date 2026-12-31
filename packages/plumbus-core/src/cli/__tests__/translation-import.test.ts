import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineTranslation } from '../../define/index.js';
import { registerTranslationCommand } from '../commands/translation.js';
import * as discovery from '../discover.js';

describe('plumbus translation import', () => {
  let root: string;
  let exitCode: typeof process.exitCode;
  const catalog = defineTranslation({
    name: 'common',
    defaultLocale: 'en',
    locales: ['en', 'fr'],
    messages: {
      en: { 'nav.home': 'Home', greeting: 'Hello', title: 'Title' },
      fr: { 'nav.home': 'Accueil', greeting: 'Salut', title: 'Titre' },
    },
  });

  const file = (name: string) => path.join(root, name);
  const output = '.plumbus/translation-import.json';
  const read = (name: string) => fs.readFileSync(file(name), 'utf8');
  const write = (name: string, content: string) => fs.writeFileSync(file(name), content);

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'plumbus-translations-'));
    fs.mkdirSync(file('app/translations'), { recursive: true });
    fs.mkdirSync(file('input'));
    write('plumbus.config.json', '{}');
    write('app/translations/common.translation.ts', '// dynamic app-owned catalog');
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(discovery, 'discoverResources').mockResolvedValue({
      translations: [catalog],
      capabilities: [],
      entities: [],
      flows: [],
      events: [],
      prompts: [],
      schemas: {},
    });
    exitCode = process.exitCode;
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = exitCode;
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function run(...args: string[]) {
    const program = new Command();
    registerTranslationCommand(program);
    await program.parseAsync(['translation', 'import', ...args], { from: 'user' });
  }

  it('merges JSON into a review file without changing frozen messages or app sources', async () => {
    const input = JSON.stringify({
      'common.nav.home': 'Bienvenue',
      'common.greeting': '',
      'common.title': '   ',
      'common.toString': 'skip',
      'unknown.key': 'skip',
    });
    write('input/fr.json', input);
    await run('--file', 'input/fr.json');
    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(read(output))).toEqual({
      common: { fr: { 'nav.home': 'Bienvenue', greeting: 'Salut', title: 'Titre' } },
    });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining(output));
    expect(read('input/fr.json')).toBe(input);
    expect(read('app/translations/common.translation.ts')).toBe('// dynamic app-owned catalog');
    expect(catalog.messages.fr?.['nav.home']).toBe('Accueil');
  });

  it('combines JSON and XLIFF without borrowing targets across unit boundaries', async () => {
    write('input/fr.json', '{"common.title":"Une page"}');
    write(
      'input/common.fr.xlf',
      `<xliff trgLang="fr"><file id="common">
      <unit id="nav.home"><segment><source>Home</source></segment></unit>
      <unit id="greeting"><segment><target>Bonjour &amp; bienvenue</target></segment></unit>
      <unit id="title"><segment><target></target></segment></unit>
    </file></xliff>`,
    );
    await run('--dir', 'input');
    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(read(output))).toEqual({
      common: { fr: { 'nav.home': 'Accueil', greeting: 'Bonjour & bienvenue', title: 'Une page' } },
    });
  });

  it.each([
    '{"common.greeting":""}',
    '{"common.unknown":"skip"}',
    '{"common.greeting":42}',
    '{',
  ])('fails without writing or reporting a merge for %s', async (raw) => {
    write('input/fr.json', raw);
    await run('--file', 'input/fr.json');
    expect(process.exitCode).toBe(1);
    expect(fs.existsSync(file(output))).toBe(false);
    expect(console.error).toHaveBeenCalled();
    expect(console.log).not.toHaveBeenCalled();
  });

  it('preserves the previous review file if any input fails validation', async () => {
    fs.mkdirSync(file('.plumbus'));
    write(output, '{"previous":true}');
    write('input/en.json', '{"common.title":"New title"}');
    write('input/fr.json', '{"common.greeting":42}');
    await run('--dir', 'input');
    expect(process.exitCode).toBe(1);
    expect(read(output)).toBe('{"previous":true}');
    expect(console.log).not.toHaveBeenCalled();
  });

  it('rejects a symlink to a source file without reporting success', async () => {
    fs.mkdirSync(file('.plumbus'));
    fs.symlinkSync(file('app/translations/common.translation.ts'), file(output));
    write('input/fr.json', '{"common.greeting":"Bonjour"}');
    await run('--file', 'input/fr.json');
    expect(process.exitCode).toBe(1);
    expect(read('app/translations/common.translation.ts')).toBe('// dynamic app-owned catalog');
    expect(console.log).not.toHaveBeenCalled();
  });
});
