import { ErrorCode, PlumbusError } from '@plumbus/core/errors';
import { z } from '@plumbus/core/zod';
import type { VoiceTtsConfig } from '@plumbus/voice/provider-kit';
import type { VoiceProviderRegistry } from '@plumbus/voice/session';

const openAIOptions = z.object({
  responseFormat: z.literal('pcm').default('pcm'),
  sampleRate: z.literal(24000).default(24000),
});

const elevenLabsPcmRates = new Set([8000, 16000, 22050, 24000, 32000, 44100, 48000]);
const elevenLabsOptions = z
  .object({
    outputFormat: z.string().optional(),
    sampleRate: z.number().int().positive().optional(),
  })
  .transform(({ outputFormat, sampleRate }) => ({
    outputFormat: outputFormat ?? `pcm_${sampleRate ?? 16000}`,
    sampleRate: sampleRate ?? (outputFormat ? Number(outputFormat.slice(4)) : 16000),
  }))
  .refine(
    ({ outputFormat, sampleRate }) =>
      elevenLabsPcmRates.has(sampleRate) && outputFormat === `pcm_${sampleRate}`,
  );

/** Negotiate raw PCM before creating the adapter. Never change the shared voice definition. */
export function resolveLiveKitTts(
  tts: VoiceTtsConfig,
  registry: VoiceProviderRegistry,
): { tts: VoiceTtsConfig; outputAudioFormat?: string } {
  const provider = registry.tts.get(tts.provider)?.descriptor.id ?? tts.provider;
  if (provider !== 'openai' && provider !== 'elevenlabs') return { tts };

  const schema = provider === 'openai' ? openAIOptions : elevenLabsOptions;
  const parsed = schema.safeParse(tts.options ?? {});
  if (!parsed.success) {
    throw new PlumbusError(
      ErrorCode.Validation,
      provider === 'openai'
        ? 'LiveKit requires OpenAI responseFormat "pcm" at 24000 Hz.'
        : 'LiveKit requires an ElevenLabs PCM outputFormat such as "pcm_16000" and a matching sampleRate.',
    );
  }
  return {
    tts: { ...tts, options: { ...tts.options, ...parsed.data } },
    outputAudioFormat: `pcm16;rate=${parsed.data.sampleRate};channels=1`,
  };
}
