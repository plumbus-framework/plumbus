import {
  evaluateAccess,
  ErrorCode,
  PlumbusError,
  type ExecutionContext,
  type RouteGeneratorConfig,
} from '@plumbus/core/sdk';
import { createExecutionContext } from '@plumbus/core/runtime';
import { z } from '@plumbus/core/zod';
import websocket from '@fastify/websocket';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  createSTTProvider,
  createTTSProvider,
  createTransportProvider,
} from '../providers/factory.js';
import {
  createProviderRegistry,
  validateVoiceProviders,
  type VoiceProviderRegistry,
} from '../providers/registry.js';
import {
  MAX_WEBSOCKET_MESSAGE_BYTES,
  type WebSocketTransportProvider,
  type AttachWebSocketTransportArgs,
} from '../providers/transport/websocket-transport.js';
import type { TransportProvider } from '../providers/base/transport-provider.js';
import {
  ConsumedVoiceTokenStore,
  mintVoiceSessionToken,
  verifyVoiceSessionToken,
} from '../security/session-token.js';
import {
  assertValidExternalBaseUrl,
  assertVoiceBrowserSecurity,
  guardVoiceBrowserRequest,
  resolveVoiceRequestCredential,
} from '../security/browser-guard.js';
import { warnOnce } from '../internal/warn-once.js';
import { checkWebSocketOrigin } from '../security/ws-origin.js';
import type { RegisterVoiceRoutesOpts, VoiceBeforeSessionResult } from '../types/http.js';
import type { VoiceDefinition } from '../types/voice.js';
import { registerVoiceCatalogRoutes } from './http-catalog.js';
import { createVoiceSessionBudget } from '../cost/session-budget.js';
import { resolveSttMode, VoiceSessionController } from './voice-session-controller.js';
import { createVoiceSessionLifecycle } from './session-lifecycle.js';
import {
  readNoiseCancellationFromTransportOptions,
  serializeNoiseCancellation,
} from './noise-cancellation/parse-noise-cancellation.js';

const voiceSessionBodySchema = z
  .object({
    voiceName: z.string().optional(),
  })
  .passthrough();

function parseVoiceSessionBody(
  body: unknown,
): Record<string, unknown> | { error: { status: number; body: unknown } } {
  const parsed = voiceSessionBodySchema.safeParse(body);
  if (!parsed.success) {
    return {
      error: {
        status: 400,
        body: {
          error: 'voice.invalid_request_body',
          issues: parsed.error.issues,
        },
      },
    };
  }
  return parsed.data;
}

function isParsedBodyError(
  parsedBody: Record<string, unknown> | { error: { status: number; body: unknown } },
): parsedBody is { error: { status: number; body: unknown } } {
  return 'error' in parsedBody;
}

function isBeforeSessionError(
  before: VoiceBeforeSessionResult | undefined,
): before is Extract<VoiceBeforeSessionResult, { error: { status: number; body: unknown } }> {
  return Boolean(before && 'error' in before);
}

function getBeforeSessionSuccess(
  before: VoiceBeforeSessionResult | undefined,
): Extract<VoiceBeforeSessionResult, { room?: unknown; execution?: unknown }> | undefined {
  if (!before || isBeforeSessionError(before)) {
    return undefined;
  }
  return before;
}

function installHintResponse(error: unknown): { status: 400; body: unknown } | undefined {
  if (!(error instanceof PlumbusError)) {
    return undefined;
  }
  const installPackage = error.metadata?.installPackage;
  if (typeof installPackage !== 'string') {
    return undefined;
  }
  return {
    status: 400,
    body: {
      error: 'voice.provider_package_missing',
      installPackage,
      message: error.message,
    },
  };
}

function packageValidationResponse(providerId: string, issues: unknown[]) {
  return {
    error: 'voice.provider_not_registered',
    provider: providerId,
    issues,
  };
}

function defaultRoomTokenPayload(
  minted: { sessionId: string; transport: string; metadata?: Record<string, unknown> },
  transportProviderId: string,
): Record<string, unknown> | undefined {
  const metadata = minted.metadata ?? {};
  const url = metadata.url;
  const token = metadata.token;
  const room = metadata.room;
  if (typeof url !== 'string' || typeof token !== 'string' || typeof room !== 'string') {
    return undefined;
  }
  const audioTrackName =
    typeof metadata.audioTrackName === 'string' ? metadata.audioTrackName : undefined;
  return {
    transport: transportProviderId,
    url,
    token,
    room,
    identity: typeof metadata.identity === 'string' ? metadata.identity : undefined,
    audioTrackName,
    agentAudioTrackName: audioTrackName,
    audioFormat: typeof metadata.audioFormat === 'string' ? metadata.audioFormat : undefined,
    mode: typeof metadata.mode === 'string' ? metadata.mode : undefined,
    sessionId: minted.sessionId,
  };
}

export function registerVoiceRoutes(
  app: FastifyInstance,
  routeConfig: RouteGeneratorConfig,
  voices: VoiceDefinition[],
  opts: RegisterVoiceRoutesOpts,
): void {
  const needsWebsocketPlugin = voices.some((voice) => voice.transport.provider === 'websocket');
  if (
    needsWebsocketPlugin &&
    !Object.values(opts.sessionBudget ?? {}).some((limit) => limit != null)
  )
    console.warn(
      '[plumbus:voice] No session budget configured; duration and media usage are uncapped. Set sessionBudget for production workloads.',
    );
  if (
    opts.sessionTokenSecret != null &&
    !z
      .string()
      .refine((secret) => secret.trim().length >= 32)
      .safeParse(opts.sessionTokenSecret).success
  )
    throw new PlumbusError(
      ErrorCode.DependencyViolation,
      'Voice session token secret must have at least 32 non-padding characters',
    );
  assertValidExternalBaseUrl(opts.externalBaseUrl);
  assertVoiceBrowserSecurity('registerVoiceRoutes', opts);
  if (needsWebsocketPlugin && !opts.externalBaseUrl && !wsUrlFromRequestHeaders(opts))
    warnOnce(
      'voice.ws-url-relative',
      '[plumbus:voice] externalBaseUrl is not set, so /session returns a same-origin wsUrl path (/api/voice/<name>/stream) instead of an absolute URL. Set externalBaseUrl to your public app URL so every client gets an absolute wss:// URL.',
    );
  if (needsWebsocketPlugin && (opts.websocketOriginAllowlist ?? []).length === 0)
    warnOnce(
      'voice.ws-origin-allowlist-empty',
      '[plumbus:voice] websocketOriginAllowlist is empty, so voice websocket handshakes from any (or no) Origin are accepted. Set websocketOriginAllowlist to your app origins.',
    );
  const canNestRegister = typeof app.register === 'function';

  if (!needsWebsocketPlugin || !canNestRegister) {
    registerVoiceRoutesOnApp(app, routeConfig, voices, opts);
    return;
  }

  void app.register(async (voiceApp) => {
    await voiceApp.register(websocket, { options: { maxPayload: MAX_WEBSOCKET_MESSAGE_BYTES } });
    registerVoiceRoutesOnApp(voiceApp, routeConfig, voices, opts);
  });
}

function registerVoiceRoutesOnApp(
  app: FastifyInstance,
  routeConfig: RouteGeneratorConfig,
  voices: VoiceDefinition[],
  opts: RegisterVoiceRoutesOpts,
): void {
  const byName = new Map(voices.map((voice) => [voice.name, voice]));
  let cachedRegistry: VoiceProviderRegistry | undefined = opts.registry;
  const resolveRegistry = async (): Promise<VoiceProviderRegistry> => {
    if (opts.resolveRegistry) {
      return opts.resolveRegistry();
    }
    if (cachedRegistry) return cachedRegistry;
    cachedRegistry = createProviderRegistry();
    return cachedRegistry;
  };
  const cookieNames = opts.authCookieNames ?? [];
  const consumedTokens =
    opts.singleUseSessionTokens === false ? undefined : new ConsumedVoiceTokenStore();

  registerVoiceCatalogRoutes(app, routeConfig, voices, { ...opts, resolveRegistry });

  for (const voice of voices) {
    const voiceName = voice.name;

    app.post(`/api/voice/${voiceName}/session`, async (req, reply) => {
      const authResult = await authenticateVoiceRequest(req, routeConfig, cookieNames, voice, {
        reply,
        opts,
        mutation: true,
      });
      if (!authResult.ok) {
        return reply.status(authResult.status).send(authResult.body);
      }

      const { ctx, auth } = authResult;
      const parsedBody = parseVoiceSessionBody(req.body ?? {});
      if (isParsedBodyError(parsedBody)) {
        return reply.status(parsedBody.error.status).send(parsedBody.error.body);
      }
      const before = await opts.beforeSession?.(ctx, voice, parsedBody);
      if (isBeforeSessionError(before)) {
        return reply.status(before.error.status).send(before.error.body);
      }

      if (voice.transport.provider !== 'websocket') {
        return reply.status(400).send({ error: 'Voice does not use the websocket transport' });
      }

      const registry = await resolveRegistry();
      const validation = validateVoiceProviders({
        voices: [voice],
        providers: opts.providers,
        registry,
      });
      if (!validation.ok) {
        const packageIssue = validation.issues.find((issue) => issue.field === 'package');
        if (packageIssue) {
          return reply
            .status(400)
            .send(packageValidationResponse(packageIssue.provider, validation.issues));
        }
        return reply.status(400).send({
          error: 'Voice provider configuration is invalid',
          issues: validation.issues,
        });
      }

      let transport: WebSocketTransportProvider;
      try {
        transport = createTransportProvider({
          registry,
          providers: opts.providers,
          voiceSlice: voice.transport,
        }) as WebSocketTransportProvider;
      } catch (error) {
        const hint = installHintResponse(error);
        if (hint) {
          return reply.status(hint.status).send(hint.body);
        }
        throw error;
      }

      const minted = await transport.mintSession({
        voiceName,
        tenantId: auth.tenantId,
        userId: auth.userId,
      });
      const sessionToken = mintVoiceSessionToken({
        secret: resolveSessionTokenSecret(opts, ctx),
        auth,
        issuer: opts.sessionTokenIssuer,
        expiresInSeconds: opts.sessionTokenTtlSeconds,
        claims: {
          voiceName,
          sessionId: minted.sessionId,
          transport: 'websocket',
        },
      });

      const wsUrl = buildWebSocketUrl(req, voiceName, opts);
      const body = {
        wsUrl,
        sessionToken,
        audioFormat: voice.transport.audioFormat ?? 'pcm16-16k',
        sessionId: minted.sessionId,
        sttMode: resolveSttMode(voice),
      };

      await opts.afterSession?.(ctx, voice, body);
      return reply.send(body);
    });

    app.post(`/api/voice/${voiceName}/token`, async (req, reply) => {
      const authResult = await authenticateVoiceRequest(req, routeConfig, cookieNames, voice, {
        reply,
        opts,
        mutation: true,
      });
      if (!authResult.ok) {
        return reply.status(authResult.status).send(authResult.body);
      }

      const { ctx, auth } = authResult;
      const parsedBody = parseVoiceSessionBody(req.body ?? {});
      if (isParsedBodyError(parsedBody)) {
        return reply.status(parsedBody.error.status).send(parsedBody.error.body);
      }
      const before = await opts.beforeSession?.(ctx, voice, parsedBody);
      if (isBeforeSessionError(before)) {
        return reply.status(before.error.status).send(before.error.body);
      }

      if (voice.transport.provider === 'websocket') {
        return reply.status(400).send({
          error: 'Voice websocket transport uses /session, not /token',
        });
      }

      const registry = await resolveRegistry();
      const validation = validateVoiceProviders({
        voices: [voice],
        providers: opts.providers,
        registry,
      });
      if (!validation.ok) {
        const packageIssue = validation.issues.find((issue) => issue.field === 'package');
        if (packageIssue) {
          return reply
            .status(400)
            .send(packageValidationResponse(packageIssue.provider, validation.issues));
        }
        return reply.status(400).send({
          error: 'Voice provider configuration is invalid',
          issues: validation.issues,
        });
      }

      const registration = registry.transport.get(voice.transport.provider);
      let transport: TransportProvider;
      try {
        transport = createTransportProvider({
          registry,
          providers: opts.providers,
          voiceSlice: voice.transport,
        });
      } catch (error) {
        const hint = installHintResponse(error);
        if (hint) {
          return reply.status(hint.status).send(hint.body);
        }
        throw error;
      }

      if (typeof transport.mintSession !== 'function') {
        return reply.status(400).send({
          error: 'Voice transport does not support session minting via /token',
          transport: voice.transport.provider,
        });
      }

      const beforeSuccess = getBeforeSessionSuccess(before);
      const roomOpts = beforeSuccess?.room;
      const minted = await transport.mintSession({
        voiceName,
        tenantId: auth.tenantId,
        userId: beforeSuccess?.execution?.userId ?? auth.userId,
        roomName: roomOpts?.roomName,
        identity: roomOpts?.identity,
        metadata: roomOpts?.metadata,
        attributes: roomOpts?.attributes,
        tokenTtlSeconds: roomOpts?.tokenTtlSeconds,
      });

      const mapped =
        registration?.toClientSessionPayload?.(minted, {
          voiceName,
          transportProviderId: voice.transport.provider,
        }) ?? defaultRoomTokenPayload(minted, voice.transport.provider);

      if (!mapped) {
        return reply.status(400).send({
          error: 'Voice transport mintSession did not produce a client token payload',
          transport: voice.transport.provider,
        });
      }

      const noiseCancellation = readNoiseCancellationFromTransportOptions(voice.transport.options);
      const body = {
        ...mapped,
        transport: voice.transport.provider,
        sessionId: minted.sessionId,
        sttMode: resolveSttMode(voice),
        noiseCancellation: serializeNoiseCancellation(noiseCancellation),
        execution: beforeSuccess?.execution,
      };

      await opts.afterSession?.(ctx, voice, body);
      return reply.send(body);
    });

    app.get(`/api/voice/${voiceName}/health`, async (req, reply) => {
      const authResult = await authenticateVoiceRequest(req, routeConfig, cookieNames, voice, {
        reply,
        opts,
        mutation: false,
      });
      if (!authResult.ok) {
        return reply.status(authResult.status).send(authResult.body);
      }

      const registry = await resolveRegistry();
      const validation = validateVoiceProviders({
        voices: [voice],
        providers: opts.providers,
        registry,
      });

      return reply.send({
        ok: true,
        voiceName,
        transport: voice.transport.provider,
        providersValidated: validation.ok,
      });
    });

    if (opts.enableDebugEventStream) {
      app.get(`/api/voice/${voiceName}/debug/events`, async (req, reply) => {
        const authResult = await authenticateVoiceRequest(req, routeConfig, cookieNames, voice, {
          reply: undefined,
          opts,
          mutation: false,
        });
        if (!authResult.ok) {
          return reply.status(authResult.status).send(authResult.body);
        }

        reply.hijack();
        reply.raw.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        reply.raw.write(`data: ${JSON.stringify({ type: 'debug.ready', voiceName })}\n\n`);

        const heartbeat = setInterval(() => {
          reply.raw.write(`data: ${JSON.stringify({ type: 'debug.heartbeat', voiceName })}\n\n`);
        }, 15_000);

        req.raw.on('close', () => {
          clearInterval(heartbeat);
        });
      });
    }

    app.get(`/api/voice/${voiceName}/stream`, { websocket: true }, (socket, req) => {
      void handleVoiceWebSocket(socket, req, {
        voice,
        voiceName,
        routeConfig,
        opts,
        resolveRegistry,
        consumedTokens,
      }).catch(() => {
        try {
          socket.close(1011, 'Voice session error');
        } catch {
          // Socket already closed
        }
      });
    });
  }

  void byName;
}

async function handleVoiceWebSocket(
  socket: AttachWebSocketTransportArgs['socket'],
  req: FastifyRequest,
  args: {
    voice: VoiceDefinition;
    voiceName: string;
    routeConfig: RouteGeneratorConfig;
    opts: RegisterVoiceRoutesOpts;
    resolveRegistry: () => Promise<VoiceProviderRegistry>;
    consumedTokens?: ConsumedVoiceTokenStore;
  },
): Promise<void> {
  // Register close detection synchronously before any await so an early client
  // disconnect during token/registry lookup never orphans lifecycle timers or providers.
  let socketClosed = false;
  socket.on('close', () => {
    socketClosed = true;
  });

  const originCheck = checkWebSocketOrigin(req.headers.origin, {
    allowlist: args.opts.websocketOriginAllowlist,
  });
  if (!originCheck.ok) {
    socket.send(
      JSON.stringify({
        type: 'error',
        code: 'voice.origin_rejected',
        message: originCheck.reason ?? 'Origin rejected',
      }),
    );
    socket.close(1008, originCheck.reason ?? 'Origin rejected');
    return;
  }

  const sessionToken = extractSessionToken(req, args.opts.rejectQuerySessionToken === false);
  if (!sessionToken) {
    socket.send(
      JSON.stringify({
        type: 'error',
        code: 'voice.unauthorized',
        message: 'Missing voice session token',
      }),
    );
    socket.close(1008, 'Unauthorized');
    return;
  }

  const secret = resolveSessionTokenSecret(args.opts, undefined);
  const verified = await verifyVoiceSessionToken({
    token: sessionToken,
    secret,
    issuer: args.opts.sessionTokenIssuer,
  });

  if (
    !verified ||
    verified.claims.voiceName !== args.voiceName ||
    (args.consumedTokens &&
      (!verified.tokenId ||
        !args.consumedTokens.consume(
          verified.tokenId,
          verified.expiresAt?.getTime() ?? Date.now() + 5 * 60_000,
        )))
  ) {
    socket.send(
      JSON.stringify({
        type: 'error',
        code: 'voice.unauthorized',
        message: 'Invalid or expired voice session token',
      }),
    );
    socket.close(1008, 'Unauthorized');
    return;
  }

  if (args.voice.transport.provider !== 'websocket') {
    socket.send(
      JSON.stringify({
        type: 'error',
        code: 'voice.invalid_transport',
        message: 'Voice does not use websocket transport',
      }),
    );
    socket.close(1008, 'Invalid transport');
    return;
  }

  const auth = verified.auth;
  const deps = args.routeConfig.createDependencies(auth);
  deps.request = { sourceIp: req.ip, userAgent: req.headers['user-agent'] };
  const ctx = createExecutionContext(deps);

  const budget = createVoiceSessionBudget(args.opts.sessionBudget);
  const registry = await args.resolveRegistry();

  let transport: WebSocketTransportProvider;
  let sttProvider: ReturnType<typeof createSTTProvider>;
  let ttsProvider: ReturnType<typeof createTTSProvider>;
  try {
    transport = createTransportProvider({
      registry,
      providers: args.opts.providers,
      voiceSlice: args.voice.transport,
    }) as WebSocketTransportProvider;

    sttProvider = createSTTProvider({
      registry,
      providers: args.opts.providers,
      voiceSlice: args.voice.stt,
    });

    ttsProvider = createTTSProvider({
      registry,
      providers: args.opts.providers,
      voiceSlice: args.voice.tts,
    });
  } catch (error) {
    const hint = installHintResponse(error);
    if (hint) {
      socket.send(
        JSON.stringify({
          type: 'error',
          code:
            hint.body &&
            typeof hint.body === 'object' &&
            'error' in hint.body &&
            typeof (hint.body as { error: unknown }).error === 'string'
              ? (hint.body as { error: string }).error
              : 'voice.provider_package_missing',
          message:
            hint.body && typeof hint.body === 'object' && 'message' in hint.body
              ? String((hint.body as { message: unknown }).message)
              : 'Required voice provider package is missing',
          installPackage:
            hint.body && typeof hint.body === 'object' && 'installPackage' in hint.body
              ? (hint.body as { installPackage: unknown }).installPackage
              : undefined,
          loadError:
            hint.body && typeof hint.body === 'object' && 'loadError' in hint.body
              ? (hint.body as { loadError: unknown }).loadError
              : undefined,
        }),
      );
      socket.close(1011, 'Provider package missing');
      return;
    }
    throw error;
  }

  if (socketClosed) {
    return;
  }

  let controller!: VoiceSessionController;
  let tornDown = false;
  const teardown = async (reason?: string, closeCode?: number, closeReason?: string) => {
    if (tornDown) return;
    tornDown = true;
    lifecycle.stop();
    try {
      await controller.notifyTransportLost(reason);
    } catch {
      // Socket may already be closed; still dispose providers below.
    } finally {
      await controller.dispose().catch(() => {});
      if (closeCode !== undefined) {
        try {
          socket.close(closeCode, closeReason);
        } catch {
          // Ignore close errors on already-closed sockets
        }
      }
    }
  };

  const lifecycle = createVoiceSessionLifecycle({
    maxSessionDurationSeconds:
      args.opts.sessionLifecycle?.maxSessionDurationSeconds ??
      args.opts.sessionBudget?.maxSessionDurationSeconds,
    idleTimeoutSeconds:
      args.opts.sessionLifecycle?.idleTimeoutSeconds ?? args.opts.sessionBudget?.idleTimeoutSeconds,
    onIdleTimeout: () => teardown('Voice session idle timeout exceeded', 1000, 'Idle timeout'),
    onMaxDuration: () =>
      teardown('Voice session duration limit exceeded', 1000, 'Session duration exceeded'),
  });

  controller = new VoiceSessionController({
    voice: args.voice,
    sessionId: verified.claims.sessionId,
    userId: auth.userId,
    ctx,
    sttProvider,
    ttsProvider,
    transportProvider: transport,
    budget,
    onEvent: async (event) => {
      socket.send(JSON.stringify(event));
    },
    onActivity: () => {
      lifecycle.bumpActivity();
    },
  });

  transport.attachSocket({
    socket,
    onAudio: async (audio) => {
      await controller.handleAudioChunk(audio, controller.session.audioFormat);
    },
    onControl: async (payload) => {
      await controller.handleControlMessage(payload);
    },
    onClose: () => teardown(),
  });

  if (socketClosed) {
    await teardown();
    return;
  }

  lifecycle.start();
  try {
    await controller.hello();
  } catch (error) {
    await teardown('Voice session handshake failed', 1011, 'Voice handshake failed');
    throw error;
  }
}

async function authenticateVoiceRequest(
  req: FastifyRequest,
  routeConfig: RouteGeneratorConfig,
  cookieNames: string[],
  voice: VoiceDefinition,
  guard: { reply: FastifyReply | undefined; opts: RegisterVoiceRoutesOpts; mutation: boolean },
): Promise<
  | {
      ok: true;
      ctx: ExecutionContext;
      auth: NonNullable<Awaited<ReturnType<RouteGeneratorConfig['authAdapter']['authenticate']>>>;
    }
  | { ok: false; status: number; body: unknown }
> {
  const credential = resolveVoiceRequestCredential(req, cookieNames);
  const auth = await routeConfig.authAdapter.authenticate(credential.token);
  if (!auth) {
    return { ok: false, status: 401, body: { error: 'Unauthorized' } };
  }

  const browser = guardVoiceBrowserRequest(req, guard.reply, auth, credential.source, guard.opts, {
    mutation: guard.mutation,
  });
  if (!browser.ok) {
    return browser;
  }

  const authz = evaluateAccess(voice.access, auth);
  if (!authz.allowed) {
    return {
      ok: false,
      status: 403,
      body: {
        error: { code: 'forbidden', message: authz.reason ?? 'Access denied' },
      },
    };
  }

  const deps = routeConfig.createDependencies(auth);
  deps.request = { sourceIp: req.ip, userAgent: req.headers['user-agent'] };
  const ctx = createExecutionContext(deps);
  return { ok: true, ctx, auth };
}

function resolveSessionTokenSecret(
  opts: RegisterVoiceRoutesOpts,
  ctx: ExecutionContext | undefined,
): string {
  if (opts.sessionTokenSecret) {
    return opts.sessionTokenSecret;
  }

  const fromConfig = ctx?.config?.voiceSessionTokenSecret;
  if (typeof fromConfig === 'string' && fromConfig.length >= 32) {
    return fromConfig;
  }

  throw new PlumbusError(
    ErrorCode.DependencyViolation,
    'Voice session token secret is required — set RegisterVoiceRoutesOpts.sessionTokenSecret or ctx.config.voiceSessionTokenSecret',
  );
}

/** `PLUMBUS_ENV` (else `NODE_ENV`, with `test` treated as development) is production or staging. */
function isProductionLikeEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  const environment = env.PLUMBUS_ENV ?? (env.NODE_ENV === 'test' ? 'development' : env.NODE_ENV);
  return environment === 'production' || environment === 'staging';
}

/** Whether `/session` may build `wsUrl` from request headers when `externalBaseUrl` is unset. */
function wsUrlFromRequestHeaders(opts: RegisterVoiceRoutesOpts): boolean {
  return opts.wsUrlFromRequestHeaders ?? !isProductionLikeEnvironment();
}

function buildWebSocketUrl(
  req: FastifyRequest,
  voiceName: string,
  opts: RegisterVoiceRoutesOpts,
): string {
  const path = `/api/voice/${voiceName}/stream`;
  if (opts.externalBaseUrl) {
    const base = new URL(opts.externalBaseUrl);
    const protocol = base.protocol === 'https:' ? 'wss' : 'ws';
    return `${protocol}://${base.host}${path}`;
  }
  // Never trust Host / X-Forwarded-* in production-like use unless the app opts in:
  // a same-origin path keeps browser clients working (they resolve it against the page)
  // without letting a forged header redirect the session token elsewhere.
  if (!wsUrlFromRequestHeaders(opts)) return path;
  warnOnce(
    'voice.ws-url-from-request-headers',
    '[plumbus:voice] Voice wsUrl is built from the request Host / X-Forwarded-Proto headers. Set externalBaseUrl on registerVoiceRoutes options to build it from your public URL instead.',
  );
  const host = req.headers.host ?? 'localhost';
  const forwardedProto = req.headers['x-forwarded-proto'];
  const isSecure =
    forwardedProto === 'https' ||
    (typeof forwardedProto === 'string' && forwardedProto.split(',')[0]?.trim() === 'https');
  const protocol = isSecure ? 'wss' : 'ws';
  return `${protocol}://${host}/api/voice/${voiceName}/stream`;
}

function extractSessionToken(req: FastifyRequest, allowQuery: boolean): string | undefined {
  const protocolHeader = req.headers['sec-websocket-protocol'];
  const protocols =
    typeof protocolHeader === 'string'
      ? protocolHeader.split(',').map((value) => value.trim())
      : [];

  for (const protocol of protocols) {
    if (protocol.startsWith('voice-session.')) {
      return protocol.slice('voice-session.'.length);
    }
  }

  if (!allowQuery) {
    return undefined;
  }
  const query = req.query as { sessionToken?: string };
  if (typeof query.sessionToken === 'string' && query.sessionToken.length > 0) {
    return query.sessionToken;
  }

  return undefined;
}
