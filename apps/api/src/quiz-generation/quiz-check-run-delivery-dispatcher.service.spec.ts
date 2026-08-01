import type {
  ClaimNextGithubCheckRunDeliveryOutcome,
  GithubCheckRunDelivery,
  GithubCheckRunDeliveryOutboxPersistence,
} from '@cognitive-review/database';
import {
  GitHubProviderError,
  type CognitiveReviewGitHubClient,
  type GitHubCheckRunReference,
  type GitHubInstallationClientFactory,
} from '@cognitive-review/github';

import type { QuizCheckRunDeliveryOptions } from './quiz-check-run-delivery-dispatcher.ports';
import {
  QuizCheckRunDeliveryDispatcherService,
  quizCheckRunDeliveryRetryDelaySeconds,
} from './quiz-check-run-delivery-dispatcher.service';

const NOW = new Date('2026-08-01T12:00:00.000Z');
const HEAD_SHA = 'a'.repeat(40);
const DELIVERY_ID = '10000000-0000-4000-8000-000000000001';
const JOB_ID = '20000000-0000-4000-8000-000000000002';
const CHECK_ID = '30000000-0000-4000-8000-000000000003';
const REPOSITORY_ID = '40000000-0000-4000-8000-000000000004';
const QUIZ_ID = '50000000-0000-4000-8000-000000000005';
const DETAILS_URL = 'https://review.example.test/q/public-quiz';

const options: QuizCheckRunDeliveryOptions = {
  claimantId: 'delivery-worker',
  leaseDurationSeconds: 120,
  maxBatchSize: 10,
  pollIntervalMs: 1_000,
};

const actionPayload = {
  kind: 'action_required',
  quizId: QUIZ_ID,
  detailsUrl: DETAILS_URL,
  questionCount: 4,
  passingScore: 80,
} as const;

function delivery(
  payload: GithubCheckRunDelivery['payload'] = actionPayload,
): GithubCheckRunDelivery {
  return {
    id: DELIVERY_ID,
    idempotencyKey: `${JOB_ID}:action_required:${QUIZ_ID}`,
    jobId: JOB_ID,
    checkRunId: CHECK_ID,
    repositoryId: REPOSITORY_ID,
    pullRequestNumber: 42,
    headSha: HEAD_SHA,
    quizId: payload.kind === 'action_required' ? QUIZ_ID : null,
    payload,
    status: 'RUNNING',
    attemptCount: 1,
    maxAttempts: 5,
    availableAt: NOW,
    lockedAt: NOW,
    leaseOwner: options.claimantId,
    leaseExpiresAt: new Date('2026-08-01T12:02:00.000Z'),
    claimGeneration: 1,
    lastErrorCode: null,
    providerDeliveredAt: null,
    completedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function claimed(
  payload: GithubCheckRunDelivery['payload'] = actionPayload,
): Extract<
  ClaimNextGithubCheckRunDeliveryOutcome,
  { readonly kind: 'claimed' }
> {
  return {
    kind: 'claimed',
    delivery: delivery(payload),
    claim: {
      deliveryId: DELIVERY_ID,
      claimantId: options.claimantId,
      generation: 1,
      leaseExpiresAt: new Date('2026-08-01T12:02:00.000Z'),
    },
    target: {
      installationId: 30_001,
      githubRepositoryId: 10_001,
      owner: 'synthetic-org',
      repository: 'synthetic-repository',
      githubPullRequestId: 20_001,
      pullRequestNumber: 42,
      githubCheckRunId: 40_001,
      headSha: HEAD_SHA,
    },
    payload,
  };
}

function providerReference(): GitHubCheckRunReference {
  return {
    repositoryId: 10_001,
    owner: 'synthetic-org',
    repository: 'synthetic-repository',
    pullRequestId: 20_001,
    pullRequestNumber: 42,
    headSha: HEAD_SHA,
    checkRunId: 40_001,
    appId: 50_001,
    name: 'Cognitive Review',
    externalId: `cognitive-review:v1:10001:20001:${HEAD_SHA}`,
    disposition: 'updated',
    status: 'completed',
    conclusion: 'action_required',
    detailsUrl: DETAILS_URL,
  };
}

function harness(next = claimed()) {
  const persistence = {
    enqueue: jest.fn<
      ReturnType<GithubCheckRunDeliveryOutboxPersistence['enqueue']>,
      Parameters<GithubCheckRunDeliveryOutboxPersistence['enqueue']>
    >(),
    claimNext: jest
      .fn<
        ReturnType<GithubCheckRunDeliveryOutboxPersistence['claimNext']>,
        Parameters<GithubCheckRunDeliveryOutboxPersistence['claimNext']>
      >()
      .mockResolvedValueOnce(next)
      .mockResolvedValue({ kind: 'none_available' }),
    fulfill: jest
      .fn<
        ReturnType<GithubCheckRunDeliveryOutboxPersistence['fulfill']>,
        Parameters<GithubCheckRunDeliveryOutboxPersistence['fulfill']>
      >()
      .mockResolvedValue({ kind: 'fulfilled', delivery: next.delivery }),
    retry: jest
      .fn<
        ReturnType<GithubCheckRunDeliveryOutboxPersistence['retry']>,
        Parameters<GithubCheckRunDeliveryOutboxPersistence['retry']>
      >()
      .mockResolvedValue({ kind: 'retried', delivery: next.delivery }),
    fail: jest
      .fn<
        ReturnType<GithubCheckRunDeliveryOutboxPersistence['fail']>,
        Parameters<GithubCheckRunDeliveryOutboxPersistence['fail']>
      >()
      .mockResolvedValue({ kind: 'failed', delivery: next.delivery }),
  } satisfies GithubCheckRunDeliveryOutboxPersistence;
  const updateCheckRun = jest
    .fn<
      ReturnType<CognitiveReviewGitHubClient['updateCheckRun']>,
      Parameters<CognitiveReviewGitHubClient['updateCheckRun']>
    >()
    .mockResolvedValue(providerReference());
  const client = {
    createCheckRun: jest.fn<
      ReturnType<CognitiveReviewGitHubClient['createCheckRun']>,
      Parameters<CognitiveReviewGitHubClient['createCheckRun']>
    >(),
    updateCheckRun,
    upsertPullRequestComment: jest.fn<
      ReturnType<CognitiveReviewGitHubClient['upsertPullRequestComment']>,
      Parameters<CognitiveReviewGitHubClient['upsertPullRequestComment']>
    >(),
  } satisfies CognitiveReviewGitHubClient;
  const clientFactory = {
    forInstallation: jest
      .fn<
        ReturnType<GitHubInstallationClientFactory['forInstallation']>,
        Parameters<GitHubInstallationClientFactory['forInstallation']>
      >()
      .mockResolvedValue(client),
  } satisfies GitHubInstallationClientFactory;
  const service = new QuizCheckRunDeliveryDispatcherService(
    persistence,
    clientFactory,
    options,
  );
  return { clientFactory, persistence, service, updateCheckRun };
}

function providerError(retryable: boolean): GitHubProviderError {
  return new GitHubProviderError({
    code: retryable ? 'RATE_LIMITED' : 'PERMISSION_OR_NOT_FOUND',
    kind: retryable ? 'rate_limit_or_transient' : 'permission_or_not_found',
    operation: 'update_check_run',
    message: 'synthetic provider failure',
    retryable,
    status: retryable ? 429 : 403,
    retryAfterSeconds: retryable ? 17 : null,
  });
}

describe('QuizCheckRunDeliveryDispatcherService', () => {
  it('delivers action-required output and atomically fulfills the outbox row', async () => {
    const { clientFactory, persistence, service, updateCheckRun } = harness();

    await expect(service.dispatchBatch()).resolves.toBe(1);

    expect(clientFactory.forInstallation).toHaveBeenCalledWith(30_001);
    expect(updateCheckRun).toHaveBeenCalledWith({
      target: {
        repositoryId: 10_001,
        owner: 'synthetic-org',
        repository: 'synthetic-repository',
        pullRequestId: 20_001,
        pullRequestNumber: 42,
        headSha: HEAD_SHA,
      },
      checkRunId: 40_001,
      detailsUrl: DETAILS_URL,
      state: 'action_required',
      questionCount: 4,
      passingScore: 80,
      passedReviewers: [],
    });
    expect(persistence.fulfill).toHaveBeenCalledWith({
      claim: claimed().claim,
    });
  });

  it('delivers the immutable failure classification', async () => {
    const payload = {
      kind: 'failure',
      failure: 'configuration',
      detailsUrl: 'https://review.example.test/',
    } as const;
    const { service, updateCheckRun } = harness(claimed(payload));

    await expect(service.dispatchBatch()).resolves.toBe(1);
    expect(updateCheckRun).toHaveBeenCalledWith(
      expect.objectContaining({
        state: 'failure',
        failure: 'configuration',
        detailsUrl: payload.detailsUrl,
      }),
    );
  });

  it('records a bounded retry for transient provider failures', async () => {
    const { persistence, service, updateCheckRun } = harness();
    updateCheckRun.mockRejectedValue(providerError(true));

    await expect(service.dispatchBatch()).resolves.toBe(1);
    expect(persistence.retry).toHaveBeenCalledWith({
      claim: claimed().claim,
      retryAfterSeconds: 17,
      safeErrorCode: 'RATE_LIMITED',
    });
    expect(persistence.fulfill).not.toHaveBeenCalled();
  });

  it('records terminal non-retryable provider failures', async () => {
    const { persistence, service, updateCheckRun } = harness();
    updateCheckRun.mockRejectedValue(providerError(false));

    await expect(service.dispatchBatch()).resolves.toBe(1);
    expect(persistence.fail).toHaveBeenCalledWith({
      claim: claimed().claim,
      safeErrorCode: 'PERMISSION_OR_NOT_FOUND',
    });
  });

  it('retries unknown failures without retaining their message', async () => {
    const { persistence, service, updateCheckRun } = harness();
    updateCheckRun.mockRejectedValue(new Error('unsafe provider body'));

    await expect(service.dispatchBatch()).resolves.toBe(1);
    expect(persistence.retry).toHaveBeenCalledWith({
      claim: claimed().claim,
      retryAfterSeconds: 5,
      safeErrorCode: 'UNEXPECTED_GITHUB_PROVIDER_ERROR',
    });
  });

  it('bounds exponential and provider retry delays', () => {
    expect(quizCheckRunDeliveryRetryDelaySeconds(1, null)).toBe(5);
    expect(quizCheckRunDeliveryRetryDelaySeconds(50, null)).toBe(300);
    expect(quizCheckRunDeliveryRetryDelaySeconds(1, 999_999)).toBe(86_400);
  });
});
