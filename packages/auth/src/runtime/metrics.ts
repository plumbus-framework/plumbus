/** One-time operator warnings about the login-start limiter's client addressing. */
export const LoginStartLimitWarning = {
  TrustProxyUnset: 'trust_proxy_unset',
  PrivateClientNotLimited: 'private_client_not_limited',
  UnknownClientNotLimited: 'unknown_client_not_limited',
  ForwardedClientLimited: 'forwarded_client_limited',
} as const;

export type LoginStartLimitWarning =
  (typeof LoginStartLimitWarning)[keyof typeof LoginStartLimitWarning];

export interface AuthMetrics {
  onLoginStart?(providerId: string): void;
  /** A login start was refused by `transactions.loginStartLimit` (HTTP 429). */
  onLoginRateLimited?(providerId: string): void;
  /**
   * A one-time `transactions.loginStartLimit` warning was logged:
   * `trust_proxy_unset` (limiter on, Fastify `trustProxy` not configured),
   * `private_client_not_limited` (first login start whose `request.ip` is a
   * loopback/private address — a directly connected proxy or a forwarded inner proxy hop;
   * not limited unless `limitPrivateClients` is set),
   * `unknown_client_not_limited` (first login start without a usable client address;
   * not limited), or
   * `forwarded_client_limited` (first 429 to a public peer sending forwarding headers
   * while `trustProxy` is not configured).
   */
  onLoginStartLimitWarning?(warning: LoginStartLimitWarning): void;
  onLoginOutcome?(
    providerId: string,
    outcome: 'success' | 'failure' | 'denied' | 'cancelled',
  ): void;
  onCallbackFailure?(providerId: string, category: string): void;
  onDiscoveryProbe?(providerId: string, available: boolean, durationMs: number): void;
  onResolverLatency?(kind: 'identity' | 'authorization', durationMs: number): void;
  onSessionEvent?(event: string): void;
  onAuditFailure?(): void;
}

export const noopAuthMetrics: AuthMetrics = {};
