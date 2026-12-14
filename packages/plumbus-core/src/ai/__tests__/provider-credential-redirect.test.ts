import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createAnthropicAdapter,
  fetchKeepingCredentialOrigin,
  isProviderAPIError,
  type ProviderStreamEvent,
} from '../provider.js';
import { createUsageAPIClient, UsageAPIError } from '../usage-client.js';

// Two loopback servers on different ports are two origins: the provider and another host.
interface Seen {
  method: string;
  url: string;
  apiKey: string | undefined;
  body: string;
}
type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

interface FakeOrigin {
  server: Server;
  origin: string;
  seen: Seen[];
  handler: Handler;
}

function startOrigin(): Promise<FakeOrigin> {
  const fake: FakeOrigin = {
    server: createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => {
        body += chunk;
      });
      req.on('end', () => {
        const apiKey = req.headers['x-api-key'];
        fake.seen.push({
          method: req.method ?? '',
          url: req.url ?? '',
          apiKey: typeof apiKey === 'string' ? apiKey : undefined,
          body,
        });
        fake.handler(req, res, body);
      });
    }),
    origin: '',
    seen: [],
    handler: (_req, res) => {
      res.writeHead(404);
      res.end();
    },
  };
  return new Promise((resolve) => {
    fake.server.listen(0, '127.0.0.1', () => {
      const address = fake.server.address();
      if (typeof address === 'object' && address !== null) {
        fake.origin = `http://127.0.0.1:${address.port}`;
      }
      resolve(fake);
    });
  });
}

let provider: FakeOrigin;
let other: FakeOrigin;

beforeAll(async () => {
  provider = await startOrigin();
  other = await startOrigin();
});

afterAll(async () => {
  for (const fake of [provider, other]) {
    fake.server.closeAllConnections();
    await new Promise<void>((resolve) => fake.server.close(() => resolve()));
  }
});

beforeEach(() => {
  provider.seen = [];
  other.seen = [];
  other.handler = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  };
});

function redirect(status: number, location: string): Handler {
  return (_req, res) => {
    res.writeHead(status, { location });
    res.end();
  };
}

const MESSAGE = JSON.stringify({
  content: [{ type: 'text', text: 'hello' }],
  model: 'claude-test',
  usage: { input_tokens: 3, output_tokens: 1 },
  stop_reason: 'end_turn',
});

function adapter() {
  return createAnthropicAdapter({ apiKey: 'secret-key', baseUrl: `${provider.origin}/v1` });
}

describe('Anthropic credentials and redirects', () => {
  it('never sends x-api-key to another origin when /messages redirects there', async () => {
    provider.handler = redirect(307, `${other.origin}/v1/messages`);

    const error = await adapter()
      .complete({ prompt: 'hi', model: 'claude-test' })
      .catch((e: unknown) => e);

    expect(isProviderAPIError(error)).toBe(true);
    expect(error).toMatchObject({ statusCode: 307, retryable: false, attempts: 1 });
    expect(provider.seen).toHaveLength(1);
    expect(other.seen).toEqual([]);
  });

  it('ends a stream whose /messages redirects to another origin with an error event', async () => {
    provider.handler = redirect(308, `${other.origin}/v1/messages`);

    const events: ProviderStreamEvent[] = [];
    for await (const event of adapter().stream({ prompt: 'hi', model: 'claude-test' })) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    expect(events[0]?.cause).toMatchObject({ name: 'ProviderAPIError', statusCode: 308 });
    expect(other.seen).toEqual([]);
  });

  it('follows a same-origin 307 and re-sends the request unchanged', async () => {
    provider.handler = (req, res) => {
      if (req.url === '/v1/messages') {
        redirect(307, '/v2/messages')(req, res, '');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(MESSAGE);
    };

    const response = await adapter().complete({ prompt: 'hi', model: 'claude-test' });

    expect(response.content).toBe('hello');
    expect(provider.seen.map((s) => [s.method, s.url, s.apiKey])).toEqual([
      ['POST', '/v1/messages', 'secret-key'],
      ['POST', '/v2/messages', 'secret-key'],
    ]);
    expect(provider.seen[1]?.body).toBe(provider.seen[0]?.body);
    expect(JSON.parse(provider.seen[1]?.body ?? '{}')).toMatchObject({ model: 'claude-test' });
  });

  it('does not turn a POST into a GET on a same-origin 302', async () => {
    provider.handler = (req, res) => {
      if (req.url === '/v1/messages') redirect(302, '/v2/messages')(req, res, '');
      else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(MESSAGE);
      }
    };

    const error = await adapter()
      .complete({ prompt: 'hi', model: 'claude-test' })
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ name: 'ProviderAPIError', statusCode: 302 });
    expect(provider.seen).toHaveLength(1);
  });

  it('stops a same-origin redirect loop after 20 redirects', async () => {
    provider.handler = redirect(307, '/v1/messages');

    const error = await adapter()
      .complete({ prompt: 'hi', model: 'claude-test' })
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ name: 'ProviderAPIError', statusCode: 307 });
    expect(provider.seen).toHaveLength(21);
  });

  it('listModels does not follow a redirect to another origin', async () => {
    provider.handler = redirect(302, `${other.origin}/v1/models`);

    await expect(adapter().listModels()).resolves.toEqual([]);
    expect(provider.seen).toHaveLength(1);
    expect(other.seen).toEqual([]);
  });

  it('listModels follows a same-origin redirect', async () => {
    provider.handler = (req, res) => {
      if (req.url?.startsWith('/v1/models')) {
        redirect(301, `/v2/models?limit=100`)(req, res, '');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'claude-custom-1' }], has_more: false }));
    };

    const models = await adapter().listModels();

    expect(models.map((m) => m.id)).toEqual(['claude-custom-1']);
    expect(provider.seen.map((s) => [s.method, s.apiKey])).toEqual([
      ['GET', 'secret-key'],
      ['GET', 'secret-key'],
    ]);
  });
});

describe('Anthropic usage client and redirects', () => {
  function usageClient() {
    return createUsageAPIClient({
      provider: 'anthropic',
      apiKey: 'secret-key',
      baseUrl: provider.origin,
    });
  }

  it('fails instead of sending x-api-key to another origin', async () => {
    provider.handler = redirect(302, `${other.origin}/v1/usage`);

    const error = await usageClient()
      .fetchUsage({ startDate: new Date('2026-01-01'), endDate: new Date('2026-01-02') })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UsageAPIError);
    expect((error as UsageAPIError).message).toContain('302');
    expect(other.seen).toEqual([]);
  });

  it('follows a same-origin redirect', async () => {
    provider.handler = (req, res) => {
      if (req.url?.startsWith('/v1/usage')) {
        redirect(302, '/v2/usage')(req, res, '');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ model: 'claude-test', cost_usd: 0.5 }] }));
    };

    const usage = await usageClient().fetchUsage({
      startDate: new Date('2026-01-01'),
      endDate: new Date('2026-01-02'),
    });

    expect(usage.totalCost).toBe(0.5);
    expect(provider.seen.map((s) => s.apiKey)).toEqual(['secret-key', 'secret-key']);
  });
});

describe('fetchKeepingCredentialOrigin', () => {
  it('returns a non-redirect answer as is', async () => {
    provider.handler = (_req, res) => {
      res.writeHead(200);
      res.end('ok');
    };

    const response = await fetchKeepingCredentialOrigin(`${provider.origin}/x`, {
      headers: { 'x-api-key': 'secret-key' },
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('ok');
  });

  it('returns a redirect without a location as is', async () => {
    provider.handler = (_req, res) => {
      res.writeHead(307);
      res.end();
    };

    const response = await fetchKeepingCredentialOrigin(`${provider.origin}/x`, {
      headers: { 'x-api-key': 'secret-key' },
    });

    expect(response.status).toBe(307);
    expect(provider.seen).toHaveLength(1);
  });
});
