import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { deriveSubkey, keyringEntry, type Keyring } from './keys.js';

export class EnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvelopeError';
  }
}

export interface EnvelopeAad {
  applicationId: string;
  recordType: string;
  schemaVersion: number;
  recordRef: string;
}

function canonicalAad(aad: EnvelopeAad): Buffer {
  // Keys are emitted directly in sorted lexicographical order
  // (`applicationId`, `recordRef`, `recordType`, `schemaVersion`), matching
  // `Object.keys(aad).sort()` byte-for-byte without intermediate array/object allocations.
  return Buffer.from(
    JSON.stringify({
      applicationId: aad.applicationId,
      recordRef: aad.recordRef,
      recordType: aad.recordType,
      schemaVersion: aad.schemaVersion,
    }),
    'utf8',
  );
}

export function seal(subkey: Buffer, plaintext: string, aad: EnvelopeAad, keyId: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', subkey, nonce);
  cipher.setAAD(canonicalAad(aad));
  const first = cipher.update(plaintext, 'utf8');
  const rest = cipher.final();
  const ciphertext = rest.length === 0 ? first : Buffer.concat([first, rest]);
  const tag = cipher.getAuthTag();
  return `v1.gcm.${keyId}.${nonce.toString('base64url')}.${ciphertext.toString('base64url')}.${tag.toString('base64url')}`;
}

export function open(keyring: Keyring, envelope: string, aad: EnvelopeAad): string {
  const parts = envelope.split('.');
  if (parts.length !== 6) {
    throw new EnvelopeError('Invalid envelope format');
  }

  const [version, alg, keyId, nonceB64, ctB64, tagB64] = parts;
  if (version !== 'v1' || alg !== 'gcm') {
    throw new EnvelopeError('Unsupported envelope version or algorithm');
  }
  if (!keyId || !nonceB64 || !ctB64 || !tagB64) {
    throw new EnvelopeError('Invalid envelope fields');
  }

  // Own-property lookups only: a key id such as `__proto__` or `constructor` is just an
  // unknown id, never a prototype member.
  if (!keyringEntry(keyring.keysById, keyId)) {
    throw new EnvelopeError('Unknown envelope key id');
  }

  let nonce: Buffer;
  let ciphertext: Buffer;
  let tag: Buffer;
  try {
    nonce = Buffer.from(nonceB64, 'base64url');
    ciphertext = Buffer.from(ctB64, 'base64url');
    tag = Buffer.from(tagB64, 'base64url');
  } catch {
    throw new EnvelopeError('Invalid envelope encoding');
  }
  if (nonce.length !== 12) {
    throw new EnvelopeError('Invalid envelope nonce length');
  }
  if (tag.length !== 16) {
    throw new EnvelopeError('Invalid envelope tag length');
  }

  const subkey =
    keyringEntry(keyring.envelopeAesByKeyId, keyId) ??
    (keyId === keyring.activeKeyId ? keyringEntry(keyring.subkeys, 'envelope-aes') : undefined) ??
    deriveSubkey(keyring, keyId, 'envelope-aes');
  const decipher = createDecipheriv('aes-256-gcm', subkey, nonce, { authTagLength: 16 });
  decipher.setAAD(canonicalAad(aad));
  decipher.setAuthTag(tag);

  try {
    const first = decipher.update(ciphertext);
    const rest = decipher.final();
    return (rest.length === 0 ? first : Buffer.concat([first, rest])).toString('utf8');
  } catch {
    throw new EnvelopeError('Envelope authentication failed');
  }
}
