import type { z } from 'zod';

export type GitHubProviderErrorKind =
  | 'authentication'
  | 'permission_or_not_found'
  | 'rate_limit_or_transient'
  | 'validation';

export type GitHubProviderErrorCode =
  | 'AUTHENTICATION_FAILED'
  | 'PERMISSION_OR_NOT_FOUND'
  | 'RATE_LIMITED'
  | 'TRANSIENT_FAILURE'
  | 'VALIDATION_FAILED'
  | 'INVALID_PROVIDER_RESPONSE';

export type GitHubProviderOperation =
  | 'create_installation_client'
  | 'get_pull_request_diff'
  | 'list_pull_request_files'
  | 'load_repository_file'
  | 'load_repository_configuration'
  | 'reconcile_check_run'
  | 'create_check_run'
  | 'update_check_run'
  | 'get_pull_request_comment'
  | 'list_pull_request_comments'
  | 'create_pull_request_comment'
  | 'update_pull_request_comment';

export interface GitHubProviderValidationIssue {
  readonly path: string;
  readonly message: string;
}

interface GitHubProviderErrorOptions {
  readonly code: GitHubProviderErrorCode;
  readonly kind: GitHubProviderErrorKind;
  readonly operation: GitHubProviderOperation;
  readonly message: string;
  readonly retryable: boolean;
  readonly status: number | null;
  readonly retryAfterSeconds: number | null;
  readonly issues?: readonly GitHubProviderValidationIssue[];
}

export class GitHubProviderError extends Error {
  override readonly name = 'GitHubProviderError';
  readonly code: GitHubProviderErrorCode;
  readonly kind: GitHubProviderErrorKind;
  readonly operation: GitHubProviderOperation;
  readonly retryable: boolean;
  readonly status: number | null;
  readonly retryAfterSeconds: number | null;
  readonly issues: readonly GitHubProviderValidationIssue[];

  constructor(options: GitHubProviderErrorOptions) {
    super(options.message);
    this.code = options.code;
    this.kind = options.kind;
    this.operation = options.operation;
    this.retryable = options.retryable;
    this.status = options.status;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.issues = Object.freeze(
      (options.issues ?? []).map((issue) => Object.freeze({ ...issue })),
    );
  }

  toJSON(): {
    readonly name: string;
    readonly code: GitHubProviderErrorCode;
    readonly kind: GitHubProviderErrorKind;
    readonly operation: GitHubProviderOperation;
    readonly message: string;
    readonly retryable: boolean;
    readonly status: number | null;
    readonly retryAfterSeconds: number | null;
    readonly issues: readonly GitHubProviderValidationIssue[];
  } {
    return {
      name: this.name,
      code: this.code,
      kind: this.kind,
      operation: this.operation,
      message: this.message,
      retryable: this.retryable,
      status: this.status,
      retryAfterSeconds: this.retryAfterSeconds,
      issues: this.issues,
    };
  }
}

type UnknownRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function recordAt(record: UnknownRecord, key: string): UnknownRecord | null {
  const value = record[key];
  return isRecord(value) ? value : null;
}

function safeStatus(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 100 &&
    value <= 599
    ? value
    : null;
}

function statusFrom(error: unknown): number | null {
  if (!isRecord(error)) {
    return null;
  }

  return (
    safeStatus(error['status']) ??
    safeStatus(recordAt(error, 'response')?.['status'])
  );
}

function headersFrom(error: unknown): UnknownRecord | null {
  if (!isRecord(error)) {
    return null;
  }

  return recordAt(recordAt(error, 'response') ?? {}, 'headers');
}

function headerValue(
  headers: UnknownRecord | null,
  expectedName: string,
): unknown {
  if (headers === null) {
    return undefined;
  }

  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === expectedName) {
      return value;
    }
  }

  return undefined;
}

function retryAfterSecondsFrom(headers: UnknownRecord | null): number | null {
  const value = headerValue(headers, 'retry-after');
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value)
        ? Number(value)
        : Number.NaN;

  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 86_400
    ? parsed
    : null;
}

function isRateLimitError(
  error: unknown,
  status: number | null,
  headers: UnknownRecord | null,
): boolean {
  if (status === 429) {
    return true;
  }

  if (status !== 403) {
    return false;
  }

  const remaining = headerValue(headers, 'x-ratelimit-remaining');
  const message =
    isRecord(error) && typeof error['message'] === 'string'
      ? error['message']
      : '';
  return (
    remaining === '0' ||
    remaining === 0 ||
    headerValue(headers, 'retry-after') !== undefined ||
    /(?:secondary |abuse )?rate limit/i.test(message)
  );
}

export function toGitHubProviderError(
  error: unknown,
  operation: GitHubProviderOperation,
): GitHubProviderError {
  if (error instanceof GitHubProviderError) {
    return error;
  }

  const status = statusFrom(error);
  const headers = headersFrom(error);
  const retryAfterSeconds = retryAfterSecondsFrom(headers);

  if (status === 401) {
    return new GitHubProviderError({
      code: 'AUTHENTICATION_FAILED',
      kind: 'authentication',
      operation,
      message:
        'GitHub rejected the App or installation credentials; verify the App ID, private key, and installation state',
      retryable: false,
      status,
      retryAfterSeconds: null,
    });
  }

  if (isRateLimitError(error, status, headers)) {
    return new GitHubProviderError({
      code: 'RATE_LIMITED',
      kind: 'rate_limit_or_transient',
      operation,
      message:
        'GitHub rate-limited the request; retry after the provider limit resets',
      retryable: true,
      status,
      retryAfterSeconds,
    });
  }

  if (status === 403 || status === 404) {
    return new GitHubProviderError({
      code: 'PERMISSION_OR_NOT_FOUND',
      kind: 'permission_or_not_found',
      operation,
      message:
        'GitHub denied access or could not find the installation resource; verify repository access and App permissions',
      retryable: false,
      status,
      retryAfterSeconds: null,
    });
  }

  if (status === 400 || status === 405 || status === 410 || status === 422) {
    return new GitHubProviderError({
      code: 'VALIDATION_FAILED',
      kind: 'validation',
      operation,
      message:
        'GitHub rejected the outbound request; verify the resource identity and requested state',
      retryable: false,
      status,
      retryAfterSeconds: null,
    });
  }

  return new GitHubProviderError({
    code: 'TRANSIENT_FAILURE',
    kind: 'rate_limit_or_transient',
    operation,
    message: 'GitHub is temporarily unavailable; retry the request',
    retryable: true,
    status,
    retryAfterSeconds,
  });
}

export function validationErrorFromZod(
  operation: GitHubProviderOperation,
  error: z.ZodError,
): GitHubProviderError {
  return new GitHubProviderError({
    code: 'VALIDATION_FAILED',
    kind: 'validation',
    operation,
    message: 'The GitHub operation input is invalid',
    retryable: false,
    status: null,
    retryAfterSeconds: null,
    issues: error.issues.map((issue) => ({
      path:
        issue.path.length === 0 ? '<root>' : issue.path.map(String).join('.'),
      message: issue.message,
    })),
  });
}

export function invalidProviderResponse(
  operation: GitHubProviderOperation,
  issues: readonly GitHubProviderValidationIssue[],
): GitHubProviderError {
  return new GitHubProviderError({
    code: 'INVALID_PROVIDER_RESPONSE',
    kind: 'validation',
    operation,
    message: 'GitHub returned an invalid response for the requested operation',
    retryable: false,
    status: null,
    retryAfterSeconds: null,
    issues,
  });
}
