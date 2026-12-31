export const DEFAULT_AGENT_AUDIO_TRACK_NAME = 'agent-voice';

export function agentAudioTrackName(configured: unknown): string {
  return typeof configured === 'string' && configured.length > 0
    ? configured
    : DEFAULT_AGENT_AUDIO_TRACK_NAME;
}
