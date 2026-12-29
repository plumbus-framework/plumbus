import { randomBytes } from 'node:crypto';
import { open, seal, type EnvelopeAad } from './envelope.js';
import { hmacLookup } from './lookup.js';
import {
  keyringEntry,
  resolveKeyring,
  type Keyring,
  type KeyringRecord,
  type SecretSource,
  type StorageProtectionConfig,
} from './keys.js';

/**
 * Module-private registry of genuine `StorageProtection` instances constructed by
 * `createStorageProtection`. Because nothing is attached to the returned object itself,
 * object spreads (`{ ...protection, openJson: custom }`) or `Object.create(protection)`
 * cannot forge the static-protection identity.
 */
const STATIC_STORAGE_PROTECTIONS = new WeakSet<StorageProtection>();
const STATIC_OPEN_JSON_METHODS = new WeakMap<StorageProtection, StorageProtection['openJson']>();

/**
 * @internal Detect whether a `StorageProtection` was created by `createStorageProtection`
 * (meaning its encapsulated keyring is immutable for the lifetime of the instance and its
 * `openJson` method has not been replaced).
 */
export function isStaticStorageProtection(protection: StorageProtection): boolean {
  return (
    STATIC_STORAGE_PROTECTIONS.has(protection) &&
    STATIC_OPEN_JSON_METHODS.get(protection) === protection.openJson
  );
}

function cloneKeyringRecord(record: KeyringRecord): KeyringRecord {
  const copy = Object.create(null) as KeyringRecord;
  for (const key of Object.keys(record)) {
    const value = keyringEntry(record, key);
    if (value) {
      copy[key] = Buffer.from(value);
    }
  }
  return Object.freeze(copy);
}

function cloneKeyring(keyring: Keyring): Keyring {
  return Object.freeze({
    applicationId: keyring.applicationId,
    activeKeyId: keyring.activeKeyId,
    subkeys: cloneKeyringRecord(keyring.subkeys),
    keysById: cloneKeyringRecord(keyring.keysById),
    ...(keyring.envelopeAesByKeyId
      ? { envelopeAesByKeyId: cloneKeyringRecord(keyring.envelopeAesByKeyId) }
      : {}),
  });
}

export interface StorageProtection {
  applicationId: string;
  keyring: Keyring;
  sealJson(recordType: string, schemaVersion: number, recordRef: string, value: unknown): string;
  openJson(recordType: string, schemaVersion: number, recordRef: string, envelope: string): unknown;
  hmac(
    purpose:
      | 'session-id-hmac'
      | 'csrf-hmac'
      | 'state-hmac'
      | 'binding-hmac'
      | 'user-lookup-hmac'
      | 'client-bucket-hmac',
    value: string,
  ): string;
}

function aad(
  applicationId: string,
  recordType: string,
  schemaVersion: number,
  recordRef: string,
): EnvelopeAad {
  return { applicationId, recordType, schemaVersion, recordRef };
}

export async function createStorageProtection(
  cfg: StorageProtectionConfig | undefined,
  opts: { applicationId: string; environment: string },
): Promise<StorageProtection> {
  let snapshotConfig: StorageProtectionConfig;
  if (!cfg) {
    if (opts.environment !== 'development') {
      throw new Error('Storage protection configuration is required outside development');
    }
    const ephemeral = randomBytes(32).toString('base64url');
    snapshotConfig = { activeKey: { id: 'dev-ephemeral', value: ephemeral } };
  } else {
    snapshotConfig = {
      activeKey: { id: cfg.activeKey.id, value: cfg.activeKey.value },
      ...(cfg.decryptOnlyKeys
        ? {
            decryptOnlyKeys: cfg.decryptOnlyKeys.map((entry) => ({
              id: entry.id,
              value: entry.value,
            })),
          }
        : {}),
    };
  }

  // Keep a private copy of all key material inside the closure, completely isolated from
  // the exposed `protection.keyring` copy so external buffer mutations cannot alter
  // sealing, decryption, or HMAC behavior (preventing warm-vs-cold cache divergence).
  const internalKeyring = await resolveKeyring(snapshotConfig, opts.applicationId);
  const exposedKeyring = cloneKeyring(internalKeyring);

  const openJson: StorageProtection['openJson'] = (
    recordType,
    schemaVersion,
    recordRef,
    envelope,
  ) => {
    const plaintext = open(
      internalKeyring,
      envelope,
      aad(opts.applicationId, recordType, schemaVersion, recordRef),
    );
    return JSON.parse(plaintext) as unknown;
  };

  const protection: StorageProtection = {
    applicationId: opts.applicationId,
    keyring: exposedKeyring,
    sealJson(recordType, schemaVersion, recordRef, value) {
      const plaintext = JSON.stringify(value);
      const subkey = keyringEntry(internalKeyring.subkeys, 'envelope-aes');
      if (!subkey) {
        throw new Error('Missing envelope encryption subkey');
      }
      return seal(
        subkey,
        plaintext,
        aad(opts.applicationId, recordType, schemaVersion, recordRef),
        internalKeyring.activeKeyId,
      );
    },
    openJson,
    hmac(purpose, value) {
      const subkey = keyringEntry(internalKeyring.subkeys, purpose);
      if (!subkey) {
        throw new Error(`Missing HMAC subkey for ${purpose}`);
      }
      return hmacLookup(subkey, value);
    },
  };

  Object.defineProperties(protection, {
    applicationId: {
      value: opts.applicationId,
      writable: false,
      enumerable: true,
      configurable: false,
    },
    keyring: {
      value: exposedKeyring,
      writable: false,
      enumerable: true,
      configurable: false,
    },
  });

  STATIC_STORAGE_PROTECTIONS.add(protection);
  STATIC_OPEN_JSON_METHODS.set(protection, openJson);
  return protection;
}

export type { SecretSource, StorageProtectionConfig };
