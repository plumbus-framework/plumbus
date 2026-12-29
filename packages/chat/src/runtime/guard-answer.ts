import type { TraceRecorder } from '../eval/trace.js';
import { chatRefusalRecordedEvent } from '../events/chat-events.js';
import type { ChatTurnModelOutput } from '../prompt/chat-turn.prompt.js';
import type { PendingAction } from '../types/action.js';
import type { ChatSourceRef } from '../types/context.js';
import type { ChatEvent } from '../types/event.js';
import type { Guard, GuardState } from '../types/policy.js';
import type { TurnContext } from '../types/turn.js';

/** Finish moderation before publishing an answer or committing a proposal. */
export async function guardAnswer(args: {
  turnCtx: TurnContext;
  state: GuardState;
  guards: Guard[];
  output: ChatTurnModelOutput;
  sourceRefs: ChatSourceRef[];
  scopePreflightPassed: boolean;
  emit: (evt: ChatEvent) => void;
  trace?: TraceRecorder;
}) {
  const { turnCtx, state, guards, output, sourceRefs, emit, trace } = args;
  // Resolve conflicting scope decisions before guards record refusal events
  // or cooldowns. Safety and PII refusals stand regardless of preflight.
  if (args.scopePreflightPassed && output.refusalReason === 'off_topic') {
    output.inScope = true;
    output.refusalReason = null;
  }
  // Path B never proposes legacy actions, even if the answer prompt returns one.
  if (state.policy.toolCalling?.enabled) output.requestedAction = null;
  state.modelOutput = output;
  trace?.recordModelOutput(output);
  const confirmations: PendingAction[] = [];
  for (const guard of guards) {
    const verdict = await guard(turnCtx, state);
    trace?.recordGuard(guard.name || 'anonymous', verdict);
    if (verdict.decision === 'require_confirmation') {
      confirmations.push(verdict.pendingAction);
    } else if (verdict.decision === 'block') {
      if (verdict.emit) emit(verdict.emit as ChatEvent);
      state.lastBudgetOrGuardSignal =
        verdict.reason === 'provenance_missing' ||
        verdict.reason === 'provenance_insufficient' ||
        verdict.reason === 'action_budget_exceeded'
          ? 'budget'
          : 'guardFailure';
      if (verdict.reason === 'out_of_scope') {
        await state.ctx.events.emit(chatRefusalRecordedEvent.name, {
          chatName: state.chatName,
          sessionId: turnCtx.sessionId,
          refusalReason: output.refusalReason ?? 'off_topic',
        });
      }
    }
  }

  const cited = state.modelOutput?.citedSources;
  const citedHandles = new Set(Array.isArray(cited) ? cited : []);
  return {
    answer: typeof state.modelOutput?.answer === 'string' ? state.modelOutput.answer : '',
    inScope: output.inScope,
    refusalReason: output.refusalReason,
    citedSourceRefs: sourceRefs.filter(
      (src) => state.resolvedSources?.has(src.id) && citedHandles.has(src.id),
    ),
    confirmations,
  };
}
