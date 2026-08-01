import type { z } from 'zod';

export type GitHubWebhookErrorCode =
  | 'MISSING_WEBHOOK_SECRET'
  | 'MISSING_SIGNATURE'
  | 'MALFORMED_SIGNATURE'
  | 'SIGNATURE_MISMATCH'
  | 'MISSING_DELIVERY_ID'
  | 'MALFORMED_DELIVERY_ID'
  | 'MISSING_EVENT_NAME'
  | 'MALFORMED_EVENT_NAME'
  | 'MALFORMED_JSON'
  | 'INVALID_PAYLOAD';

export type GitHubWebhookErrorKind =
  'configuration' | 'authentication' | 'headers' | 'payload';

export interface GitHubWebhookValidationIssue {
  readonly path: string;
  readonly message: string;
}

const errorKindByCode: Readonly<
  Record<GitHubWebhookErrorCode, GitHubWebhookErrorKind>
> = {
  MISSING_WEBHOOK_SECRET: 'configuration',
  MISSING_SIGNATURE: 'authentication',
  MALFORMED_SIGNATURE: 'authentication',
  SIGNATURE_MISMATCH: 'authentication',
  MISSING_DELIVERY_ID: 'headers',
  MALFORMED_DELIVERY_ID: 'headers',
  MISSING_EVENT_NAME: 'headers',
  MALFORMED_EVENT_NAME: 'headers',
  MALFORMED_JSON: 'payload',
  INVALID_PAYLOAD: 'payload',
};

export class GitHubWebhookError extends Error {
  override readonly name = 'GitHubWebhookError';
  readonly kind: GitHubWebhookErrorKind;
  readonly issues: readonly GitHubWebhookValidationIssue[];

  constructor(
    readonly code: GitHubWebhookErrorCode,
    message: string,
    issues: readonly GitHubWebhookValidationIssue[] = [],
  ) {
    super(message);
    this.kind = errorKindByCode[code];
    this.issues = Object.freeze(
      issues.map((issue) => Object.freeze({ ...issue })),
    );
  }

  toJSON(): {
    readonly name: string;
    readonly code: GitHubWebhookErrorCode;
    readonly kind: GitHubWebhookErrorKind;
    readonly message: string;
    readonly issues: readonly GitHubWebhookValidationIssue[];
  } {
    return {
      name: this.name,
      code: this.code,
      kind: this.kind,
      message: this.message,
      issues: this.issues,
    };
  }
}

export function issuesFromZodError(
  error: z.ZodError,
): GitHubWebhookValidationIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.length === 0 ? '<root>' : issue.path.map(String).join('.'),
    message: issue.message,
  }));
}
