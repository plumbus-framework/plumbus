import { createServer } from 'node:net';
import { ClientCredentialsProvider } from '@modelcontextprotocol/sdk/client/auth-extensions.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  type AuthAdapter,
  type CapabilityContract,
  CapabilityRegistry,
  type ContextDependencies,
  createJwtAdapter,
  defineCapability,
  signJwt,
} from '@plumbus/core';
import { createTestContext } from '@plumbus/core/testing';
import { z } from '@plumbus/core/zod';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type RegisterMcpOnFastifyOptions, registerMcpOnFastify } from '../transports/http.js';
import { MCP_MAX_BATCH_SIZE, type McpOAuthOptions } from '../transports/oauth.js';
import type { McpServerConfig } from '../types.js';

// Placeholder only — not a real credential (min 32 chars for the adapter).
const SIGNING_KEY = 'oauth-test-signing-key-placeholder-32+';
const CLIENT_ID = 'report-agent';
const CLIENT_SECRET = 'report-agent-secret';
const effects = { data: [], events: [], external: [], ai: false };

const ping = defineCapability({
  name: 'ping',
  domain: 'ops',
  description: 'Public ping',
  kind: 'query',
  exposeAs: ['mcp'],
  access: { public: true, scopes: ['never:checked'] },
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
  effects,
  handler: async () => ({ ok: true }),
});

const readReport = defineCapability({
  name: 'readReport',
  domain: 'reports',
  description: 'Read a report',
  kind: 'query',
  exposeAs: ['mcp'],
  access: { scopes: ['reports:read'], tenantScoped: false },
  input: z.object({}),
  output: z.object({ total: z.number() }),
  effects,
  handler: async () => ({ total: 42 }),
});

const purge = defineCapability({
  name: 'purge',
  domain: 'admin',
  description: 'Purge data',
  kind: 'action',
  exposeAs: ['mcp'],
  access: { scopes: ['admin:write'], tenantScoped: false },
  input: z.object({}),
  output: z.object({ purged: z.boolean() }),
  effects,
  handler: async () => ({ purged: true }),
});

const adminSecret = defineCapability({
  name: 'rotateKeys',
  domain: 'admin',
  description: 'Rotate keys (admins only)',
  kind: 'action',
  exposeAs: ['mcp'],
  access: { roles: ['admin'], scopes: ['admin:keys'], tenantScoped: false },
  input: z.object({}),
  output: z.object({ rotated: z.boolean() }),
  effects,
  handler: async () => ({ rotated: true }),
});

const vaultOpen = defineCapability({
  name: 'open',
  domain: 'vault',
  description: 'Open the vault (hidden by isToolAvailable)',
  kind: 'query',
  exposeAs: ['mcp'],
  access: { scopes: ['vault:read'], tenantScoped: false },
  input: z.object({}),
  output: z.object({ open: z.boolean() }),
  effects,
  handler: async () => ({ open: true }),
});

const servers: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => {
        if (address && typeof address === 'object') resolve(address.port);
        else reject(new Error('no port'));
      });
    });
  });
}

/** Fake authorization server: RFC 8414 metadata + a client_credentials token endpoint. */
async function startAuthorizationServer(): Promise<{ issuer: string; tokenRequests: number }> {
  const app = Fastify();
  servers.push(app);
  const state = { issuer: '', tokenRequests: 0 };
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_request, body, done) => done(null, Object.fromEntries(new URLSearchParams(String(body)))),
  );
  app.get('/.well-known/oauth-authorization-server', async () => ({
    issuer: state.issuer,
    authorization_endpoint: `${state.issuer}/authorize`,
    token_endpoint: `${state.issuer}/token`,
    response_types_supported: ['code'],
    grant_types_supported: ['client_credentials'],
    token_endpoint_auth_methods_supported: ['client_secret_basic'],
  }));
  app.post('/token', async (request, reply) => {
    state.tokenRequests++;
    const expected = `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`;
    if (request.headers.authorization !== expected) {
      return reply.code(401).send({ error: 'invalid_client' });
    }
    const params = z
      .object({
        grant_type: z.literal('client_credentials'),
        scope: z.string(),
        resource: z.string(),
      })
      .parse(request.body);
    const scopes = params.scope.split(' ').filter(Boolean);
    const accessToken = signJwt({
      secret: SIGNING_KEY,
      sub: CLIENT_ID,
      scopes,
      issuer: state.issuer,
      audience: params.resource,
      expiresIn: 300,
    });
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: 300,
      scope: params.scope,
    };
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('no address');
  state.issuer = `http://127.0.0.1:${address.port}`;
  return state;
}

function buildConfig(
  authAdapter: AuthAdapter,
  extra: Partial<McpServerConfig> = {},
): McpServerConfig {
  const registry = new CapabilityRegistry();
  registry.registerAll([
    ping,
    readReport,
    purge,
    adminSecret,
    vaultOpen,
  ] as unknown as CapabilityContract[]);
  const shared = createTestContext();
  return {
    registry,
    db: {} as McpServerConfig['db'],
    authAdapter,
    createDependencies: (auth): ContextDependencies => ({
      auth,
      data: shared.data,
      events: shared.events,
      flows: shared.flows,
      audit: shared.audit,
      logger: shared.logger,
      time: shared.time,
      config: shared.config,
      translations: shared.translations,
    }),
    ...extra,
  };
}

interface ProtectedServer {
  app: FastifyInstance;
  base: string;
  resource: string;
  issuer: string;
  metadataUrl: string;
  token: (scopes: string[], audience?: string, roles?: string[]) => string;
}

async function startProtectedServer(
  oauth: Partial<McpOAuthOptions> = {},
  options: Omit<RegisterMcpOnFastifyOptions, 'oauth'> = {},
  extra: Partial<McpServerConfig> = {},
): Promise<ProtectedServer> {
  const as = await startAuthorizationServer();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const resource = `${base}/mcp`;
  const app = Fastify();
  servers.push(app);
  await registerMcpOnFastify(
    app,
    buildConfig(
      createJwtAdapter({ secret: SIGNING_KEY, issuer: as.issuer, audience: resource }),
      extra,
    ),
    {
      ...options,
      oauth: {
        resource,
        authorizationServers: [as.issuer],
        scopesSupported: ['mcp:use', 'reports:read', 'admin:write'],
        ...oauth,
      },
    },
  );
  await app.listen({ host: '127.0.0.1', port });
  return {
    app,
    base,
    resource,
    issuer: as.issuer,
    metadataUrl: `${base}/.well-known/oauth-protected-resource/mcp`,
    token: (scopes, audience = resource, roles) =>
      signJwt({
        secret: SIGNING_KEY,
        sub: CLIENT_ID,
        scopes,
        issuer: as.issuer,
        audience,
        ...(roles !== undefined && { roles }),
      }),
  };
}

const MCP_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

function call(id: number, name: string): Record<string, unknown> {
  return { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } };
}

describe('OAuth protected resource (end to end)', () => {
  it('lets the MCP SDK client go from 401 to metadata to token to a tool call', async () => {
    const as = await startAuthorizationServer();
    const port = await freePort();
    const resource = `http://127.0.0.1:${port}/mcp`;
    const app = Fastify();
    servers.push(app);
    await registerMcpOnFastify(
      app,
      buildConfig(createJwtAdapter({ secret: SIGNING_KEY, issuer: as.issuer, audience: resource })),
      {
        oauth: {
          resource,
          authorizationServers: [as.issuer],
          scopesSupported: ['reports:read'],
          requiredScopes: ['reports:read'],
        },
      },
    );
    await app.listen({ host: '127.0.0.1', port });

    const transport = new StreamableHTTPClientTransport(new URL(resource), {
      authProvider: new ClientCredentialsProvider({
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        scope: 'reports:read',
        expectedIssuer: as.issuer,
      }),
    });
    const client = new Client({ name: 'oauth-e2e', version: '0.0.0' });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(['ops.ping', 'reports.readReport']);
      const result = (await client.callTool({ name: 'reports.readReport', arguments: {} })) as {
        content: Array<{ text: string }>;
        isError?: boolean;
      };
      expect(result.isError).toBeFalsy();
      expect(JSON.parse(result.content[0]?.text ?? '{}')).toEqual({ total: 42 });
      expect(as.tokenRequests).toBe(1);
    } finally {
      await client.close();
    }
  });
});

describe('protected-resource metadata', () => {
  it('is served at the root and path-suffixed well-known URLs', async () => {
    const server = await startProtectedServer({
      resourceDocumentation: 'https://docs.example.com/mcp',
    });
    for (const url of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
    ]) {
      const res = await server.app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        resource: server.resource,
        authorization_servers: [server.issuer],
        scopes_supported: ['mcp:use', 'reports:read', 'admin:write'],
        bearer_methods_supported: ['header'],
        resource_documentation: 'https://docs.example.com/mcp',
      });
    }
  });

  it('is behind the Host/Origin guard', async () => {
    const server = await startProtectedServer(
      {},
      { hostCheck: 'strict', allowedOrigins: ['https://inspector.example.com'] },
    );
    for (const url of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
    ]) {
      const foreign = await server.app.inject({
        method: 'GET',
        url,
        headers: { host: 'rebind.attacker.example' },
      });
      expect(foreign.statusCode).toBe(403);
      const crossOrigin = await server.app.inject({
        method: 'GET',
        url,
        headers: { origin: 'https://evil.example' },
      });
      expect(crossOrigin.statusCode).toBe(403);
      const listed = await server.app.inject({
        method: 'GET',
        url,
        headers: { origin: 'https://inspector.example.com' },
      });
      expect(listed.statusCode).toBe(200);
    }
  });

  it('serves the metadata to non-browser clients on any Host by default (upgrade parity)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const server = await startProtectedServer();
    const res = await server.app.inject({
      method: 'GET',
      url: '/.well-known/oauth-protected-resource/mcp',
      headers: { host: 'internal-lb.example' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('answers the host of oauth.resource under hostCheck strict, and no other DNS name', async () => {
    const resource = 'https://mcp.example.com/mcp';
    const app = Fastify();
    servers.push(app);
    await registerMcpOnFastify(
      app,
      buildConfig(
        createJwtAdapter({
          secret: SIGNING_KEY,
          issuer: 'https://as.example.com',
          audience: resource,
        }),
      ),
      {
        oauth: { resource, authorizationServers: ['https://as.example.com'] },
        hostCheck: 'strict',
      },
    );
    const get = (host: string, url = '/.well-known/oauth-protected-resource/mcp') =>
      app.inject({ method: 'GET', url, headers: { host } });
    expect((await get('mcp.example.com')).statusCode).toBe(200);
    expect((await get('mcp.example.com', '/mcp/discovery')).statusCode).toBe(200);
    const mcp = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { ...MCP_HEADERS, host: 'mcp.example.com' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(mcp.statusCode).toBe(401);
    const foreign = await get('other.example.com');
    expect(foreign.statusCode).toBe(403);
    expect(JSON.stringify(foreign.json())).toMatch(/allowedHosts/);
  });

  it('is linked from the discovery document', async () => {
    const server = await startProtectedServer();
    const res = await server.app.inject({ method: 'GET', url: '/mcp/discovery' });
    expect(res.json().auth).toEqual({
      tokenHeader: 'Authorization',
      tokenScheme: 'Bearer',
      resourceMetadataUrl: server.metadataUrl,
    });
  });
});

describe('401 challenges', () => {
  it('omits error when no token was sent', async () => {
    const server = await startProtectedServer();
    const res = await fetch(`${server.base}/mcp`, {
      method: 'POST',
      headers: MCP_HEADERS,
      body: JSON.stringify(call(1, 'ops.ping')),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${server.metadataUrl}"`,
    );
  });

  it('answers a token for another audience with invalid_token', async () => {
    const server = await startProtectedServer();
    for (const token of [server.token(['mcp:use'], 'https://other.example.com/mcp'), 'garbage']) {
      const res = await fetch(`${server.base}/mcp`, {
        method: 'POST',
        headers: { ...MCP_HEADERS, authorization: `Bearer ${token}` },
        body: JSON.stringify(call(1, 'ops.ping')),
      });
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toBe(
        `Bearer resource_metadata="${server.metadataUrl}", error="invalid_token"`,
      );
    }
  });

  it('challenges an invalid token on the discovery route', async () => {
    const server = await startProtectedServer();
    const res = await server.app.inject({
      method: 'GET',
      url: '/mcp/discovery',
      headers: { authorization: 'Bearer garbage' },
    });
    expect(res.statusCode).toBe(401);
    expect(res.headers['www-authenticate']).toBe(
      `Bearer resource_metadata="${server.metadataUrl}", error="invalid_token"`,
    );
  });
});

describe('403 insufficient_scope', () => {
  it('names the scopes a single tools/call needs', async () => {
    const server = await startProtectedServer({ requiredScopes: ['mcp:use'] });
    const res = await fetch(`${server.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, authorization: `Bearer ${server.token(['mcp:use'])}` },
      body: JSON.stringify(call(1, 'reports.readReport')),
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('www-authenticate')).toBe(
      `Bearer error="insufficient_scope", scope="mcp:use reports:read", resource_metadata="${server.metadataUrl}"`,
    );
  });

  it('answers a batch with one 403 listing every scope across its calls', async () => {
    const server = await startProtectedServer({ requiredScopes: ['mcp:use'] });
    const res = await fetch(`${server.base}/mcp`, {
      method: 'POST',
      headers: {
        ...MCP_HEADERS,
        authorization: `Bearer ${server.token(['mcp:use', 'reports:read'])}`,
      },
      body: JSON.stringify([
        call(1, 'reports.readReport'),
        call(2, 'admin.purge'),
        call(3, 'ops.ping'),
      ]),
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('www-authenticate')).toBe(
      `Bearer error="insufficient_scope", scope="mcp:use reports:read admin:write", resource_metadata="${server.metadataUrl}"`,
    );
  });

  it('enforces requiredScopes on every request, not only tools/call', async () => {
    const server = await startProtectedServer({ requiredScopes: ['mcp:use'] });
    const res = await fetch(`${server.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, authorization: `Bearer ${server.token([])}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('www-authenticate')).toContain('scope="mcp:use"');
  });

  it('ignores scopes on public tools and passes calls whose scopes are present', async () => {
    const server = await startProtectedServer();
    const token = server.token(['reports:read']);
    for (const name of ['ops.ping', 'reports.readReport']) {
      const res = await fetch(`${server.base}/mcp`, {
        method: 'POST',
        headers: { ...MCP_HEADERS, authorization: `Bearer ${token}` },
        body: JSON.stringify(call(1, name)),
      });
      expect(res.status).toBe(200);
    }
  });
});

describe('scope pre-check does not reveal hidden tools', () => {
  const hideVault = {
    isToolAvailable: (cap: CapabilityContract) => cap.domain !== 'vault',
  };

  async function post(server: ProtectedServer, token: string, name: string) {
    const res = await fetch(`${server.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, authorization: `Bearer ${token}` },
      body: JSON.stringify(call(1, name)),
    });
    return {
      status: res.status,
      challenge: res.headers.get('www-authenticate'),
      body: await res.text(),
    };
  }

  it('answers role-hidden and availability-hidden tools exactly like an unknown tool', async () => {
    const server = await startProtectedServer({}, {}, hideVault);
    const token = server.token([]);
    const unknown = await post(server, token, 'nope.missing');
    expect(unknown.status).toBe(200);
    expect(unknown.body).toContain('not_found');
    for (const name of ['admin.rotateKeys', 'vault.open']) {
      expect(await post(server, token, name)).toEqual(unknown);
    }
  });

  it('still answers 403 to a caller with the right role but a missing scope', async () => {
    const server = await startProtectedServer({}, {}, hideVault);
    const res = await post(server, server.token([], undefined, ['admin']), 'admin.rotateKeys');
    expect(res.status).toBe(403);
    expect(res.challenge).toBe(
      `Bearer error="insufficient_scope", scope="admin:keys", resource_metadata="${server.metadataUrl}"`,
    );
  });
});

describe('discovery with oauth', () => {
  it('lists only anonymous tools without a token and filters by a valid token', async () => {
    const server = await startProtectedServer();
    const names = async (headers: Record<string, string>): Promise<string[]> => {
      const res = await server.app.inject({ method: 'GET', url: '/mcp/discovery', headers });
      expect(res.statusCode).toBe(200);
      return (res.json() as { manifest: { tools: Array<{ name: string }> } }).manifest.tools
        .map((t) => t.name)
        .sort();
    };
    expect(await names({})).toEqual(['ops.ping']);
    expect(await names({ authorization: `Bearer ${server.token(['reports:read'])}` })).toEqual([
      'ops.ping',
      'reports.readReport',
    ]);
  });
});

describe('registration', () => {
  const resource = 'https://mcp.example.com/mcp';
  const oauth = { resource, authorizationServers: ['https://auth.example.com'] };

  it('fails when the adapter does not declare that it verifies the audience', async () => {
    const plain: AuthAdapter = { authenticate: async () => null };
    await expect(registerMcpOnFastify(Fastify(), buildConfig(plain), { oauth })).rejects.toThrow(
      /verifies the token audience/,
    );
    const noAudience = createJwtAdapter({ secret: SIGNING_KEY });
    await expect(
      registerMcpOnFastify(Fastify(), buildConfig(noAudience), { oauth }),
    ).rejects.toMatchObject({ code: 'validation' });
  });

  it('fails when the adapter verifies a different audience', async () => {
    const other = createJwtAdapter({ secret: SIGNING_KEY, audience: 'https://other.example.com' });
    await expect(registerMcpOnFastify(Fastify(), buildConfig(other), { oauth })).rejects.toThrow(
      /verifies the token audience/,
    );
  });

  it('refuses an adapter that accepts other audiences besides the resource', async () => {
    const shared: AuthAdapter = {
      verifiesAudience: ['api', resource],
      authenticate: async () => null,
    };
    await expect(
      registerMcpOnFastify(Fastify(), buildConfig(shared), { oauth }),
    ).rejects.toMatchObject({ code: 'validation', message: expect.stringMatching(/dedicated/) });
    const sharedJwt = createJwtAdapter({ secret: SIGNING_KEY, audience: [resource, 'my-api'] });
    await expect(
      registerMcpOnFastify(Fastify(), buildConfig(sharedJwt), { oauth }),
    ).rejects.toMatchObject({ code: 'validation' });
  });

  it('accepts a custom adapter whose only audience is the resource (string or one-element array)', async () => {
    for (const verifiesAudience of [resource, [resource]]) {
      const custom: AuthAdapter = { verifiesAudience, authenticate: async () => null };
      const app = Fastify();
      servers.push(app);
      await expect(
        registerMcpOnFastify(app, buildConfig(custom), { oauth }),
      ).resolves.toBeDefined();
    }
  });

  it('validates the oauth options with Zod', async () => {
    const adapter = createJwtAdapter({ secret: SIGNING_KEY, audience: resource });
    for (const bad of [
      { ...oauth, resource: 'not a url' },
      { ...oauth, resource: `${resource}#frag` },
      { ...oauth, authorizationServers: [] },
      { ...oauth, requiredScopes: ['has space'] },
    ]) {
      await expect(
        registerMcpOnFastify(Fastify(), buildConfig(adapter), { oauth: bad }),
      ).rejects.toMatchObject({ code: 'validation' });
    }
  });
});

describe('without oauth', () => {
  it('keeps the bare 401 and serves no metadata', async () => {
    const app = Fastify();
    servers.push(app);
    await registerMcpOnFastify(app, buildConfig(createJwtAdapter({ secret: SIGNING_KEY })));
    const res = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: MCP_HEADERS,
      payload: call(1, 'ops.ping'),
    });
    expect(res.statusCode).toBe(401);
    expect(res.headers['www-authenticate']).toBeUndefined();
    expect(res.json()).toEqual({ error: 'unauthorized' });
    const metadata = await app.inject({
      method: 'GET',
      url: '/.well-known/oauth-protected-resource',
    });
    expect(metadata.statusCode).toBe(404);
  });

  it('does not check scopes before the SDK', async () => {
    const app = Fastify();
    servers.push(app);
    await registerMcpOnFastify(app, buildConfig(createJwtAdapter({ secret: SIGNING_KEY })));
    const token = signJwt({ secret: SIGNING_KEY, sub: 'u1' });
    const res = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { ...MCP_HEADERS, authorization: `Bearer ${token}` },
      payload: call(1, 'admin.purge'),
    });
    expect(res.statusCode).toBe(200);
    // Without OAuth there is no scope pre-check: the denied tool answers like an unknown one.
    expect(res.body).toContain('not_found');
    expect(res.body).not.toContain('insufficient_scope');
  });
});

describe('batch bound before the scope pre-check', () => {
  it('uses the same batch bound as the MCP SDK', async () => {
    const { MAX_BATCH_SIZE } = await import('@modelcontextprotocol/sdk/server/requestBody.js');
    expect(MCP_MAX_BATCH_SIZE).toBe(MAX_BATCH_SIZE);
  });

  it('refuses an oversized authenticated batch before any availability hook runs', async () => {
    // A slow hook: without the bound, 101 sequential awaits would stall the request.
    const isToolAvailable = vi.fn(
      async () => new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 50)),
    );
    const server = await startProtectedServer({}, {}, { isToolAvailable });
    const batch = Array.from({ length: MCP_MAX_BATCH_SIZE + 1 }, (_, i) => call(i, 'vault.open'));
    const started = Date.now();
    const res = await fetch(`${server.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, authorization: `Bearer ${server.token([])}` },
      body: JSON.stringify(batch),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: number; message: string } };
    expect(body.error.code).toBe(-32600);
    expect(body.error.message).toContain(`${MCP_MAX_BATCH_SIZE}`);
    expect(isToolAvailable).not.toHaveBeenCalled();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('accepts a batch at exactly the bound', async () => {
    const isToolAvailable = vi.fn(async () => true);
    const server = await startProtectedServer({}, {}, { isToolAvailable });
    const batch = Array.from({ length: MCP_MAX_BATCH_SIZE }, (_, i) => call(i, 'vault.open'));
    const res = await fetch(`${server.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, authorization: `Bearer ${server.token([])}` },
      body: JSON.stringify(batch),
    });
    // Within the bound the pre-check runs and asks for the tool's scope.
    expect(res.status).toBe(403);
    expect(res.headers.get('www-authenticate')).toContain('scope="vault:read"');
  });

  it('calls isToolAvailable once per distinct tool in a batch of duplicates', async () => {
    const isToolAvailable = vi.fn(async () => true);
    const server = await startProtectedServer({}, {}, { isToolAvailable });
    const batch = [
      ...Array.from({ length: 60 }, (_, i) => call(i, 'vault.open')),
      ...Array.from({ length: 30 }, (_, i) => call(100 + i, 'reports.readReport')),
    ];
    const res = await fetch(`${server.base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, authorization: `Bearer ${server.token([])}` },
      body: JSON.stringify(batch),
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('www-authenticate')).toContain('scope="vault:read reports:read"');
    expect(isToolAvailable).toHaveBeenCalledTimes(2);
  });
});
