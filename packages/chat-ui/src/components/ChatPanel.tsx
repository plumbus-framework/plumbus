'use client';

import { useChat } from '../hooks/useChat.js';
import { ChatInput } from './ChatInput.js';
import { ChatMessages } from './ChatMessages.js';
import { ConfirmationDialog } from './ConfirmationDialog.js';

// The hook exposes failures through status as well as rejected promises.
function handleRequest(request: Promise<void>) {
  void request.catch(() => {});
}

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

  return (
    <div className={className}>
      {chat.notices.map((n) => (
        <div key={n.code} role="status">
          {n.message}
        </div>
      ))}
      {chat.status === 'error' && <div role="alert">Chat request failed.</div>}
      <ChatMessages messages={chat.messages} />
      <ConfirmationDialog
        pendingConfirmation={chat.pendingConfirmation}
        onConfirm={() => handleRequest(chat.confirm())}
        onReject={() => handleRequest(chat.decline())}
        busy={chat.status === 'streaming'}
      />
      <ChatInput pending={chat.status === 'streaming'} onSend={(t) => handleRequest(chat.send(t))} />
    </div>
  );
}
