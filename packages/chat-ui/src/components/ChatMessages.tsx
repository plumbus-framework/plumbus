'use client';

import { memo } from 'react';
import type { ChatUiMessage } from '../hooks/useChat.js';
import { SourceCitation } from './SourceCitation.js';

function ChatMessageItem({ message }: { message: ChatUiMessage }) {
  return (
    <div data-role={message.role}>
      <p>{message.content}</p>
      {message.sources?.map((s) => (
        <SourceCitation key={s} label={s} />
      ))}
    </div>
  );
}

const MemoChatMessageItem = memo(ChatMessageItem);

const CommittedMessageList = memo(function CommittedMessageList({
  messages,
}: {
  messages: ChatUiMessage[];
}) {
  return (
    <>
      {messages.map((m, i) => (
        <MemoChatMessageItem key={`${m.role}-${i}`} message={m} />
      ))}
    </>
  );
});

export function ChatMessages({
  messages,
  streamingMessage,
  className,
}: {
  messages: ChatUiMessage[];
  streamingMessage?: ChatUiMessage | null;
  className?: string;
}) {
  return (
    <div className={className}>
      {messages.map((m, i) => (
        <ChatMessageItem key={`${m.role}-${i}`} message={m} />
      ))}
      {streamingMessage ? <ChatMessageItem message={streamingMessage} /> : null}
    </div>
  );
}

/** For `ChatPanel`, which replaces message objects and arrays whenever they change. */
export const MemoChatMessages = memo(function MemoChatMessages({
  messages,
  streamingMessage,
  className,
}: {
  messages: ChatUiMessage[];
  streamingMessage?: ChatUiMessage | null;
  className?: string;
}) {
  // Keep committed history inside a memoized sibling component separate from
  // the live streaming bubble so it reconciles at most 2 children per
  // streaming frame (true O(1) allocation and React fiber work). On
  // turn.completed the final bubble commits into CommittedMessageList.
  return (
    <div className={className}>
      <CommittedMessageList messages={messages} />
      {streamingMessage ? <MemoChatMessageItem message={streamingMessage} /> : null}
    </div>
  );
});
