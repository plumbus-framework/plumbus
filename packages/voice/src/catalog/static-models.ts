import type { VoiceModelOption } from '../types/provider.js';

export function getVoiceModelOption(
  models: readonly VoiceModelOption[],
  modelId: string | undefined,
): VoiceModelOption | undefined {
  if (!modelId) {
    return models[0];
  }
  return models.find((model) => model.id === modelId);
}
