import {
  GitHubProviderError,
  type CognitiveReviewGitHubClient,
  type GitHubCheckRunReference,
  type GitHubInstallationClientFactory,
  type GitHubPullRequestTarget,
} from '@cognitive-review/github';

import {
  GithubCheckRunDispatcherService,
  githubCheckRunRetryDelaySeconds,
} from './github-check-run-dispatcher.service';
import type {
  ClaimedGithubCheckRunIntent,
  GithubCheckRunDispatcherOptions,
  GithubCheckRunIntentDispatchPersistence,
} from './github-check-run-dispatcher.ports';

const DETAILS_URL = 'https://app.cognitivereview.dev/';
const EXTERNAL_ID = `cognitive-review:v1:10001:40001:${'a'.repeat(40)}`;

const target: GitHubPullRequestTarget = {
  repositoryId: 10_001,
  owner: 'synthetic-org',
  repository: 'synthetic-repository',
  pullRequestId: 40_001,
  pullRequestNumber: 42,
  headSha: 'a'.repeat(40),
};

const claimed: ClaimedGithubCheckRunIntent = {
  intent: { externalId: EXTERNAL_ID },
  claim: {
    externalId: EXTERNAL_ID,
    claimantId: 'check-run-worker-test',
    generation: 2,
    leaseExpiresAt: new Date('2026-08-01T10:01:00.000Z'),
  },
  installationId: 30_001,
  target,
};

const options: GithubCheckRunDispatcherOptions = {
  claimantId: claimed.claim.claimantId,
  detailsUrl: DETAILS_URL,
  leaseDurationSeconds: 60,
  maxBatchSize: 3,
  pollIntervalMs: 1_000,
};

function checkRunReference(
  disposition: GitHubCheckRunReference['disposition'] = 'created',
): GitHubCheckRunReference {
  return {
    ...target,
    appId: 70_001,
    checkRunId: 80_001,
    name: 'Cognitive Review',
    externalId: EXTERNAL_ID,
    disposition,
    status: 'in_progress',
    conclusion: null,
    detailsUrl: DETAILS_URL,
  };
}

function createPersistence() {
  return {
    claimNext: jest.fn<
      ReturnType<GithubCheckRunIntentDispatchPersistence['claimNext']>,
      Parameters<GithubCheckRunIntentDispatchPersistence['claimNext']>
    >(),
    fulfill: jest.fn<
      ReturnType<GithubCheckRunIntentDispatchPersistence['fulfill']>,
      Parameters<GithubCheckRunIntentDispatchPersistence['fulfill']>
    >(),
    retry: jest.fn<
      ReturnType<GithubCheckRunIntentDispatchPersistence['retry']>,
      Parameters<GithubCheckRunIntentDispatchPersistence['retry']>
    >(),
    abandon: jest.fn<
      ReturnType<GithubCheckRunIntentDispatchPersistence['abandon']>,
      Parameters<GithubCheckRunIntentDispatchPersistence['abandon']>
    >(),
  } satisfies GithubCheckRunIntentDispatchPersistence;
}

function createClient() {
  return {
    createCheckRun: jest.fn<
      ReturnType<CognitiveReviewGitHubClient['createCheckRun']>,
      Parameters<CognitiveReviewGitHubClient['createCheckRun']>
    >(),
    updateCheckRun: jest.fn<
      ReturnType<CognitiveReviewGitHubClient['updateCheckRun']>,
      Parameters<CognitiveReviewGitHubClient['updateCheckRun']>
    >(),
    upsertPullRequestComment: jest.fn<
      ReturnType<CognitiveReviewGitHubClient['upsertPullRequestComment']>,
      Parameters<CognitiveReviewGitHubClient['upsertPullRequestComment']>
    >(),
  } satisfies CognitiveReviewGitHubClient;
}

function createFactory(client: CognitiveReviewGitHubClient) {
  return {
    forInstallation: jest.fn<
      ReturnType<GitHubInstallationClientFactory['forInstallation']>,
      Parameters<GitHubInstallationClientFactory['forInstallation']>
    >(async () => await Promise.resolve(client)),
  } satisfies GitHubInstallationClientFactory;
}

function arrangeSingleClaim(
  persistence: ReturnType<typeof createPersistence>,
): void {
  persistence.claimNext
    .mockResolvedValueOnce({ kind: 'claimed', ...claimed })
    .mockResolvedValueOnce({ kind: 'none_available' });
  persistence.fulfill.mockResolvedValue({ kind: 'fulfilled' });
  persistence.retry.mockResolvedValue({ kind: 'retried' });
  persistence.abandon.mockResolvedValue({ kind: 'abandoned' });
}

describe('GithubCheckRunDispatcherService', () => {
  it.each(['created', 'reconciled'] as const)(
    'fulfills a %s provider result with the fenced claim',
    async (disposition) => {
      const persistence = createPersistence();
      arrangeSingleClaim(persistence);
      const client = createClient();
      client.createCheckRun.mockResolvedValue(checkRunReference(disposition));
      const factory = createFactory(client);
      const dispatcher = new GithubCheckRunDispatcherService(
        persistence,
        factory,
        options,
      );

      await expect(dispatcher.dispatchBatch()).resolves.toBe(1);

      expect(persistence.claimNext).toHaveBeenCalledWith({
        claimantId: options.claimantId,
        leaseDurationSeconds: options.leaseDurationSeconds,
      });
      expect(factory.forInstallation).toHaveBeenCalledWith(
        claimed.installationId,
      );
      expect(client.createCheckRun).toHaveBeenCalledWith({
        target,
        detailsUrl: DETAILS_URL,
      });
      expect(persistence.fulfill).toHaveBeenCalledWith({
        claim: claimed.claim,
        githubCheckRunId: 80_001,
        detailsUrl: DETAILS_URL,
      });
      expect(persistence.retry).not.toHaveBeenCalled();
      expect(persistence.abandon).not.toHaveBeenCalled();
    },
  );

  it('schedules a typed transient failure using Retry-After over exponential backoff', async () => {
    const persistence = createPersistence();
    arrangeSingleClaim(persistence);
    const client = createClient();
    client.createCheckRun.mockRejectedValue(
      new GitHubProviderError({
        code: 'RATE_LIMITED',
        kind: 'rate_limit_or_transient',
        operation: 'create_check_run',
        message: 'synthetic provider failure must not be logged',
        retryable: true,
        status: 429,
        retryAfterSeconds: 30,
      }),
    );
    const dispatcher = new GithubCheckRunDispatcherService(
      persistence,
      createFactory(client),
      options,
    );

    await expect(dispatcher.dispatchBatch()).resolves.toBe(1);

    expect(persistence.retry).toHaveBeenCalledWith({
      claim: claimed.claim,
      retryAfterSeconds: 30,
      safeErrorCode: 'RATE_LIMITED',
    });
    expect(persistence.fulfill).not.toHaveBeenCalled();
    expect(persistence.abandon).not.toHaveBeenCalled();
  });

  it('abandons a typed nonretryable provider failure', async () => {
    const persistence = createPersistence();
    arrangeSingleClaim(persistence);
    const client = createClient();
    client.createCheckRun.mockRejectedValue(
      new GitHubProviderError({
        code: 'VALIDATION_FAILED',
        kind: 'validation',
        operation: 'create_check_run',
        message: 'synthetic validation detail must not be logged',
        retryable: false,
        status: 422,
        retryAfterSeconds: null,
      }),
    );
    const dispatcher = new GithubCheckRunDispatcherService(
      persistence,
      createFactory(client),
      options,
    );

    await expect(dispatcher.dispatchBatch()).resolves.toBe(1);

    expect(persistence.abandon).toHaveBeenCalledWith({
      claim: claimed.claim,
      safeErrorCode: 'VALIDATION_FAILED',
    });
    expect(persistence.retry).not.toHaveBeenCalled();
  });

  it('accepts a lost fulfillment claim without mutating a newer worker', async () => {
    const persistence = createPersistence();
    arrangeSingleClaim(persistence);
    persistence.fulfill.mockResolvedValue({ kind: 'claim_lost' });
    const client = createClient();
    client.createCheckRun.mockResolvedValue(checkRunReference());
    const dispatcher = new GithubCheckRunDispatcherService(
      persistence,
      createFactory(client),
      options,
    );

    await expect(dispatcher.dispatchBatch()).resolves.toBe(1);

    expect(persistence.retry).not.toHaveBeenCalled();
    expect(persistence.abandon).not.toHaveBeenCalled();
  });

  it('stops at the configured batch bound even while work remains', async () => {
    const persistence = createPersistence();
    persistence.claimNext.mockResolvedValue({ kind: 'claimed', ...claimed });
    persistence.fulfill.mockResolvedValue({ kind: 'fulfilled' });
    persistence.retry.mockResolvedValue({ kind: 'retried' });
    persistence.abandon.mockResolvedValue({ kind: 'abandoned' });
    const client = createClient();
    client.createCheckRun.mockResolvedValue(checkRunReference());
    const dispatcher = new GithubCheckRunDispatcherService(
      persistence,
      createFactory(client),
      options,
    );

    await expect(dispatcher.dispatchBatch()).resolves.toBe(
      options.maxBatchSize,
    );
    expect(persistence.claimNext).toHaveBeenCalledTimes(options.maxBatchSize);
    expect(client.createCheckRun).toHaveBeenCalledTimes(options.maxBatchSize);
  });

  it('leaves an unrecorded operational failure leased for safe recovery', async () => {
    const persistence = createPersistence();
    persistence.claimNext.mockRejectedValue(
      new Error('synthetic database details must not be logged'),
    );
    const client = createClient();
    const dispatcher = new GithubCheckRunDispatcherService(
      persistence,
      createFactory(client),
      options,
    );

    await expect(dispatcher.dispatchBatch()).resolves.toBe(0);
    expect(client.createCheckRun).not.toHaveBeenCalled();
  });
});

describe('githubCheckRunRetryDelaySeconds', () => {
  it('uses bounded exponential backoff and honors a longer provider delay', () => {
    expect(githubCheckRunRetryDelaySeconds(1, null)).toBe(5);
    expect(githubCheckRunRetryDelaySeconds(3, 1)).toBe(20);
    expect(githubCheckRunRetryDelaySeconds(100, null)).toBe(300);
    expect(githubCheckRunRetryDelaySeconds(2, 900)).toBe(900);
  });
});
