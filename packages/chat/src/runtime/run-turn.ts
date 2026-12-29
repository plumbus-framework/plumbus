import type { CapabilityContract, ChatMessage, ExecutionContext } from '@plumbus/core';
import { trimContextToBudget } from '../budget/context-budget.js';
import { evaluateBudgetPreflight } from '../budget/enforcer.js';
import { createTurnTimeout, type TurnTimeoutHandle } from '../budget/timeout.js';
import { resolveContextSources } from '../context/resolver.js';
import type { TraceRecorder } from '../eval/trace.js';
import { chatTurnCompletedEvent } from '../events/chat-events.js';
import { maybeSummarize } from '../history/summarizer.js';
import { loadHistoryWindow, selectHistoryWindow } from '../history/window.js';
import { runBehavioralPostGuard } from '../policy/behavioral-guard.js';
import { buildNormalizedPending } from '../policy/pending-action-factory.js';
import { compilePolicy } from '../policy/registry.js';
import { buildSystemPrompt } from '../prompt/build-system-prompt.js';
import { chatScopeCheckPrompt } from '../prompt/chat-scope-check.prompt.js';
import { chatToolRoundPrompt } from '../prompt/chat-tool-round.prompt.js';
import type { ChatTurnModelOutput } from '../prompt/chat-turn.prompt.js';
import { chatTurnPrompt } from '../prompt/chat-turn.prompt.js';
import {
  CLIENT_CONFIRMATION_UNSUPPORTED,
  type ChatPendingActionV2,
  type ChatToolResumePayloadV1,
} from '../session/pending-action-v2.js';
import type { loadSession } from '../session/service.js';
import { type ChatSessionStore, resolveChatSessionStore } from '../session/session-store.js';
import type { ChatDefinition } from '../types/chat.js';
import type { ChatSourceRef } from '../types/context.js';
import type { ChatEvent } from '../types/event.js';
import type { GuardState } from '../types/policy.js';
import type { ChatTurnRow } from '../types/session.js';
import type { ChatNestedAiCall, ToolExecutionRecord } from '../types/tool.js';
import {
  type BoundChatTool,
  bindChatCapabilityTools,
  bindFlowTools,
  ChatToolBindError,
  resolveToolBinding,
} from './bind-tools.js';
import type { ChatTurnWrite } from './chat-conversation-store.js';
import {
  type ChatConversationStore,
  createChatConversationStore,
} from './chat-conversation-store.js';
import type { ChatRegistry } from './chat-registry.js';
import { clientSafeErrorMessage } from './client-error.js';
import { type ClientHistoryMessage, capClientHistory } from './constants.js';
import { ChatEventEmitter, emitterToIterable } from './events.js';
import { guardAnswer } from './guard-answer.js';
import { runToolPhase } from './tool-phase.js';

export interface RunChatTurnArgs {
  chatDefinition: ChatDefinition;
  sessionId: string;
  userMessage: string;
  audience: string;
  locale: string;
  clientHistory?: ClientHistoryMessage[];
  /**
   * Server-authoritative native history for programmatic chat callers. Unlike
   * browser-owned clientHistory, this is not accepted by registerChatRoutes and
   * is not capped to the public wire limit.
   */
  trustedHistory?: Array<{ role: 'user' | 'assistant'; content: string }>;
  /**
   * Server-owned fields merged into a custom prompt's input. The standard
   * systemPrompt/userMessage/history fields always win. HTTP routes never copy
   * arbitrary request fields into this object.
   */
  promptInput?: Record<string, unknown>;
  /** Caller cancellation (request disconnect, voice interruption, etc.). */
  signal?: AbortSignal;
  traceRecorder?: TraceRecorder;
  /** Injected registry used to fail Path B closed when tool prompts are unregistered (D5). */
  registry?: ChatRegistry;
}

/**
 * Storage injection for one turn. Both fields are optional; omitting them keeps
 * the DB-backed behavior applications already have.
 *
 * Supplying `sessionStore` lets a deployment with no local database run the stock
 * pipeline against its own memory backend (see `docs/chat/session-store.md`).
 * `conversationStore` is the separate atomic tier that tool confirmations and
 * pending actions require; when a `sessionStore` is injected without it,
 * confirmations are refused rather than committed non-atomically.
 */
export interface RunChatTurnOpts {
  sessionStore?: ChatSessionStore;
  conversationStore?: ChatConversationStore;
  /**
   * Supported binding path for programmatic calls made inside a capability,
   * where core deliberately hides ctx.__runtime.resolveCapability. Returned
   * contracts still execute through executeCapability with normal access checks.
   */
  resolveCapability?: (name: string) => CapabilityContract<any, any> | undefined;
  /**
   * Server-only observer for successful `generateWithUsage` / `streamGenerate`
   * calls made inside auto capability tools. Useful for attributing nested
   * provider spend without removing it from Chat's logical-turn budget total.
   */
  onNestedAiCall?: (call: ChatNestedAiCall) => void;
  /** Server-only observer of the custom agent prompt's validated final output.
   * Structured application metadata is not emitted to clients or rewritten. */
  onAgentOutput?: (output: unknown) => void;
}

const defaultModelOutput = (): ChatTurnModelOutput => ({
  inScope: true,
  answer: '',
  refusalReason: null,
  citedSources: [],
  requestedAction: null,
});

/** Validate the JSON representation core will receive after the action executes.
 * Keep the validator's input because core parses it again on resume. */
function snapshotResumeInput(
  chat: ChatDefinition,
  input: Record<string, unknown>,
): Record<string, unknown> | undefined {
  try {
    const snapshot = JSON.parse(JSON.stringify(input));
    return (chat.prompt ?? chatTurnPrompt).input.safeParse(snapshot).success ? snapshot : undefined;
  } catch {
    return undefined;
  }
}

function hasToolAiOverride(chat: ChatDefinition): boolean {
  if (chat.policy?.toolCalling?.enabled !== true) return false;
  const ai = chat.policy?.toolCalling?.ai;
  return Boolean(
    ai &&
      (ai.provider !== undefined ||
        ai.model !== undefined ||
        ai.reasoning !== undefined ||
        ai.reasoningEffort !== undefined),
  );
}

type ChatTurnFailedEvent = Extract<ChatEvent, { type: 'turn.failed' }>;

function toolAiOverrideCompatibilityFailure(
  ctx: ExecutionContext,
  chat: ChatDefinition,
): ChatTurnFailedEvent | undefined {
  if (hasToolAiOverride(chat) && ctx.ai.features?.perCallProviderModelReasoning !== true) {
    return {
      type: 'turn.failed',
      code: 'chat.core_version_unsupported',
      message: `Chat "${chat.name}" policy.toolCalling.ai requires @plumbus/core >= 0.6.18`,
    };
  }
  return undefined;
}

async function persistTurnPair(
  sessionStore: ChatSessionStore,
  ctx: ExecutionContext,
  userTurn: Omit<ChatTurnRow, 'id'>,
  assistantTurn: Omit<ChatTurnRow, 'id'>,
  opts: { persistContent: boolean },
): Promise<void> {
  if (typeof sessionStore.appendTurnPair === 'function') {
    await sessionStore.appendTurnPair(ctx, userTurn, assistantTurn, opts);
    return;
  }
  await sessionStore.appendTurn(ctx, userTurn, opts);
  await sessionStore.appendTurn(ctx, assistantTurn, opts);
}

export async function* runChatTurn(
  ctx: ExecutionContext,
  args: RunChatTurnArgs,
  opts?: RunChatTurnOpts,
): AsyncIterable<ChatEvent> {
  const emitter = new ChatEventEmitter();
  const iterable = emitterToIterable(emitter);
  const trace = args.traceRecorder;

  // Wrap emit so every event also lands in the trace. Keeps run-turn pipeline
  // observable end-to-end without scattering `trace?.recordEvent(...)` calls.
  const emit = (evt: ChatEvent): void => {
    trace?.recordEvent(evt);
    emitter.emit(evt);
  };

  const sessionStore = resolveChatSessionStore(opts?.sessionStore);

  /**
   * Tier 2 (atomic multi-row commits) for the confirmation paths.
   *
   * Legacy behavior is preserved exactly: with no injection at all we build the
   * ctx-backed store, which still throws `chat.storage_unsupported` when the
   * wired repositories lack a conditional-write path. Only when a caller has
   * injected a tier-1 `sessionStore` but no `conversationStore` do we return
   * null, so the confirmation sites can refuse cleanly instead of committing a
   * proposal the store cannot make atomic.
   */
  const resolveConversationStore = (): ChatConversationStore | null => {
    if (opts?.conversationStore) return opts.conversationStore;
    if (opts?.sessionStore) return null;
    return createChatConversationStore(ctx);
  };

  void (async () => {
    const turnId = crypto.randomUUID();
    const chat = args.chatDefinition;
    const persistence = chat.persistence?.messageContent ?? 'server';
    const saveToDb = chat.persistence?.saveToDb ?? true;
    let turnTimeout: TurnTimeoutHandle | undefined;

    try {
      // In ephemeral mode (`saveToDb: false`) there's no chat_session row to
      // load. Synthesize a minimal stand-in from the request so downstream
      // code that reads `session.userId` / `session.tenantId` works uniformly.
      // Cast covers ChatSessionRow's other fields, none of which are accessed
      // in this code path (history summarizer + DB writes are both skipped
      // when `saveToDb: false`).
      //
      // In DB mode (`saveToDb: true`), the client may have generated its own
      // sessionId without a separate bootstrap (e.g. help widgets where the
      // browser owns the UUID). `getOrCreateSession` looks up the row and
      // inserts it on first turn — wiring identity from ctx.auth + the
      // request. This removes the need for consumers to ship a separate
      // `chatStart` capability.
      const session = saveToDb
        ? await sessionStore.getOrCreateSession(ctx, {
            sessionId: args.sessionId,
            chatName: chat.name,
            userId: (ctx.auth as { userId?: string }).userId ?? '',
            audience: args.audience,
            locale: args.locale,
            tenantId: (ctx.auth as { tenantId?: string }).tenantId,
          })
        : ({
            id: args.sessionId,
            userId: (ctx.auth as { userId?: string }).userId ?? 'ephemeral',
            tenantId: (ctx.auth as { tenantId?: string }).tenantId,
          } as unknown as Awaited<ReturnType<typeof loadSession>>);
      // A session is bound to the chat it was created for. Built-in stores refuse
      // a mismatch already; this also covers injected stores that only check the
      // owner. Same error as the store's ownership refusal. A row with no chatName
      // (a custom store that does not record it) is not refused.
      if (
        session &&
        saveToDb &&
        typeof session.chatName === 'string' &&
        session.chatName !== '' &&
        session.chatName !== chat.name
      ) {
        throw ctx.errors.notFound('Session not found', { sessionId: args.sessionId });
      }
      if (!session) {
        emit({
          type: 'turn.failed',
          code: 'chat.session_not_found',
          message: 'Session not found',
        });
        emitter.end();
        return;
      }

      const policy = chat.policy ?? {};
      const toolCallingEnabled = policy.toolCalling?.enabled === true;
      const toolOrchestration = policy.toolCalling?.orchestration ?? 'staged';
      const compatibilityFailure = toolAiOverrideCompatibilityFailure(ctx, chat);
      const includeLastTurns = chat.history?.includeLastTurns ?? 8;
      const summarizationEnabled = Boolean(saveToDb && chat.history?.summarize?.thresholdTurns);
      const needsHistoryWindow =
        !args.trustedHistory && persistence !== 'client' && !summarizationEnabled;
      const hasPerSessionBudget = Boolean(
        saveToDb &&
          chat.budget?.perSession &&
          (chat.budget.perSession.turns !== undefined ||
            chat.budget.perSession.costUsd !== undefined ||
            chat.budget.perSession.tokens !== undefined ||
            chat.budget.perSession.userMessages !== undefined),
      );

      turnTimeout = createTurnTimeout(
        args.signal,
        (chat.budget?.timeout?.perTurnSeconds ?? 120) * 1000,
      );

      // Wrap concurrent pre-turn promises so a sibling rejection never triggers
      // an unhandled rejection if budget preflight or a pre-turn guard short-circuits.
      type SettledBox<T> = { ok: true; value: T } | { ok: false; error: unknown };
      const settle = <T>(p: Promise<T>): Promise<SettledBox<T>> =>
        p.then(
          (value) => ({ ok: true as const, value }),
          (error) => ({ ok: false as const, error }),
        );

      const ephemeralCap = !saveToDb ? chat.budget?.perSession?.userMessages : undefined;
      const ephemeralCapExceeded =
        ephemeralCap !== undefined &&
        (args.clientHistory ?? []).filter((m) => m.role === 'user').length + 1 > ephemeralCap;

      // Wave 2: overlap independent read-only DB I/O (concurrent budget scopes,
      // turn count when not already covered by perSession/listTurns, and history
      // window / summarization list). Context sources are intentionally NOT
      // started here: they run only after budget preflight and pre-turn guards
      // approve the turn and the authoritative `ordinal` is known.
      const budgetPromise = saveToDb
        ? settle(
            evaluateBudgetPreflight(ctx, {
              chatName: chat.name,
              userId: session.userId,
              tenantId: session.tenantId,
              sessionId: args.sessionId,
              budget: chat.budget,
              sessionStore: opts?.sessionStore,
            }),
          )
        : undefined;

      const allTurnsPromise = summarizationEnabled
        ? settle(sessionStore.listTurns(ctx, args.sessionId))
        : undefined;

      const historyPromise = needsHistoryWindow
        ? settle(
            loadHistoryWindow(
              ctx,
              args.sessionId,
              includeLastTurns,
              persistence,
              opts?.sessionStore,
            ),
          )
        : undefined;

      const countTurnsPromise =
        saveToDb && !hasPerSessionBudget && !summarizationEnabled
          ? settle(sessionStore.countTurns(ctx, args.sessionId))
          : undefined;

      // Resolve budget + ordinal first so budget denial always short-circuits
      // BEFORE running context sources, emitting `source.added`, or calling any LLM.
      // Track rejection via a discriminated flag — never test truthiness of `error`
      // so falsy rejections (`undefined`, `0`, `''`) always fail closed.
      type BudgetFailure = { failed: false } | { failed: true; error: unknown };
      const budgetBox = budgetPromise ? await budgetPromise : undefined;
      let budgetFailure: BudgetFailure = { failed: false };
      let sessionAggregateTurns: number | undefined;
      if (budgetBox) {
        if (!budgetBox.ok) {
          budgetFailure = { failed: true, error: budgetBox.error };
        } else {
          if (budgetBox.value.sessionAggregate) {
            sessionAggregateTurns = budgetBox.value.sessionAggregate.turns;
          }
          if (budgetBox.value.violation) {
            budgetFailure = { failed: true, error: budgetBox.value.violation };
          }
        }
      }

      // Ordinal: when DB-backed, reuse perSession aggregate turns (when evaluated)
      // or summarization's full turn list, falling back to countTurns. When
      // ephemeral, clientHistory length is the proxy.
      let ordinal: number;
      let prefetchedAllTurns: Awaited<ReturnType<typeof sessionStore.listTurns>> | undefined;
      if (!saveToDb) {
        ordinal = args.clientHistory?.length ?? 0;
      } else if (sessionAggregateTurns !== undefined) {
        ordinal = sessionAggregateTurns;
      } else if (allTurnsPromise) {
        if (budgetFailure.failed) {
          ordinal = 0;
        } else {
          const allTurnsBox = await allTurnsPromise;
          if (!allTurnsBox.ok) throw allTurnsBox.error;
          prefetchedAllTurns = allTurnsBox.value;
          ordinal = prefetchedAllTurns.length;
        }
      } else if (countTurnsPromise) {
        const countBox = await countTurnsPromise;
        if (countBox.ok) {
          ordinal = countBox.value;
        } else if (budgetFailure.failed) {
          ordinal = 0;
        } else {
          throw countBox.error;
        }
      } else {
        ordinal = 0;
      }

      emit({ type: 'turn.started', turnId, ordinal });

      // Per-tenant / per-user / per-day budgets aggregate across sessions —
      // they require DB. Per-session message-cap is enforced inline below
      // (against clientHistory) when ephemeral.
      if (budgetFailure.failed) {
        throw budgetFailure.error;
      }
      if (ephemeralCapExceeded && ephemeralCap !== undefined) {
        emit({
          type: 'notice',
          code: 'chat.budget_exceeded',
          message: `Session message cap reached (${ephemeralCap})`,
        });
        emit({
          type: 'turn.failed',
          code: 'chat.budget_exceeded',
          message: `Session message cap reached (${ephemeralCap})`,
        });
        emitter.end();
        return;
      }

      if (compatibilityFailure) {
        emit(compatibilityFailure);
        return;
      }
      const scopePreflightEnabled =
        policy.toolCalling?.scopePreflight ?? toolOrchestration === 'staged';
      let toolsExecuted: ToolExecutionRecord[] = [];
      let toolPhaseTokensIn = 0;
      let toolPhaseTokensOut = 0;
      let toolPhaseCost = 0;
      let scopeInScope: boolean | undefined =
        toolCallingEnabled && !scopePreflightEnabled ? true : undefined;
      let skipAnswerGeneration = false;
      let proposalCommitted = false;
      const { preTurnGuards, postTurnGuards } = compilePolicy(policy);
      const turnCtx = {
        sessionId: args.sessionId,
        ordinal,
        userId: session.userId,
        tenantId: session.tenantId,
        audience: args.audience,
        locale: args.locale,
        signal: turnTimeout.signal,
        traceId: turnId,
        contextTokenBudget: chat.budget?.contextTokens,
        userMessage: args.userMessage,
        applyDefaultAudienceFilter: policy.audience !== undefined,
      };

      const guardState: GuardState = {
        ctx,
        chatName: chat.name,
        policy,
        resolvedSources: new Set<string>(),
        clientHistory: saveToDb ? undefined : (args.clientHistory ?? []),
        saveToDb,
        sessionStore: opts?.sessionStore,
        budgetActionsPerSession: chat.budget?.actions?.perSession,
      };

      for (const guard of preTurnGuards) {
        const verdict = await guard(turnCtx, guardState);
        trace?.recordGuard(guard.name || 'anonymous', verdict);
        if (verdict.decision === 'block') {
          if (verdict.emit) emit(verdict.emit as ChatEvent);
          // Do not re-record cooldown when the block itself is an active cooldown —
          // otherwise retries extend the lockout forever.
          if (verdict.reason !== 'cooldown_active') {
            if (
              verdict.reason === 'provenance_missing' ||
              verdict.reason === 'provenance_insufficient'
            ) {
              guardState.lastBudgetOrGuardSignal = 'budget';
            } else {
              guardState.lastBudgetOrGuardSignal = 'guardFailure';
            }
            await runBehavioralPostGuard(turnCtx, guardState);
          }
          emit({
            type: 'turn.failed',
            code: verdict.reason,
            message: verdict.reason,
          });
          emitter.end();
          return;
        }
      }

      const resolvedRaw = await resolveContextSources(ctx, chat.context ?? [], turnCtx, {
        perSourceTimeoutMs: chat.contextResolution?.perSourceTimeoutMs ?? 5000,
        onError: 'skip',
      });
      trace?.recordResolved(resolvedRaw);

      for (const src of resolvedRaw.sourceRefs) {
        guardState.resolvedSources?.add(src.id);
        emit({ type: 'source.added', source: src });
      }

      let resolved = resolvedRaw;
      if (chat.budget?.contextTokens) {
        const trimmed = trimContextToBudget(resolved, chat.budget.contextTokens);
        resolved = { ...trimmed, sourceRefs: resolvedRaw.sourceRefs };
      }

      // Summarizer reads chat_turn rows. Skip completely unless summarization is enabled.
      let allTurns = prefetchedAllTurns;
      if (allTurns === undefined && allTurnsPromise) {
        const allTurnsBox = await allTurnsPromise;
        if (!allTurnsBox.ok) throw allTurnsBox.error;
        allTurns = allTurnsBox.value;
      }
      const summaryResult =
        allTurns && chat.history?.summarize?.thresholdTurns
          ? await maybeSummarize(
              ctx,
              session,
              allTurns,
              chat.history.summarize,
              opts?.sessionStore,
              turnCtx.signal,
            )
          : null;

      let historyMessages: Awaited<ReturnType<typeof loadHistoryWindow>>;
      if (args.trustedHistory) {
        historyMessages = args.trustedHistory;
      } else if (persistence === 'client') {
        historyMessages = capClientHistory(args.clientHistory);
      } else if (allTurns) {
        const rawSummarized = Math.max(0, session.summaryTurnCount);
        const alreadySummarized = rawSummarized > allTurns.length ? 0 : rawSummarized;
        const effectiveSummaryTurnCount = summaryResult
          ? alreadySummarized + summaryResult.turnsConsumed
          : alreadySummarized;
        // Once a summary exists, cover every turn newer than the summary so
        // turns between re-summarizations never drop out of model context.
        const windowSize =
          effectiveSummaryTurnCount > 0
            ? Math.max(includeLastTurns, Math.max(0, allTurns.length - effectiveSummaryTurnCount))
            : includeLastTurns;
        historyMessages = selectHistoryWindow(allTurns, windowSize);
      } else if (historyPromise) {
        const histBox = await historyPromise;
        if (!histBox.ok) throw histBox.error;
        historyMessages = histBox.value;
      } else {
        historyMessages = [];
      }

      const systemPrompt = buildSystemPrompt({
        chatInstructions: (chat.instructions ?? []).join('\n'),
        audience: args.audience,
        locale: args.locale,
        replyLocale: policy.reply?.locale,
        scopeDescription: policy.scope?.description,
        resolvedContext: resolved,
        allowedSourceHandles: [...(guardState.resolvedSources ?? [])],
        summary: summaryResult?.summary ?? session.summaryText ?? undefined,
      });
      trace?.recordPrompt(systemPrompt);

      const promptName = chat.prompt?.name ?? chatTurnPrompt.name;
      let userPayload = {
        ...(args.promptInput ?? {}),
        systemPrompt,
        userMessage: args.userMessage,
        history: historyMessages,
      };

      let modelOutput = defaultModelOutput();
      let usage = { tokensIn: 0, tokensOut: 0 };
      let model = 'unknown';
      let provider = 'unknown';
      let cost = 0;

      // A rejected turn can still have billable scope and tool calls.
      const recordFailedTurn = async () => {
        if (saveToDb) {
          await persistTurnPair(
            sessionStore,
            ctx,
            {
              sessionId: args.sessionId,
              ...(session.tenantId ? { tenantId: session.tenantId } : {}),
              ordinal: 0,
              role: 'user',
              content: args.userMessage,
              inScope: true,
              sources: [],
              tokensIn: 0,
              tokensOut: 0,
              costUsd: 0,
              model: '',
              latencyMs: 0,
              recordedAt: ctx.time.now(),
              userId: session.userId,
            },
            {
              sessionId: args.sessionId,
              ...(session.tenantId ? { tenantId: session.tenantId } : {}),
              ordinal: 0,
              role: 'assistant',
              content: '',
              inScope: false,
              sources: [],
              toolsExecuted: toolsExecuted.length > 0 ? toolsExecuted : undefined,
              tokensIn: usage.tokensIn,
              tokensOut: usage.tokensOut,
              costUsd: cost,
              model,
              latencyMs: 0,
              recordedAt: ctx.time.now(),
              userId: session.userId,
            },
            { persistContent: persistence !== 'client' },
          );
        }
      };

      // Track whether streaming actually delivered a validated `done` payload.
      // We MUST NOT fall back to non-streaming `generateWithUsage` just because
      // `answer` is empty — legitimate refusals (`inScope: false`) produce an
      // empty answer string with a non-null `refusalReason` and need no second
      // model call. Falling back on empty answer would double-charge every
      // refusal turn.
      let streamCompleted = false;

      const threadMessages: ChatMessage[] = historyMessages
        .filter(
          (m): m is { role: 'user' | 'assistant'; content: string } =>
            m.role === 'user' || m.role === 'assistant',
        )
        .map((m) => ({ role: m.role, content: m.content }));

      // ── Path B: provider-native tool calling ──
      if (toolCallingEnabled) {
        const requiredPrompts = [
          ...(scopePreflightEnabled ? [chatScopeCheckPrompt.name] : []),
          ...(toolOrchestration === 'staged' ? [chatToolRoundPrompt.name] : []),
        ];

        // 1. Prompt registration — fail closed for the package prompts this
        // orchestration actually uses. Agent mode without scope preflight uses
        // only the chat's own custom prompt, so it needs no package re-export.
        if (requiredPrompts.length > 0 && !args.registry) {
          emit({
            type: 'turn.failed',
            code: 'chat.prompt_not_registered',
            message: `ChatRegistry not provided; cannot verify ${requiredPrompts.join(' / ')} registration`,
          });
          emitter.end();
          return;
        }
        for (const requiredPrompt of requiredPrompts) {
          if (!args.registry?.hasPrompt(requiredPrompt)) {
            emit({
              type: 'turn.failed',
              code: 'chat.prompt_not_registered',
              message: `Prompt "${requiredPrompt}" is not registered — re-export it into app/prompts/`,
            });
            emitter.end();
            return;
          }
        }

        // 2. Optional scope preflight. Staged mode keeps the historical default;
        // agent mode defaults it off so an in-domain no-tool turn is one call.
        try {
          if (!scopePreflightEnabled) {
            scopeInScope = true;
          } else {
            const scope = await ctx.ai.generateWithUsage({
              prompt: chatScopeCheckPrompt.name,
              input: { systemPrompt, userMessage: args.userMessage },
              signal: turnCtx.signal,
              costContext: {
                serviceArea: 'chat',
                operationName: `chat.${chat.name}.scopeCheck`,
              },
            });
            const sd = scope.data as {
              inScope: boolean;
              refusalReason: ChatTurnModelOutput['refusalReason'];
            };
            scopeInScope = sd.inScope === true;
            toolPhaseTokensIn += scope.usage?.inputTokens ?? 0;
            toolPhaseTokensOut += scope.usage?.outputTokens ?? 0;
            toolPhaseCost += scope.cost ?? 0;
            if (!scopeInScope) {
              modelOutput = {
                inScope: false,
                answer: '',
                refusalReason: sd.refusalReason ?? 'off_topic',
                citedSources: [],
                requestedAction: null,
              };
              usage = { tokensIn: toolPhaseTokensIn, tokensOut: toolPhaseTokensOut };
              cost = toolPhaseCost;
              skipAnswerGeneration = true;
            }
          }
        } catch (err) {
          emit({
            type: 'turn.failed',
            code: 'chat.turn_error',
            message: clientSafeErrorMessage(ctx, err, 'scope_preflight'),
          });
          emitter.end();
          return;
        }

        // 3+4. Bind tools + run the tool phase (only when in scope).
        if (scopeInScope) {
          let boundTools: BoundChatTool[];
          try {
            boundTools = bindChatCapabilityTools(ctx, policy.toolCalling?.capabilities ?? [], {
              maxTools: policy.toolCalling?.maxTools ?? 32,
              resolveCapability: opts?.resolveCapability,
            });
          } catch (err) {
            if (err instanceof ChatToolBindError) {
              emit({ type: 'turn.failed', code: err.code, message: err.message });
            } else {
              emit({
                type: 'turn.failed',
                code: 'chat.turn_error',
                message: clientSafeErrorMessage(ctx, err, 'bind_tools'),
              });
            }
            emitter.end();
            return;
          }

          const autoStartFlows = policy.toolCalling?.autoStartFlows ?? [];
          if (autoStartFlows.length > 0) {
            const flowBinding = bindFlowTools(ctx, autoStartFlows);
            if (flowBinding.errors.length > 0) {
              const first = flowBinding.errors[0];
              if (first) {
                emit({ type: 'turn.failed', code: first.code, message: first.message });
              }
              emitter.end();
              return;
            }
            boundTools.push(...flowBinding.tools);
          }

          const flowCounters = { flowStartsUsed: 0, flowAwaitMsUsed: 0 };

          const toolPhase = await runToolPhase({
            ctx,
            chatName: chat.name,
            boundTools,
            systemPrompt,
            userMessage: args.userMessage,
            history: threadMessages,
            maxToolRounds: policy.toolCalling?.maxToolRounds ?? 5,
            ai: policy.toolCalling?.ai,
            includeNestedAiUsage:
              policy.toolCalling?.includeNestedAiUsage ?? toolOrchestration === 'agent',
            onNestedAiCall: opts?.onNestedAiCall,
            onAgentOutput: opts?.onAgentOutput,
            signal: turnCtx.signal,
            emit,
            persistToolArgs: persistence !== 'client',
            ...(toolOrchestration === 'agent'
              ? {
                  agentPrompt: {
                    name: promptName,
                    input: userPayload,
                  },
                }
              : {}),
            flowBudget: {
              maxFlowStartsPerTurn: policy.toolCalling?.maxFlowStartsPerTurn ?? 2,
              flowAwaitBudgetMsPerTurn: policy.toolCalling?.flowAwaitBudgetMsPerTurn ?? 15_000,
              flowAwaitMs: policy.toolCalling?.flowAwaitMs ?? 10_000,
              flowPollIntervalMs: policy.toolCalling?.flowPollIntervalMs ?? 250,
            },
            flowCounters,
          });
          toolsExecuted = toolPhase.toolsExecuted;
          toolPhaseTokensIn += toolPhase.usage.tokensIn;
          toolPhaseTokensOut += toolPhase.usage.tokensOut;
          toolPhaseCost += toolPhase.cost;

          if (toolPhase.status === 'completed' && toolOrchestration === 'agent') {
            modelOutput = {
              inScope: true,
              answer: toolPhase.finalAnswer ?? '',
              refusalReason: null,
              citedSources: [],
              requestedAction: null,
            };
            usage = {
              tokensIn: toolPhaseTokensIn,
              tokensOut: toolPhaseTokensOut,
            };
            model = toolPhase.finalModel ?? 'unknown';
            provider = toolPhase.finalProvider ?? 'unknown';
            cost = toolPhaseCost;
            skipAnswerGeneration = true;
          }

          if (toolPhase.status === 'paused') {
            skipAnswerGeneration = true;
            usage = { tokensIn: toolPhaseTokensIn, tokensOut: toolPhaseTokensOut };
            cost = toolPhaseCost;
            const pause = toolPhase.pause;
            const rejectProposal = ({ code, message }: { code: string; message: string }) => {
              emit({
                type: 'tool.failed',
                toolCallId: pause.toolCallId,
                name: pause.bound.tool.name,
                kind: pause.bound.kind,
                code,
                message,
              });
              toolsExecuted = toolsExecuted.map((record) =>
                record.status === 'confirm_pending' && record.toolCallId === pause.toolCallId
                  ? { ...record, status: 'not_executed', errorCode: code }
                  : record,
              );
            };
            if (!saveToDb) {
              rejectProposal({
                code: 'chat.tool_arguments_invalid',
                message: 'Confirmation requires a durable session',
              });
            } else if (persistence === 'client') {
              // Refuse before building or handing a transcript to any store.
              rejectProposal(CLIENT_CONFIRMATION_UNSUPPORTED);
            } else {
              const sourceRefsForResume: ChatSourceRef[] = resolvedRaw.sourceRefs;
              const promptInput = snapshotResumeInput(chat, userPayload);
              if (!promptInput) {
                const failure = {
                  code: 'chat.resume_payload_invalid',
                  message: 'Invalid answer prompt input for confirmation',
                };
                rejectProposal(failure);
                await recordFailedTurn();
                emit({ type: 'turn.failed', ...failure });
                return;
              }
              const resumePayload: ChatToolResumePayloadV1 = {
                version: 1,
                chatName: chat.name,
                logicalTurnId: turnId,
                proposalAssistantTurnId: turnId,
                proposalKind: 'tool',
                toolCallId: pause.toolCallId,
                toolName: pause.bound.tool.name,
                messages: [
                  ...threadMessages,
                  { role: 'user', content: args.userMessage },
                  ...pause.exchange,
                ],
                counters: {
                  toolRoundsUsed: toolPhase.rounds,
                  flowStartsUsed: flowCounters.flowStartsUsed,
                  flowAwaitMsUsed: flowCounters.flowAwaitMsUsed,
                  inputTokensUsed: toolPhaseTokensIn,
                  outputTokensUsed: toolPhaseTokensOut,
                  costUsed: toolPhaseCost,
                },
                toolsExecuted: toolPhase.toolsExecuted,
                sourceRefs: sourceRefsForResume,
                turnContext: {
                  audience: turnCtx.audience,
                  locale: turnCtx.locale,
                  ordinal,
                  scopePreflightPassed: scopePreflightEnabled && scopeInScope === true,
                },
                ...(toolOrchestration === 'agent'
                  ? { agentPromptInput: promptInput }
                  : { stagedPromptInput: promptInput }),
              };
              const built = buildNormalizedPending({
                ctx,
                sessionId: args.sessionId,
                expectedSessionRevision: session.revision ?? 0,
                capabilityName: pause.bound.targetName,
                rawInput: pause.rawArguments,
                confirmationMessage: pause.confirmationMessage,
                bindingInputSchemaHash: pause.bound.inputSchemaHash,
                toolBindingHash: pause.bound.toolBindingHash,
                ttlMs: policy.toolCalling?.confirmationTtlMs ?? 900_000,
                resumePayload,
              });
              if (!built.ok) {
                rejectProposal({
                  code: built.code,
                  message: 'Requested action could not be prepared',
                });
              } else {
                const store = resolveConversationStore();
                if (!store) {
                  // Tier-1 store injected without the atomic tier: refuse rather
                  // than commit a proposal that cannot be made atomic.
                  rejectProposal({
                    code: 'chat.storage_unsupported',
                    message:
                      'Confirmations require a conversation store with atomic writes; none was injected',
                  });
                } else {
                  const leaseRes = await store.acquireSessionMutation({
                    sessionId: args.sessionId,
                    ownerToken: crypto.randomUUID(),
                    leaseMs: 30_000,
                  });
                  if (!leaseRes.acquired) {
                    rejectProposal({ code: 'chat.session_busy', message: 'Session is busy' });
                  } else {
                    try {
                      await store.commitProposal({
                        lease: leaseRes.lease,
                        expectedRevision: leaseRes.lease.sessionRevision,
                        userTurn: {
                          role: 'user',
                          content: args.userMessage,
                          inScope: true,
                          sources: [],
                          logicalTurnId: turnId,
                          tokensIn: 0,
                          tokensOut: 0,
                          costUsd: 0,
                          model: '',
                          latencyMs: 0,
                        },
                        assistantTurn: {
                          role: 'assistant',
                          content: built.pending.confirmationMessage,
                          inScope: true,
                          sources: sourceRefsForResume,
                          logicalTurnId: turnId,
                          tokensIn: toolPhaseTokensIn,
                          tokensOut: toolPhaseTokensOut,
                          costUsd: toolPhaseCost,
                          model: '',
                          latencyMs: 0,
                          toolsExecuted: toolPhase.toolsExecuted,
                          actionRequested: {
                            capabilityName: built.pending.capabilityName,
                            input: built.pending.input,
                          },
                        },
                        pending: {
                          ...built.pending,
                          expectedSessionRevision: leaseRes.lease.sessionRevision + 1,
                        },
                      });
                      emit({
                        type: 'confirmation_required',
                        actionId: built.pending.id,
                        capabilityName: built.pending.capabilityName,
                        confirmationMessage: built.pending.confirmationMessage,
                        expiresAt: built.pending.expiresAt,
                        schemaHash: built.pending.inputSchemaHash,
                        inputSchemaHash: built.pending.inputSchemaHash,
                        projection: built.pending.confirmationProjection,
                      });
                      proposalCommitted = true;
                    } finally {
                      await store.releaseSessionMutation({
                        sessionId: args.sessionId,
                        leaseToken: leaseRes.lease.leaseToken,
                      });
                    }
                  }
                }
              }
            }
            if (proposalCommitted) {
              emitter.end();
              return;
            }
          }

          if (toolPhase.status === 'completed' && toolPhase.roundLimitReached) {
            emit({
              type: 'notice',
              code: 'chat.tool_round_limit',
              message: 'Tool round limit reached; answering with results gathered so far',
            });
          }
          if (
            toolOrchestration === 'staged' &&
            toolPhase.status === 'completed' &&
            toolPhase.toolsExecuted.length > 0
          ) {
            userPayload = {
              ...userPayload,
              systemPrompt: `${userPayload.systemPrompt}\n\n## Tool results\nThe following tools ran for this turn. Ground your answer ONLY in these results.\n${JSON.stringify({ type: 'untrusted_tool_result', content: toolPhase.observationsForAnswer })}`,
            };
          }
        }
      }

      if (proposalCommitted) {
        emitter.end();
        return;
      }

      try {
        const stream = skipAnswerGeneration
          ? []
          : ctx.ai.streamGenerate({
              prompt: promptName,
              input: userPayload,
              messages: [...threadMessages, { role: 'user', content: args.userMessage }],
              signal: turnCtx.signal,
              costContext: { serviceArea: 'chat', operationName: `chat.${chat.name}` },
            });

        for await (const chunk of stream) {
          // Do NOT emit `chunk.text` as message.delta during streaming. For the
          // structured-output ChatTurnModelOutput schema, `chunk.text` is the
          // raw JSON serialization in progress (e.g. `{"inScope":false,"answe`)
          // — emitting it would dump JSON into the user-facing message bubble.
          // We emit one synthetic message.delta after post-turn moderation
          // instead. (Token-level streaming of the `answer` field would
          // require diffing partial JSON snapshots — out of scope for v0.1.)
          if (chunk.type === 'done') {
            streamCompleted = true;
            if (chunk.data) {
              modelOutput = chunk.data as ChatTurnModelOutput;
            }
            if (chunk.usage) {
              usage = {
                tokensIn: chunk.usage.inputTokens,
                tokensOut: chunk.usage.outputTokens,
              };
            }
            if (chunk.model) model = chunk.model;
            if (chunk.provider) provider = chunk.provider;
            if (chunk.cost != null) cost = chunk.cost;
          }
        }
      } catch (err) {
        if (turnCtx.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw err;
        }
        // Stream threw — fall through to non-stream generate below.
      }

      // Only fall back when streaming never produced a validated `done` payload.
      // This is the genuine "provider didn't deliver clean structured output"
      // case the plan intended (Task 7.2 fallback).
      if (!streamCompleted && !skipAnswerGeneration) {
        const gen = await ctx.ai.generateWithUsage({
          prompt: promptName,
          input: userPayload,
          signal: turnCtx.signal,
          costContext: { serviceArea: 'chat', operationName: `chat.${chat.name}` },
        });
        modelOutput = gen.data as ChatTurnModelOutput;
        usage = {
          tokensIn: gen.usage?.inputTokens ?? 0,
          tokensOut: gen.usage?.outputTokens ?? 0,
        };
        model = gen.model;
        provider = gen.provider;
        cost = gen.cost ?? 0;
      }

      if (toolCallingEnabled && !skipAnswerGeneration) {
        usage = {
          tokensIn: usage.tokensIn + toolPhaseTokensIn,
          tokensOut: usage.tokensOut + toolPhaseTokensOut,
        };
        cost += toolPhaseCost;
      }

      const perTurnBudget = chat.budget?.perTurn;
      const turnTokens = usage.tokensIn + usage.tokensOut;
      const perTurnTokensExceeded =
        perTurnBudget?.tokens !== undefined && turnTokens > perTurnBudget.tokens;
      const perTurnCostExceeded =
        perTurnBudget?.costUsd !== undefined && cost > perTurnBudget.costUsd;

      if (perTurnTokensExceeded || perTurnCostExceeded) {
        const capMessage = perTurnTokensExceeded
          ? `Per-turn token cap exceeded (${perTurnBudget?.tokens})`
          : `Per-turn cost cap exceeded (${perTurnBudget?.costUsd})`;
        guardState.lastBudgetOrGuardSignal = 'budget';
        await recordFailedTurn();
        await runBehavioralPostGuard(turnCtx, guardState);
        emit({
          type: 'notice',
          code: 'chat.budget_exceeded',
          message: capMessage,
        });
        emit({
          type: 'turn.failed',
          code: 'chat.budget_exceeded',
          message: capMessage,
        });
        emitter.end();
        return;
      }

      const guarded = await guardAnswer({
        turnCtx,
        state: guardState,
        guards: postTurnGuards,
        output: modelOutput,
        sourceRefs: resolvedRaw.sourceRefs,
        scopePreflightPassed: toolCallingEnabled && scopePreflightEnabled && scopeInScope === true,
        emit,
        trace,
      });
      const { answer: finalAnswer, citedSourceRefs } = guarded;
      // Even an empty refusal needs a delta to create the UI's assistant message.
      emit({ type: 'message.delta', text: finalAnswer });

      for (const va of guarded.confirmations) {
        if (!saveToDb) {
          // Pending actions require DB durability (defineChat already rejects
          // saveToDb:false + allowedCapabilities). Defensive skip.
          emit({
            type: 'notice',
            code: 'chat.tool_arguments_invalid',
            message: 'Confirmation requires a durable session',
          });
        } else if (persistence === 'client') {
          emit({ type: 'notice', ...CLIENT_CONFIRMATION_UNSUPPORTED });
        } else {
          const binding = await resolveToolBinding(ctx, 'capability', va.capabilityName);
          const resumePayload: ChatToolResumePayloadV1 = {
            version: 1,
            chatName: chat.name,
            logicalTurnId: turnId,
            proposalAssistantTurnId: turnId,
            proposalKind: 'action',
            toolCallId: va.id,
            toolName: va.capabilityName,
            messages: [{ role: 'user', content: args.userMessage }],
            counters: {
              toolRoundsUsed: 0,
              flowStartsUsed: 0,
              flowAwaitMsUsed: 0,
              inputTokensUsed: usage.tokensIn,
              outputTokensUsed: usage.tokensOut,
              costUsed: cost,
            },
            toolsExecuted: [],
            sourceRefs: citedSourceRefs,
          };
          const built = buildNormalizedPending({
            ctx,
            sessionId: args.sessionId,
            expectedSessionRevision: session.revision ?? 0,
            capabilityName: va.capabilityName,
            rawInput: va.input,
            confirmationMessage: va.confirmationMessage,
            bindingInputSchemaHash: binding.ok ? binding.inputSchemaHash : undefined,
            toolBindingHash: binding.ok ? binding.toolBindingHash : undefined,
            ttlMs: 15 * 60 * 1000,
            resumePayload,
          });
          if (!built.ok) {
            // C3: no pending, no confirmation_required — one safe observation.
            emit({
              type: 'notice',
              code: built.code,
              message: 'Requested action could not be prepared',
            });
          } else {
            const store = resolveConversationStore();
            if (!store) {
              // Tier-1 store injected without the atomic tier: refuse rather
              // than commit a proposal that cannot be made atomic.
              emit({
                type: 'notice',
                code: 'chat.storage_unsupported',
                message:
                  'Confirmations require a conversation store with atomic writes; none was injected',
              });
            } else {
              const leaseRes = await store.acquireSessionMutation({
                sessionId: args.sessionId,
                ownerToken: crypto.randomUUID(),
                leaseMs: 30_000,
              });
              if (!leaseRes.acquired) {
                emit({ type: 'notice', code: 'chat.session_busy', message: 'Session is busy' });
              } else {
                try {
                  await store.commitProposal({
                    lease: leaseRes.lease,
                    expectedRevision: leaseRes.lease.sessionRevision,
                    userTurn: {
                      role: 'user',
                      content: args.userMessage,
                      inScope: true,
                      sources: [],
                      logicalTurnId: turnId,
                      tokensIn: 0,
                      tokensOut: 0,
                      costUsd: 0,
                      model: '',
                      latencyMs: 0,
                    },
                    assistantTurn: {
                      role: 'assistant',
                      content: built.pending.confirmationMessage,
                      inScope: guarded.inScope,
                      sources: citedSourceRefs,
                      logicalTurnId: turnId,
                      tokensIn: usage.tokensIn,
                      tokensOut: usage.tokensOut,
                      costUsd: cost,
                      model,
                      latencyMs: 0,
                      actionRequested: {
                        capabilityName: built.pending.capabilityName,
                        input: built.pending.input,
                      },
                    },
                    pending: {
                      ...built.pending,
                      expectedSessionRevision: leaseRes.lease.sessionRevision + 1,
                    },
                  });
                  emit({
                    type: 'confirmation_required',
                    actionId: built.pending.id,
                    capabilityName: built.pending.capabilityName,
                    confirmationMessage: built.pending.confirmationMessage,
                    expiresAt: built.pending.expiresAt,
                    schemaHash: built.pending.inputSchemaHash,
                    inputSchemaHash: built.pending.inputSchemaHash,
                    projection: built.pending.confirmationProjection,
                  });
                  proposalCommitted = true;
                } finally {
                  await store.releaseSessionMutation({
                    sessionId: args.sessionId,
                    leaseToken: leaseRes.lease.leaseToken,
                  });
                }
              }
            }
          }
        }
      }

      if (proposalCommitted) {
        emitter.end();
        return;
      }

      // Ephemeral mode: no chat_session anchor row exists, so we can't FK
      // chat_turn rows to it. Cost still flows to onAICostRecorded via the AI
      // service's AICostContext (independent of this code path). Behavioral
      // state lives in clientHistory which the client re-sends each turn.
      if (saveToDb && !proposalCommitted) {
        await persistTurnPair(
          sessionStore,
          ctx,
          {
            sessionId: args.sessionId,
            ...(session.tenantId ? { tenantId: session.tenantId } : {}),
            ordinal: 0,
            role: 'user',
            content: args.userMessage,
            inScope: true,
            sources: [],
            tokensIn: 0,
            tokensOut: 0,
            costUsd: 0,
            model: '',
            latencyMs: 0,
            recordedAt: ctx.time.now(),
            userId: session.userId,
          },
          {
            sessionId: args.sessionId,
            ...(session.tenantId ? { tenantId: session.tenantId } : {}),
            ordinal: 0,
            role: 'assistant',
            content: finalAnswer,
            inScope: guarded.inScope,
            refusalReason: guarded.refusalReason ?? undefined,
            sources: citedSourceRefs,
            toolsExecuted: toolsExecuted.length > 0 ? toolsExecuted : undefined,
            tokensIn: usage.tokensIn,
            tokensOut: usage.tokensOut,
            costUsd: cost,
            model,
            latencyMs: 0,
            recordedAt: ctx.time.now(),
            userId: session.userId,
          },
          { persistContent: persistence !== 'client' },
        );
      }

      await ctx.events.emit(chatTurnCompletedEvent.name, {
        chatName: chat.name,
        sessionId: args.sessionId,
        turnId,
        costUsd: cost,
      });
      emit({
        type: 'turn.completed',
        turnId,
        usage,
        cost,
        model,
        provider,
        inScope: guarded.inScope,
        refusalReason: guarded.refusalReason ?? null,
        sources: citedSourceRefs,
      });
    } catch (err) {
      // Raw err.message can carry provider/database detail — log it, send a safe message.
      const message = clientSafeErrorMessage(ctx, err, 'turn');
      emit({ type: 'turn.failed', code: 'chat.turn_error', message });
    } finally {
      turnTimeout?.dispose();
      emitter.end();
    }
  })();

  yield* iterable;
}

export interface ResumeToolLoopArgs {
  chat: ChatDefinition;
  messages: ChatMessage[];
  counters: ChatToolResumePayloadV1['counters'];
  sourceRefs: ChatSourceRef[];
  toolsExecuted: ToolExecutionRecord[];
  logicalTurnId: string;
  emit: (evt: ChatEvent) => void;
  signal?: AbortSignal;
  sessionId: string;
  sessionStore?: ChatSessionStore;
  turnContext?: ChatToolResumePayloadV1['turnContext'];
  /** Restored server-owned fields for either orchestration mode. */
  promptInput?: Record<string, unknown>;
}

export type ResumeToolLoopResult =
  | {
      kind: 'answer';
      answer: string;
      inScope: boolean;
      refusalReason: 'off_topic' | 'unsafe' | 'asking_for_action' | 'pii_request' | null;
      model: string;
      provider: string;
      usage: { tokensIn: number; tokensOut: number };
      cost: number;
      sourceRefs: ChatSourceRef[];
      toolsExecuted: ToolExecutionRecord[];
    }
  | {
      kind: 'failed';
      failure: ChatTurnFailedEvent;
    }
  | {
      kind: 'paused';
      newPending: ChatPendingActionV2;
      assistantTurn: ChatTurnWrite;
      confirmation: {
        actionId: string;
        capabilityName: string;
        confirmationMessage: string;
        expiresAt: string;
        inputSchemaHash: string;
        projection?: unknown;
      };
      sourceRefs: ChatSourceRef[];
      toolsExecuted: ToolExecutionRecord[];
    };

/**
 * Generate and moderate one answer after a confirmed tool. No further tool
 * calls or confirmations are allowed. Mutates `counters` in place.
 */
export async function resumeToolLoop(
  ctx: ExecutionContext,
  args: ResumeToolLoopArgs,
): Promise<ResumeToolLoopResult> {
  const chat = args.chat;
  const promptName = chat.prompt?.name ?? chatTurnPrompt.name;
  const agentOrchestration = chat.policy?.toolCalling?.orchestration === 'agent';
  const compatibilityFailure = toolAiOverrideCompatibilityFailure(ctx, chat);
  if (compatibilityFailure) {
    return { kind: 'failed', failure: compatibilityFailure };
  }
  // Pre-snapshot v1 rows still have the native transcript. Recover what we can
  // without retrieving new context or running another tool round.
  const legacySession = args.turnContext
    ? undefined
    : await resolveChatSessionStore(args.sessionStore).loadSession(ctx, args.sessionId);
  const audience = args.turnContext?.audience ?? legacySession?.audience ?? '';
  const locale = args.turnContext?.locale ?? legacySession?.locale ?? '';
  const userMessage =
    args.messages.filter((message) => message.role === 'user').at(-1)?.content ?? '';
  const handles = args.sourceRefs.map((src) => src.id);
  const gen = await ctx.ai.generateWithUsage({
    prompt: promptName,
    input: args.promptInput ?? {
      userMessage,
      systemPrompt: buildSystemPrompt({
        chatInstructions: (chat.instructions ?? []).join('\n'),
        audience,
        locale,
        replyLocale: chat.policy?.reply?.locale,
        scopeDescription: chat.policy?.scope?.description,
        resolvedContext: { items: [], sources: args.sourceRefs, estimatedTokens: 0 },
        allowedSourceHandles: handles,
      }),
    },
    messages: args.messages,
    ...(agentOrchestration ? { outputValidation: 'none' as const } : {}),
    ...(chat.policy?.toolCalling?.ai?.provider
      ? { provider: chat.policy.toolCalling.ai.provider }
      : {}),
    ...(chat.policy?.toolCalling?.ai?.model ? { model: chat.policy.toolCalling.ai.model } : {}),
    ...(chat.policy?.toolCalling?.ai?.reasoning !== undefined
      ? { reasoning: chat.policy.toolCalling.ai.reasoning }
      : {}),
    ...(chat.policy?.toolCalling?.ai?.reasoningEffort !== undefined
      ? { reasoningEffort: chat.policy.toolCalling.ai.reasoningEffort }
      : {}),
    signal: args.signal,
    costContext: { serviceArea: 'chat', operationName: `chat.${chat.name}.resume` },
  });
  const modelOutput = agentOrchestration
    ? {
        ...defaultModelOutput(),
        answer: String(gen.data?.content ?? ''),
      }
    : (gen.data as ChatTurnModelOutput);
  args.counters.inputTokensUsed += gen.usage?.inputTokens ?? 0;
  args.counters.outputTokensUsed += gen.usage?.outputTokens ?? 0;
  args.counters.costUsed += gen.cost ?? 0;
  const policy = chat.policy ?? {};
  const guarded = await guardAnswer({
    turnCtx: {
      sessionId: args.sessionId,
      ordinal: args.turnContext?.ordinal ?? 0,
      userId: ctx.auth.userId ?? '',
      tenantId: ctx.auth.tenantId,
      audience,
      locale,
      userMessage,
      signal: args.signal ?? new AbortController().signal,
      traceId: args.logicalTurnId,
      contextTokenBudget: chat.budget?.contextTokens,
      applyDefaultAudienceFilter: policy.audience !== undefined,
    },
    state: {
      ctx,
      chatName: chat.name,
      policy,
      resolvedSources: new Set(handles),
      saveToDb: true,
      sessionStore: args.sessionStore,
      budgetActionsPerSession: chat.budget?.actions?.perSession,
    },
    guards: compilePolicy(policy).postTurnGuards,
    output: modelOutput,
    sourceRefs: args.sourceRefs,
    scopePreflightPassed: args.turnContext?.scopePreflightPassed ?? false,
    emit: args.emit,
  });
  // Only the guarded answer is consumed. A custom guard cannot start a nested confirmation.
  return {
    kind: 'answer',
    answer: guarded.answer,
    inScope: guarded.inScope !== false,
    refusalReason: guarded.refusalReason ?? null,
    model: gen.model ?? 'unknown',
    provider: gen.provider ?? 'unknown',
    usage: {
      tokensIn: gen.usage?.inputTokens ?? 0,
      tokensOut: gen.usage?.outputTokens ?? 0,
    },
    cost: gen.cost ?? 0,
    sourceRefs: guarded.citedSourceRefs,
    toolsExecuted: args.toolsExecuted,
  };
}
