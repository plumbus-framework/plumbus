// ── CLI Commands Barrel ──
// All CLI subcommand registration functions.
// Each register*Command(program) adds a subcommand to the Commander program.

export { registerAgentCommand } from './agent.js';
export { registerApiCommand } from './api.js';
export { registerBrowserExtensionCommand } from './browser-extension.js';
export { registerCapabilityCommand } from './capability.js';
export { registerCertifyCommand } from './certify.js';
export { registerCreateCommand } from './create.js';
export { registerDevCommand } from './dev.js';
export { registerDoctorCommand } from './doctor.js';
export { registerE2ECommand } from './e2e.js';
export { registerEntityCommand } from './entity.js';
export { registerEventCommand } from './event.js';
export { registerFlowCommand } from './flow.js';
export { registerGenerateCommand } from './generate.js';
export { registerInitCommand } from './init.js';
export { registerMcpCommand } from './mcp.js';
export {
  formatPaymentsFindings,
  loadAppPayments,
  PAYMENTS_ENTRY_FILES,
  type PaymentsCliFinding,
  type PaymentsCliModule,
  paymentsDoctorShouldFail,
  registerPaymentsCommand,
} from './payments.js';
export { registerVoiceCommand } from './voice.js';
export { registerDbCommand, registerMigrateCommand } from './migrate.js';
export { registerPromptCommand } from './prompt.js';
export { registerRagCommand } from './rag.js';
export { registerRunCommand } from './run.js';
export { registerSeedCommand } from './seed.js';
export { registerStartCommand } from './start.js';
export { registerTestCommand } from './test.js';
export { registerTranslationCommand } from './translation.js';
export { registerUiCommand } from './ui.js';
export { registerUpgradeCommand } from './upgrade.js';
export { registerVerifyCommand } from './verify.js';
export { registerWorkerCommand } from './worker.js';
