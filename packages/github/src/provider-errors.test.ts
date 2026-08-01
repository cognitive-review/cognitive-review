import { describe, expect, it } from 'vitest';

import {
  GitHubProviderError,
  toGitHubProviderError,
  type GitHubProviderErrorCode,
  type GitHubProviderErrorKind,
} from './index';

describe('Octokit provider error classification and redaction', () => {
  it.each([
    {
      label: 'authentication',
      providerError: { status: 401 },
      code: 'AUTHENTICATION_FAILED',
      kind: 'authentication',
      retryable: false,
    },
    {
      label: 'permission',
      providerError: { status: 403 },
      code: 'PERMISSION_OR_NOT_FOUND',
      kind: 'permission_or_not_found',
      retryable: false,
    },
    {
      label: 'hidden or missing resource',
      providerError: { status: 404 },
      code: 'PERMISSION_OR_NOT_FOUND',
      kind: 'permission_or_not_found',
      retryable: false,
    },
    {
      label: 'provider validation',
      providerError: { status: 422 },
      code: 'VALIDATION_FAILED',
      kind: 'validation',
      retryable: false,
    },
    {
      label: 'server failure',
      providerError: { status: 503 },
      code: 'TRANSIENT_FAILURE',
      kind: 'rate_limit_or_transient',
      retryable: true,
    },
    {
      label: 'network failure',
      providerError: { code: 'ECONNRESET' },
      code: 'TRANSIENT_FAILURE',
      kind: 'rate_limit_or_transient',
      retryable: true,
    },
  ] satisfies readonly {
    readonly label: string;
    readonly providerError: unknown;
    readonly code: GitHubProviderErrorCode;
    readonly kind: GitHubProviderErrorKind;
    readonly retryable: boolean;
  }[])('classifies $label', (testCase) => {
    const error = toGitHubProviderError(
      testCase.providerError,
      'create_check_run',
    );

    expect(error).toMatchObject({
      code: testCase.code,
      kind: testCase.kind,
      retryable: testCase.retryable,
      operation: 'create_check_run',
    });
  });

  it.each([
    {
      label: 'primary rate limit',
      providerError: {
        status: 403,
        response: {
          headers: { 'x-ratelimit-remaining': '0', 'retry-after': '45' },
        },
      },
      retryAfterSeconds: 45,
    },
    {
      label: 'secondary rate limit',
      providerError: {
        status: 403,
        message: 'You have exceeded a secondary rate limit',
      },
      retryAfterSeconds: null,
    },
    {
      label: 'too many requests',
      providerError: { status: 429 },
      retryAfterSeconds: null,
    },
  ])('classifies $label as retryable rate limiting', (testCase) => {
    const error = toGitHubProviderError(
      testCase.providerError,
      'list_pull_request_comments',
    );

    expect(error).toMatchObject({
      code: 'RATE_LIMITED',
      kind: 'rate_limit_or_transient',
      retryable: true,
      retryAfterSeconds: testCase.retryAfterSeconds,
    });
  });

  it('never exposes Octokit messages, authorization, tokens, or response bodies', () => {
    const providerError = {
      status: 401,
      message: 'Bad credentials: github_pat_synthetic_secret',
      request: {
        headers: { authorization: 'Bearer synthetic-installation-token' },
      },
      response: {
        status: 401,
        headers: {},
        data: {
          private_key: '-----BEGIN PRIVATE KEY-----synthetic',
          body_secret: 'synthetic-response-body',
        },
      },
    };

    const error = toGitHubProviderError(providerError, 'update_check_run');
    const serialized = JSON.stringify(error);
    const rendered = String(error);

    expect(serialized).not.toContain('github_pat_synthetic_secret');
    expect(serialized).not.toContain('synthetic-installation-token');
    expect(serialized).not.toContain('BEGIN PRIVATE KEY');
    expect(serialized).not.toContain('synthetic-response-body');
    expect(rendered).not.toContain('github_pat_synthetic_secret');
    expect('cause' in error).toBe(false);
  });

  it('preserves an already-safe typed provider error', () => {
    const original = new GitHubProviderError({
      code: 'TRANSIENT_FAILURE',
      kind: 'rate_limit_or_transient',
      operation: 'create_check_run',
      message: 'GitHub is temporarily unavailable; retry the request',
      retryable: true,
      status: 503,
      retryAfterSeconds: null,
    });

    expect(toGitHubProviderError(original, 'update_check_run')).toBe(original);
  });
});
