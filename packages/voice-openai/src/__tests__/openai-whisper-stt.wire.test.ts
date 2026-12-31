import { createProviderRegistry, createSTTProvider } from '@plumbus/voice';
import type { VoiceSttConfig } from '@plumbus/voice/provider-kit';
import { describe, expect, it, vi } from 'vitest';
import { OPENAI_WHISPER_STT_REGISTRATION } from '../openai-whisper-stt.js';

function createWhisper(
  create: (body: Record<string, unknown> & { file: Blob }) => Promise<{ text: string }>,
  voice: Omit<VoiceSttConfig, 'provider'>,
  baseUrl?: string,
) {
  const clientFactory = vi.fn(() => ({ audio: { transcriptions: { create } } }));
  const provider = createSTTProvider({
    registry: createProviderRegistry({
      stt: { 'openai-whisper': OPENAI_WHISPER_STT_REGISTRATION },
    }),
    providers: {
      providers: {
        'openai-whisper': {
          apiKey: 'openai-key',
          baseUrl,
          options: { openaiClientFactory: clientFactory },
        },
      },
    },
    voiceSlice: { provider: 'openai-whisper', ...voice },
  });
  return { provider, clientFactory };
}

describe('OpenAI Whisper STT via openai SDK', () => {
  it('calls audio.transcriptions.create with custom baseURL and upload file', async () => {
    const create = vi.fn(async (body: Record<string, unknown>) => {
      expect(body.model).toBe('whisper-1');
      expect(body.response_format).toBe('json');
      expect(body.language).toBe('en');
      expect(body.file).toBeTruthy();
      return { text: 'batch transcript' };
    });
    const { provider, clientFactory } = createWhisper(
      create,
      { model: 'whisper-1', languages: ['en'] },
      'https://api.openai.test/v1',
    );

    const transcripts: Array<{ final: boolean; text: string }> = [];
    await provider.connect({
      sessionId: 'openai-whisper-session',
      onTranscript(event) {
        transcripts.push({ final: event.final, text: event.text });
      },
    });
    provider.sendAudio?.({
      chunk: Uint8Array.from([1, 0, 2, 0, 3, 0, 4, 0]),
      contentType: 'pcm16;rate=16000;channels=1',
    });

    const finalized = await provider.finalize?.();

    expect(clientFactory).toHaveBeenCalledTimes(1);
    expect(clientFactory).toHaveBeenCalledWith({
      apiKey: 'openai-key',
      baseURL: 'https://api.openai.test/v1',
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect(finalized).toMatchObject({ final: true, text: 'batch transcript' });
    expect(transcripts).toContainEqual({ final: true, text: 'batch transcript' });
  });

  it('enforces maxAudioBytes, clears buffered chunks on finalize/disconnect, and supports multi-turn', async () => {
    let callNum = 0;
    const uploadedSizes: number[] = [];
    const create = vi.fn(async (body: { file: Blob }) => {
      callNum += 1;
      uploadedSizes.push(body.file.size);
      return { text: `turn-${callNum}` };
    });
    const { provider } = createWhisper(create, { options: { maxAudioBytes: 16 } });

    await provider.connect({ sessionId: 's1' });
    provider.sendAudio?.({ chunk: new Uint8Array(10), contentType: 'audio/webm' });
    expect(() =>
      provider.sendAudio?.({ chunk: new Uint8Array(10), contentType: 'audio/webm' }),
    ).toThrow(/exceeded limit/);

    const first = await provider.finalize?.();
    expect(first?.text).toBe('turn-1');
    // Second turn should upload only new audio (old chunks were cleared on finalize)
    provider.sendAudio?.({ chunk: new Uint8Array(12), contentType: 'audio/webm' });
    const second = await provider.finalize?.();
    expect(second?.text).toBe('turn-2');
    expect(uploadedSizes).toEqual([10, 12]);

    // disconnect() clears any buffered chunks without uploading
    provider.sendAudio?.({ chunk: new Uint8Array(8), contentType: 'audio/webm' });
    await provider.disconnect?.();
    expect(await provider.finalize?.()).toBeUndefined();
    expect(create).toHaveBeenCalledTimes(2);
  });
});
