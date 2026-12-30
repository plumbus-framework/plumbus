// ── Lazy CLI Command Registry ──
// Registers Commander command metadata (names, descriptions, arguments, options,
// and nested subcommands) without importing any heavy command modules at startup.
// The real command module is dynamically imported inside `.action()` on demand.

import { Command, InvalidArgumentError } from 'commander';
import { z } from 'zod';

const QueryCacheTtl = z.string().regex(/^\d+$/).pipe(z.coerce.number<string>().int().min(0));

function parseQueryCacheTtl(value: string): number {
  const result = QueryCacheTtl.safeParse(value);
  if (!result.success) {
    throw new InvalidArgumentError('Expected a non-negative integer in milliseconds.');
  }
  return result.data;
}

type CommandRegistrar = (program: Command) => void;
type LazyRegistrarLoader = () => Promise<CommandRegistrar>;

type InternalCommand = Command & {
  _actionHandler?: ((args: unknown[]) => unknown) | null;
  _optionValues?: Record<string, unknown>;
  _optionValueSources?: Record<string, string>;
  rawArgs?: string[];
};

function collectRepeatable(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

function copyParsedState(source: Command, target: Command): void {
  target.args = [...source.args];
  target.processedArgs = [...source.processedArgs];

  const sourceInternal = source as InternalCommand;
  const targetInternal = target as InternalCommand;
  if (sourceInternal.rawArgs) {
    targetInternal.rawArgs = [...sourceInternal.rawArgs];
  }

  if (targetInternal._optionValues) {
    for (const key of Object.keys(targetInternal._optionValues)) {
      delete targetInternal._optionValues[key];
    }
  }
  if (targetInternal._optionValueSources) {
    for (const key of Object.keys(targetInternal._optionValueSources)) {
      delete targetInternal._optionValueSources[key];
    }
  }

  for (const [key, value] of Object.entries(source.opts())) {
    const optSource = source.getOptionValueSource(key);
    if (optSource !== undefined) {
      target.setOptionValueWithSource(key, value, optSource);
    } else {
      target.setOptionValue(key, value);
    }
  }
}

function resolveAndHydrateRealCommand(
  program: Command,
  delegate: Command,
  commandPath: readonly string[],
  actionCmd: Command | undefined,
): Command | undefined {
  let lazyNode: Command | undefined = program;
  let realNode: Command | undefined = delegate;
  let topRealNode: Command | undefined;

  for (let i = 0; i < commandPath.length; i++) {
    const segment = commandPath[i];
    lazyNode = lazyNode?.commands.find((c) => c.name() === segment);
    realNode = realNode?.commands.find((c) => c.name() === segment);
    if (!realNode) {
      return undefined;
    }
    if (i === 0) {
      topRealNode = realNode;
    }
    if (lazyNode) {
      copyParsedState(lazyNode, realNode);
    }
  }

  if (actionCmd) {
    copyParsedState(actionCmd, realNode);
  }

  if (topRealNode) {
    topRealNode.parent = program;
  }

  return realNode;
}

function bindLazyAction(
  program: Command,
  target: Command,
  loadRegistrar: LazyRegistrarLoader,
  commandPath: readonly string[],
  registerSiblings?: (delegate: Command) => void,
): Command {
  return target.action(async (...actionArgs: unknown[]) => {
    const actionCmd = actionArgs[actionArgs.length - 1] as Command | undefined;
    const register = await loadRegistrar();
    const delegate = new Command().name(program.name());
    delegate.copyInheritedSettings(program);
    register(delegate);
    registerSiblings?.(delegate);

    const realCmd = resolveAndHydrateRealCommand(program, delegate, commandPath, actionCmd);
    const actionHandler = (realCmd as InternalCommand | undefined)?._actionHandler;
    if (!realCmd || !actionHandler) {
      throw new Error(`Lazy command "${commandPath.join(' ')}" did not register an action handler`);
    }

    await actionHandler(realCmd.processedArgs);
  });
}

function registerLazyE2E(program: Command): void {
  const load: LazyRegistrarLoader = async () =>
    (await import('./commands/e2e.js')).registerE2ECommand;
  const e2e = program
    .command('e2e')
    .description('Run end-to-end browser tests (auto-starts frontend server)')
    .option('--frontend-dir <dir>', 'Frontend directory with package.json', 'frontend')
    .option('--port <port>', 'Port for the frontend dev server (or set PLUMBUS_E2E_PORT)')
    .option('--base-url <url>', 'Base URL for the frontend server')
    .option('--config <path>', 'Vitest e2e config file path')
    .option('--skip-server', 'Skip starting the frontend server (assume already running)')
    .option('--prod', 'Run `next start` against a prebuilt `.next` directory instead of `next dev`')
    .allowUnknownOption();
  bindLazyAction(program, e2e, load, ['e2e']);
}

/**
 * Register all CLI commands on `program` with lazy dynamic-import action handlers.
 * Keeps `createCli()` synchronous and lightweight while preserving 100% of the
 * Commander command tree, options, defaults, help text, and preAction hooks.
 */
export function registerLazyCommands(program: Command): void {
  // create
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/create.js')).registerCreateCommand;
    const cmd = program
      .command('create <app-name>')
      .description('Create a new Plumbus application')
      .option('--database <type>', 'Database type', 'postgresql')
      .option('--auth <provider>', 'Auth provider', 'jwt')
      .option('--ai <provider>', 'AI provider', 'openai')
      .option('--compliance <profiles>', 'Compliance profiles (comma-separated)')
      .option(
        '--monorepo',
        'Scaffold a pnpm-workspace monorepo with backend, frontend, and shared libs',
      )
      .option('--ci', 'Scaffold a starter GitHub Actions CI workflow (.github/workflows/ci.yml)')
      .option('--git', 'Initialize a git repository')
      .option('--skip-install', 'Skip dependency installation');
    bindLazyAction(program, cmd, load, ['create']);
  }

  // init
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/init.js')).registerInitCommand;
    const cmd = program
      .command('init')
      .description('Generate AI agent wiring files for the project')
      .option(
        '--agent <format>',
        'Agent format: copilot, cursor, agents-md, claude, all (default: all)',
      )
      .option('--inline', 'Copy full instruction content instead of referencing node_modules')
      .option('--patch', 'Update only Plumbus-managed sections and create missing files')
      .option('--force', 'Replace existing generated wiring files outright')
      .option('--dry-run', 'Show what would change without writing files');
    bindLazyAction(program, cmd, load, ['init']);
  }

  // capability
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/capability.js')).registerCapabilityCommand;
    const cap = program.command('capability').description('Manage capabilities');
    bindLazyAction(
      program,
      cap
        .command('new <name>')
        .description('Scaffold a new capability')
        .option('--kind <kind>', 'Capability kind: query, action, job, eventHandler', 'action')
        .option('--domain <domain>', 'Domain name', 'default'),
      load,
      ['capability', 'new'],
    );
  }

  // flow
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/flow.js')).registerFlowCommand;
    const flow = program.command('flow').description('Manage flows');

    const dlq = flow.command('dead-letter').description('Flow dead-letter operations');
    bindLazyAction(
      program,
      dlq
        .command('list')
        .description('List flow dead-letter rows')
        .option('--limit <n>', 'Max rows', '20')
        .option('--json', 'Output JSON'),
      load,
      ['flow', 'dead-letter', 'list'],
    );
    bindLazyAction(
      program,
      dlq
        .command('retry <executionId>')
        .description(
          'Replay a failed flow step as a new execution (--in-place resets the same execution)',
        )
        .option('--actor <id>', 'Operator identity for attribution')
        .option('--in-place', 'Reset the dead-lettered execution instead of replaying it'),
      load,
      ['flow', 'dead-letter', 'retry'],
    );

    const schedule = flow.command('schedule').description('Flow schedule operations');
    bindLazyAction(
      program,
      schedule
        .command('list')
        .description('List scheduled flows and their cron timings')
        .option('--json', 'Output JSON'),
      load,
      ['flow', 'schedule', 'list'],
    );
    bindLazyAction(
      program,
      schedule
        .command('sync')
        .description('Preview or apply the complete deployed schedule manifest')
        .option('--apply', 'Apply the previewed changes')
        .option(
          '--expected-revision <revision>',
          'Revision from the preview; required with --apply',
        )
        .option(
          '--allow-remove <flows>',
          'Comma-separated flow names whose schedules --apply may remove, or "*" for any',
        ),
      load,
      ['flow', 'schedule', 'sync'],
    );

    bindLazyAction(
      program,
      flow
        .command('new <name>')
        .description('Scaffold a new flow')
        .option('--domain <domain>', 'Domain name', 'default'),
      load,
      ['flow', 'new'],
    );
  }

  // compile-flows
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/compile-flows.js')).registerCompileFlowsCommand;
    bindLazyAction(
      program,
      program
        .command('compile-flows')
        .description('Compile defineFlow modules into signed FlowDefinition JSON')
        .option('-o, --out <dir>', 'Output directory', '.plumbus/compiled-flows')
        .option(
          '--retain <dir...>',
          'Earlier builds’ compiled-flows directories: keep the definitions this build no longer ships in <out>/retained/',
        )
        .option('--json', 'JSON output'),
      load,
      ['compile-flows'],
    );
  }

  // entity
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/entity.js')).registerEntityCommand;
    const entity = program.command('entity').description('Manage entities');
    bindLazyAction(
      program,
      entity.command('new <name>').description('Scaffold a new entity'),
      load,
      ['entity', 'new'],
    );
  }

  // event + events
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/event.js')).registerEventCommand;
    const event = program.command('event').description('Manage events');
    bindLazyAction(program, event.command('new <name>').description('Scaffold a new event'), load, [
      'event',
      'new',
    ]);

    const events = program.command('events').description('Event runtime operations');
    bindLazyAction(
      program,
      events
        .command('status')
        .description('Outbox backlog, DLQ count, queue backend summary')
        .option('--json', 'Output JSON'),
      load,
      ['events', 'status'],
    );

    const dlq = events.command('dead-letter').description('Manage event dead-letter queue');
    bindLazyAction(
      program,
      dlq
        .command('list')
        .description('List event dead-letter rows')
        .option('--limit <n>', 'Max rows', '20')
        .option('--json', 'Output JSON')
        .option('--tenant <ref>', 'Read one tenant plane (app/server.ts dataPlaneResolver)')
        .option('--all-tenants', 'Read every plane app/server.ts listTenantRefs lists'),
      load,
      ['events', 'dead-letter', 'list'],
    );
    bindLazyAction(
      program,
      dlq.command('retry <id>').description('Re-publish a dead-letter event to the events queue'),
      load,
      ['events', 'dead-letter', 'retry'],
    );
    bindLazyAction(
      program,
      dlq
        .command('resolve <id>')
        .description(
          'Mark a dead-letter row resolved without re-publishing it (retention may delete it)',
        )
        .option('--note <text>', 'Why it needs no redelivery')
        .option('--actor <name>', 'Who resolved it', 'cli')
        .option(
          '--tenant <ref>',
          'The row is on this tenant plane (app/server.ts dataPlaneResolver)',
        ),
      load,
      ['events', 'dead-letter', 'resolve'],
    );
    bindLazyAction(
      program,
      dlq
        .command('resolve-all')
        .description(
          'Mark every unresolved dead-letter row matching the filters resolved (discarded), in batches',
        )
        .option('--event-type <type>', 'Only rows of this event type')
        .option('--consumer <id>', 'Only rows of this consumer')
        .option('--before <iso-date>', 'Only rows that failed before this instant')
        .option('--every', 'No filter: every unresolved row (required when no filter is given)')
        .option('--note <text>', 'Why they need no redelivery')
        .option('--actor <name>', 'Who resolved them', 'cli')
        .option('--tenant <ref>', 'One tenant plane (app/server.ts dataPlaneResolver)')
        .option('--all-tenants', 'Every plane app/server.ts listTenantRefs lists'),
      load,
      ['events', 'dead-letter', 'resolve-all'],
    );

    bindLazyAction(
      program,
      events
        .command('replay <eventId>')
        .description('Re-dispatch outbox event(s) to the queue')
        .option('--consumer <id>', 'Clear idempotency for this consumer before replay')
        .option('--from <date>', 'Bulk replay dispatched events from ISO date'),
      load,
      ['events', 'replay'],
    );
  }

  // prompt
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/prompt.js')).registerPromptCommand;
    const prompt = program.command('prompt').description('Manage prompts');
    bindLazyAction(
      program,
      prompt.command('new <name>').description('Scaffold a new prompt'),
      load,
      ['prompt', 'new'],
    );
  }

  // generate
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/generate.js')).registerGenerateCommand;
    bindLazyAction(
      program,
      program
        .command('generate')
        .description('Generate derived artifacts from contracts (types, OpenAPI, manifest)')
        .option('--json', 'Output results as JSON'),
      load,
      ['generate'],
    );
  }

  // mcp
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/mcp.js')).registerMcpCommand;
    const mcp = program
      .command('mcp')
      .description('Model Context Protocol — expose capabilities to AI agents');

    bindLazyAction(
      program,
      mcp
        .command('serve')
        .description('Start an MCP server for capabilities with exposeAs: ["mcp"]')
        .option('--stdio', 'Use stdio transport (default when neither --stdio nor --http is set)')
        .option('--http', 'Use Streamable HTTP transport')
        .option('--port <port>', 'HTTP listen port (or set PLUMBUS_MCP_PORT)')
        .option('--host <host>', 'HTTP listen host', '0.0.0.0')
        .option(
          '--allowed-host <host>',
          'Host header the HTTP server answers, enforced for every client (repeatable or comma-separated; *.domain wildcards)',
          collectRepeatable,
        )
        .option(
          '--allowed-origin <origin>',
          'Browser Origin allowed besides same-origin; when set, other Origins are refused (repeatable or comma-separated)',
          collectRepeatable,
        )
        .option(
          '--max-sessions-per-principal <n>',
          'Fair share of stateful HTTP sessions per principal, applied only at capacity (default 32)',
        )
        .option(
          '--filter-anonymous-discovery',
          'Anonymous discovery lists only the tools an anonymous caller may invoke (or set PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY=true)',
        )
        .option(
          '--no-structured-output',
          "Do not publish tools' outputSchema or return structuredContent (or PLUMBUS_MCP_STRUCTURED_OUTPUT=false)",
        ),
      load,
      ['mcp', 'serve'],
    );
    bindLazyAction(
      program,
      mcp
        .command('generate')
        .description(
          'Generate MCP manifest and skill files (alias for plumbus generate MCP outputs)',
        ),
      load,
      ['mcp', 'generate'],
    );
    bindLazyAction(
      program,
      mcp
        .command('list-tools')
        .description('List MCP-exposed tools from the current app contracts'),
      load,
      ['mcp', 'list-tools'],
    );
  }

  // payments
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/payments.js')).registerPaymentsCommand;
    const payments = program
      .command('payments')
      .description(
        'Payments add-on — check config and provider setup, create webhook destinations, sync the billing catalog',
      );

    bindLazyAction(
      program,
      payments
        .command('doctor')
        .description(
          'Check the payments config; with --live, also check keys and webhooks at the provider',
        )
        .option(
          '--live',
          'Call the provider to check keys, Connect access, and webhook destinations',
        )
        .option(
          '--webhook-url <url>',
          'Public URL of the payments webhook route, to compare with the provider',
        )
        .option('--fail-on-warning', 'Exit with failure on warnings as well as errors')
        .option('--json', 'Print findings as JSON'),
      load,
      ['payments', 'doctor'],
    );

    const webhooks = payments
      .command('webhooks')
      .description('Manage provider webhook destinations');
    bindLazyAction(
      program,
      webhooks
        .command('setup')
        .description('Create the webhook destinations the payments add-on needs, pointing at --url')
        .requiredOption('--url <url>', 'Public URL of the payments webhook route')
        .option('--json', 'Print the result as JSON'),
      load,
      ['payments', 'webhooks', 'setup'],
    );

    const catalog = payments
      .command('catalog')
      .description(
        'The billing catalog (plans, prices, features, meters) from `billing` in the payments config',
      );
    bindLazyAction(
      program,
      catalog
        .command('sync')
        .description('Create or update the catalog at the provider so it matches the config')
        .option('--json', 'Print the result as JSON'),
      load,
      ['payments', 'catalog', 'sync'],
    );
    bindLazyAction(
      program,
      catalog
        .command('check')
        .description(
          'Compare the catalog at the provider with the config without changing it; fails when they differ',
        )
        .option('--json', 'Print the result as JSON'),
      load,
      ['payments', 'catalog', 'check'],
    );
  }

  // voice
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/voice.js')).registerVoiceCommand;
    const voice = program.command('voice').description('Realtime voice worker and tooling');
    bindLazyAction(
      program,
      voice
        .command('build')
        .description('Compile scoped voice application modules for production workers')
        .option('--out-dir <directory>', 'Empty output directory', '.plumbus/voice-build'),
      load,
      ['voice', 'build'],
    );
    bindLazyAction(
      program,
      voice
        .command('worker')
        .description('Join a LiveKit voice room as the agent worker (dev: --room <sessionId>)')
        .option('--room <room>', 'LiveKit room name to join (typically interview sessionId)')
        .option('--voice <name>', 'Voice definition name to use')
        .option(
          '--compiled <directory>',
          'Run a compiled voice application without TypeScript loaders',
        ),
      load,
      ['voice', 'worker'],
    );
  }

  // api
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/api.js')).registerApiCommand;
    const api = program
      .command('api')
      .description('External API contract — validate, generate OpenAPI/docs, diff');

    bindLazyAction(
      program,
      api
        .command('validate')
        .description('Validate API manifest, policy, path params, fixtures, and governance')
        .option('--manifest <path>', 'Path to API manifest (default: ./api.yaml)')
        .option('--json', 'Output results as JSON')
        .option(
          '--fail-on-governance',
          'Exit with failure when advisory governance signals are present (default: advisory only)',
        )
        .option(
          '--fail-on-security',
          'Kept for compatibility; security findings of error severity fail the command by default since 0.9',
        )
        .option(
          '--no-fail-on-security',
          'Report API security findings without failing the command (opt out of the 0.9 default)',
        ),
      load,
      ['api', 'validate'],
    );

    const apiGen = api.command('generate').description('Generate API artifacts');
    bindLazyAction(
      program,
      apiGen
        .command('openapi')
        .description('Generate OpenAPI specification')
        .requiredOption('--out <file>', 'Output file path')
        .option('--format <format>', 'json or yaml', 'json')
        .option(
          '--openapi-version <version>',
          'OpenAPI document version to emit (3.0.3 or 3.1.0)',
          '3.0.3',
        )
        .option('--manifest <path>', 'Path to API manifest'),
      load,
      ['api', 'generate', 'openapi'],
    );
    bindLazyAction(
      program,
      apiGen
        .command('docs')
        .description('Generate Markdown API documentation')
        .requiredOption('--out <dir>', 'Output directory')
        .option('--manifest <path>', 'Path to API manifest'),
      load,
      ['api', 'generate', 'docs'],
    );

    bindLazyAction(
      program,
      api
        .command('diff')
        .description('Compare current OpenAPI against a published spec')
        .requiredOption('--against <file>', 'Previously published OpenAPI file')
        .option(
          '--openapi-version <version>',
          'OpenAPI document version to generate the current spec at (3.0.3 or 3.1.0)',
          '3.0.3',
        )
        .option('--manifest <path>', 'Path to API manifest')
        .option('--json', 'Output as JSON'),
      load,
      ['api', 'diff'],
    );

    const fixtures = api
      .command('test-fixtures')
      .description('Validate API test fixtures against capability schemas');
    bindLazyAction(
      program,
      fixtures
        .command('validate')
        .description('Validate fixture files')
        .option('--json', 'Output as JSON'),
      load,
      ['api', 'test-fixtures', 'validate'],
    );
  }

  // migrate
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/migrate.js')).registerMigrateCommand;
    const migrate = program.command('migrate').description('Database migration management');
    bindLazyAction(
      program,
      migrate
        .command('generate')
        .description('Generate migration SQL files from entity definitions')
        .option('--json', 'Output as JSON'),
      load,
      ['migrate', 'generate'],
    );
    bindLazyAction(
      program,
      migrate
        .command('new <name>')
        .description(
          'Create an empty hand-written SQL migration in the journal (extensions, triggers, functions, indexes on framework tables, table storage settings)',
        )
        .option('--no-transaction', 'Run it outside a transaction (CREATE INDEX CONCURRENTLY)')
        .option('--json', 'Output as JSON'),
      load,
      ['migrate', 'new'],
    );
    bindLazyAction(
      program,
      migrate
        .command('reconcile')
        .description('Backfill migration history when the live database is already in sync')
        .option('--json', 'Output as JSON')
        .option('--dry-run', 'Preview the migrations that would be marked as applied')
        .option(
          '--database <name>',
          'Named database to reconcile (defaults to config.database.database)',
        ),
      load,
      ['migrate', 'reconcile'],
    );
    bindLazyAction(
      program,
      migrate
        .command('apply')
        .description('Apply pending migrations to the database')
        .option('--json', 'Output as JSON')
        .option('--create-db', 'Create the database if it does not exist')
        .option(
          '--database <name>',
          'Named database to apply to (defaults to config.database.database)',
        )
        .option(
          '--lock-timeout <ms>',
          'lock_timeout for each migration statement, in ms; 0 waits forever (default: PLUMBUS_MIGRATION_LOCK_TIMEOUT_MS, else 5000)',
        )
        .option(
          '--lock-retries <n>',
          'Retries after a lock timeout (default: PLUMBUS_MIGRATION_LOCK_RETRIES, else 3)',
        ),
      load,
      ['migrate', 'apply'],
    );
    bindLazyAction(
      program,
      migrate
        .command('push')
        .description(
          'Push entity schemas directly to the database (no migration files, ideal for dev)',
        )
        .option('--json', 'Output as JSON')
        .option('--create-db', 'Create the database if it does not exist')
        .option(
          '--database <name>',
          'Named database to push to (defaults to config.database.database)',
        ),
      load,
      ['migrate', 'push'],
    );
    bindLazyAction(
      program,
      migrate
        .command('rollback')
        .description('Rollback the last applied migration')
        .option('--json', 'Output as JSON')
        .option(
          '--database <name>',
          'Named database to roll back (defaults to config.database.database)',
        ),
      load,
      ['migrate', 'rollback'],
    );
  }

  // db
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/migrate.js')).registerDbCommand;
    const db = program.command('db').description('Database lifecycle management');
    bindLazyAction(
      program,
      db
        .command('create')
        .description('Create the application database from config')
        .option('--json', 'Output as JSON')
        .option('--test', 'Also create a separate test database (<dbname>_test)'),
      load,
      ['db', 'create'],
    );
    bindLazyAction(
      program,
      db
        .command('reset')
        .description('Drop and recreate the database, then apply all migrations')
        .option('--json', 'Output as JSON')
        .option('--test', 'Reset the test database instead'),
      load,
      ['db', 'reset'],
    );
  }

  // verify
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/verify.js')).registerVerifyCommand;
    bindLazyAction(
      program,
      program
        .command('verify')
        .description('Run governance checks and report results')
        .option('--json', 'Output as JSON'),
      load,
      ['verify'],
    );
  }

  // certify
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/certify.js')).registerCertifyCommand;
    const certify = program.command('certify').description('Policy certification');
    bindLazyAction(
      program,
      certify
        .command('policy <name>')
        .description(
          'Run policy compatibility assessment (pci_dss, gdpr, soc2, hipaa, internal_security_baseline)',
        )
        .option('--json', 'Output as JSON'),
      load,
      ['certify', 'policy'],
    );
  }

  // agent
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/agent.js')).registerAgentCommand;
    const agent = program.command('agent').description('AI agent management');
    bindLazyAction(
      program,
      agent
        .command('brief <resource> <name>')
        .description('Generate AI-agent-friendly documentation for a resource')
        .option('--json', 'Output as JSON'),
      load,
      ['agent', 'brief'],
    );
    bindLazyAction(
      program,
      agent.command('sync').description('Regenerate project brief and update agent config files'),
      load,
      ['agent', 'sync'],
    );
  }

  // rag
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/rag.js')).registerRagCommand;
    const rag = program.command('rag').description('RAG pipeline management');
    bindLazyAction(
      program,
      rag
        .command('ingest <path>')
        .description('Ingest documents into the RAG pipeline')
        .option('--source <source>', 'Source label for the document')
        .option('--tenant-id <tenantId>', 'Tenant ID for isolation')
        .option('--classification <level>', 'Data classification level')
        .option('--json', 'Output as JSON'),
      load,
      ['rag', 'ingest'],
    );
  }

  // run
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/run.js')).registerRunCommand;
    bindLazyAction(
      program,
      program
        .command('run <script>')
        .description('Run an app command script from app/commands/')
        .option('--json', 'Output as JSON')
        .allowUnknownOption(true)
        .allowExcessArguments(true),
      load,
      ['run'],
    );
  }

  // seed
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/seed.js')).registerSeedCommand;
    bindLazyAction(
      program,
      program
        .command('seed')
        .description('Run seed files from app/seeds/ to populate the database')
        .option('--json', 'Output as JSON')
        .option('--file <name>', 'Run a specific seed file instead of all'),
      load,
      ['seed'],
    );
  }

  // ui
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/ui.js')).registerUiCommand;
    const ui = program
      .command('ui')
      .description('Generate frontend source files and scaffolds with @plumbus/ui');

    bindLazyAction(
      program,
      ui
        .command('generate')
        .description(
          'Generate UI modules (client, hooks, auth, form hints) from discovered contracts',
        )
        .option(
          '--out-dir <path>',
          'Output directory (auto-detects frontend/; required when none is found)',
        )
        .option('--base-url <url>', 'Base URL prepended to generated API calls', '')
        .option('--auth-provider <provider>', 'Auth provider for generated auth helpers', 'jwt')
        .option(
          '--auth-transport <transport>',
          'Auth credential transport for generated modules: session (default, HttpOnly cookie) or bearer (token in localStorage)',
        )
        .option('--token-key <key>', 'Storage key for generated auth helpers')
        .option('--multi-tenant', 'Include tenant helpers in generated auth module')
        .option('--include-jsdoc', 'Emit JSDoc comments in generated client and hook modules')
        .option(
          '--split-locale-bundles',
          'Emit per-locale message bundles under i18n/locales/ (default: single i18n/messages.ts)',
        )
        .option(
          '--server-locale-cookie',
          'Resolve locale from the plumbus-ui-locale cookie in the request config (dynamic rendering; not compatible with output: export)',
        )
        .option(
          '--lazy-locales',
          'Bundle only the default locale with the client and load others when shown; pass initialMessages with a non-default initialLocale (implies --split-locale-bundles)',
        )
        .option(
          '--server-messages',
          'Keep message catalogs out of the browser bundle: the root layout passes initialMessages, other locales load on switch (implies --split-locale-bundles)',
        )
        .option(
          '--split-client',
          'Emit one module per endpoint and hook behind lib/client.ts and hooks/hooks.ts, so a page bundles only what it calls',
        )
        .option(
          '--dedupe-queries',
          'Share concurrent identical GET calls in the generated client (each caller gets its own copy)',
        )
        .option(
          '--query-cache-ttl <ms>',
          'Cache successful browser GETs for this many milliseconds and share concurrent requests',
          parseQueryCacheTtl,
          0,
        )
        .option(
          '--skip-locale-parity',
          'Skip translation coverage check before generating i18n modules (warns; not recommended for CI)',
        )
        .option('--json', 'Output generated file list as JSON'),
      load,
      ['ui', 'generate'],
    );

    bindLazyAction(
      program,
      ui
        .command('deps')
        .description(
          'Check that the app takes the packages @plumbus/ui supplies (Next.js, React, Tailwind, TypeScript) from it',
        )
        .option('--json', 'Output the report as JSON'),
      load,
      ['ui', 'deps'],
    );

    bindLazyAction(
      program,
      ui
        .command('nextjs [output-dir]')
        .description('Scaffold a Next.js frontend wired to generated Plumbus UI modules')
        .option('--app-name <name>', 'Application name used in the generated Next.js app')
        .option(
          '--api-base-url <url>',
          'Absolute API base URL (required unless NEXT_PUBLIC_API_BASE_URL or API_BASE_URL is set)',
        )
        .option('--base-url <url>', 'Client base URL used by generated frontend modules')
        .option('--auth-provider <provider>', 'Auth provider for generated auth helpers', 'jwt')
        .option(
          '--auth-transport <transport>',
          'Auth credential transport for generated modules: session (default, HttpOnly cookie) or bearer (token in localStorage)',
        )
        .option('--token-key <key>', 'Storage key for generated auth helpers')
        .option('--multi-tenant', 'Include tenant helpers in generated auth module')
        .option('--include-jsdoc', 'Emit JSDoc comments in generated client and hook modules')
        .option('--no-auth', 'Disable auth wiring in the generated Next.js app')
        .option('--force', 'Overwrite existing scaffold files (page.tsx, layout.tsx, etc.)')
        .option(
          '--skip-locale-parity',
          'Skip translation coverage check before generating i18n modules (warns; not recommended for CI)',
        )
        .option('--json', 'Output generated file list as JSON'),
      load,
      ['ui', 'nextjs'],
    );

    bindLazyAction(
      program,
      ui
        .command('e2e [output-dir]')
        .description('Scaffold vitest + Playwright E2E test files by scanning the frontend pages')
        .option('--frontend-dir <dir>', 'Frontend directory to scan for pages', 'frontend')
        .option('--base-url <url>', 'Frontend base URL (required unless E2E_BASE_URL is set)'),
      load,
      ['ui', 'e2e'],
    );
  }

  // browser-extension
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/browser-extension.js')).registerBrowserExtensionCommand;
    const be = program
      .command('browser-extension')
      .description('Scaffold a wxt browser extension wired to Plumbus capabilities');
    bindLazyAction(
      program,
      be
        .command('scaffold [output-dir]')
        .description('Generate a Chrome/Firefox extension project')
        .option('--app-name <name>', 'Application name for the generated extension')
        .option('--api-base-url <url>', 'Absolute API base URL (required)', '')
        .option('--browser <target>', 'chrome | firefox | both', 'both')
        .option('--force', 'Overwrite existing scaffold files')
        .option('--json', 'Emit machine-readable result JSON'),
      load,
      ['browser-extension', 'scaffold'],
    );
  }

  // upgrade
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/upgrade.js')).registerUpgradeCommand;
    bindLazyAction(
      program,
      program
        .command('upgrade')
        .description('Migrate legacy artifacts and report version status after framework upgrades')
        .option('--dry-run', 'Show what would be migrated without making changes'),
      load,
      ['upgrade'],
    );
  }

  // doctor
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/doctor.js')).registerDoctorCommand;
    bindLazyAction(
      program,
      program
        .command('doctor')
        .description('Check environment readiness')
        .option('--json', 'Output as JSON'),
      load,
      ['doctor'],
    );
  }

  // dev
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/dev.js')).registerDevCommand;
    bindLazyAction(
      program,
      program
        .command('dev')
        .description('Start development server with hot-reload')
        .option('-p, --port <port>', 'Server port (or set PLUMBUS_DEV_PORT)')
        .option('-H, --host <host>', 'Server host', 'localhost')
        .option('--json', 'Output JSON'),
      load,
      ['dev'],
    );
  }

  // start
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/start.js')).registerStartCommand;
    bindLazyAction(
      program,
      program
        .command('start')
        .description('Start production server')
        .option('-p, --port <port>', 'Server port (or set PLUMBUS_START_PORT)')
        .option('-H, --host <host>', 'Server host', '0.0.0.0'),
      load,
      ['start'],
    );
  }

  // worker
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/worker.js')).registerWorkerCommand;
    const worker = program.command('worker').description('Background worker process');
    bindLazyAction(
      program,
      worker
        .command('start', { isDefault: true })
        .description('Start the worker pool (default)')
        .option(
          '--health-port <port>',
          'Health/metrics HTTP port (or set PLUMBUS_WORKER_HEALTH_PORT)',
        )
        .option('-H, --host <host>', 'Health server host', '0.0.0.0'),
      load,
      ['worker', 'start'],
    );
    bindLazyAction(
      program,
      worker
        .command('status')
        .description('Summarize worker-related configuration (static check)')
        .option('--json', 'Output JSON'),
      load,
      ['worker', 'status'],
    );
  }

  // test (attaches sibling `e2e` so `plumbus test --all` works seamlessly)
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/test.js')).registerTestCommand;
    bindLazyAction(
      program,
      program
        .command('test')
        .description('Run unit tests using vitest (provided by the framework)')
        .option('--all', 'Run both unit tests and e2e tests')
        .allowUnknownOption()
        .allowExcessArguments()
        .helpOption(false),
      load,
      ['test'],
      (delegate) => {
        const existingE2E = program.commands.find((c) => c.name() === 'e2e');
        if (existingE2E) {
          (delegate.commands as Command[]).push(existingE2E);
        } else {
          registerLazyE2E(delegate);
        }
      },
    );
  }

  // translation
  {
    const load: LazyRegistrarLoader = async () =>
      (await import('./commands/translation.js')).registerTranslationCommand;
    const tr = program.command('translation').description('Manage translation catalogs');
    bindLazyAction(
      program,
      tr
        .command('new <name>')
        .description('Scaffold a new translation catalog')
        .option(
          '--locale-folders',
          'Scaffold per-locale message files under en/ and he/ with a thin assembler',
        ),
      load,
      ['translation', 'new'],
    );
    bindLazyAction(
      program,
      tr
        .command('export')
        .description('Export translations for external translators')
        .option('--format <format>', 'Output format: json or xliff', 'json')
        .option('--locale <locale>', 'Export only this locale (default: all)')
        .option('--out-dir <path>', 'Output directory', '.plumbus/translations'),
      load,
      ['translation', 'export'],
    );
    bindLazyAction(
      program,
      tr
        .command('import')
        .description('Import translations from external files')
        .option(
          '--format <format>',
          'Input format: json or xliff (auto-detected from extension if omitted)',
        )
        .option('--file <path>', 'Import a single file')
        .option('--dir <path>', 'Import all files from a directory'),
      load,
      ['translation', 'import'],
    );
    bindLazyAction(
      program,
      tr
        .command('status')
        .description('Report translation coverage per namespace and locale')
        .option('--json', 'Output as JSON for CI integration'),
      load,
      ['translation', 'status'],
    );
  }

  // e2e
  registerLazyE2E(program);
}
