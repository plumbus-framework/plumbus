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

export function ChatMessages({
  messages,
  className,
}: {
  messages: ChatUiMessage[];
  className?: string;
}) {
  return (
    <div className={className}>
      {messages.map((m, i) => (
        <ChatMessageItem key={`${m.role}-${i}`} message={m} />
      ))}
    </div>
  );
}
