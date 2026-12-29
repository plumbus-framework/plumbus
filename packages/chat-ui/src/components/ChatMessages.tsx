'use client';

import { memo } from 'react';
import type { ChatUiMessage } from '../hooks/useChat.js';
import { SourceCitation } from './SourceCitation.js';

const ChatMessageItem = memo(function ChatMessageItem({ message }: { message: ChatUiMessage }) {
  return (
    <div data-role={message.role}>
      <p>{message.content}</p>
      {message.sources?.map((s) => (
        <SourceCitation key={s} label={s} />
      ))}
    </div>
  );
});

const CommittedMessageList = memo(function CommittedMessageList({
  messages,
}: {
  messages: ChatUiMessage[];
}) {
  return (
    <>
      {messages.map((m, i) => (
        <ChatMessageItem key={`${m.role}-${i}`} message={m} />
      ))}
    </>
  );
});

export const ChatMessages = memo(function ChatMessages({
  messages,
  streamingMessage,
  className,
}: {
  messages: ChatUiMessage[];
  streamingMessage?: ChatUiMessage | null;
  className?: string;
}) {
  // Keep committed history inside a memoized sibling component separate from
  // the live streaming bubble so ChatMessages reconciles at most 2 children per
  // streaming frame (true O(1) allocation and React fiber work). On
  // turn.completed the final bubble commits into CommittedMessageList.
  return (
    <div className={className}>
      <CommittedMessageList messages={messages} />
      {streamingMessage ? <ChatMessageItem message={streamingMessage} /> : null}
    </div>
  );
});
