import { createHash, hkdfSync } from 'node:crypto';
import { z } from '@plumbus/core/zod';
import { resolveSecretSource, type SecretSource } from './secret-source.js';

export type { SecretSource };

export interface StorageProtectionConfig {
  activeKey: { id: string; value: SecretSource };
  decryptOnlyKeys?: Array<{ id: string; value: SecretSource }>;
}

/** Longest key id that never triggers the "unusually long" warning. */
export const STORAGE_KEY_ID_MAX_LENGTH = 256;

/**
 * Storage protection key id. Any string is accepted except `__proto__`, which could
 * never be loaded (it reached `Object.prototype` and failed while deriving subkeys).
 * Ids are only stored in null-prototype records and read with own-property checks, so
 * `constructor`, `prototype` and every other name are safe and keep working.
 *
 * Ids that cannot work are warned about once instead of refused, so a config that
 * loaded before still loads: see `storageKeyIdWarning`.
 */
export const storageKeyIdSchema = z.string().refine((id) => id !== '__proto__', {
  message: 'storage protection key id must not be __proto__',
});

/**
 * Why a key id is likely a mistake, or `undefined`. Ids are embedded verbatim in every
 * envelope (`v1.gcm.<keyId>.<nonce>.<ciphertext>.<tag>`), which `open()` splits on `.`
 * and requires six non-empty fields: an empty id or one containing `.` seals envelopes
 * that can never be opened (as before; logins sealed with such an active key fail).
 */
export function storageKeyIdWarning(id: string): string | undefined {
  if (id.length === 0) {
    return 'is empty: envelopes sealed with it can never be opened (it separates envelope fields)';
  }
  if (id.includes('.')) {
    return 'contains "." (the envelope field separator): envelopes sealed with it can never be opened';
  }
  if (id.length > STORAGE_KEY_ID_MAX_LENGTH) {
    return `is longer than ${STORAGE_KEY_ID_MAX_LENGTH} characters and is repeated in every stored record`;
  }
  return undefined;
}

const warnedKeyIds = new Set<string>();

function warnStorageKeyId(id: string): void {
  const warning = storageKeyIdWarning(id);
  if (!warning || warnedKeyIds.has(id)) return;
  warnedKeyIds.add(id);
  const shown = id.length > 64 ? `${id.slice(0, 64)}…` : id;
  console.warn(
    `[@plumbus/auth] storage protection key id "${shown}" ${warning}. ` +
      'Rotate to a short id without "." (add the new key as activeKey and keep this one in decryptOnlyKeys).',
  );
}

export function assertStorageKeyId(id: unknown): asserts id is string {
  const parsed = storageKeyIdSchema.safeParse(id);
  if (!parsed.success) {
    throw new Error(parsed.error.issues[0]?.message ?? 'Invalid storage protection key id');
  }
}

/**
 * Key material by name. Records built by `resolveKeyring` have a null prototype and are
 * frozen; always read them with `keyringEntry`, which only returns own `Buffer` values,
 * so an attacker-chosen envelope key id such as `__proto__` or `constructor` can never
 * reach a prototype member.
 */
export type KeyringRecord = Record<string, Buffer>;

export interface Keyring {
  applicationId: string;
  activeKeyId: string;
  subkeys: KeyringRecord;
  /** Root keys by id. */
  keysById: KeyringRecord;
  /** Pre-derived `envelope-aes` subkeys keyed by keyId (active + decrypt-only keys). */
  envelopeAesByKeyId?: KeyringRecord;
}

/** Own-property lookup in a keyring record; never returns inherited members. */
export function keyringEntry(record: KeyringRecord | undefined, name: string): Buffer | undefined {
  if (!record || !Object.hasOwn(record, name)) return undefined;
  const value = record[name];
  return Buffer.isBuffer(value) ? value : undefined;
}

function frozenRecord(entries: Iterable<[string, Buffer]>): KeyringRecord {
  const record = Object.create(null) as KeyringRecord;
  for (const [name, value] of entries) {
    // A null-prototype object has no `__proto__` setter: every name is an own property.
    record[name] = value;
  }
  return Object.freeze(record);
}

export type KeyPurpose = (typeof PURPOSES)[number];

const PURPOSES = [
  'session-id-hmac',
  'csrf-hmac',
  'state-hmac',
  'binding-hmac',
  'user-lookup-hmac',
  'client-bucket-hmac',
  'envelope-aes',
] as const;

function decodeSecret(value: string): Buffer {
  const trimmed = value.trim();
  if (/^[A-Fa-f0-9]+$/.test(trimmed) && trimmed.length >= 64) {
    return Buffer.from(trimmed, 'hex');
  }
  try {
    const b64 = Buffer.from(trimmed, 'base64url');
    if (b64.length >= 32) return b64;
  } catch {
    // fall through
  }
  try {
    const b64 = Buffer.from(trimmed, 'base64');
    if (b64.length >= 32) return b64;
  } catch {
    // fall through
  }
  const utf8 = Buffer.from(trimmed, 'utf8');
  if (utf8.length >= 32) return utf8;
  throw new Error('Storage protection key must decode to at least 32 bytes');
}

async function resolveSecret(source: SecretSource): Promise<Buffer> {
  const value = await resolveSecretSource(source);
  if (!value || value.trim().length === 0) {
    throw new Error('Storage protection key must not be empty');
  }
  return decodeSecret(value);
}

export async function resolveKeyring(
  cfg: StorageProtectionConfig,
  applicationId: string,
): Promise<Keyring> {
  // Snapshot config entries synchronously before awaiting secret resolution so
  // external mutations to `cfg` or `cfg.decryptOnlyKeys` cannot interfere.
  const activeKeySnapshot = { id: cfg.activeKey.id, value: cfg.activeKey.value };
  const decryptOnlySnapshot = (cfg.decryptOnlyKeys ?? []).map((entry) => ({
    id: entry.id,
    value: entry.value,
  }));

  // 0.3.2 started with a decrypt-only key named `__proto__` but could never use it: skip
  // it with a warning instead of refusing to start. As the active key it broke every
  // login in 0.3.2, so it is still refused there.
  const decryptOnly = decryptOnlySnapshot.filter((entry) => {
    if (entry.id !== '__proto__') return true;
    console.warn(
      '[@plumbus/auth] ignoring decrypt-only storage protection key id "__proto__": it could ' +
        'never decrypt anything. Remove it from storageProtection.decryptOnlyKeys.',
    );
    return false;
  });
  const entries = [activeKeySnapshot, ...decryptOnly];
  const keysById = new Map<string, Buffer>();

  for (const entry of entries) {
    assertStorageKeyId(entry.id);
    if (keysById.has(entry.id)) {
      throw new Error(`Duplicate storage protection key id: ${entry.id}`);
    }
    warnStorageKeyId(entry.id);
    keysById.set(entry.id, await resolveSecret(entry.value));
  }

  const activeRoot = keysById.get(activeKeySnapshot.id);
  if (!activeRoot) {
    throw new Error(`Active storage protection key "${activeKeySnapshot.id}" is missing`);
  }
  const subkeys = new Map<KeyPurpose, Buffer>();
  for (const purpose of PURPOSES) {
    subkeys.set(
      purpose,
      Buffer.from(hkdfSync('sha256', activeRoot, applicationId, `plumbus-auth:${purpose}:v1`, 32)),
    );
  }
  const activeEnvelopeKey = subkeys.get('envelope-aes');
  const envelopeAesByKeyId = new Map<string, Buffer>();
  for (const [id, root] of keysById) {
    envelopeAesByKeyId.set(
      id,
      id === activeKeySnapshot.id && activeEnvelopeKey
        ? Buffer.from(activeEnvelopeKey)
        : Buffer.from(hkdfSync('sha256', root, applicationId, 'plumbus-auth:envelope-aes:v1', 32)),
    );
  }

  return Object.freeze({
    applicationId,
    activeKeyId: activeKeySnapshot.id,
    subkeys: frozenRecord(subkeys),
    keysById: frozenRecord(keysById),
    envelopeAesByKeyId: frozenRecord(envelopeAesByKeyId),
  });
}

export function deriveSubkey(keyring: Keyring, keyId: string, purpose: KeyPurpose): Buffer {
  const root = keyringEntry(keyring.keysById, keyId);
  if (!root) {
    throw new Error(`Unknown storage protection key id: ${keyId}`);
  }
  return Buffer.from(
    hkdfSync('sha256', root, keyring.applicationId, `plumbus-auth:${purpose}:v1`, 32),
  );
}

export function sha256CanonicalJson(value: Record<string, unknown>): string {
  const sorted = Object.keys(value)
    .sort()
    .reduce<Record<string, unknown>>((acc, key) => {
      acc[key] = value[key];
      return acc;
    }, {});
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
}
