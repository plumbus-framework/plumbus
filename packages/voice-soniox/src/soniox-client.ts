import { ErrorCode, PlumbusError } from '@plumbus/core/errors';

export async function loadSonioxClientFactory() {
  type Constructor = typeof import('@soniox/node').SonioxNodeClient;
  const imported = (await import('@soniox/node')) as {
    SonioxNodeClient?: Constructor;
    default?: { SonioxNodeClient?: Constructor };
  };
  const ClientCtor = imported.SonioxNodeClient ?? imported.default?.SonioxNodeClient;
  if (typeof ClientCtor !== 'function') {
    throw new PlumbusError(
      ErrorCode.DependencyViolation,
      'Unable to load SonioxNodeClient from @soniox/node',
    );
  }
  return (apiKey: string) => new ClientCtor({ api_key: apiKey });
}
