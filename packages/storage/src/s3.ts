import { setTimeout } from 'node:timers/promises';
import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
  type ServerSideEncryption,
} from '@aws-sdk/client-s3';
import { ObjectStorageError } from './errors.js';
import {
  type BackendObjectHead,
  type CreateObjectStorageOptions,
  createObjectStorage,
} from './store.js';
import type { ObjectStorage } from './types.js';

/** S3 accepts at most 5 GiB in one request, and only one request is atomic. */
const MAX_SINGLE_PUT_BYTES = 5 * 1024 ** 3;
const PUT_ATTEMPTS = 5;
/** Another upload of the key in progress, throttling, or a passing server error. */
const PASSING_STATUSES = new Set([408, 409, 429, 500, 502, 503, 504]);
const SHA256_METADATA = 'plumbus-sha256';
/** Canonical standard base64 for a 32-byte SHA-256 digest (rejects composite `-<parts>` suffixes). */
const SHA256_BASE64 = /^[A-Za-z0-9+/]{43}=$/;

function decodeVerifiedSha256Base64(value: string | undefined): string | undefined {
  if (value === undefined || !SHA256_BASE64.test(value)) return undefined;
  const bytes = Buffer.from(value, 'base64');
  if (bytes.byteLength !== 32 || bytes.toString('base64') !== value) return undefined;
  return bytes.toString('hex');
}

export interface S3ObjectStorageOptions extends CreateObjectStorageOptions {
  bucket: string;
  /** Put in front of every key, e.g. `documents/`. References do not contain it. */
  prefix?: string;
  /** A configured client. Otherwise one is made from the settings below. */
  client?: S3Client;
  region?: string;
  /** For S3-compatible services. */
  endpoint?: string;
  forcePathStyle?: boolean;
  /** Default: the AWS credential chain. */
  credentials?: S3ClientConfig['credentials'];
  /** Server-side encryption; the bucket's default applies when omitted. */
  serverSideEncryption?: ServerSideEncryption;
  kmsKeyId?: string;
}

function statusOf(error: unknown): number | undefined {
  return (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
}

function mayPass(error: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted) return false;
  const status = statusOf(error);
  // Without a status the connection failed. If the file was stored after all, the next attempt
  // finds it there.
  return status === undefined || PASSING_STATUSES.has(status);
}

/**
 * Storage on Amazon S3 or a compatible service that supports `If-None-Match: *` on uploads.
 * Each file is one conditional PUT: it appears whole or not at all, and never replaces
 * another. S3 checks its SHA-256 on arrival.
 *
 * No ACL is ever set, so files are as private as the bucket: keep S3 Block Public Access on.
 * Run {@link assertWriteOnce} once against a service other than Amazon S3; one that ignores the
 * condition would overwrite silently.
 */
export function createS3ObjectStorage(options: S3ObjectStorageOptions): ObjectStorage {
  if (!options.bucket) throw new ObjectStorageError('S3 storage needs a bucket');
  if (options.maxBytes !== undefined && options.maxBytes > MAX_SINGLE_PUT_BYTES) {
    throw new ObjectStorageError('S3 storage accepts files up to 5 GiB', {
      maxBytes: options.maxBytes,
    });
  }
  const client =
    options.client ??
    new S3Client({
      ...(options.region !== undefined ? { region: options.region } : {}),
      ...(options.endpoint !== undefined ? { endpoint: options.endpoint } : {}),
      ...(options.forcePathStyle !== undefined ? { forcePathStyle: options.forcePathStyle } : {}),
      ...(options.credentials !== undefined ? { credentials: options.credentials } : {}),
      // The SHA-256 below is sent explicitly; compatible services often lack the CRC default.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  const target = (key: string) => ({
    Bucket: options.bucket,
    Key: `${options.prefix ?? ''}${key}`,
  });

  return createObjectStorage(
    {
      async create(reference, content, signal) {
        for (let attempt = 1; ; attempt++) {
          // Opened for each attempt: a stream that was partly sent cannot be sent again.
          const body = content.open();
          try {
            await client.send(
              new PutObjectCommand({
                ...target(reference.key),
                Body: body,
                ContentLength: reference.size,
                ContentType: reference.contentType,
                ChecksumSHA256: Buffer.from(reference.sha256, 'hex').toString('base64'),
                Metadata: { [SHA256_METADATA]: reference.sha256 },
                IfNoneMatch: '*',
                ...(options.serverSideEncryption !== undefined
                  ? { ServerSideEncryption: options.serverSideEncryption }
                  : {}),
                ...(options.kmsKeyId !== undefined ? { SSEKMSKeyId: options.kmsKeyId } : {}),
              }),
              { abortSignal: signal },
            );
            return true;
          } catch (err) {
            if (statusOf(err) === 412) return false;
            if (attempt === PUT_ATTEMPTS || !mayPass(err, signal)) throw err;
          } finally {
            if (!(body instanceof Uint8Array)) body.destroy();
          }
          await setTimeout(50 * 2 ** attempt, undefined, { signal });
        }
      },

      async head(key): Promise<BackendObjectHead | null> {
        try {
          const found = await client.send(
            new HeadObjectCommand({ ...target(key), ChecksumMode: 'ENABLED' }),
          );
          // S3's own non-composite whole-object checksum, else mutable metadata recorded on upload.
          const isWholeObjectChecksum =
            found.ChecksumType === undefined || found.ChecksumType === 'FULL_OBJECT';
          const verifiedSha256 = isWholeObjectChecksum
            ? decodeVerifiedSha256Base64(found.ChecksumSHA256)
            : undefined;
          const contentLength = found.ContentLength;
          const hasValidSize =
            typeof contentLength === 'number' &&
            Number.isSafeInteger(contentLength) &&
            contentLength >= 0;
          const sha256 = verifiedSha256 ?? found.Metadata?.[SHA256_METADATA];
          if (sha256 === undefined) {
            throw new ObjectStorageError('The stored file has no SHA-256; it was not put here', {
              key,
            });
          }
          return {
            key,
            size: hasValidSize ? contentLength : 0,
            sha256,
            contentType: found.ContentType ?? 'application/octet-stream',
            checksumVerified: verifiedSha256 !== undefined && hasValidSize,
          };
        } catch (err) {
          if (statusOf(err) === 404) return null;
          throw err;
        }
      },

      async open(key, signal) {
        try {
          const found = await client.send(new GetObjectCommand(target(key)), {
            abortSignal: signal,
          });
          return (found.Body as AsyncIterable<Uint8Array> | undefined) ?? null;
        } catch (err) {
          if (statusOf(err) === 404) return null;
          throw err;
        }
      },
    },
    options,
  );
}
