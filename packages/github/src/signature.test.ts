import { describe, expect, it } from 'vitest';

import { GitHubWebhookError } from './errors';
import { verifyGitHubWebhookSignature } from './signature';

const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);

function captureWebhookError(callback: () => void): GitHubWebhookError {
  try {
    callback();
  } catch (error: unknown) {
    if (error instanceof GitHubWebhookError) {
      return error;
    }

    throw error;
  }

  throw new Error('Expected a GitHubWebhookError');
}

describe('GitHub webhook signature verification', () => {
  it('accepts GitHub’s documented SHA-256 test vector', () => {
    expect(() => {
      verifyGitHubWebhookSignature({
        rawBody: utf8('Hello, World!'),
        secret: "It's a Secret to Everybody",
        signature:
          'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17',
      });
    }).not.toThrow();
  });

  it('requires a configured webhook secret', () => {
    const error = captureWebhookError(() => {
      verifyGitHubWebhookSignature({
        rawBody: utf8('{}'),
        secret: '',
        signature: `sha256=${'0'.repeat(64)}`,
      });
    });

    expect(error).toMatchObject({
      code: 'MISSING_WEBHOOK_SECRET',
      kind: 'configuration',
    });
  });

  it('rejects a missing signature with an actionable authentication error', () => {
    const error = captureWebhookError(() => {
      verifyGitHubWebhookSignature({
        rawBody: utf8('{}'),
        secret: 'synthetic-secret',
        signature: undefined,
      });
    });

    expect(error).toMatchObject({
      code: 'MISSING_SIGNATURE',
      kind: 'authentication',
    });
    expect(error.message).toContain('X-Hub-Signature-256');
  });

  it.each([
    'sha1=757107ea0eb2509fc211221c8517b9e676cce6550',
    'sha256=abcd',
    `sha256=${'A'.repeat(64)}`,
    'not-a-signature',
    ['sha256=duplicate', 'sha256=duplicate'],
  ])('rejects a malformed signature header', (signature) => {
    const error = captureWebhookError(() => {
      verifyGitHubWebhookSignature({
        rawBody: utf8('{}'),
        secret: 'synthetic-secret',
        signature,
      });
    });

    expect(error.code).toBe('MALFORMED_SIGNATURE');
  });

  it('rejects a validly shaped but mismatched digest', () => {
    const error = captureWebhookError(() => {
      verifyGitHubWebhookSignature({
        rawBody: utf8('{}'),
        secret: 'synthetic-secret',
        signature: `sha256=${'0'.repeat(64)}`,
      });
    });

    expect(error.code).toBe('SIGNATURE_MISMATCH');
  });

  it('binds the signature to the exact raw request bytes', () => {
    const signature =
      'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17';

    const error = captureWebhookError(() => {
      verifyGitHubWebhookSignature({
        rawBody: utf8('Hello, World!\n'),
        secret: "It's a Secret to Everybody",
        signature,
      });
    });

    expect(error.code).toBe('SIGNATURE_MISMATCH');
  });
});
