import type { TurnContext } from '../../types/turn.js';

export function guardTurn(sessionId: string, userId: string, ordinal = 0): TurnContext {
  return {
    sessionId,
    ordinal,
    userId,
    audience: 'user',
    locale: 'en',
    traceId: 'guard',
    signal: new AbortController().signal,
  };
}
