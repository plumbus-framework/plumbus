import type { TTSProviderCatalogEntry } from '../../types/provider.js';
import type { DeliveryTone, VoiceTtsConfig } from '../../types/voice.js';
import type { TTSProviderRegistration } from '../base/provider-registration.js';
import type { TTSProvider } from '../base/tts-provider.js';

const BROWSER_TTS_DESCRIPTOR: TTSProviderCatalogEntry = {
  id: 'browser-tts',
  kind: 'tts',
  displayName: 'Browser TTS',
  credentialSchema: [],
  hosting: 'browser',
  execution: 'client',
  streaming: false,
  toneSupport: 'none',
  deliveryAxes: [],
  deliveryMode: 'client-delegated',
  hebrewQuality: 'unknown',
  knownModels: [],
  voicesSource: 'app-config',
};

class BrowserTTSProvider implements TTSProvider {
  readonly capabilities = BROWSER_TTS_DESCRIPTOR;

  constructor(private readonly voiceSlice: VoiceTtsConfig) {}

  mapDeliveryTone(_tone: DeliveryTone) {
    return {
      voiceId: this.voiceSlice.voiceId,
      locale: this.voiceSlice.locale,
    };
  }

  usage() {
    return [];
  }
}

export const BROWSER_TTS_REGISTRATION: TTSProviderRegistration = {
  descriptor: BROWSER_TTS_DESCRIPTOR,
  create(_credentials, voiceSlice) {
    return new BrowserTTSProvider(voiceSlice);
  },
};
