import { Inject, Injectable, Logger } from '@nestjs/common';
import { GitHubProviderError } from '@cognitive-review/github';

import {
  GITHUB_CHECK_RUN_DISPATCHER_OPTIONS,
  GITHUB_CHECK_RUN_INTENT_PERSISTENCE,
  GITHUB_INSTALLATION_CLIENT_FACTORY,
  type ClaimedGithubCheckRunIntent,
  type AbandonGithubCheckRunIntentOutcome,
  type GithubCheckRunDispatcherOptions,
  type GithubCheckRunIntentDispatchPersistence,
  type GithubInstallationClientFactoryPort,
  type RetryGithubCheckRunIntentOutcome,
} from './github-check-run-dispatcher.ports';

const BASE_RETRY_DELAY_SECONDS = 5;
const MAX_EXPONENTIAL_RETRY_DELAY_SECONDS = 5 * 60;
const UNEXPECTED_PROVIDER_ERROR_CODE = 'UNEXPECTED_GITHUB_PROVIDER_ERROR';

export function githubCheckRunRetryDelaySeconds(
  generation: number,
  providerRetryAfterSeconds: number | null,
): number {
  const exponent = Math.max(0, Math.min(generation - 1, 30));
  const exponentialDelay = Math.min(
    BASE_RETRY_DELAY_SECONDS * 2 ** exponent,
    MAX_EXPONENTIAL_RETRY_DELAY_SECONDS,
  );

  return Math.max(providerRetryAfterSeconds ?? 0, exponentialDelay);
}

@Injectable()
export class GithubCheckRunDispatcherService {
  private readonly logger = new Logger(GithubCheckRunDispatcherService.name);

  constructor(
    @Inject(GITHUB_CHECK_RUN_INTENT_PERSISTENCE)
    private readonly persistence: GithubCheckRunIntentDispatchPersistence,
    @Inject(GITHUB_INSTALLATION_CLIENT_FACTORY)
    private readonly clientFactory: GithubInstallationClientFactoryPort,
    @Inject(GITHUB_CHECK_RUN_DISPATCHER_OPTIONS)
    private readonly options: GithubCheckRunDispatcherOptions,
  ) {}

  async dispatchBatch(): Promise<number> {
    let claimedCount = 0;

    while (claimedCount < this.options.maxBatchSize) {
      let next: Awaited<
        ReturnType<GithubCheckRunIntentDispatchPersistence['claimNext']>
      >;
      try {
        next = await this.persistence.claimNext({
          claimantId: this.options.claimantId,
          leaseDurationSeconds: this.options.leaseDurationSeconds,
        });
      } catch {
        this.logOperationalFailure('claim', null);
        return claimedCount;
      }

      if (next.kind === 'none_available') {
        return claimedCount;
      }

      claimedCount += 1;
      try {
        await this.dispatchClaim(next);
      } catch {
        this.logOperationalFailure('persist_outcome', next.intent.externalId);
        return claimedCount;
      }
    }

    return claimedCount;
  }

  private async dispatchClaim(
    claimed: ClaimedGithubCheckRunIntent,
  ): Promise<void> {
    let githubCheckRunId: number;
    let disposition: 'created' | 'reconciled' | 'updated';

    try {
      const client = await this.clientFactory.forInstallation(
        claimed.installationId,
      );
      const reference = await client.createCheckRun({
        target: claimed.target,
        detailsUrl: this.options.detailsUrl,
      });
      githubCheckRunId = reference.checkRunId;
      disposition = reference.disposition;
    } catch (error: unknown) {
      await this.recordProviderFailure(claimed, error);
      return;
    }

    const outcome = await this.persistence.fulfill({
      claim: claimed.claim,
      githubCheckRunId,
      detailsUrl: this.options.detailsUrl,
    });
    if (outcome.kind === 'claim_lost') {
      this.logClaimLost('fulfill', claimed.intent.externalId);
      return;
    }

    this.logger.log('GitHub Check Run intent fulfilled', {
      event: 'github.check_run.dispatch.fulfilled',
      externalId: claimed.intent.externalId,
      githubCheckRunId,
      providerDisposition: disposition,
      persistenceDisposition: outcome.kind,
    });
  }

  private async recordProviderFailure(
    claimed: ClaimedGithubCheckRunIntent,
    error: unknown,
  ): Promise<void> {
    if (error instanceof GitHubProviderError && error.retryable) {
      const retryAfterSeconds = githubCheckRunRetryDelaySeconds(
        claimed.claim.generation,
        error.retryAfterSeconds,
      );
      const outcome = await this.persistence.retry({
        claim: claimed.claim,
        retryAfterSeconds,
        safeErrorCode: error.code,
      });
      this.logFailureOutcome(
        'retry',
        claimed.intent.externalId,
        error.code,
        outcome,
        retryAfterSeconds,
      );
      return;
    }

    const errorCode =
      error instanceof GitHubProviderError
        ? error.code
        : UNEXPECTED_PROVIDER_ERROR_CODE;
    const outcome = await this.persistence.abandon({
      claim: claimed.claim,
      safeErrorCode: errorCode,
    });
    this.logFailureOutcome(
      'abandon',
      claimed.intent.externalId,
      errorCode,
      outcome,
      null,
    );
  }

  private logFailureOutcome(
    action: 'abandon' | 'retry',
    externalId: string,
    errorCode: string,
    outcome:
      AbandonGithubCheckRunIntentOutcome | RetryGithubCheckRunIntentOutcome,
    retryAfterSeconds: number | null,
  ): void {
    if (outcome.kind === 'claim_lost') {
      this.logClaimLost(action, externalId);
      return;
    }

    this.logger.warn('GitHub Check Run provider failure recorded', {
      event: `github.check_run.dispatch.${action}`,
      externalId,
      errorCode,
      persistenceDisposition: outcome.kind,
      ...(retryAfterSeconds === null ? {} : { retryAfterSeconds }),
    });
  }

  private logClaimLost(operation: string, externalId: string): void {
    this.logger.warn('GitHub Check Run intent claim was lost', {
      event: 'github.check_run.dispatch.claim_lost',
      externalId,
      operation,
    });
  }

  private logOperationalFailure(
    stage: 'claim' | 'persist_outcome',
    externalId: string | null,
  ): void {
    this.logger.error('GitHub Check Run dispatcher persistence failed', {
      event: 'github.check_run.dispatch.persistence_failed',
      stage,
      ...(externalId === null ? {} : { externalId }),
    });
  }
}
