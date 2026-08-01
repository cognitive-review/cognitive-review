import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ClaimNextGithubCheckRunDeliveryOutcome } from '@cognitive-review/database';
import { GitHubProviderError } from '@cognitive-review/github';

import {
  QUIZ_CHECK_RUN_DELIVERY_CLIENT_FACTORY,
  QUIZ_CHECK_RUN_DELIVERY_OPTIONS,
  QUIZ_CHECK_RUN_DELIVERY_PERSISTENCE,
  type QuizCheckRunDeliveryBatchDispatcher,
  type QuizCheckRunDeliveryClientFactoryPort,
  type QuizCheckRunDeliveryOptions,
  type QuizCheckRunDeliveryPersistencePort,
} from './quiz-check-run-delivery-dispatcher.ports';

const BASE_RETRY_DELAY_SECONDS = 5;
const MAX_RETRY_DELAY_SECONDS = 24 * 60 * 60;
const UNEXPECTED_PROVIDER_ERROR_CODE = 'UNEXPECTED_GITHUB_PROVIDER_ERROR';

type ClaimedDelivery = Extract<
  ClaimNextGithubCheckRunDeliveryOutcome,
  { readonly kind: 'claimed' }
>;

export function quizCheckRunDeliveryRetryDelaySeconds(
  generation: number,
  providerRetryAfterSeconds: number | null,
): number {
  const exponent = Math.max(0, Math.min(generation - 1, 30));
  const exponentialDelay = Math.min(
    BASE_RETRY_DELAY_SECONDS * 2 ** exponent,
    5 * 60,
  );
  const providerDelay =
    providerRetryAfterSeconds === null ||
    !Number.isFinite(providerRetryAfterSeconds)
      ? 0
      : Math.min(
          Math.max(0, Math.ceil(providerRetryAfterSeconds)),
          MAX_RETRY_DELAY_SECONDS,
        );
  return Math.max(exponentialDelay, providerDelay);
}

@Injectable()
export class QuizCheckRunDeliveryDispatcherService implements QuizCheckRunDeliveryBatchDispatcher {
  private readonly logger = new Logger(
    QuizCheckRunDeliveryDispatcherService.name,
  );

  constructor(
    @Inject(QUIZ_CHECK_RUN_DELIVERY_PERSISTENCE)
    private readonly persistence: QuizCheckRunDeliveryPersistencePort,
    @Inject(QUIZ_CHECK_RUN_DELIVERY_CLIENT_FACTORY)
    private readonly clientFactory: QuizCheckRunDeliveryClientFactoryPort,
    @Inject(QUIZ_CHECK_RUN_DELIVERY_OPTIONS)
    private readonly options: QuizCheckRunDeliveryOptions,
  ) {}

  async dispatchBatch(): Promise<number> {
    let claimedCount = 0;

    while (claimedCount < this.options.maxBatchSize) {
      let next: ClaimNextGithubCheckRunDeliveryOutcome;
      try {
        next = await this.persistence.claimNext({
          claimantId: this.options.claimantId,
          leaseDurationSeconds: this.options.leaseDurationSeconds,
        });
      } catch {
        this.logPersistenceFailure('claim', null);
        return claimedCount;
      }

      if (next.kind === 'none_available') {
        return claimedCount;
      }

      claimedCount += 1;
      try {
        await this.dispatchClaim(next);
      } catch {
        // A persistence outage leaves the fenced delivery reclaimable after
        // its lease. Continue so an unrelated delivery is not starved.
        this.logPersistenceFailure('persist_outcome', next.delivery.id);
      }
    }

    return claimedCount;
  }

  private async dispatchClaim(claimed: ClaimedDelivery): Promise<void> {
    try {
      const client = await this.clientFactory.forInstallation(
        claimed.target.installationId,
      );
      const common = {
        target: {
          repositoryId: claimed.target.githubRepositoryId,
          owner: claimed.target.owner,
          repository: claimed.target.repository,
          pullRequestId: claimed.target.githubPullRequestId,
          pullRequestNumber: claimed.target.pullRequestNumber,
          headSha: claimed.target.headSha,
        },
        checkRunId: claimed.target.githubCheckRunId,
        detailsUrl: claimed.payload.detailsUrl,
      } as const;

      if (claimed.payload.kind === 'action_required') {
        await client.updateCheckRun({
          ...common,
          state: 'action_required',
          questionCount: claimed.payload.questionCount,
          passingScore: claimed.payload.passingScore,
          passedReviewers: [],
        });
      } else {
        await client.updateCheckRun({
          ...common,
          state: 'failure',
          failure: claimed.payload.failure,
        });
      }
    } catch (error: unknown) {
      await this.recordProviderFailure(claimed, error);
      return;
    }

    const outcome = await this.persistence.fulfill({ claim: claimed.claim });
    this.logOutcome(claimed.delivery.id, 'fulfill', outcome.kind, null);
  }

  private async recordProviderFailure(
    claimed: ClaimedDelivery,
    error: unknown,
  ): Promise<void> {
    const safeErrorCode =
      error instanceof GitHubProviderError
        ? error.code
        : UNEXPECTED_PROVIDER_ERROR_CODE;

    if (!(error instanceof GitHubProviderError) || error.retryable) {
      const retryAfterSeconds = quizCheckRunDeliveryRetryDelaySeconds(
        claimed.claim.generation,
        error instanceof GitHubProviderError ? error.retryAfterSeconds : null,
      );
      const outcome = await this.persistence.retry({
        claim: claimed.claim,
        retryAfterSeconds,
        safeErrorCode,
      });
      this.logOutcome(
        claimed.delivery.id,
        'retry',
        outcome.kind,
        safeErrorCode,
        retryAfterSeconds,
      );
      return;
    }

    const outcome = await this.persistence.fail({
      claim: claimed.claim,
      safeErrorCode,
    });
    this.logOutcome(claimed.delivery.id, 'fail', outcome.kind, safeErrorCode);
  }

  private logOutcome(
    deliveryId: string,
    operation: 'fail' | 'fulfill' | 'retry',
    outcome: string,
    safeErrorCode: string | null,
    retryAfterSeconds?: number,
  ): void {
    const metadata = {
      event: 'quiz.check_run.delivery.outcome',
      deliveryId,
      operation,
      outcome,
      ...(safeErrorCode === null ? {} : { safeErrorCode }),
      ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    };
    if (outcome === 'fulfilled' || outcome === 'already_fulfilled') {
      this.logger.log('Quiz Check Run delivery outcome recorded', metadata);
      return;
    }
    this.logger.warn('Quiz Check Run delivery outcome recorded', metadata);
  }

  private logPersistenceFailure(
    stage: 'claim' | 'persist_outcome',
    deliveryId: string | null,
  ): void {
    this.logger.error('Quiz Check Run delivery persistence failed', {
      event: 'quiz.check_run.delivery.persistence_failed',
      stage,
      ...(deliveryId === null ? {} : { deliveryId }),
    });
  }
}
