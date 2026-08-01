import type { BackgroundJob } from './schema/index.js';

export interface GenerateQuizJobClaim {
  readonly jobId: string;
  readonly claimantId: string;
  readonly generation: number;
  readonly leaseExpiresAt: Date;
}

export interface GenerateQuizJobPayloadContext {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly baseSha: string;
  readonly headSha: string;
}

export interface GenerateQuizJobContext {
  readonly installationId: number;
  readonly repository: {
    readonly id: string;
    readonly githubRepositoryId: number;
    readonly owner: string;
    readonly name: string;
    readonly fullName: string;
    readonly defaultBranch: string | null;
    readonly isPrivate: boolean;
  };
  readonly pullRequest: {
    readonly githubPullRequestId: number;
    readonly number: number;
    readonly title: string;
    readonly body: string | null;
    readonly baseSha: string;
    readonly headSha: string;
    readonly isDraft: boolean;
  };
  readonly payload: GenerateQuizJobPayloadContext;
}

export interface ClaimNextGenerateQuizJobInput {
  readonly claimantId: string;
  readonly leaseDurationSeconds: number;
}

export type ClaimNextGenerateQuizJobOutcome =
  | {
      readonly kind: 'claimed';
      readonly mode: 'generate' | 'finalize_only';
      readonly job: BackgroundJob;
      readonly claim: GenerateQuizJobClaim;
      readonly context: GenerateQuizJobContext;
    }
  | { readonly kind: 'none_available' };

export interface CompleteGenerateQuizJobInput {
  readonly claim: GenerateQuizJobClaim;
  readonly quizId: string;
}

export type CompleteGenerateQuizJobOutcome =
  | { readonly kind: 'completed'; readonly job: BackgroundJob }
  | { readonly kind: 'superseded'; readonly job: BackgroundJob }
  | { readonly kind: 'claim_lost'; readonly job: BackgroundJob };

export interface RetryGenerateQuizJobInput {
  readonly claim: GenerateQuizJobClaim;
  readonly retryAfterSeconds: number;
  readonly safeErrorCode: string;
}

export type RetryGenerateQuizJobOutcome =
  | { readonly kind: 'retried'; readonly job: BackgroundJob }
  | { readonly kind: 'finalize_required'; readonly job: BackgroundJob }
  | { readonly kind: 'superseded'; readonly job: BackgroundJob }
  | { readonly kind: 'claim_lost'; readonly job: BackgroundJob };

export interface FailGenerateQuizJobInput {
  readonly claim: GenerateQuizJobClaim;
  readonly safeErrorCode: string;
}

export type FailGenerateQuizJobOutcome =
  | { readonly kind: 'failed'; readonly job: BackgroundJob }
  | { readonly kind: 'superseded'; readonly job: BackgroundJob }
  | { readonly kind: 'claim_lost'; readonly job: BackgroundJob };

export interface SupersedeGenerateQuizJobInput {
  readonly claim: GenerateQuizJobClaim;
  readonly safeErrorCode: string;
}

export type SupersedeGenerateQuizJobOutcome =
  | { readonly kind: 'superseded'; readonly job: BackgroundJob }
  | { readonly kind: 'claim_lost'; readonly job: BackgroundJob };

export interface GenerateQuizJobTestClock {
  now(): Date;
}

export interface GenerateQuizJobPersistence {
  claimNext(
    input: ClaimNextGenerateQuizJobInput,
  ): Promise<ClaimNextGenerateQuizJobOutcome>;

  complete(
    input: CompleteGenerateQuizJobInput,
  ): Promise<CompleteGenerateQuizJobOutcome>;

  retry(input: RetryGenerateQuizJobInput): Promise<RetryGenerateQuizJobOutcome>;

  fail(input: FailGenerateQuizJobInput): Promise<FailGenerateQuizJobOutcome>;

  supersede(
    input: SupersedeGenerateQuizJobInput,
  ): Promise<SupersedeGenerateQuizJobOutcome>;
}

export type GenerateQuizJobPersistenceErrorCode =
  | 'INVALID_INPUT'
  | 'JOB_NOT_FOUND'
  | 'QUIZ_NOT_FOUND'
  | 'QUIZ_NOT_READY'
  | 'QUIZ_CONTEXT_MISMATCH'
  | 'PERSISTENCE_CONFLICT';

export interface GenerateQuizJobValidationIssue {
  readonly path: string;
  readonly message: string;
}

export class GenerateQuizJobPersistenceError extends Error {
  readonly code: GenerateQuizJobPersistenceErrorCode;
  readonly issues: readonly GenerateQuizJobValidationIssue[];

  constructor(
    code: GenerateQuizJobPersistenceErrorCode,
    message: string,
    issues: readonly GenerateQuizJobValidationIssue[] = [],
  ) {
    super(message);
    this.name = 'GenerateQuizJobPersistenceError';
    this.code = code;
    this.issues = issues;
  }
}
