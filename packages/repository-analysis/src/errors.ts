export type RepositoryAnalysisErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_LIMITS'
  | 'INVALID_REPOSITORY_CONFIG'
  | 'REPOSITORY_CONFIG_UNAVAILABLE'
  | 'CONTENT_FETCH_FAILED'
  | 'INVALID_CONTENT_RESPONSE'
  | 'PR_TOO_LARGE';

export interface RepositoryAnalysisIssue {
  readonly path: string;
  readonly message: string;
}

export class RepositoryAnalysisError extends Error {
  readonly code: RepositoryAnalysisErrorCode;
  readonly issues: readonly RepositoryAnalysisIssue[];

  constructor(
    code: RepositoryAnalysisErrorCode,
    message: string,
    issues: readonly RepositoryAnalysisIssue[] = [],
  ) {
    super(message);
    this.name = 'RepositoryAnalysisError';
    this.code = code;
    this.issues = Object.freeze(
      issues.map((issue) => Object.freeze({ ...issue })),
    );
  }
}

export type PullRequestSizeResource =
  'diff_characters' | 'files' | 'source_characters';

export class PullRequestTooLargeError extends RepositoryAnalysisError {
  readonly resource: PullRequestSizeResource;
  readonly actual: number;
  readonly limit: number;

  constructor(
    resource: PullRequestSizeResource,
    actual: number,
    limit: number,
  ) {
    super('PR_TOO_LARGE', 'Pull request exceeds repository analysis limits', [
      {
        path: resource,
        message: `received ${String(actual)} characters/items; limit is ${String(limit)}`,
      },
    ]);
    this.name = 'PullRequestTooLargeError';
    this.resource = resource;
    this.actual = actual;
    this.limit = limit;
  }
}
