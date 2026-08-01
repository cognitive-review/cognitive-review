import {
  InvalidWebhookDeliveryTransitionError,
  StaleWebhookDeliveryClaimError,
  WebhookPersistenceError,
  type PersistInstallationRepositoriesWebhookInput,
  type PersistInstallationWebhookInput,
  type PersistPullRequestWebhookInput,
  type RecordWebhookDeliveryInput,
  type WebhookDeliveryTransitionInput,
} from '@cognitive-review/database';
import {
  parseAndVerifyGitHubWebhook,
  type GitHubWebhookRequest,
  type GitHubWebhookResult,
} from '@cognitive-review/github';

import type { GithubWebhookPersistencePort } from './github-webhook.ports';
import { GithubWebhookService } from './github-webhook.service';
import {
  BASE_SHA,
  CREATED_AT,
  DELIVERY_ID,
  encodeJson,
  headersFor,
  HEAD_SHA,
  installationPayload,
  installationRepositoriesPayload,
  PREVIOUS_HEAD_SHA,
  pullRequestPayload,
  pullRequestReviewPayload,
  signatureFor,
  UPDATED_AT,
  WEBHOOK_SECRET,
} from '../../test/github-webhook.fixtures';

const configuration = {
  appId: '1',
  clientId: 'synthetic-client',
  clientSecret: 'synthetic-client-secret',
  privateKey: 'synthetic-private-key',
  webhookSecret: WEBHOOK_SECRET,
};

const parser = { parseAndVerify: parseAndVerifyGitHubWebhook };

function createPersistence() {
  const persistence = {
    recordWebhookDelivery: jest.fn<
      Promise<{
        kind: 'already_seen' | 'recorded';
        status: 'FAILED' | 'IGNORED' | 'PROCESSED' | 'PROCESSING' | 'RECEIVED';
      }>,
      [RecordWebhookDeliveryInput]
    >(),
    transitionWebhookDelivery: jest.fn<
      Promise<{ attemptCount: number }>,
      [WebhookDeliveryTransitionInput]
    >(),
    persistInstallationWebhook: jest.fn<
      Promise<{ kind: 'ignored_stale' | 'processed' }>,
      [PersistInstallationWebhookInput]
    >(),
    persistInstallationRepositoriesWebhook: jest.fn<
      Promise<{ kind: 'ignored_stale' | 'processed' }>,
      [PersistInstallationRepositoriesWebhookInput]
    >(),
    persistPullRequestWebhook: jest.fn<
      Promise<{
        kind: 'ignored_stale' | 'ignored_unauthorized' | 'processed';
      }>,
      [PersistPullRequestWebhookInput]
    >(),
  } satisfies GithubWebhookPersistencePort;

  persistence.recordWebhookDelivery.mockResolvedValue({
    kind: 'recorded',
    status: 'RECEIVED',
  });
  persistence.transitionWebhookDelivery.mockResolvedValue({ attemptCount: 1 });
  persistence.persistInstallationWebhook.mockResolvedValue({
    kind: 'processed',
  });
  persistence.persistInstallationRepositoriesWebhook.mockResolvedValue({
    kind: 'processed',
  });
  persistence.persistPullRequestWebhook.mockResolvedValue({
    kind: 'processed',
  });
  return persistence;
}

async function request(
  service: GithubWebhookService,
  event: string,
  payload: unknown,
): Promise<unknown> {
  const rawBody = encodeJson(payload);
  return await service.ingest(rawBody, headersFor(event, rawBody));
}

describe('GithubWebhookService', () => {
  it.each([
    { action: 'opened', previousHeadSha: null },
    { action: 'synchronize', previousHeadSha: PREVIOUS_HEAD_SHA },
  ] as const)(
    'maps and persists a valid pull_request.$action delivery',
    async ({ action, previousHeadSha }) => {
      const persistence = createPersistence();
      const service = new GithubWebhookService(
        parser,
        persistence,
        configuration,
      );

      await expect(
        request(service, 'pull_request', pullRequestPayload(action)),
      ).resolves.toEqual({
        status: 'accepted',
        deliveryId: DELIVERY_ID,
        outcome: 'processed',
      });

      expect(persistence.persistPullRequestWebhook).toHaveBeenCalledWith({
        githubDeliveryId: DELIVERY_ID,
        expectedAttemptCount: 1,
        githubInstallationId: 30_001n,
        action,
        repository: {
          githubInstallationId: 30_001n,
          githubRepositoryId: 10_001n,
          owner: 'example-org',
          name: 'synthetic-repository',
          fullName: 'example-org/synthetic-repository',
          defaultBranch: 'main',
          isPrivate: true,
          isArchived: false,
        },
        pullRequest: {
          githubRepositoryId: 10_001n,
          githubPullRequestId: 40_001n,
          number: 42,
          title: 'Add a synthetic webhook endpoint',
          body: 'Synthetic fixture content only.',
          state: 'OPEN',
          isDraft: false,
          authorGithubUserId: 50_001n,
          baseSha: BASE_SHA,
          headSha: HEAD_SHA,
          htmlUrl:
            'https://github.example/example-org/synthetic-repository/pull/42',
          openedAt: new Date(CREATED_AT),
          closedAt: null,
          mergedAt: null,
          githubUpdatedAt: new Date(UPDATED_AT),
          previousHeadSha,
        },
      });
    },
  );

  it.each([
    { action: 'created', expectedStatus: 'ACTIVE' },
    { action: 'new_permissions_accepted', expectedStatus: 'ACTIVE' },
    { action: 'suspend', expectedStatus: 'SUSPENDED' },
    { action: 'unsuspend', expectedStatus: 'ACTIVE' },
    { action: 'deleted', expectedStatus: 'DELETED' },
  ] as const)(
    'maps installation.$action to $expectedStatus',
    async ({ action, expectedStatus }) => {
      const persistence = createPersistence();
      const service = new GithubWebhookService(
        parser,
        persistence,
        configuration,
      );

      await request(service, 'installation', installationPayload(action));

      expect(persistence.persistInstallationWebhook).toHaveBeenCalledWith({
        githubDeliveryId: DELIVERY_ID,
        expectedAttemptCount: 1,
        installation: {
          githubInstallationId: 30_001n,
          githubAccountId: 20_001n,
          accountLogin: 'example-org',
          accountType: 'Organization',
          status: expectedStatus,
          installedAt: new Date(CREATED_AT),
          githubUpdatedAt: new Date(UPDATED_AT),
        },
        repositories: [
          {
            githubRepositoryId: 10_001n,
            owner: 'example-org',
            name: 'synthetic-repository',
            fullName: 'example-org/synthetic-repository',
            isPrivate: true,
          },
        ],
      });
    },
  );

  it('maps installation_repositories references into the atomic operation', async () => {
    const persistence = createPersistence();
    const service = new GithubWebhookService(
      parser,
      persistence,
      configuration,
    );

    await request(
      service,
      'installation_repositories',
      installationRepositoriesPayload(),
    );

    expect(
      persistence.persistInstallationRepositoriesWebhook,
    ).toHaveBeenCalledTimes(1);
    const input =
      persistence.persistInstallationRepositoriesWebhook.mock.calls[0]?.[0];
    expect(input).toBeDefined();
    expect(input?.githubDeliveryId).toBe(DELIVERY_ID);
    expect(input?.expectedAttemptCount).toBe(1);
    expect(input?.action).toBe('added');
    expect(input?.installation).toMatchObject({
      githubInstallationId: 30_001n,
      status: 'ACTIVE',
    });
    expect(input?.addedRepositories).toEqual([
      expect.objectContaining({ githubRepositoryId: 10_001n }),
    ]);
    expect(input?.removedRepositories).toEqual([]);
  });

  it('passes the original raw bytes and headers to the verification port', async () => {
    const persistence = createPersistence();
    const rawBody = encodeJson({ action: 'labeled' }, true);
    const headers = headersFor('pull_request', rawBody);
    const parseAndVerify = jest.fn<GitHubWebhookResult, [GitHubWebhookRequest]>(
      () => ({
        disposition: 'ignored',
        deliveryId: DELIVERY_ID,
        eventName: 'pull_request',
        action: 'labeled',
        reason: 'unsupported_action',
      }),
    );
    const service = new GithubWebhookService(
      { parseAndVerify },
      persistence,
      configuration,
    );

    await service.ingest(rawBody, headers);

    expect(parseAndVerify).toHaveBeenCalledWith({
      rawBody,
      headers,
      secret: WEBHOOK_SECRET,
    });
    expect(parseAndVerify.mock.calls[0]?.[0].rawBody).toBe(rawBody);
    expect(parseAndVerify.mock.calls[0]?.[0].headers).toBe(headers);
  });

  it('rejects invalid or tampered signatures before persistence', async () => {
    const persistence = createPersistence();
    const service = new GithubWebhookService(
      parser,
      persistence,
      configuration,
    );
    const rawBody = encodeJson(pullRequestPayload());

    await expect(
      service.ingest(rawBody, {
        ...headersFor('pull_request', rawBody),
        'x-hub-signature-256': `sha256=${'0'.repeat(64)}`,
      }),
    ).rejects.toMatchObject({
      code: 'GITHUB_WEBHOOK_AUTHENTICATION_FAILED',
    });
    expect(persistence.recordWebhookDelivery).not.toHaveBeenCalled();
  });

  it('maps malformed headers and bodies to non-secret client errors', async () => {
    const persistence = createPersistence();
    const service = new GithubWebhookService(
      parser,
      persistence,
      configuration,
    );
    const validBody = encodeJson(pullRequestPayload());
    const malformedBody = Buffer.from(
      '{"title":"repository-content-must-not-leak"',
    );

    await expect(
      service.ingest(validBody, {
        'x-github-event': 'pull_request',
        'x-hub-signature-256': signatureFor(validBody),
      }),
    ).rejects.toMatchObject({ code: 'GITHUB_WEBHOOK_HEADERS_INVALID' });

    const malformedError = await service
      .ingest(malformedBody, headersFor('pull_request', malformedBody))
      .catch((error: unknown) => error);
    expect(malformedError).toMatchObject({
      code: 'GITHUB_WEBHOOK_PAYLOAD_INVALID',
    });
    expect(JSON.stringify(malformedError)).not.toContain(
      'repository-content-must-not-leak',
    );
    expect(persistence.recordWebhookDelivery).not.toHaveBeenCalled();
  });

  it.each([
    {
      event: 'pull_request',
      payload: { action: 'labeled' },
      reason: 'unsupported_action',
    },
    {
      event: 'push',
      payload: { ref: 'refs/heads/main' },
      reason: 'unsupported_event',
    },
  ] as const)(
    'records and ignores a validated $reason delivery',
    async ({ event, payload, reason }) => {
      const persistence = createPersistence();
      const service = new GithubWebhookService(
        parser,
        persistence,
        configuration,
      );

      await expect(request(service, event, payload)).resolves.toMatchObject({
        status: 'accepted',
        outcome: 'ignored',
        reason,
      });
      expect(persistence.transitionWebhookDelivery.mock.calls).toEqual([
        [{ githubDeliveryId: DELIVERY_ID, to: 'PROCESSING' }],
        [
          {
            githubDeliveryId: DELIVERY_ID,
            expectedAttemptCount: 1,
            to: 'IGNORED',
          },
        ],
      ]);
    },
  );

  it('acknowledges a freshly PROCESSING concurrent delivery', async () => {
    const persistence = createPersistence();
    persistence.recordWebhookDelivery.mockResolvedValue({
      kind: 'already_seen',
      status: 'PROCESSING',
    });
    persistence.transitionWebhookDelivery.mockRejectedValue(
      new InvalidWebhookDeliveryTransitionError(
        DELIVERY_ID,
        'PROCESSING',
        'PROCESSING',
      ),
    );
    const service = new GithubWebhookService(
      parser,
      persistence,
      configuration,
    );

    await expect(
      request(service, 'pull_request', pullRequestPayload()),
    ).resolves.toMatchObject({ outcome: 'duplicate', reason: 'processing' });
    expect(persistence.transitionWebhookDelivery).toHaveBeenCalledWith({
      githubDeliveryId: DELIVERY_ID,
      to: 'PROCESSING',
    });
    expect(persistence.persistPullRequestWebhook).not.toHaveBeenCalled();
  });

  it.each(['PROCESSED', 'IGNORED'] as const)(
    'acknowledges an already terminal $status delivery without claiming it',
    async (status) => {
      const persistence = createPersistence();
      persistence.recordWebhookDelivery.mockResolvedValue({
        kind: 'already_seen',
        status,
      });
      const service = new GithubWebhookService(
        parser,
        persistence,
        configuration,
      );

      await expect(
        request(service, 'pull_request', pullRequestPayload()),
      ).resolves.toMatchObject({ outcome: 'duplicate', reason: 'terminal' });
      expect(persistence.transitionWebhookDelivery).not.toHaveBeenCalled();
      expect(persistence.persistPullRequestWebhook).not.toHaveBeenCalled();
    },
  );

  it('processes an expired PROCESSING delivery after persistence reclaims it', async () => {
    const persistence = createPersistence();
    persistence.recordWebhookDelivery.mockResolvedValue({
      kind: 'already_seen',
      status: 'PROCESSING',
    });
    persistence.transitionWebhookDelivery.mockResolvedValue({
      attemptCount: 2,
    });
    const service = new GithubWebhookService(
      parser,
      persistence,
      configuration,
    );

    await expect(
      request(service, 'pull_request', pullRequestPayload()),
    ).resolves.toMatchObject({ outcome: 'processed' });
    expect(persistence.transitionWebhookDelivery).toHaveBeenCalledWith({
      githubDeliveryId: DELIVERY_ID,
      to: 'PROCESSING',
    });
    expect(persistence.persistPullRequestWebhook).toHaveBeenCalledTimes(1);
    expect(persistence.persistPullRequestWebhook).toHaveBeenCalledWith(
      expect.objectContaining({ expectedAttemptCount: 2 }),
    );
  });

  it('reclaims and processes a FAILED delivery retry', async () => {
    const persistence = createPersistence();
    persistence.recordWebhookDelivery.mockResolvedValue({
      kind: 'already_seen',
      status: 'FAILED',
    });
    persistence.transitionWebhookDelivery.mockResolvedValue({
      attemptCount: 2,
    });
    const service = new GithubWebhookService(
      parser,
      persistence,
      configuration,
    );

    await expect(
      request(service, 'pull_request', pullRequestPayload()),
    ).resolves.toMatchObject({ outcome: 'processed' });
    expect(persistence.transitionWebhookDelivery).toHaveBeenCalledWith({
      githubDeliveryId: DELIVERY_ID,
      to: 'PROCESSING',
    });
    expect(persistence.persistPullRequestWebhook).toHaveBeenCalledTimes(1);
    expect(persistence.persistPullRequestWebhook).toHaveBeenCalledWith(
      expect.objectContaining({ expectedAttemptCount: 2 }),
    );
  });

  it.each(['submitted', 'dismissed'] as const)(
    'records %s reviews as explicitly deferred ignored deliveries',
    async (action) => {
      const persistence = createPersistence();
      const service = new GithubWebhookService(
        parser,
        persistence,
        configuration,
      );

      await expect(
        request(
          service,
          'pull_request_review',
          pullRequestReviewPayload(action),
        ),
      ).resolves.toMatchObject({
        outcome: 'ignored',
        reason: 'pull_request_review_persistence_deferred_to_merge_gate_phase',
      });
      expect(persistence.persistPullRequestWebhook).not.toHaveBeenCalled();
      expect(persistence.transitionWebhookDelivery).toHaveBeenLastCalledWith({
        githubDeliveryId: DELIVERY_ID,
        expectedAttemptCount: 1,
        to: 'IGNORED',
      });
    },
  );

  it('maps webhook verifier configuration failures to a safe 503 error', async () => {
    const persistence = createPersistence();
    const service = new GithubWebhookService(parser, persistence, {
      ...configuration,
      webhookSecret: '',
    });

    await expect(
      request(service, 'pull_request', pullRequestPayload()),
    ).rejects.toMatchObject({
      code: 'GITHUB_WEBHOOK_CONFIGURATION_UNAVAILABLE',
      message: 'GitHub webhook verification is unavailable',
    });
    expect(persistence.recordWebhookDelivery).not.toHaveBeenCalled();
  });

  it('marks a missing-installation persistence failure retryable without leaking details', async () => {
    const persistence = createPersistence();
    persistence.persistPullRequestWebhook.mockRejectedValue(
      new WebhookPersistenceError(
        'GITHUB_INSTALLATION_NOT_FOUND',
        'repository-content-must-not-leak',
      ),
    );
    const service = new GithubWebhookService(
      parser,
      persistence,
      configuration,
    );

    const error = await request(
      service,
      'pull_request',
      pullRequestPayload(),
    ).catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      code: 'GITHUB_WEBHOOK_PERSISTENCE_UNAVAILABLE',
      message: 'GitHub webhook persistence is temporarily unavailable',
    });
    expect(JSON.stringify(error)).not.toContain(
      'repository-content-must-not-leak',
    );
    expect(persistence.transitionWebhookDelivery).toHaveBeenLastCalledWith({
      githubDeliveryId: DELIVERY_ID,
      expectedAttemptCount: 1,
      to: 'FAILED',
      safeErrorMessage: 'GitHub webhook processing failed; retry is safe',
    });
  });

  it('uses the reclaimed generation to fence both processing and markFailed', async () => {
    const persistence = createPersistence();
    persistence.recordWebhookDelivery.mockResolvedValue({
      kind: 'already_seen',
      status: 'PROCESSING',
    });
    persistence.transitionWebhookDelivery
      .mockResolvedValueOnce({ attemptCount: 2 })
      .mockRejectedValueOnce(
        new StaleWebhookDeliveryClaimError(DELIVERY_ID, 3, 2),
      );
    persistence.persistPullRequestWebhook.mockRejectedValue(
      new StaleWebhookDeliveryClaimError(DELIVERY_ID, 3, 2),
    );
    const service = new GithubWebhookService(
      parser,
      persistence,
      configuration,
    );

    await expect(
      request(service, 'pull_request', pullRequestPayload()),
    ).rejects.toMatchObject({
      code: 'GITHUB_WEBHOOK_PERSISTENCE_UNAVAILABLE',
    });
    expect(persistence.persistPullRequestWebhook).toHaveBeenCalledWith(
      expect.objectContaining({ expectedAttemptCount: 2 }),
    );
    expect(persistence.transitionWebhookDelivery.mock.calls).toEqual([
      [{ githubDeliveryId: DELIVERY_ID, to: 'PROCESSING' }],
      [
        {
          githubDeliveryId: DELIVERY_ID,
          expectedAttemptCount: 2,
          to: 'FAILED',
          safeErrorMessage: 'GitHub webhook processing failed; retry is safe',
        },
      ],
    ]);
  });

  it.each(['ignored_stale', 'ignored_unauthorized'] as const)(
    'acknowledges a persistence %s outcome without retrying',
    async (kind) => {
      const persistence = createPersistence();
      persistence.persistPullRequestWebhook.mockResolvedValue({ kind });
      const service = new GithubWebhookService(
        parser,
        persistence,
        configuration,
      );

      await expect(
        request(service, 'pull_request', pullRequestPayload()),
      ).resolves.toEqual({
        status: 'accepted',
        deliveryId: DELIVERY_ID,
        outcome: 'ignored',
        reason: kind,
      });
      expect(persistence.transitionWebhookDelivery).not.toHaveBeenCalledWith(
        expect.objectContaining({ to: 'FAILED' }),
      );
    },
  );
});
