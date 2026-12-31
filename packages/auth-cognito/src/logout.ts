export function buildCognitoLogoutUrl(
  configuredDomain: string | undefined,
  input: { metadata: { endSessionEndpoint?: string }; clientId: string; logoutUri: string },
): URL | null {
  const endpoint = input.metadata.endSessionEndpoint || configuredDomain;
  if (!endpoint) return null;
  let origin: string;
  try {
    origin = new URL(endpoint).origin;
  } catch {
    return null;
  }

  if (!origin.startsWith('https://')) {
    return null;
  }

  const url = new URL('/logout', origin);
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('logout_uri', input.logoutUri);
  return url;
}
