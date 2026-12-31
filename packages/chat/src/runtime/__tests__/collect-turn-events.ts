import type { ExecutionContext } from '@plumbus/core';
import type { ChatEvent } from '../../types/event.js';
import { type RunChatTurnArgs, runChatTurn } from '../run-turn.js';

export async function collectTurnEvents(
  ctx: ExecutionContext,
  chatDefinition: RunChatTurnArgs['chatDefinition'],
  args: Omit<RunChatTurnArgs, 'chatDefinition' | 'audience' | 'locale'>,
) {
  const events: ChatEvent[] = [];
  for await (const event of runChatTurn(ctx, {
    chatDefinition,
    audience: 'user',
    locale: 'en',
    ...args,
  })) {
    events.push(event);
  }
  return events;
}
