// ── Types Module ──
// All TypeScript types and interfaces for the Plumbus framework.
// Organized by domain: enums, fields, capability, flow, entity, event,
// context (ExecutionContext + service interfaces), security, governance, etc.

// ── Action risk (single import) ──
export {
  ActionRiskTier,
  isActionRiskTier,
  isProhibitedRiskTier,
  ReviewMandateReason,
  requiresApprovalForRiskTier,
} from '../approvals/action-risk.js';
export { APPROVAL_PENDING_WAIT } from '../approvals/wait.js';
// ── Audit ──
export type { AnyZodSchema } from './schema.js';
export type { AuditBatchEntry, AuditRecord, AuditService } from './audit.js';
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
  EventHandlerTrigger,
  McpExposureConfig,
  McpToolAnnotationHints,
} from './capability.js';
export { IdempotencyCommit, IdempotencyMode } from './capability.js';
// ── Config ──
export type {
  AIProviderConfig,
  AIProviderSlotConfig,
  AIProvidersConfig,
  AuthAdapterConfig,
  DatabaseConfig,
  DataConfig,
  Environment,
  ExecutionConfig,
  FlowLaneDefinition,
  FlowLanesConfig,
  FlowTenantOrder,
  McpAgentConfig,
  McpConfig,
  McpServerIdentityConfig,
  PlumbusConfig,
  PromptModelOverride,
  QueueConfig,
  WorkersConfig,
} from './config.js';
// ── Context ──
export type {
  AggregateOptions,
  AggregateRow,
  AggregateValue,
  AICacheConfig,
  AIDocument,
  AIFinalGenerateResult,
  AIGenerateConfig,
  AIGenerateResult,
  AIGenerateWithUsageConfig,
  AIDecideConfig,
  AIDecideResult,
  AIPromptCacheOption,
  AIPromptCacheTtl,
  AIService,
  AIStreamEvent,
  AITokenUsage,
  AIToolCallsGenerateResult,
  AIToolEnabledGenerateResult,
  CapabilityInvokeOptions,
  CapabilityService,
  ConditionalUpdateResult,
  ConfigService,
  DataService,
  EventService,
  ExecutionContext,
  FlowDescription,
  FlowExecution,
  FlowService,
  FlowWakeResult,
  FrameworkRepository,
  LoggerService,
  Page,
  PageOptions,
  QueryFilters,
  QueryOptions,
  Repository,
  RequestMeta,
  SecurityService,
  SetWriteAudit,
  CreateManyOptions,
  SetWriteOptions,
  SetWriteResult,
  TimeService,
  UpdateOptions,
  UpdateResult,
  TextSearchOptions,
} from './context.js';
export { TextSearchMode } from './context.js';
// ── Entity ──
export type {
  EntityDefinition,
  EntityIndexColumn,
  EntityIndexDefinition,
  EntityRetention,
  IndexColumnSpec,
  IndexWherePredicate,
  IndexWhereValue,
  SearchVectorColumn,
  SearchVectorDefinition,
} from './entity.js';
export { IndexMethod, IndexOpClass, SearchConfig, SearchWeight } from './entity.js';
// ── Enums & Constants ──
export {
  AuthRole,
  BackoffStrategy,
  CapabilityKind,
  ErrorCode,
  FieldClassification,
  FlowStepType,
  FlowWakeSkipReason,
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
  ApprovalOutcomeRoutes,
  ApprovalOutcomeStep,
  CapabilityStep,
  CompiledBinding,
  CompiledBindingKind,
  CompiledFlowDefinition,
  CompiledFlowStep,
  ConditionalStep,
  DelayStep,
  EventEmitStep,
  FlowBudget,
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
export { REASONING_EFFORTS, ReasoningEffortValues, ReasoningLevelValues } from './prompt.js';
export type {
  AIReasoningConfig,
  ModelConfig,
  PromptDefinition,
  ReasoningEffort,
  ReasoningEffortOption,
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
