'use client';

import { memo, useCallback } from 'react';
import { useChat } from '../hooks/useChat.js';
import type { ChatUiNotice } from '../hooks/useChat-helpers.js';
import { MemoChatInput } from './ChatInput.js';
import { MemoChatMessages } from './ChatMessages.js';
import { MemoConfirmationDialog } from './ConfirmationDialog.js';

const ChatNotices = memo(function ChatNotices({ notices }: { notices: ChatUiNotice[] }) {
  if (notices.length === 0) return null;
  return (
    <>
      {notices.map((n) => (
        <div key={n.code} role="status">
          {n.message}
        </div>
      ))}
    </>
  );
});

export function ChatPanel({
  chatName,
  audience,
  locale,
  sessionId,
  persistence = 'server',
  turnUrl,
  confirmUrl,
  className,
}: {
  chatName: string;
  audience: string;
  locale: string;
  sessionId: string;
  persistence?: 'server' | 'client';
  turnUrl?: string;
  confirmUrl?: string;
  className?: string;
}) {
  const chat = useChat({ chatName, sessionId, audience, locale, persistence, turnUrl, confirmUrl });

  const handleConfirm = useCallback(() => {
    void chat.confirm();
  }, [chat.confirm]);

  const handleReject = useCallback(() => {
    void chat.decline();
  }, [chat.decline]);

  const handleSend = useCallback(
    (text: string) => {
      void chat.send(text);
    },
    [chat.send],
  );

  const isStreaming = chat.status === 'streaming';

  return (
    <div className={className}>
      <ChatNotices notices={chat.notices} />
      <MemoChatMessages messages={chat.committedMessages} streamingMessage={chat.streamingMessage} />
      <MemoConfirmationDialog
        pendingConfirmation={chat.pendingConfirmation}
        onConfirm={handleConfirm}
        onReject={handleReject}
        busy={isStreaming}
      />
      <MemoChatInput pending={isStreaming} onSend={handleSend} />
    </div>
  );
}
