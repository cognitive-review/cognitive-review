import { createHmac, timingSafeEqual } from 'node:crypto';

import { GitHubWebhookError } from './errors';

const SIGNATURE_PATTERN = /^sha256=[0-9a-f]{64}$/;

export interface VerifyGitHubWebhookSignatureInput {
  readonly rawBody: Uint8Array;
  readonly secret: string;
  readonly signature: unknown;
}

export function verifyGitHubWebhookSignature({
  rawBody,
  secret,
  signature,
}: VerifyGitHubWebhookSignatureInput): void {
  if (secret.length === 0) {
    throw new GitHubWebhookError(
      'MISSING_WEBHOOK_SECRET',
      'A non-empty GitHub webhook secret is required',
    );
  }

  if (signature === undefined || signature === null) {
    throw new GitHubWebhookError(
      'MISSING_SIGNATURE',
      'The X-Hub-Signature-256 header is required',
    );
  }

  if (typeof signature !== 'string' || !SIGNATURE_PATTERN.test(signature)) {
    throw new GitHubWebhookError(
      'MALFORMED_SIGNATURE',
      'The X-Hub-Signature-256 header must use sha256 followed by a 64-character lowercase hexadecimal digest',
    );
  }

  const expectedDigest = createHmac('sha256', secret).update(rawBody).digest();
  const receivedDigest = Buffer.from(signature.slice('sha256='.length), 'hex');

  if (!timingSafeEqual(expectedDigest, receivedDigest)) {
    throw new GitHubWebhookError(
      'SIGNATURE_MISMATCH',
      'The GitHub webhook signature does not match the raw request body',
    );
  }
}
