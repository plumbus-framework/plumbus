'use client';

import { memo, useMemo } from 'react';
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

export const ChatMessages = memo(function ChatMessages({
  messages,
  streamingMessage,
  className,
}: {
  messages: ChatUiMessage[];
  streamingMessage?: ChatUiMessage | null;
  className?: string;
}) {
  // Memoize committed item elements so streaming token updates skip committed
  // rows while keeping committed and streaming items in ONE flat keyed list
  // with identical keys — preserving DOM node identity when a turn commits.
  const committedItems = useMemo(
    () => messages.map((m, i) => <ChatMessageItem key={`${m.role}-${i}`} message={m} />),
    [messages],
  );

  const items = streamingMessage
    ? [
        ...committedItems,
        <ChatMessageItem
          key={`${streamingMessage.role}-${messages.length}`}
          message={streamingMessage}
        />,
      ]
    : committedItems;

  return <div className={className}>{items}</div>;
});
