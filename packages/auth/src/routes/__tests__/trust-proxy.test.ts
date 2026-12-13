import Fastify, { type FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { readTrustProxyState } from '../register.js';

async function stateInsidePlugin(app: FastifyInstance) {
  let state: ReturnType<typeof readTrustProxyState> | undefined;
  await app.register(async (child) => {
    state = readTrustProxyState(child);
  });
  await app.ready();
  await app.close();
  return state;
}

describe('readTrustProxyState', () => {
  it('reads trustProxy from the Fastify instance, including encapsulated children', async () => {
    expect(readTrustProxyState(Fastify())).toBe('unset');
    expect(readTrustProxyState(Fastify({ trustProxy: false }))).toBe('unset');
    expect(readTrustProxyState(Fastify({ trustProxy: true }))).toBe('configured');
    expect(readTrustProxyState(Fastify({ trustProxy: '10.0.0.0/8' }))).toBe('configured');
    expect(readTrustProxyState(Fastify({ trustProxy: (_address, hop) => hop < 1 }))).toBe(
      'configured',
    );
    expect(readTrustProxyState(Fastify({ trustProxy: ['127.0.0.1'] }))).toBe('configured');
    expect(await stateInsidePlugin(Fastify({ trustProxy: true }))).toBe('configured');
    expect(await stateInsidePlugin(Fastify())).toBe('unset');
  });

  it('prefers initialConfig.trustProxy when Fastify exposes it, else reports unknown', () => {
    const fake = (initialConfig: object) => ({ initialConfig }) as unknown as FastifyInstance;
    expect(readTrustProxyState(fake({ trustProxy: true }))).toBe('configured');
    expect(readTrustProxyState(fake({ trustProxy: false }))).toBe('unset');
    expect(readTrustProxyState(fake({ trustProxy: [] }))).toBe('unset');
    expect(readTrustProxyState(fake({}))).toBe('unknown');
  });
});
