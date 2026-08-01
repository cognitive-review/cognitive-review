import type {
  GitHubInstallationClientFactory,
  GitHubPullRequestTarget,
} from '@cognitive-review/github';

export const GITHUB_CHECK_RUN_INTENT_PERSISTENCE = Symbol(
  'GITHUB_CHECK_RUN_INTENT_PERSISTENCE',
);
export const GITHUB_INSTALLATION_CLIENT_FACTORY = Symbol(
  'GITHUB_INSTALLATION_CLIENT_FACTORY',
);
export const GITHUB_CHECK_RUN_DISPATCHER_OPTIONS = Symbol(
  'GITHUB_CHECK_RUN_DISPATCHER_OPTIONS',
);
export const GITHUB_CHECK_RUN_BATCH_DISPATCHER = Symbol(
  'GITHUB_CHECK_RUN_BATCH_DISPATCHER',
);

export interface GithubCheckRunIntentClaim {
  readonly externalId: string;
  readonly claimantId: string;
  readonly generation: number;
  readonly leaseExpiresAt: Date;
}

export interface ClaimedGithubCheckRunIntent {
  readonly intent: {
    readonly externalId: string;
  };
  readonly claim: GithubCheckRunIntentClaim;
  readonly installationId: number;
  readonly target: GitHubPullRequestTarget;
}

export type ClaimNextGithubCheckRunIntentOutcome =
  | { readonly kind: 'none_available' }
  | ({ readonly kind: 'claimed' } & ClaimedGithubCheckRunIntent);

export type FulfillGithubCheckRunIntentOutcome =
  | { readonly kind: 'fulfilled' | 'already_fulfilled' }
  | { readonly kind: 'claim_lost' };

export type RetryGithubCheckRunIntentOutcome =
  { readonly kind: 'retried' | 'abandoned' } | { readonly kind: 'claim_lost' };

export type AbandonGithubCheckRunIntentOutcome =
  { readonly kind: 'abandoned' } | { readonly kind: 'claim_lost' };

export interface GithubCheckRunIntentDispatchPersistence {
  claimNext(input: {
    readonly claimantId: string;
    readonly leaseDurationSeconds: number;
  }): Promise<ClaimNextGithubCheckRunIntentOutcome>;

  fulfill(input: {
    readonly claim: GithubCheckRunIntentClaim;
    readonly githubCheckRunId: number;
    readonly detailsUrl: string;
  }): Promise<FulfillGithubCheckRunIntentOutcome>;

  retry(input: {
    readonly claim: GithubCheckRunIntentClaim;
    readonly retryAfterSeconds: number;
    readonly safeErrorCode: string;
  }): Promise<RetryGithubCheckRunIntentOutcome>;

  abandon(input: {
    readonly claim: GithubCheckRunIntentClaim;
    readonly safeErrorCode: string;
  }): Promise<AbandonGithubCheckRunIntentOutcome>;
}

export interface GithubCheckRunDispatcherOptions {
  readonly claimantId: string;
  readonly detailsUrl: string;
  readonly leaseDurationSeconds: number;
  readonly maxBatchSize: number;
  readonly pollIntervalMs: number;
}

export interface GithubCheckRunBatchDispatcher {
  dispatchBatch(): Promise<number>;
}

export type GithubInstallationClientFactoryPort =
  GitHubInstallationClientFactory;
