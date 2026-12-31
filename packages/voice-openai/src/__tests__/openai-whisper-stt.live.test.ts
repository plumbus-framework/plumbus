import { readFileSync } from 'node:fs';
import { createProviderRegistry, createSTTProvider } from '@plumbus/voice';
import type { VoiceProviderCredentials } from '@plumbus/voice/provider-kit';
import { expect, it, vi } from 'vitest';
import { OPENAI_WHISPER_STT_REGISTRATION } from '../index.js';

async function transcribeWav(wav: Uint8Array, credentials: VoiceProviderCredentials) {
  const provider = createSTTProvider({
    registry: createProviderRegistry({
      stt: { 'openai-whisper': OPENAI_WHISPER_STT_REGISTRATION },
    }),
    providers: { providers: { 'openai-whisper': credentials } },
    voiceSlice: { provider: 'openai-whisper', model: 'whisper-1' },
  });
  try {
    await provider.connect({ sessionId: 'live-whisper-smoke' });
    await provider.sendAudio?.({ chunk: wav, contentType: 'audio/wav' });
    return await provider.finalize?.();
  } finally {
    await provider.disconnect?.();
  }
}

it('routes the Whisper smoke through the registered add-on and accepts silence', async () => {
  const create = vi.fn(async () => ({ text: '' }));
  const wav = readFileSync(
    new URL('../../../voice/src/testing/fixtures/tiny.wav', import.meta.url),
  );
  const result = await transcribeWav(wav, {
    apiKey: 'test',
    options: { openaiClientFactory: () => ({ audio: { transcriptions: { create } } }) },
  });
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({
      model: 'whisper-1',
      file: expect.objectContaining({ name: 'turn.wav', size: wav.byteLength }),
    }),
  );
  expect(result).toBeUndefined();
});

const apiKey = process.env.OPENAI_API_KEY;
const speechWav = process.env.VOICE_WHISPER_SPEECH_WAV ?? '';

it.runIf(process.env.VOICE_LIVE_TEST === '1' && apiKey && speechWav)(
  'transcribes a supplied speech WAV through live Whisper',
  async () => {
    const result = await transcribeWav(readFileSync(speechWav), { apiKey });
    expect(result?.final).toBe(true);
    expect(result?.text.length).toBeGreaterThan(0);
  },
  60_000,
);
