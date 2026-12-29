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
  return (
    <div className={className}>
      <CommittedMessageList messages={messages} />
      {streamingMessage ? <ChatMessageItem message={streamingMessage} /> : null}
    </div>
  );
});
