import type { GenerateQuizJobClaim } from './generate-quiz-jobs.types.js';
import type {
  BackgroundJob,
  GithubCheckRunDelivery,
  GithubCheckRunDeliveryPayload,
} from './schema/index.js';

export type EnqueueGithubCheckRunDeliveryPayload =
  | {
      readonly kind: 'action_required';
      readonly quizId: string;
      readonly detailsUrl: string;
    }
  | {
      readonly kind: 'failure';
      readonly failure: 'configuration' | 'quiz_generation';
      readonly detailsUrl: string;
      readonly safeErrorCode: string;
    };

export interface EnqueueGithubCheckRunDeliveryInput {
  readonly claim: GenerateQuizJobClaim;
  readonly payload: EnqueueGithubCheckRunDeliveryPayload;
}

export type EnqueueGithubCheckRunDeliveryOutcome =
  | {
      readonly kind: 'enqueued' | 'already_enqueued';
      readonly delivery: GithubCheckRunDelivery;
      readonly job: BackgroundJob;
    }
  | {
      readonly kind: 'delivery_in_flight';
      readonly delivery: GithubCheckRunDelivery;
      readonly job: BackgroundJob;
      readonly retryAt: Date;
    }
  | { readonly kind: 'superseded'; readonly job: BackgroundJob }
  | { readonly kind: 'claim_lost'; readonly job: BackgroundJob };

export interface GithubCheckRunDeliveryClaim {
  readonly deliveryId: string;
  readonly claimantId: string;
  readonly generation: number;
  readonly leaseExpiresAt: Date;
}

export interface ClaimNextGithubCheckRunDeliveryInput {
  readonly claimantId: string;
  readonly leaseDurationSeconds: number;
}

export interface GithubCheckRunDeliveryTarget {
  readonly installationId: number;
  readonly githubRepositoryId: number;
  readonly owner: string;
  readonly repository: string;
  readonly githubPullRequestId: number;
  readonly pullRequestNumber: number;
  readonly githubCheckRunId: number;
  readonly headSha: string;
}

export type ClaimNextGithubCheckRunDeliveryOutcome =
  | {
      readonly kind: 'claimed';
      readonly delivery: GithubCheckRunDelivery;
      readonly claim: GithubCheckRunDeliveryClaim;
      readonly target: GithubCheckRunDeliveryTarget;
      readonly payload: GithubCheckRunDeliveryPayload;
    }
  | { readonly kind: 'none_available' };

export interface FulfillGithubCheckRunDeliveryInput {
  readonly claim: GithubCheckRunDeliveryClaim;
}

export type FulfillGithubCheckRunDeliveryOutcome =
  | { readonly kind: 'fulfilled'; readonly delivery: GithubCheckRunDelivery }
  | {
      readonly kind: 'already_fulfilled';
      readonly delivery: GithubCheckRunDelivery;
    }
  | { readonly kind: 'superseded'; readonly delivery: GithubCheckRunDelivery }
  | { readonly kind: 'claim_lost'; readonly delivery: GithubCheckRunDelivery };

export interface RetryGithubCheckRunDeliveryInput {
  readonly claim: GithubCheckRunDeliveryClaim;
  readonly retryAfterSeconds: number;
  readonly safeErrorCode: string;
}

export type RetryGithubCheckRunDeliveryOutcome =
  | { readonly kind: 'retried'; readonly delivery: GithubCheckRunDelivery }
  | { readonly kind: 'failed'; readonly delivery: GithubCheckRunDelivery }
  | { readonly kind: 'superseded'; readonly delivery: GithubCheckRunDelivery }
  | { readonly kind: 'claim_lost'; readonly delivery: GithubCheckRunDelivery };

export interface FailGithubCheckRunDeliveryInput {
  readonly claim: GithubCheckRunDeliveryClaim;
  readonly safeErrorCode: string;
}

export type FailGithubCheckRunDeliveryOutcome =
  | { readonly kind: 'failed'; readonly delivery: GithubCheckRunDelivery }
  | { readonly kind: 'superseded'; readonly delivery: GithubCheckRunDelivery }
  | { readonly kind: 'claim_lost'; readonly delivery: GithubCheckRunDelivery };

export interface GithubCheckRunDeliveryOutboxPersistence {
  enqueue(value: unknown): Promise<EnqueueGithubCheckRunDeliveryOutcome>;

  claimNext(value: unknown): Promise<ClaimNextGithubCheckRunDeliveryOutcome>;

  fulfill(value: unknown): Promise<FulfillGithubCheckRunDeliveryOutcome>;

  retry(value: unknown): Promise<RetryGithubCheckRunDeliveryOutcome>;

  fail(value: unknown): Promise<FailGithubCheckRunDeliveryOutcome>;
}

export type GithubCheckRunDeliveryOutboxErrorCode =
  | 'INVALID_INPUT'
  | 'JOB_NOT_FOUND'
  | 'CHECK_RUN_NOT_FOUND'
  | 'QUIZ_NOT_FOUND'
  | 'QUIZ_CONTEXT_MISMATCH'
  | 'DELIVERY_NOT_FOUND'
  | 'DELIVERY_CONFLICT'
  | 'CHECK_RUN_CONFLICT'
  | 'PERSISTENCE_CONFLICT';

export interface GithubCheckRunDeliveryOutboxValidationIssue {
  readonly path: string;
  readonly message: string;
}

export class GithubCheckRunDeliveryOutboxError extends Error {
  constructor(
    readonly code: GithubCheckRunDeliveryOutboxErrorCode,
    message: string,
    readonly issues: readonly GithubCheckRunDeliveryOutboxValidationIssue[] = [],
  ) {
    super(message);
    this.name = 'GithubCheckRunDeliveryOutboxError';
  }
}
