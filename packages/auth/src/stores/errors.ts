export const AuthStoreErrorCode = {
  SessionCapacity: 'auth_session_store_capacity',
} as const;

export type AuthStoreErrorCode = (typeof AuthStoreErrorCode)[keyof typeof AuthStoreErrorCode];

/**
 * Raised by a store that is full and cannot make room without discarding another
 * user's (or another application's) live record. The new write fails closed; existing
 * records are never evicted to admit it.
 */
export class AuthStoreCapacityError extends Error {
  readonly code: AuthStoreErrorCode;
  readonly maxEntries: number;

  constructor(code: AuthStoreErrorCode, maxEntries: number) {
    super(`Auth store capacity reached (maxEntries=${maxEntries})`);
    this.name = 'AuthStoreCapacityError';
    this.code = code;
    this.maxEntries = maxEntries;
  }
}

export function isAuthStoreCapacityError(error: unknown): error is AuthStoreCapacityError {
  return error instanceof AuthStoreCapacityError;
}
