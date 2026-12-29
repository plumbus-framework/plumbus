import { TokenVerifier } from 'livekit-server-sdk';
import { expect, it } from 'vitest';
import { parseLiveKitParticipantContext } from '../runtime/parse-participant-context.js';
import { LiveKitTransportProvider } from '../transport/livekit-transport.js';

it('separates default rooms for the same user across tenants and preserves explicit room choices', async () => {
  const provider = new LiveKitTransportProvider(
    { url: 'wss://livekit.test', apiKey: 'key', apiSecret: 'secret-for-test-use-only-at-least-32' },
    { provider: 'livekit' },
  );
  const a = await provider.mintSession({ voiceName: 'voice', userId: 'user', tenantId: 'a' });
  const b = await provider.mintSession({ voiceName: 'voice', userId: 'user', tenantId: 'b' });
  expect(a.metadata?.room).not.toBe(b.metadata?.room);
  const shared = await provider.mintSession({
    voiceName: 'voice',
    userId: 'user',
    tenantId: 'a',
    roomName: 'approved-shared-room',
  });
  expect(shared.metadata?.room).toBe('approved-shared-room');
});

it('round trips a distinct session and the authenticated principal through each signed token', async () => {
  const credentials = {
    url: 'wss://livekit.test',
    apiKey: 'key',
    apiSecret: 'secret-for-test-use-only-at-least-32',
  };
  const provider = new LiveKitTransportProvider(credentials, { provider: 'livekit' });
  const verifier = new TokenVerifier(credentials.apiKey, credentials.apiSecret);
  const args = { voiceName: 'assistant', userId: 'user', tenantId: 'tenant' };
  const first = await provider.mintSession(args);
  const second = await provider.mintSession(args);
  expect(first.metadata?.room).toBe(second.metadata?.room);
  expect(first.sessionId).not.toBe(second.sessionId);
  for (const session of [first, second]) {
    const claims = await verifier.verify(String(session.metadata?.token));
    expect(claims.sub).toBe('assistant:user');
    expect(
      parseLiveKitParticipantContext({
        roomName: String(claims.video?.room),
        participantIdentity: String(claims.sub),
        participantMetadata: claims.metadata,
        participantAttributes: claims.attributes,
      }),
    ).toMatchObject({ userId: 'user', tenantId: 'tenant', sessionId: session.sessionId });
  }
});

it('preserves explicit app metadata and attribute mappings and fills only missing context', async () => {
  const credentials = {
    url: 'wss://livekit.test',
    apiKey: 'key',
    apiSecret: 'secret-for-test-use-only-at-least-32',
  };
  const provider = new LiveKitTransportProvider(credentials, { provider: 'livekit' });
  const session = await provider.mintSession({
    voiceName: 'assistant',
    userId: 'user',
    tenantId: 'tenant',
    identity: 'alias',
    metadata: { userId: 'mapped-user', projectId: 'project' },
    attributes: { tenantId: 'mapped-tenant', language: 'en' },
  });
  const claims = await new TokenVerifier(credentials.apiKey, credentials.apiSecret).verify(
    String(session.metadata?.token),
  );
  expect(claims.sub).toBe('alias');
  expect(claims.attributes).not.toHaveProperty('userId');
  expect(
    parseLiveKitParticipantContext({
      roomName: String(claims.video?.room),
      participantIdentity: String(claims.sub),
      participantMetadata: claims.metadata,
      participantAttributes: claims.attributes,
    }),
  ).toMatchObject({
    userId: 'mapped-user',
    tenantId: 'mapped-tenant',
    projectId: 'project',
    language: 'en',
    sessionId: session.sessionId,
  });
});
