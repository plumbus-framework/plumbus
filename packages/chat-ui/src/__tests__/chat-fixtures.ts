import { act, createElement, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { onTestFinished, vi } from 'vitest';
import { useChat } from '../index.js';

export function confirmation(
  { inputSchemaHash }: { inputSchemaHash?: string } = { inputSchemaHash: 'hash-1' },
) {
  return Response.json({
    events: [
      {
        type: 'confirmation_required',
        actionId: 'a1',
        capabilityName: 'cap',
        confirmationMessage: 'go?',
        expiresAt: '2099-01-01T00:00:00Z',
        inputSchemaHash,
      },
    ],
  });
}

export function render(element: ReactElement) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const unmount = () => act(() => root.unmount());
  onTestFinished(() => {
    unmount();
    container.remove();
    vi.unstubAllGlobals();
  });
  act(() => root.render(element));
  return { container, unmount };
}

export function renderChat(overrides: Partial<Parameters<typeof useChat>[0]> = {}) {
  let renders = 0;
  let chat: ReturnType<typeof useChat>;
  function Host() {
    renders++;
    chat = useChat({
      chatName: 'help',
      sessionId: 'sess-1',
      audience: 'user',
      locale: 'en',
      ...overrides,
    });
    return null;
  }
  const { unmount } = render(createElement(Host));
  return { chat: () => chat, unmount, renderCount: () => renders };
}
