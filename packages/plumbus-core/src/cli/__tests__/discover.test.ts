import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { discoverResources, hasAppDirectory } from '../discover.js';

describe('discoverResources', () => {
  const tmpDirs: string[] = [];

  function makeTmpDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plumbus-discover-'));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of tmpDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
    tmpDirs.length = 0;
  });

  it('returns empty when app/ directory does not exist', async () => {
    const root = makeTmpDir();
    const result = await discoverResources(root);
    expect(result.capabilities).toEqual([]);
    expect(result.entities).toEqual([]);
    expect(result.flows).toEqual([]);
    expect(result.events).toEqual([]);
    expect(result.prompts).toEqual([]);
    expect(result.schemas).toEqual({});
  });

  it('hasAppDirectory returns false when app/ missing', () => {
    const root = makeTmpDir();
    expect(hasAppDirectory(root)).toBe(false);
  });

  it('hasAppDirectory returns true when app/ exists', () => {
    const root = makeTmpDir();
    fs.mkdirSync(path.join(root, 'app'));
    expect(hasAppDirectory(root)).toBe(true);
  });

  it('returns empty arrays when app/ subdirs are empty', async () => {
    const root = makeTmpDir();
    const dirs = ['capabilities', 'entities', 'flows', 'events', 'prompts'];
    for (const d of dirs) {
      fs.mkdirSync(path.join(root, 'app', d), { recursive: true });
    }
    const result = await discoverResources(root);
    expect(result.capabilities).toEqual([]);
    expect(result.entities).toEqual([]);
  });
  it('expands exported collections of resources and counts each resource once', async () => {
    const root = makeTmpDir();
    const dir = path.join(root, 'app', 'capabilities');
    fs.mkdirSync(dir, { recursive: true });
    const capability = (name: string) =>
      `{ name: '${name}', kind: 'action', domain: 'addon', handler() {}, effects: { data: [], events: [], external: [], ai: false } }`;
    fs.writeFileSync(
      path.join(dir, 'addon.js'),
      [
        `const one = ${capability('one')};`,
        `export const addonCapabilities = Object.freeze({ one, two: ${capability('two')} });`,
        `export const more = [${capability('three')}];`,
        'export { one };',
        // A named object is a resource candidate itself, never a collection.
        `export const settings = { name: 'settings', nested: ${capability('hidden')} };`,
      ].join('\n'),
    );
    const result = await discoverResources(root);
    expect(result.capabilities.map((c) => c.name).sort()).toEqual(['one', 'three', 'two']);
  });

  it('discovers nested decision definitions and snapshots their questions', async () => {
    const root = makeTmpDir();
    const dir = path.join(root, 'app', 'decisions', 'billing');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'refund.js'),
      `export default {kind: 'decision', name: 'billing.refund', questions: {refund: {type: 'probability', instructions: 'Refund?'}}};`,
    );
    const result = await discoverResources(root);
    expect(result.decisions?.map((decision) => decision.name)).toEqual(['billing.refund']);
    expect(Object.isFrozen(result.decisions?.[0])).toBe(true);
  });

  it('fails explicitly when a decision module cannot load', async () => {
    const root = makeTmpDir();
    const dir = path.join(root, 'app', 'decisions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'invalid.js'), 'throw new Error("secret contents");');
    await expect(discoverResources(root)).rejects.toThrow(
      'Unable to load decision module: invalid.js',
    );
  });

  it('skips a flow module that fails to import by default', async () => {
    const root = makeTmpDir();
    const dir = path.join(root, 'app', 'flows');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'broken.js'), 'throw new Error("bad dependency");');
    const result = await discoverResources(root);
    expect(result.flows).toEqual([]);
  });

  it('fails naming the file when a strict flow module cannot load', async () => {
    const root = makeTmpDir();
    const dir = path.join(root, 'app', 'flows', 'billing');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'broken.js'), 'throw new Error("secret contents");');
    const failure = discoverResources(root, { strict: ['flows'] });
    await expect(failure).rejects.toThrow(
      `Unable to load flow module: ${path.join('billing', 'broken.js')}`,
    );
    await expect(failure).rejects.not.toThrow('secret contents');
  });

  it('strict flows skip spec files and __tests__ directories, which only load under the test runner', async () => {
    const root = makeTmpDir();
    const dir = path.join(root, 'app', 'flows', 'billing');
    fs.mkdirSync(path.join(dir, '__tests__'), { recursive: true });
    const outsideRunner = 'throw new Error("describe() outside the test runner");';
    fs.writeFileSync(path.join(dir, 'nightly.spec.ts'), outsideRunner);
    fs.writeFileSync(path.join(dir, 'nightly.spec.js'), outsideRunner);
    fs.writeFileSync(path.join(dir, '__tests__', 'helpers.js'), outsideRunner);
    const result = await discoverResources(root, { strict: ['flows'] });
    expect(result.flows).toEqual([]);
  });

  it('strict flows still skip broken modules in other directories', async () => {
    const root = makeTmpDir();
    fs.mkdirSync(path.join(root, 'app', 'flows'), { recursive: true });
    fs.mkdirSync(path.join(root, 'app', 'capabilities'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'app', 'capabilities', 'broken.js'),
      'throw new Error("bad dependency");',
    );
    const result = await discoverResources(root, { strict: ['flows'] });
    expect(result.capabilities).toEqual([]);
  });

  it('discovers many modules concurrently in deterministic sorted file order', async () => {
    const root = makeTmpDir();
    const dir = path.join(root, 'app', 'entities');
    fs.mkdirSync(dir, { recursive: true });
    const names = Array.from({ length: 16 }, (_, i) => `e${String(i).padStart(2, '0')}`);
    // Write in reverse order to verify deterministic sorting regardless of creation order
    for (const name of [...names].reverse()) {
      fs.writeFileSync(
        path.join(dir, `${name}.js`),
        `export const ${name} = { name: ${JSON.stringify(name)}, fields: { id: { type: 'id', options: {} } } };`,
      );
    }

    const result = await discoverResources(root);
    expect(result.entities.map((e) => e.name)).toEqual(names);
  });

  it('skips tests/, __mocks__/, and __fixtures__/ directories under resource folders', async () => {
    const root = makeTmpDir();
    const capDir = path.join(root, 'app', 'capabilities', 'billing');
    fs.mkdirSync(path.join(capDir, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(capDir, '__mocks__'), { recursive: true });
    fs.mkdirSync(path.join(capDir, '__fixtures__'), { recursive: true });
    const outsideRunner = 'throw new Error("test fixture imported at runtime");';
    fs.writeFileSync(path.join(capDir, 'tests', 'harness.js'), outsideRunner);
    fs.writeFileSync(path.join(capDir, '__mocks__', 'fake.js'), outsideRunner);
    fs.writeFileSync(path.join(capDir, '__fixtures__', 'seed.js'), outsideRunner);
    fs.writeFileSync(
      path.join(capDir, 'charge.js'),
      `export const charge = { name: 'charge', kind: 'action', domain: 'billing', handler() {}, effects: { data: [], events: [], external: [], ai: false } };`,
    );
    const result = await discoverResources(root, { strict: ['capabilities'] });
    expect(result.capabilities.map((c) => c.name)).toEqual(['charge']);
  });

  it('limits discovery to requested buckets when options.only is provided', async () => {
    const root = makeTmpDir();
    fs.mkdirSync(path.join(root, 'app', 'capabilities'), { recursive: true });
    fs.mkdirSync(path.join(root, 'app', 'prompts'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'app', 'capabilities', 'broken.js'),
      'throw new Error("should not be imported");',
    );
    fs.writeFileSync(
      path.join(root, 'app', 'prompts', 'summarize.js'),
      `export const summarize = { name: 'summarize', input: {}, output: {} };`,
    );
    const result = await discoverResources(root, {
      only: ['prompts'],
      strict: ['capabilities', 'prompts'],
    });
    expect(result.capabilities).toEqual([]);
    expect(result.prompts.map((p) => p.name)).toEqual(['summarize']);
  });

  it('discovers schema modules concurrently in deterministic sorted order and reports failures', async () => {
    const root = makeTmpDir();
    const dir = path.join(root, 'app', 'schemas');
    fs.mkdirSync(dir, { recursive: true });
    for (const idx of ['03', '01', '02']) {
      fs.writeFileSync(
        path.join(dir, `s${idx}.js`),
        `import { pgTable, text } from 'drizzle-orm/pg-core';
export const table${idx} = pgTable('t_${idx}', { id: text('id').primaryKey() });`,
      );
    }
    fs.writeFileSync(path.join(dir, 'z-broken.js'), 'throw new Error("broken schema");');

    const failures: string[] = [];
    const result = await discoverResources(root, {
      onLoadError: (failure) => failures.push(`${failure.kind}:${failure.file}`),
    });
    expect(Object.keys(result.schemas)).toEqual(['s01.table01', 's02.table02', 's03.table03']);
    expect(failures).toEqual(['schema:z-broken.js']);

    await expect(discoverResources(root, { strict: ['schemas'] })).rejects.toThrow(
      'Unable to load schema module: z-broken.js',
    );
  });
});
