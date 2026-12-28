import { PlumbusError } from '@plumbus/core/errors';

/** The key already holds different content. Files are never overwritten: use another key. */
export class ObjectExistsError extends PlumbusError {
  constructor(key: string) {
    super('conflict', 'This storage key already holds different content', { key });
    this.name = 'ObjectExistsError';
  }
}

export class ObjectNotFoundError extends PlumbusError {
  constructor(key: string) {
    super('notFound', 'No stored file has this key', { key });
    this.name = 'ObjectNotFoundError';
  }
}

export class ObjectTooLargeError extends PlumbusError {
  constructor(key: string, maxBytes: number) {
    super('validation', `The file is larger than ${maxBytes} bytes`, { key, maxBytes });
    this.name = 'ObjectTooLargeError';
  }
}

/** The content does not have the expected SHA-256 or size. */
export class ObjectChecksumError extends PlumbusError {
  constructor(key: string, expected: string, actual: string) {
    super('validation', 'The content does not match its SHA-256', { key, expected, actual });
    this.name = 'ObjectChecksumError';
  }
}

export class ObjectStorageError extends PlumbusError {
  constructor(message: string, metadata?: Record<string, unknown>) {
    super('internal', message, metadata);
    this.name = 'ObjectStorageError';
  }
}

export class InvalidObjectKeyError extends PlumbusError {
  constructor(key: string, reason: string) {
    super('validation', `Invalid storage key: ${reason}`, { key });
    this.name = 'InvalidObjectKeyError';
  }
}
