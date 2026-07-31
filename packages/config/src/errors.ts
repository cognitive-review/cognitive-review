import type { z } from 'zod';

export type ConfigurationErrorCode =
  | 'INVALID_RUNTIME_CONFIGURATION'
  | 'INVALID_COGNITIVE_REVIEW_CONFIGURATION'
  | 'INVALID_REPOSITORY_ANALYSIS_LIMITS';

export interface ConfigurationIssue {
  readonly path: string;
  readonly message: string;
}

export type ConfigurationParseResult<T, E extends ConfigurationError> =
  | { readonly success: true; readonly data: T }
  | { readonly success: false; readonly error: E };

export abstract class ConfigurationError extends Error {
  abstract readonly code: ConfigurationErrorCode;
  readonly issues: readonly ConfigurationIssue[];

  protected constructor(
    summary: string,
    issues: readonly ConfigurationIssue[],
  ) {
    const safeIssues = issues.map((issue) => Object.freeze({ ...issue }));
    const details = safeIssues
      .map((issue) => `[${issue.path}] ${issue.message}`)
      .join('; ');

    super(details.length > 0 ? `${summary}: ${details}` : summary);
    this.issues = Object.freeze(safeIssues);
  }

  toJSON(): {
    readonly name: string;
    readonly code: ConfigurationErrorCode;
    readonly message: string;
    readonly issues: readonly ConfigurationIssue[];
  } {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      issues: this.issues,
    };
  }
}

export class RuntimeConfigurationError extends ConfigurationError {
  override readonly name = 'RuntimeConfigurationError';
  readonly code = 'INVALID_RUNTIME_CONFIGURATION' as const;

  constructor(issues: readonly ConfigurationIssue[]) {
    super('Invalid runtime configuration', issues);
  }
}

export class CognitiveReviewConfigurationError extends ConfigurationError {
  override readonly name = 'CognitiveReviewConfigurationError';
  readonly code = 'INVALID_COGNITIVE_REVIEW_CONFIGURATION' as const;

  constructor(issues: readonly ConfigurationIssue[]) {
    super('Invalid .cognitive-review.yml configuration', issues);
  }
}

export class RepositoryAnalysisLimitsError extends ConfigurationError {
  override readonly name = 'RepositoryAnalysisLimitsError';
  readonly code = 'INVALID_REPOSITORY_ANALYSIS_LIMITS' as const;

  constructor(issues: readonly ConfigurationIssue[]) {
    super('Invalid repository analysis limits', issues);
  }
}

export function issuesFromZodError(error: z.ZodError): ConfigurationIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.length === 0 ? '<root>' : issue.path.map(String).join('.'),
    message: issue.message,
  }));
}
