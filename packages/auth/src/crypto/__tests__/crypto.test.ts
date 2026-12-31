import { describe, expect, it, vi } from 'vitest';
import { EnvelopeError, open, seal } from '../envelope.js';
import { constantTimeEqual, hmacLookup } from '../lookup.js';
import { resolveKeyring } from '../keys.js';
import {
  createStorageProtection,
  isStaticStorageProtection,
  type StorageProtection,
} from '../protection.js';
import { randomToken } from '../random.js';

const TEST_KEY = randomToken();
const FIXED_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const FIXED_ENVELOPE = 'v1.gcm.k1.XL6ShmOAzJGmCYk-.9wVrsnp0J_kw-YG8Ot8H.Ur-9fppIaoLZQCG8gAXbwg';

describe('crypto', () => {
  it('roundtrips envelope encryption', async () => {
    const keyring = await resolveKeyring({ activeKey: { id: 'k1', value: TEST_KEY } }, 'app-1');
    const aad = {
      applicationId: 'app-1',
      recordType: 'session-principal',
      schemaVersion: 1,
      recordRef: 'ref-1',
    };
    const envelope = seal(keyring.subkeys['envelope-aes'], '{"userId":"u1"}', aad, 'k1');
    expect(open(keyring, envelope, aad)).toBe('{"userId":"u1"}');
  });

  it('supports key rotation for open', async () => {
    const oldKey = randomToken();
    const newKey = randomToken();
    const keyringOld = await resolveKeyring({ activeKey: { id: 'old', value: oldKey } }, 'app-1');
    const aad = {
      applicationId: 'app-1',
      recordType: 'login-transaction',
      schemaVersion: 1,
      recordRef: 'tx-1',
    };
    const envelope = seal(keyringOld.subkeys['envelope-aes'], '{"state":"abc"}', aad, 'old');
    const keyringNew = await resolveKeyring(
      {
        activeKey: { id: 'new', value: newKey },
        decryptOnlyKeys: [{ id: 'old', value: oldKey }],
      },
      'app-1',
    );
    expect(open(keyringNew, envelope, aad)).toBe('{"state":"abc"}');
    expect(keyringNew.envelopeAesByKeyId?.new).toEqual(keyringNew.subkeys['envelope-aes']);
    expect(keyringNew.envelopeAesByKeyId?.old).toEqual(keyringOld.subkeys['envelope-aes']);
    const resealed = seal(keyringNew.subkeys['envelope-aes'], '{"state":"abc"}', aad, 'new');
    expect(resealed.includes('.new.')).toBe(true);
  });

  it('rejects tampered envelopes', async () => {
    const keyring = await resolveKeyring({ activeKey: { id: 'k1', value: TEST_KEY } }, 'app-1');
    const aad = {
      applicationId: 'app-1',
      recordType: 'session-principal',
      schemaVersion: 1,
      recordRef: 'ref-1',
    };
    const envelope = seal(keyring.subkeys['envelope-aes'], '{"userId":"u1"}', aad, 'k1');
    const parts = envelope.split('.');
    const flip = (part: string) => {
      const buf = Buffer.from(part, 'base64url');
      if (buf.length > 0) buf[0] = buf[0] === 0 ? 1 : 0;
      return buf.toString('base64url');
    };

    expect(() =>
      open(keyring, envelope.replace(parts[3] ?? '', flip(parts[3] ?? '')), aad),
    ).toThrow(EnvelopeError);
    expect(() =>
      open(keyring, envelope.replace(parts[4] ?? '', flip(parts[4] ?? '')), aad),
    ).toThrow(EnvelopeError);
    expect(() =>
      open(keyring, envelope.replace(parts[5] ?? '', flip(parts[5] ?? '')), aad),
    ).toThrow(EnvelopeError);
    expect(() => open(keyring, envelope.replace('.k1.', '.missing.'), aad)).toThrow(EnvelopeError);
  });

  it('rejects envelopes with short GCM tags or nonces', async () => {
    const keyring = await resolveKeyring({ activeKey: { id: 'k1', value: TEST_KEY } }, 'app-1');
    const aad = {
      applicationId: 'app-1',
      recordType: 'session-principal',
      schemaVersion: 1,
      recordRef: 'ref-1',
    };
    const envelope = seal(keyring.subkeys['envelope-aes'], '{"userId":"u1"}', aad, 'k1');
    const parts = envelope.split('.');
    const shortTag = Buffer.alloc(4, 1).toString('base64url');
    const shortNonce = Buffer.alloc(8, 2).toString('base64url');
    expect(() => open(keyring, envelope.replace(parts[3] ?? '', shortNonce), aad)).toThrow(
      /nonce length/,
    );
    expect(() => open(keyring, envelope.replace(parts[5] ?? '', shortTag), aad)).toThrow(
      /tag length/,
    );
  });

  it('validates protection keys and hmac helpers', async () => {
    const protection = await createStorageProtection(
      { activeKey: { id: 'k1', value: TEST_KEY } },
      { applicationId: 'app-1', environment: 'production' },
    );
    expect(protection.hmac('session-id-hmac', 'secret')).toEqual(
      protection.hmac('session-id-hmac', 'secret'),
    );
    expect(protection.hmac('csrf-hmac', 'secret')).not.toEqual(
      protection.hmac('session-id-hmac', 'secret'),
    );
    expect(constantTimeEqual('abc', 'abc')).toBe(true);
    expect(constantTimeEqual('abc', 'abd')).toBe(false);
    expect(hmacLookup(Buffer.alloc(32, 1), 'value')).toBeTruthy();
    await expect(
      resolveKeyring({ activeKey: { id: 'k1', value: 'short' } }, 'app-1'),
    ).rejects.toThrow(/32 bytes/);
    await expect(
      resolveKeyring(
        {
          activeKey: { id: 'dup', value: TEST_KEY },
          decryptOnlyKeys: [{ id: 'dup', value: randomToken() }],
        },
        'app-1',
      ),
    ).rejects.toThrow(/Duplicate/);
  });

  describe('key ids that alias object prototype members', () => {
    const aad = {
      applicationId: 'app-1',
      recordType: 'session-principal',
      schemaVersion: 1,
      recordRef: 'ref-1',
    };

    it.each([
      '__proto__',
      'constructor',
      'prototype',
      'toString',
      'hasOwnProperty',
    ])('an envelope naming key id %s fails as an unknown key (EnvelopeError), never a TypeError', async (keyId) => {
      const keyring = await resolveKeyring({ activeKey: { id: 'k1', value: TEST_KEY } }, 'app-1');
      const envelope = seal(keyring.subkeys['envelope-aes'], '{"userId":"u1"}', aad, 'k1');
      const forged = envelope.replace('.k1.', `.${keyId}.`);
      expect(() => open(keyring, forged, aad)).toThrow(EnvelopeError);
      expect(() => open(keyring, forged, aad)).toThrow(/Unknown envelope key id/);
    });

    it('storage protection rejects a forged prototype key id through openJson as EnvelopeError', async () => {
      const protection = await createStorageProtection(
        { activeKey: { id: 'k1', value: TEST_KEY } },
        { applicationId: 'app-1', environment: 'production' },
      );
      const sealed = protection.sealJson('login-transaction', 1, 'ref', { a: 1 });
      for (const keyId of ['__proto__', 'constructor']) {
        expect(() =>
          protection.openJson('login-transaction', 1, 'ref', sealed.replace('.k1.', `.${keyId}.`)),
        ).toThrow(EnvelopeError);
      }
      expect(protection.openJson('login-transaction', 1, 'ref', sealed)).toEqual({ a: 1 });
    });

    it('resolveKeyring rejects an active key id "__proto__" and skips a decrypt-only one', async () => {
      await expect(
        resolveKeyring({ activeKey: { id: '__proto__', value: TEST_KEY } }, 'app-1'),
      ).rejects.toThrow(/key id must not be __proto__/);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        // 0.3.2 started with it (unusable): still starts, with a warning, and the key is ignored.
        const keyring = await resolveKeyring(
          {
            activeKey: { id: 'k1', value: TEST_KEY },
            decryptOnlyKeys: [{ id: '__proto__', value: randomToken() }],
          },
          'app-1',
        );
        expect(Object.keys(keyring.keysById)).toEqual(['k1']);
        expect(Object.hasOwn(keyring.keysById, '__proto__')).toBe(false);
        expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/__proto__/);
      } finally {
        warn.mockRestore();
      }
    });

    it.each([
      'constructor',
      'prototype',
    ])('key id %j, which 0.3.2 accepted, still seals and opens (own-property lookups)', async (id) => {
      const protection = await createStorageProtection(
        { activeKey: { id, value: TEST_KEY } },
        { applicationId: 'app-1', environment: 'production' },
      );
      const sealed = protection.sealJson('session-principal', 1, 'ref-1', { userId: 'u1' });
      expect(sealed.split('.')[2]).toBe(id);
      expect(protection.openJson('session-principal', 1, 'ref-1', sealed)).toEqual({
        userId: 'u1',
      });
      // A forged envelope naming another prototype member is still an unknown key.
      expect(() =>
        protection.openJson(
          'session-principal',
          1,
          'ref-1',
          sealed.replace(`.${id}.`, '.toString.'),
        ),
      ).toThrow(/Unknown envelope key id/);
    });

    it('keyring records keep the 0.3.2 plain-record shape, with a null prototype and frozen', async () => {
      const keyring = await resolveKeyring(
        {
          activeKey: { id: 'k1', value: TEST_KEY },
          decryptOnlyKeys: [{ id: 'old', value: randomToken() }],
        },
        'app-1',
      );
      for (const record of [keyring.keysById, keyring.envelopeAesByKeyId, keyring.subkeys]) {
        expect(Object.getPrototypeOf(record)).toBeNull();
        expect(Object.isFrozen(record)).toBe(true);
      }
      expect(Object.keys(keyring.keysById)).toEqual(['k1', 'old']);
      expect(keyring.keysById.k1).toBeInstanceOf(Buffer);
      expect(keyring.envelopeAesByKeyId?.k1).toEqual(keyring.subkeys['envelope-aes']);
      expect('constructor' in keyring.keysById).toBe(false);
    });

    it('an envelope opens with a hand-built keyring of plain objects (0.3.2 shape)', async () => {
      const built = await resolveKeyring({ activeKey: { id: 'k1', value: TEST_KEY } }, 'app-1');
      const plain = {
        applicationId: 'app-1',
        activeKeyId: 'k1',
        subkeys: { ...built.subkeys },
        keysById: { ...built.keysById },
      };
      const envelope = seal(built.subkeys['envelope-aes'] as Buffer, '{"userId":"u1"}', aad, 'k1');
      expect(open(plain, envelope, aad)).toBe('{"userId":"u1"}');
      // Prototype members of the plain object are never treated as keys.
      expect(() => open(plain, envelope.replace('.k1.', '.constructor.'), aad)).toThrow(
        /Unknown envelope key id/,
      );
    });

    it.each([
      ['', /is empty/],
      ['has.dot', /contains "\."/],
      ['.', /contains "\."/],
      [`k${'x'.repeat(256)}`, /longer than 256/],
    ])('resolveKeyring loads key id %j (0.3.2 loaded it) and warns once', async (id, warning) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        await expect(
          resolveKeyring({ activeKey: { id, value: TEST_KEY } }, 'app-1'),
        ).resolves.toMatchObject({ activeKeyId: id });
        await resolveKeyring(
          {
            activeKey: { id: 'k1', value: TEST_KEY },
            decryptOnlyKeys: [{ id, value: randomToken() }],
          },
          'app-1',
        );
        const messages = warn.mock.calls.map((call) => String(call[0]));
        expect(messages).toHaveLength(1);
        expect(messages[0]).toMatch(warning);
      } finally {
        warn.mockRestore();
      }
    });

    it('accepts ordinary key ids and keeps rotation compatible with existing ciphertexts', async () => {
      const oldKey = randomToken();
      const newKey = randomToken();
      const before = await createStorageProtection(
        { activeKey: { id: '2026-01:primary', value: oldKey } },
        { applicationId: 'app-1', environment: 'production' },
      );
      const sealedBefore = before.sealJson('session-principal', 1, 'ref-1', { userId: 'u1' });

      const after = await createStorageProtection(
        {
          activeKey: { id: 'k_2026-06', value: newKey },
          decryptOnlyKeys: [{ id: '2026-01:primary', value: oldKey }],
        },
        { applicationId: 'app-1', environment: 'production' },
      );
      expect(after.openJson('session-principal', 1, 'ref-1', sealedBefore)).toEqual({
        userId: 'u1',
      });
      const sealedAfter = after.sealJson('session-principal', 1, 'ref-1', { userId: 'u1' });
      expect(sealedAfter.split('.')[2]).toBe('k_2026-06');
      expect(after.openJson('session-principal', 1, 'ref-1', sealedAfter)).toEqual({
        userId: 'u1',
      });
      // The retired key alone cannot open envelopes sealed under the new key.
      expect(() => before.openJson('session-principal', 1, 'ref-1', sealedAfter)).toThrow(
        EnvelopeError,
      );
    });

    it('a key id containing "." could never open its own envelopes (why "." is warned about)', async () => {
      const keyring = await resolveKeyring({ activeKey: { id: 'k1', value: TEST_KEY } }, 'app-1');
      // Seal directly under a dotted id: the envelope has
      // seven fields, so open() rejects it as malformed.
      const dotted = seal(keyring.subkeys['envelope-aes'], '{"userId":"u1"}', aad, 'k.1');
      expect(dotted.split('.')).toHaveLength(7);
      expect(() => open(keyring, dotted, aad)).toThrow(/Invalid envelope format/);
    });

    it.each([
      'projects/acme/keys/2024@v1',
      'kms:alias/auth key+1',
      '-leading-dash',
      `k${'x'.repeat(255)}`,
    ])('accepts key id %j that 0.3.2 accepted', async (id) => {
      const protection = await createStorageProtection(
        { activeKey: { id, value: TEST_KEY } },
        { applicationId: 'app-1', environment: 'production' },
      );
      const sealed = protection.sealJson('session-principal', 1, 'ref-1', { userId: 'u1' });
      expect(sealed.split('.')[2]).toBe(id);
      expect(protection.openJson('session-principal', 1, 'ref-1', sealed)).toEqual({
        userId: 'u1',
      });
    });

    it.each([
      [
        'projects/acme/keys/2024@v1',
        'v1.gcm.projects/acme/keys/2024@v1.srcsN0RzH1kdO1t_.LnDE-pThLW-LqJAoUaz1.7aGd7c3B-FQOtH18nWcv_w',
      ],
      [
        `-${'k'.repeat(255)}`,
        `v1.gcm.-${'k'.repeat(255)}.lnpXfuEI8Pp9u2AU.AaV6LNR7pArb4-a10le_.DiY5ecRUiCnXvUztV_I2dQ`,
      ],
    ])('decrypts an envelope sealed by 0.3.2 under key id %j (active and decrypt-only)', async (id, envelope) => {
      // Sealed by the 0.3.2 implementation (no key id validation) with FIXED_KEY, app app-1.
      const asActive = await resolveKeyring({ activeKey: { id, value: FIXED_KEY } }, 'app-1');
      expect(open(asActive, envelope, aad)).toBe('{"userId":"u1"}');
      const asRetired = await resolveKeyring(
        {
          activeKey: { id: 'k-new', value: TEST_KEY },
          decryptOnlyKeys: [{ id, value: FIXED_KEY }],
        },
        'app-1',
      );
      expect(open(asRetired, envelope, aad)).toBe('{"userId":"u1"}');
    });

    it('opens an envelope sealed by the previous keyring implementation (fixed vector)', async () => {
      // Sealed by the 0.3.2 (plain-object) keyring: FIXED_KEY as root, key id k1, app app-1.
      const keyring = await resolveKeyring({ activeKey: { id: 'k1', value: FIXED_KEY } }, 'app-1');
      expect(open(keyring, FIXED_ENVELOPE, aad)).toBe('{"userId":"u1"}');
    });

    it('preserves exact canonical AAD byte parity with special characters and rejects AAD tampering', async () => {
      const keyring = await resolveKeyring({ activeKey: { id: 'k1', value: FIXED_KEY } }, 'app-1');
      const specialAad = {
        applicationId: 'app-"quote"\\slash',
        recordType: 'session-principal\nline2',
        schemaVersion: 1,
        recordRef: 'ref:unicode-\u00e9-\u2603',
      };
      const envelope = seal(
        keyring.subkeys['envelope-aes'] as Buffer,
        '{"userId":"u1","amr":["pwd"]}',
        specialAad,
        'k1',
      );
      expect(open(keyring, envelope, specialAad)).toBe('{"userId":"u1","amr":["pwd"]}');
      // Mutating any single AAD field must fail GCM authentication.
      expect(() =>
        open(keyring, envelope, { ...specialAad, recordRef: `${specialAad.recordRef}!` }),
      ).toThrow(EnvelopeError);
      expect(() => open(keyring, envelope, { ...specialAad, schemaVersion: 2 })).toThrow(
        EnvelopeError,
      );
    });

    it('tracks static protection via WeakSet (no symbol brand) and isolates internal key material from caller mutations', async () => {
      const cfg = {
        activeKey: { id: 'k2', value: TEST_KEY },
        decryptOnlyKeys: [{ id: 'k1', value: FIXED_KEY }],
      };
      const protection = await createStorageProtection(cfg, {
        applicationId: 'app-1',
        environment: 'production',
      });

      expect(isStaticStorageProtection(protection)).toBe(true);
      expect(Object.getOwnPropertySymbols(protection)).toEqual([]);
      expect(Object.isFrozen(protection.keyring)).toBe(true);

      // Spreading protection must NOT inherit static-protection identity.
      const spread = {
        ...protection,
        openJson: () => {
          throw new Error('override');
        },
      };
      expect(isStaticStorageProtection(spread)).toBe(false);

      // Seal a fresh envelope before mutating caller config and exposed keyring buffers.
      const sealedActive = protection.sealJson('session-principal', 1, 'ref-1', { userId: 'u1' });

      // Mutate original config array/objects and zero out all exposed keyring Buffers.
      cfg.decryptOnlyKeys.pop();
      cfg.activeKey.value = FIXED_KEY;
      for (const record of [
        protection.keyring.keysById,
        protection.keyring.subkeys,
        protection.keyring.envelopeAesByKeyId,
      ]) {
        if (!record) continue;
        for (const key of Object.keys(record)) {
          record[key]?.fill(0);
        }
      }

      // Internal key material must remain completely unaffected.
      expect(protection.openJson('session-principal', 1, 'ref-1', sealedActive)).toEqual({
        userId: 'u1',
      });
      expect(protection.openJson('session-principal', 1, 'ref-1', FIXED_ENVELOPE)).toEqual({
        userId: 'u1',
      });
    });

    it('snapshots opts.applicationId and freezes the returned StorageProtection instance', async () => {
      const opts = { applicationId: 'app-1', environment: 'production' };
      const protection = await createStorageProtection(
        { activeKey: { id: 'k1', value: FIXED_KEY } },
        opts,
      );
      const sealedBefore = protection.sealJson('session-principal', 1, 'ref-1', { userId: 'u1' });

      // Mutating caller opts.applicationId after construction must have zero effect.
      opts.applicationId = 'mutated-app';
      expect(protection.applicationId).toBe('app-1');
      expect(protection.openJson('session-principal', 1, 'ref-1', sealedBefore)).toEqual({
        userId: 'u1',
      });
      expect(protection.openJson('session-principal', 1, 'ref-1', FIXED_ENVELOPE)).toEqual({
        userId: 'u1',
      });
      const sealedAfter = protection.sealJson('session-principal', 1, 'ref-1', { userId: 'u2' });
      expect(protection.openJson('session-principal', 1, 'ref-1', sealedAfter)).toEqual({
        userId: 'u2',
      });

      // The returned StorageProtection object must be frozen so openJson cannot be replaced.
      expect(Object.isFrozen(protection)).toBe(true);
      const originalOpenJson = protection.openJson;
      expect(() => {
        (protection as { openJson: StorageProtection['openJson'] }).openJson = () => {
          throw new Error('strict override');
        };
      }).toThrow(TypeError);

      // Sloppy-mode assignment fails silently without mutating openJson or behavior.
      const sloppyMutate = new Function(
        'target',
        'target.openJson = function () { throw new Error("sloppy override"); };',
      );
      sloppyMutate(protection);

      expect(protection.openJson).toBe(originalOpenJson);
      expect(isStaticStorageProtection(protection)).toBe(true);
      expect(protection.openJson('session-principal', 1, 'ref-1', sealedBefore)).toEqual({
        userId: 'u1',
      });
    });
  });
});
