export type TranscriptSource = 'server-stt' | 'client-stt';

export interface TranscriptTrustInput {
  text: string;
  source?: TranscriptSource;
  language?: string;
}

export interface TranscriptTrustPolicy {
  maxChars?: number;
}

export interface TrustedTranscript {
  ok: boolean;
  text: string;
  source: TranscriptSource;
  authoritative: boolean;
  billable: boolean;
  language?: string;
  reason?: string;
}

const DEFAULT_MAX_CHARS = 4000;

export function assessTranscriptTrust(
  input: TranscriptTrustInput,
  policy: TranscriptTrustPolicy = {},
): TrustedTranscript {
  const text = input.text.trim();
  const source = input.source ?? 'server-stt';

  const transcript = {
    text,
    source,
    authoritative: source === 'server-stt',
    billable: source === 'server-stt',
    language: input.language,
  };

  if (!text) {
    return { ok: false, ...transcript, reason: 'Transcript is empty' };
  }

  const maxChars = policy.maxChars ?? DEFAULT_MAX_CHARS;
  if (text.length > maxChars) {
    return {
      ok: false,
      ...transcript,
      billable: false,
      reason: `Transcript exceeds ${maxChars} characters`,
    };
  }

  return { ok: true, ...transcript };
}
