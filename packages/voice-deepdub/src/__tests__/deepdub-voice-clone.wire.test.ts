import { createProviderRegistry, createVoiceCloneProvider } from '@plumbus/voice';
import { describe, expect, it, vi } from 'vitest';
import { DEEPDUB_TTS_REGISTRATION } from '../deepdub-tts.js';

function createClone({
  addVoice,
  listVoices,
  fetch,
}: {
  addVoice?: (params: Record<string, unknown>) => Promise<unknown>;
  listVoices?: (limit?: number) => Promise<unknown>;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
} = {}) {
  const deepdubClientFactory = () => {
    if (!addVoice && !listVoices) expect.fail('Unexpected Deepdub SDK call');
    return { addVoice, listVoices };
  };
  return createVoiceCloneProvider({
    registry: createProviderRegistry({ tts: { deepdub: DEEPDUB_TTS_REGISTRATION } }),
    providerId: 'deepdub',
    providers: {
      providers: { deepdub: { apiKey: 'dd-key', options: { deepdubClientFactory, fetch } } },
    },
  });
}

describe('Deepdub voice cloning', () => {
  it('creates a clone via SDK addVoice and maps voice_prompt_id', async () => {
    const clone = createClone({
      async addVoice(params) {
        expect(params.gender).toBe('FEMALE');
        expect(params.locale).toBe('he-IL');
        expect(params.speakingStyle).toBe('Reading');
        expect(params.text).toBe('A short passage read aloud.');
        return { voice_prompt_id: 'vp-123' };
      },
    });

    const created = await clone.create({
      name: 'Mine',
      audio: Buffer.from('wav-bytes'),
      filename: 'sample.wav',
      gender: 'female',
      locale: 'he-IL',
      speakingStyle: 'Reading',
      text: 'A short passage read aloud.',
    });
    expect(created).toMatchObject({
      id: 'vp-123',
      providerId: 'deepdub',
      displayName: 'Mine',
      status: 'ready',
    });
  });

  it('maps the live { response: { id } } addVoice payload', async () => {
    // Verbatim body observed from POST https://restapi.deepdub.ai/api/v1/voice — the live
    // API returns no voice_prompt_id at any level, only response.id.
    const clone = createClone({
      async addVoice(params) {
        // No transcript supplied — the param must be omitted, not sent empty.
        expect(params.text).toBeUndefined();
        return {
          response: {
            id: '0218c0c3-f32f-49ff-988b-8f35394fe455',
            title: 'probe.wav',
            name: 'plumbus-probe-shape',
            locale: 'he-IL',
            text: '',
            createdAt: '2026-07-28T12:18:28.687+00:00',
            speakingStyle: 'Neutral',
            gender: 'MALE',
          },
        };
      },
    });

    const created = await clone.create({
      name: 'plumbus-probe-shape',
      audio: Buffer.from('wav-bytes'),
      filename: 'probe.wav',
      gender: 'male',
      locale: 'he-IL',
    });
    expect(created).toMatchObject({
      id: '0218c0c3-f32f-49ff-988b-8f35394fe455',
      providerId: 'deepdub',
      status: 'ready',
    });
  });

  it('rejects missing gender/locale', async () => {
    const clone = createClone();
    await expect(
      clone.create({
        name: 'x',
        audio: Buffer.from('a'),
        filename: 'a.wav',
        locale: 'en-US',
      }),
    ).rejects.toThrow(/gender/);
    await expect(
      clone.create({ name: 'x', audio: Buffer.from('a'), filename: 'a.wav', gender: 'male' }),
    ).rejects.toThrow(/locale/);
  });

  it('lists voices from voicePrompts via SDK', async () => {
    const listVoices = vi.fn(async () => ({
      voicePrompts: [
        { id: 'a', title: 'Alpha' },
        { id: 'b', name: 'Beta' },
      ],
    }));
    const voices = await DEEPDUB_TTS_REGISTRATION.listVoices?.(
      { apiKey: 'dd-key', options: { deepdubClientFactory: () => ({ listVoices }) } },
      undefined,
      {},
    );
    expect(listVoices).toHaveBeenCalledWith();
    expect(voices).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'a', displayName: 'Alpha' }),
        expect.objectContaining({ id: 'b', displayName: 'Beta' }),
      ]),
    );
  });

  it('passes the clone limit and maps raw SDK arrays to ready clones', async () => {
    const listVoices = vi.fn(async () => [{ id: 'vp-1', title: 'Mine' }]);
    const clone = createClone({ listVoices });
    expect(await clone.list({ limit: 2 })).toEqual({
      voices: [expect.objectContaining({ id: 'vp-1', displayName: 'Mine', status: 'ready' })],
    });
    expect(listVoices).toHaveBeenCalledWith(2);
  });

  it('deletes via REST x-api-key', async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ success: true }),
    );
    const clone = createClone({ fetch });

    await clone.delete('vp-1');
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toContain('/voice/vp-1');
    expect(init?.method).toBe('DELETE');
    expect(init).not.toHaveProperty('body');
    const headers = init?.headers as Record<string, string>;
    expect(headers['x-api-key'] ?? headers['X-Api-Key']).toBe('dd-key');
  });

  it('synthesizes instant voiceReference over HTTP', async () => {
    const audio = await DEEPDUB_TTS_REGISTRATION.clone?.synthesizeWithVoiceReference?.(
      {
        apiKey: 'dd-key',
        options: {
          deepdubClientFactory: (_key: string, opts: { protocol: string }) => {
            expect(opts.protocol).toBe('http');
            return {
              async connect() {
                return {};
              },
              async generateToBuffer(text: string, params: Record<string, unknown>) {
                expect(text).toBe('hi');
                expect(Buffer.isBuffer(params.voiceReference)).toBe(true);
                return Buffer.from([1, 2, 3]);
              },
            };
          },
        },
      },
      {
        text: 'hi',
        audio: Buffer.from('ref'),
        filename: 'r.wav',
        locale: 'en-US',
      },
    );
    expect(Buffer.from(audio ?? [])).toEqual(Buffer.from([1, 2, 3]));
  });
});
