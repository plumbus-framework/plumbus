import type { AccessPolicy, AuthContext, RouteGeneratorConfig } from '@plumbus/core';
import { createTestContext } from '@plumbus/core/testing';
import Fastify from 'fastify';
import type { VoiceProvidersConfig } from '../../types/provider.js';
import { defineVoice } from '../../define/defineVoice.js';
import { registerVoiceRoutes } from '../http.js';

export const SECRET = 'voice-session-secret-for-tests-1234567890';

export function depsFromAuth(auth: AuthContext) {
  const ctx = createTestContext({ auth, config: { voiceSessionTokenSecret: SECRET } });
  return {
    auth: ctx.auth,
    data: ctx.data,
    events: ctx.events,
    flows: ctx.flows,
    ai: ctx.ai,
    audit: ctx.audit,
    logger: ctx.logger,
    time: ctx.time,
    config: ctx.config,
    security: ctx.security,
    translations: ctx.translations,
  };
}

export function browserVoiceApp(
  name: string,
  {
    access = {},
    transport = 'websocket',
    providers = {},
    authenticate = async () => ({
      userId: 'user-1',
      roles: ['user'],
      scopes: [],
      provider: 'test',
    }),
    websocketOriginAllowlist,
    reply = 'ok',
  }: {
    access?: AccessPolicy;
    transport?: string;
    providers?: VoiceProvidersConfig['providers'];
    authenticate?: RouteGeneratorConfig['authAdapter']['authenticate'];
    websocketOriginAllowlist?: string[];
    reply?: string;
  } = {},
) {
  const app = Fastify();
  const voice = defineVoice({
    name,
    access,
    transport: { provider: transport },
    stt: { provider: 'web-speech' },
    tts: { provider: 'browser-tts', locale: 'en-US', voiceId: 'browser-default' },
    brain: {
      async run() {
        return { text: reply };
      },
    },
  });
  registerVoiceRoutes(
    app,
    { db: null as never, authAdapter: { authenticate }, createDependencies: depsFromAuth },
    [voice],
    { providers: { providers }, sessionTokenSecret: SECRET, websocketOriginAllowlist },
  );
  return app;
}
