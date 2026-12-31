import type { ChatMessage } from '@plumbus/core';
import type { ChatSourceRef } from '../types/context.js';
import type { ToolExecutionRecord } from '../types/tool.js';

// A durable proposal needs normalized input and a transcript to resume.
// Both can contain message text, even when ChatTurn.content is blank.
export const CLIENT_CONFIRMATION_UNSUPPORTED = {
  code: 'chat.storage_unsupported',
  message: 'Action confirmation requires server-side message storage',
} as const;

export interface ChatPendingActionV2 {
  version: 2;
  id: string;
  sessionId: string;
  expectedSessionRevision: number;

  capabilityName: string;
  /** C3: normalized value only — resolved contract, argumentsStatus 'parsed', Zod-validated,
   *  defaults/coercions applied. Confirm never re-reads input from the client. */
  input: unknown;
  inputSchemaHash: string;
  toolBindingHash: string;
  confirmationMessage: string;
  confirmationProjection?: unknown;

  status:
    | 'pending'
    | 'confirming'
    | 'confirmed'
    | 'rejected'
    | 'expired'
    | 'failed'
    | 'indeterminate';

  attemptId?: string;
  claimedAt?: string;
  executionStartedAt?: string;
  completedAt?: string;
  expiresAt: string;

  resumePayload: ChatToolResumePayloadV1;
}

export interface ChatToolResumePayloadV1 {
  version: 1;
  /** Persisted by the server. Older v1 payloads have no explicit discriminator. */
  proposalKind?: 'action' | 'tool';
  chatName: string;
  logicalTurnId: string;
  proposalAssistantTurnId: string;
  toolCallId: string;
  toolName: string;
  messages: ChatMessage[];

  /** All cumulative for the logical turn; resume MUST NOT reset any budget. */
  counters: {
    toolRoundsUsed: number;
    flowStartsUsed: number;
    flowAwaitMsUsed: number;
    inputTokensUsed: number;
    outputTokensUsed: number;
    costUsed: number;
  };

  toolsExecuted: ToolExecutionRecord[];
  sourceRefs: ChatSourceRef[];
  /** Original turn metadata for post-turn guards. Older v1 rows lack this snapshot. */
  turnContext?: {
    audience: string;
    locale: string;
    ordinal: number;
    scopePreflightPassed: boolean;
  };
  /** Server-owned input for the staged answer prompt, including the rendered system prompt. */
  stagedPromptInput?: Record<string, unknown>;
  /** Server-owned custom prompt fields needed to resume agent orchestration. */
  agentPromptInput?: Record<string, unknown>;
  // Serialized ChatToolResumePayloadV1 MUST NOT exceed 256 KiB; overflow fails proposal
  // persistence before emitting confirmation_required.
}

/** Only provider-native calls used a tool round before the discriminator was added. */
export function isToolProposal(payload: ChatToolResumePayloadV1): boolean {
  return (
    payload?.proposalKind === 'tool' ||
    (payload?.proposalKind === undefined && payload?.counters?.toolRoundsUsed > 0)
  );
}

/** Max serialized bytes for a persisted resume payload (C: proposal fails before emit if exceeded). */
export const CHAT_RESUME_PAYLOAD_MAX_BYTES = 256 * 1024;

/** True when the serialized payload is within CHAT_RESUME_PAYLOAD_MAX_BYTES. */
export function resumePayloadWithinLimit(payload: ChatToolResumePayloadV1): boolean {
  return Buffer.byteLength(JSON.stringify(payload), 'utf8') <= CHAT_RESUME_PAYLOAD_MAX_BYTES;
}
