// ── Types Module ──
// All TypeScript types and interfaces for the Plumbus framework.
// Organized by domain: enums, fields, capability, flow, entity, event,
// context (ExecutionContext + service interfaces), security, governance, etc.

// ── Audit ──
export type { AuditRecord, AuditService } from './audit.js';
// ── Capability ──
export type {
  ApiDeprecationConfig,
  ApiDocsConfig,
  ApiExposureConfig,
  ApiHttpMethod,
  ApiIdempotencyConfig,
  ApiStability,
  ApiTestConfig,
  ApiTestMode,
  CapabilityAuditConfig,
  CapabilityContract,
  CapabilityEffects,
  CapabilityExplanationConfig,
  CapabilityExposeAs,
  CapabilityIdempotencyPolicy,
  McpExposureConfig,
  McpToolAnnotationHints,
} from './capability.js';
export { IdempotencyCommit, IdempotencyMode } from './capability.js';
// ── Config ──
export type {
  AIProviderConfig,
  AIProvidersConfig,
  AIProviderSlotConfig,
  AuthAdapterConfig,
  DatabaseConfig,
  Environment,
  McpAgentConfig,
  McpConfig,
  McpServerIdentityConfig,
  PlumbusConfig,
  PromptModelOverride,
  QueueConfig,
} from './config.js';
// ── Context ──
export type {
  AICacheConfig,
  AIDocument,
  AIFinalGenerateResult,
  AIGenerateConfig,
  AIGenerateResult,
  AIGenerateWithUsageConfig,
  AIDecideConfig,
  AIDecideResult,
  AIPromptCacheOption,
  AIService,
  AIStreamEvent,
  AITokenUsage,
  AIToolCallsGenerateResult,
  AIToolEnabledGenerateResult,
  CapabilityInvokeOptions,
  CapabilityService,
  ConfigService,
  DataService,
  EventService,
  ExecutionContext,
  FlowDescription,
  FlowExecution,
  FlowService,
  LoggerService,
  AggregateOptions,
  AggregateRow,
  AggregateValue,
  QueryOptions,
  Repository,
  ConditionalUpdateResult,
  RequestMeta,
  SecurityService,
  TextSearchOptions,
  TimeService,
} from './context.js';
export { TextSearchMode } from './context.js';
// ── Entity ──
export { IndexMethod, IndexOpClass, SearchConfig, SearchWeight } from './entity.js';
export type {
  EntityDefinition,
  EntityIndexDefinition,
  EntityRetention,
  IndexColumnSpec,
  IndexWherePredicate,
  IndexWhereValue,
  SearchVectorColumn,
  SearchVectorDefinition,
} from './entity.js';
// ── Enums & Constants ──
export {
  AuthRole,
  BackoffStrategy,
  CapabilityKind,
  ErrorCode,
  FieldClassification,
  FlowStepType,
  GovernanceSeverity,
  PolicyProfile,
  RelationType,
  RuleStatus,
} from './enums.js';
// ── Errors ──
export type { ErrorService, PlumbusErrorLike } from './errors.js';
// ── Event ──
export type { EventDefinition, EventEnvelope } from './event.js';
// ── Field Types ──
export type {
  BaseFieldOptions,
  BooleanFieldDescriptor,
  EnumFieldDescriptor,
  FieldDescriptor,
  IdFieldDescriptor,
  JsonFieldDescriptor,
  NumberFieldDescriptor,
  RelationFieldDescriptor,
  StringFieldDescriptor,
  TimestampFieldDescriptor,
} from './fields.js';
// ── Flow ──
export { ScheduleCatchUpPolicy } from './flow.js';
export type {
  CapabilityStep,
  ConditionalStep,
  DelayStep,
  EventEmitStep,
  FlowDefinition,
  FlowRetryPolicy,
  FlowSchedule,
  FlowStep,
  FlowTrigger,
  ParallelStep,
  WaitStep,
} from './flow.js';
// ── Governance ──
export type {
  GovernanceOverride,
  GovernanceSignal,
  PolicyReport,
  RuleEvaluation,
} from './governance.js';
// ── Prompt ──
export { ReasoningEffortValues, ReasoningLevelValues } from './prompt.js';
export type {
  AIReasoningConfig,
  ModelConfig,
  PromptDefinition,
  ReasoningEffort,
  ReasoningLevel,
} from './prompt.js';
// ── Registry ──
export type {
  PlumbusRegistry,
  RegisteredAppConfig,
  RegisteredCapabilityName,
  RegisteredEntities,
  RegisteredEventName,
  RegisteredEventPayloadMap,
  RegisteredFlowName,
} from './registry.js';
// ── Security ──
export type { AccessPolicy, AuthContext } from './security.js';
// ── Translation ──
export type {
  MessageCatalog,
  TranslationDefinition,
  TranslationResolver,
  TranslationService,
} from './translation.js';
