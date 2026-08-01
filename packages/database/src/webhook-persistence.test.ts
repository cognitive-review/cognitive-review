import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';

import { PGlite } from '@electric-sql/pglite';
import { asc, eq } from 'drizzle-orm';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import * as schema from './schema/index.js';
import {
  backgroundJobs,
  githubCheckRuns,
  githubInstallations,
  pullRequests,
  quizzes,
  repositories,
  webhookDeliveries,
} from './schema/index.js';
import { createGithubWebhookPersistence } from './webhook-persistence.js';
import {
  InvalidWebhookDeliveryTransitionError,
  StaleWebhookDeliveryClaimError,
  WebhookPersistenceError,
  type GithubInstallationInput,
  type GithubPullRequestInput,
  type GithubRepositoryInput,
  type GithubRepositoryReferenceInput,
  type GithubWebhookPersistence,
  type PersistPullRequestWebhookOutcome,
  type RelevantPullRequestAction,
  type WebhookDeliveryTransitionInput,
} from './webhook-persistence.types.js';

const FIRST_HEAD_SHA = 'a'.repeat(40);
const SECOND_HEAD_SHA = 'b'.repeat(40);
const BASE_SHA = 'c'.repeat(40);
const EARLIER_HEAD_SHA = 'd'.repeat(40);
const SECOND_BASE_SHA = 'e'.repeat(40);
const INSTALLED_AT = new Date('2026-07-01T09:00:00.000Z');
const OPENED_GITHUB_UPDATED_AT = new Date('2026-08-01T09:45:00.000Z');

let currentTime = new Date('2026-08-01T10:00:00.000Z');
let pglite: PGlite;
let database: PgliteDatabase<typeof schema>;
let persistence: GithubWebhookPersistence;

function installation(
  overrides: Partial<GithubInstallationInput> = {},
): GithubInstallationInput {
  return {
    githubInstallationId: 10_001n,
    githubAccountId: 20_001n,
    accountLogin: 'synthetic-org',
    accountType: 'Organization',
    status: 'ACTIVE',
    installedAt: INSTALLED_AT,
    githubUpdatedAt: INSTALLED_AT,
    ...overrides,
  };
}

function repository(
  overrides: Partial<GithubRepositoryInput> = {},
): GithubRepositoryInput {
  return {
    githubInstallationId: 10_001n,
    githubRepositoryId: 30_001n,
    owner: 'synthetic-org',
    name: 'review-service',
    fullName: 'synthetic-org/review-service',
    defaultBranch: 'main',
    isPrivate: true,
    isArchived: false,
    ...overrides,
  };
}

function repositoryReference(
  overrides: Partial<GithubRepositoryReferenceInput> = {},
): GithubRepositoryReferenceInput {
  return {
    githubRepositoryId: 30_001n,
    owner: 'synthetic-org',
    name: 'review-service',
    fullName: 'synthetic-org/review-service',
    isPrivate: true,
    ...overrides,
  };
}

function pullRequest(
  overrides: Partial<GithubPullRequestInput> = {},
): GithubPullRequestInput {
  return {
    githubRepositoryId: 30_001n,
    githubPullRequestId: 40_001n,
    number: 17,
    title: 'Add synthetic review behavior',
    body: 'Synthetic pull request fixture.',
    state: 'OPEN',
    isDraft: false,
    authorGithubUserId: 50_001n,
    baseSha: BASE_SHA,
    headSha: FIRST_HEAD_SHA,
    htmlUrl: 'https://github.example/synthetic-org/review-service/pull/17',
    openedAt: new Date('2026-08-01T09:30:00.000Z'),
    closedAt: null,
    mergedAt: null,
    githubUpdatedAt: OPENED_GITHUB_UPDATED_AT,
    previousHeadSha: null,
    ...overrides,
  };
}

async function beginDelivery(
  githubDeliveryId: string,
  action = 'opened',
  event = 'pull_request',
): Promise<number> {
  await persistence.recordWebhookDelivery({
    githubDeliveryId,
    event,
    action,
  });
  const delivery = await persistence.transitionWebhookDelivery({
    githubDeliveryId,
    to: 'PROCESSING',
  });
  return delivery.attemptCount;
}

async function reclaimExpiredDelivery(
  githubDeliveryId: string,
  action = 'opened',
  event = 'pull_request',
): Promise<{
  readonly expiredAttemptCount: number;
  readonly reclaimedAttemptCount: number;
}> {
  const expiredAttemptCount = await beginDelivery(
    githubDeliveryId,
    action,
    event,
  );
  currentTime = new Date(currentTime.getTime() + 60_000);
  const reclaimed = await persistence.transitionWebhookDelivery({
    githubDeliveryId,
    to: 'PROCESSING',
  });

  return {
    expiredAttemptCount,
    reclaimedAttemptCount: reclaimed.attemptCount,
  };
}

type TerminalWebhookDeliveryStatus = Exclude<
  WebhookDeliveryTransitionInput['to'],
  'PROCESSING'
>;

function terminalTransition(
  githubDeliveryId: string,
  expectedAttemptCount: number,
  to: TerminalWebhookDeliveryStatus,
): WebhookDeliveryTransitionInput {
  if (to === 'FAILED') {
    return {
      githubDeliveryId,
      expectedAttemptCount,
      to,
      safeErrorMessage: 'synthetic fenced worker failure',
    };
  }

  return { githubDeliveryId, expectedAttemptCount, to };
}

async function persistPullRequestEvent(
  githubDeliveryId: string,
  action: RelevantPullRequestAction,
  pullRequestInput: GithubPullRequestInput = pullRequest(),
): Promise<Extract<PersistPullRequestWebhookOutcome, { kind: 'processed' }>> {
  await persistence.upsertGithubInstallation(installation());
  const expectedAttemptCount = await beginDelivery(githubDeliveryId, action);
  const outcome = await persistence.persistPullRequestWebhook({
    githubDeliveryId,
    expectedAttemptCount,
    githubInstallationId: installation().githubInstallationId,
    action,
    repository: repository(),
    pullRequest: pullRequestInput,
  });

  if (outcome.kind !== 'processed') {
    throw new Error(`Expected processed outcome, received ${outcome.kind}`);
  }

  return outcome;
}

beforeAll(async () => {
  pglite = new PGlite();
  const migrationsDirectory = resolve(__dirname, '../migrations');
  const migrationFiles = (await readdir(migrationsDirectory))
    .filter((file) => /^\d{4}_.+\.sql$/.test(file))
    .sort();

  for (const migrationFile of migrationFiles) {
    const migration = await readFile(
      resolve(migrationsDirectory, migrationFile),
      'utf8',
    );
    for (const statement of migration.split('--> statement-breakpoint')) {
      if (statement.trim().length > 0) {
        await pglite.exec(statement);
      }
    }
  }

  database = drizzle(pglite, { schema });
  persistence = createGithubWebhookPersistence(database, {
    clock: {
      now: () => new Date(currentTime),
    },
    processingLeaseDurationMs: 60_000,
  });
});

beforeEach(async () => {
  currentTime = new Date('2026-08-01T10:00:00.000Z');
  await pglite.exec(
    'TRUNCATE TABLE github_installations, webhook_deliveries CASCADE',
  );
});

afterAll(async () => {
  await pglite.close();
});

describe('webhook delivery persistence', () => {
  it('records a delivery once under concurrent duplicate insertion', async () => {
    const input = {
      githubDeliveryId: 'delivery-concurrent-1',
      event: 'pull_request',
      action: 'opened',
    } as const;

    const outcomes = await Promise.all([
      persistence.recordWebhookDelivery(input),
      persistence.recordWebhookDelivery(input),
    ]);

    expect(outcomes.map((outcome) => outcome.kind).sort()).toEqual([
      'already_seen',
      'recorded',
    ]);
    expect(outcomes[0].delivery.id).toBe(outcomes[1].delivery.id);
    expect(outcomes[0].delivery.payload).toEqual({});

    const persisted = await database.select().from(webhookDeliveries);
    expect(persisted).toHaveLength(1);
  });

  it('enforces retry and terminal status boundaries with attempt metadata', async () => {
    const githubDeliveryId = 'delivery-retry-1';
    const recorded = await persistence.recordWebhookDelivery({
      githubDeliveryId,
      event: 'pull_request',
      action: 'opened',
    });
    expect(recorded.delivery.status).toBe('RECEIVED');
    expect(recorded.delivery.attemptCount).toBe(0);

    const firstAttempt = await persistence.transitionWebhookDelivery({
      githubDeliveryId,
      to: 'PROCESSING',
    });
    expect(firstAttempt.attemptCount).toBe(1);

    await expect(
      persistence.transitionWebhookDelivery({
        githubDeliveryId,
        to: 'PROCESSING',
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_WEBHOOK_DELIVERY_TRANSITION',
      currentStatus: 'PROCESSING',
    });

    const failed = await persistence.transitionWebhookDelivery({
      githubDeliveryId,
      expectedAttemptCount: firstAttempt.attemptCount,
      to: 'FAILED',
      safeErrorMessage: 'synthetic transient persistence failure',
    });
    expect(failed.lastError).toBe('synthetic transient persistence failure');
    expect(failed.processedAt).toBeNull();

    currentTime = new Date('2026-08-01T10:05:00.000Z');
    const retry = await persistence.transitionWebhookDelivery({
      githubDeliveryId,
      to: 'PROCESSING',
    });
    expect(retry.attemptCount).toBe(2);
    expect(retry.lastError).toBeNull();

    const processed = await persistence.transitionWebhookDelivery({
      githubDeliveryId,
      expectedAttemptCount: retry.attemptCount,
      to: 'PROCESSED',
    });
    expect(processed.processedAt).toEqual(currentTime);

    await expect(
      persistence.transitionWebhookDelivery({
        githubDeliveryId,
        expectedAttemptCount: retry.attemptCount,
        to: 'FAILED',
        safeErrorMessage: 'must not overwrite a terminal outcome',
      }),
    ).rejects.toBeInstanceOf(InvalidWebhookDeliveryTransitionError);

    const ignoredDeliveryId = 'delivery-ignored-1';
    const ignoredAttemptCount = await beginDelivery(
      ignoredDeliveryId,
      'unsupported_action',
    );
    const ignored = await persistence.transitionWebhookDelivery({
      githubDeliveryId: ignoredDeliveryId,
      expectedAttemptCount: ignoredAttemptCount,
      to: 'IGNORED',
    });
    expect(ignored).toMatchObject({
      status: 'IGNORED',
      attemptCount: 1,
      processedAt: currentTime,
    });
  });

  it('keeps a fresh PROCESSING claim leased to its current worker', async () => {
    const githubDeliveryId = 'delivery-fresh-lease-1';
    await beginDelivery(githubDeliveryId);
    currentTime = new Date('2026-08-01T10:00:59.999Z');

    await expect(
      persistence.transitionWebhookDelivery({
        githubDeliveryId,
        to: 'PROCESSING',
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_WEBHOOK_DELIVERY_TRANSITION',
      currentStatus: 'PROCESSING',
    });

    const [delivery] = await database
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.githubDeliveryId, githubDeliveryId));
    expect(delivery).toMatchObject({
      status: 'PROCESSING',
      attemptCount: 1,
      updatedAt: new Date('2026-08-01T10:00:00.000Z'),
    });
  });

  it('atomically lets only one competing worker reclaim an expired PROCESSING claim', async () => {
    const githubDeliveryId = 'delivery-expired-lease-1';
    await beginDelivery(githubDeliveryId);
    currentTime = new Date('2026-08-01T10:01:00.000Z');

    const results = await Promise.allSettled([
      persistence.transitionWebhookDelivery({
        githubDeliveryId,
        to: 'PROCESSING',
      }),
      persistence.transitionWebhookDelivery({
        githubDeliveryId,
        to: 'PROCESSING',
      }),
    ]);

    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected).toMatchObject({
      reason: {
        code: 'INVALID_WEBHOOK_DELIVERY_TRANSITION',
        currentStatus: 'PROCESSING',
      },
    });

    const [delivery] = await database
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.githubDeliveryId, githubDeliveryId));
    expect(delivery).toMatchObject({
      status: 'PROCESSING',
      attemptCount: 2,
      updatedAt: currentTime,
    });
  });

  it.each(['FAILED', 'IGNORED', 'PROCESSED'] as const)(
    'fences an expired worker from a $to terminal transition',
    async (to) => {
      const githubDeliveryId = `delivery-stale-${to.toLowerCase()}-1`;
      const { expiredAttemptCount, reclaimedAttemptCount } =
        await reclaimExpiredDelivery(githubDeliveryId);

      await expect(
        persistence.transitionWebhookDelivery(
          terminalTransition(githubDeliveryId, expiredAttemptCount, to),
        ),
      ).rejects.toBeInstanceOf(StaleWebhookDeliveryClaimError);

      const [stillClaimed] = await database
        .select()
        .from(webhookDeliveries)
        .where(eq(webhookDeliveries.githubDeliveryId, githubDeliveryId));
      expect(stillClaimed).toMatchObject({
        status: 'PROCESSING',
        attemptCount: reclaimedAttemptCount,
        lastError: null,
        processedAt: null,
      });

      const completed = await persistence.transitionWebhookDelivery({
        githubDeliveryId,
        expectedAttemptCount: reclaimedAttemptCount,
        to: 'PROCESSED',
      });
      expect(completed).toMatchObject({
        status: 'PROCESSED',
        attemptCount: reclaimedAttemptCount,
      });
    },
  );

  it('fences stale generations from every atomic webhook persistence path', async () => {
    const installationDeliveryId = 'delivery-stale-installation-persist-1';
    const installationClaim = await reclaimExpiredDelivery(
      installationDeliveryId,
      'created',
      'installation',
    );
    const installationInput = {
      githubDeliveryId: installationDeliveryId,
      installation: installation(),
      repositories: [],
    } as const;

    await expect(
      persistence.persistInstallationWebhook({
        ...installationInput,
        expectedAttemptCount: installationClaim.expiredAttemptCount,
      }),
    ).rejects.toBeInstanceOf(StaleWebhookDeliveryClaimError);
    expect(await database.select().from(githubInstallations)).toHaveLength(0);

    const persistedInstallation = await persistence.persistInstallationWebhook({
      ...installationInput,
      expectedAttemptCount: installationClaim.reclaimedAttemptCount,
    });
    expect(persistedInstallation).toMatchObject({
      kind: 'processed',
      delivery: {
        status: 'PROCESSED',
        attemptCount: installationClaim.reclaimedAttemptCount,
      },
    });

    const pullRequestDeliveryId = 'delivery-stale-pull-request-persist-1';
    const pullRequestClaim = await reclaimExpiredDelivery(
      pullRequestDeliveryId,
    );
    const pullRequestInput = {
      githubDeliveryId: pullRequestDeliveryId,
      githubInstallationId: installation().githubInstallationId,
      action: 'opened',
      repository: repository(),
      pullRequest: pullRequest(),
    } as const;

    await expect(
      persistence.persistPullRequestWebhook({
        ...pullRequestInput,
        expectedAttemptCount: pullRequestClaim.expiredAttemptCount,
      }),
    ).rejects.toBeInstanceOf(StaleWebhookDeliveryClaimError);
    expect(await database.select().from(repositories)).toHaveLength(0);
    expect(await database.select().from(pullRequests)).toHaveLength(0);
    expect(await database.select().from(backgroundJobs)).toHaveLength(0);

    const persistedPullRequest = await persistence.persistPullRequestWebhook({
      ...pullRequestInput,
      expectedAttemptCount: pullRequestClaim.reclaimedAttemptCount,
    });
    expect(persistedPullRequest).toMatchObject({
      kind: 'processed',
      delivery: {
        status: 'PROCESSED',
        attemptCount: pullRequestClaim.reclaimedAttemptCount,
      },
    });

    const repositoriesDeliveryId =
      'delivery-stale-installation-repositories-persist-1';
    const repositoriesClaim = await reclaimExpiredDelivery(
      repositoriesDeliveryId,
      'removed',
      'installation_repositories',
    );
    const accessUpdatedAt = new Date(currentTime);
    const repositoriesInput = {
      githubDeliveryId: repositoriesDeliveryId,
      action: 'removed',
      installation: installation({ githubUpdatedAt: accessUpdatedAt }),
      addedRepositories: [],
      removedRepositories: [repositoryReference()],
    } as const;

    await expect(
      persistence.persistInstallationRepositoriesWebhook({
        ...repositoriesInput,
        expectedAttemptCount: repositoriesClaim.expiredAttemptCount,
      }),
    ).rejects.toBeInstanceOf(StaleWebhookDeliveryClaimError);
    const [activeRepository] = await database.select().from(repositories);
    expect(activeRepository?.accessRevokedAt).toBeNull();

    const persistedRepositories =
      await persistence.persistInstallationRepositoriesWebhook({
        ...repositoriesInput,
        expectedAttemptCount: repositoriesClaim.reclaimedAttemptCount,
      });
    expect(persistedRepositories).toMatchObject({
      kind: 'processed',
      delivery: {
        status: 'PROCESSED',
        attemptCount: repositoriesClaim.reclaimedAttemptCount,
      },
      repositoryOutcomes: [
        { repository: { accessRevokedAt: accessUpdatedAt } },
      ],
    });
  });

  it('rejects an invalid processing lease duration at the validated factory boundary', () => {
    expect(() =>
      createGithubWebhookPersistence(database, {
        processingLeaseDurationMs: 0,
      }),
    ).toThrowError(WebhookPersistenceError);
  });

  it('Zod-validates the expected claim generation before a terminal write', async () => {
    const githubDeliveryId = 'delivery-invalid-claim-generation-1';
    await beginDelivery(githubDeliveryId);

    await expect(
      persistence.transitionWebhookDelivery({
        githubDeliveryId,
        expectedAttemptCount: 0,
        to: 'PROCESSED',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    const [delivery] = await database
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.githubDeliveryId, githubDeliveryId));
    expect(delivery).toMatchObject({ status: 'PROCESSING', attemptCount: 1 });
  });
});

describe('normalized GitHub entity upserts', () => {
  it('updates repeated installation, repository, and pull request inputs by immutable IDs', async () => {
    const activeInstallationOutcome =
      await persistence.upsertGithubInstallation(installation());
    expect(activeInstallationOutcome.kind).toBe('created');
    const activeInstallation = activeInstallationOutcome.installation;
    const initialRepository =
      await persistence.upsertInstallationRepository(repository());
    const initialPullRequestOutcome =
      await persistence.upsertPullRequest(pullRequest());
    expect(initialPullRequestOutcome.kind).toBe('created');
    const initialPullRequest = initialPullRequestOutcome.pullRequest;

    currentTime = new Date('2026-08-01T11:00:00.000Z');
    const suspendedAt = new Date('2026-08-01T10:59:00.000Z');
    const suspendedInstallationOutcome =
      await persistence.upsertGithubInstallation(
        installation({
          accountLogin: 'synthetic-org-renamed',
          status: 'SUSPENDED',
          githubUpdatedAt: suspendedAt,
        }),
      );
    expect(suspendedInstallationOutcome.kind).toBe('updated');
    const suspendedInstallation = suspendedInstallationOutcome.installation;
    const updatedRepository = await persistence.upsertInstallationRepository(
      repository({
        owner: 'synthetic-org-renamed',
        fullName: 'synthetic-org-renamed/review-service',
        isArchived: true,
      }),
    );
    const updatedPullRequestOutcome = await persistence.upsertPullRequest(
      pullRequest({
        title: 'Update synthetic review behavior',
        baseSha: SECOND_HEAD_SHA,
        headSha: BASE_SHA,
        githubUpdatedAt: new Date('2026-08-01T10:30:00.000Z'),
      }),
    );
    expect(updatedPullRequestOutcome.kind).toBe('updated');
    const updatedPullRequest = updatedPullRequestOutcome.pullRequest;

    expect(suspendedInstallation.githubInstallationId).toBe(
      activeInstallation.githubInstallationId,
    );
    expect(suspendedInstallation).toMatchObject({
      status: 'SUSPENDED',
      suspendedAt,
      deletedAt: null,
      accountLogin: 'synthetic-org-renamed',
    });
    expect(updatedRepository.id).toBe(initialRepository.id);
    expect(updatedRepository).toMatchObject({
      fullName: 'synthetic-org-renamed/review-service',
      isArchived: true,
    });
    expect(updatedPullRequest.id).toBe(initialPullRequest.id);
    expect(updatedPullRequest).toMatchObject({
      title: 'Update synthetic review behavior',
      baseSha: SECOND_HEAD_SHA,
      headSha: BASE_SHA,
    });

    const deletedAt = new Date('2026-08-01T11:30:00.000Z');
    const deletedInstallationOutcome =
      await persistence.upsertGithubInstallation(
        installation({
          status: 'DELETED',
          githubUpdatedAt: deletedAt,
        }),
      );
    expect(deletedInstallationOutcome.kind).toBe('updated');
    const deletedInstallation = deletedInstallationOutcome.installation;
    expect(deletedInstallation).toMatchObject({
      status: 'DELETED',
      suspendedAt,
      deletedAt,
    });
  });
});

describe('installation repository access', () => {
  it('persists installation-created repositories, revokes removals, and restores additions', async () => {
    const createdAttemptCount = await beginDelivery(
      'delivery-installation-created',
      'created',
      'installation',
    );
    const created = await persistence.persistInstallationWebhook({
      githubDeliveryId: 'delivery-installation-created',
      expectedAttemptCount: createdAttemptCount,
      installation: installation(),
      repositories: [repositoryReference()],
    });

    expect(created.kind).toBe('processed');
    expect(created.delivery.status).toBe('PROCESSED');
    expect(created.repositoryOutcomes).toHaveLength(1);
    expect(created.repositoryOutcomes[0]).toMatchObject({
      kind: 'created',
      requestedAccess: 'ACTIVE',
      repository: {
        githubRepositoryId: repositoryReference().githubRepositoryId,
        defaultBranch: null,
        isArchived: false,
        accessRevokedAt: null,
        accessUpdatedAt: INSTALLED_AT,
      },
    });

    currentTime = new Date('2026-08-01T10:10:00.000Z');
    const removedGithubUpdatedAt = new Date('2026-08-01T10:09:00.000Z');
    const removedAttemptCount = await beginDelivery(
      'delivery-installation-repository-removed',
      'removed',
      'installation_repositories',
    );
    const removed = await persistence.persistInstallationRepositoriesWebhook({
      githubDeliveryId: 'delivery-installation-repository-removed',
      expectedAttemptCount: removedAttemptCount,
      action: 'removed',
      installation: installation({
        githubUpdatedAt: removedGithubUpdatedAt,
      }),
      addedRepositories: [],
      removedRepositories: [
        repositoryReference(),
        repositoryReference({
          githubRepositoryId: 30_002n,
          name: 'unknown-service',
          fullName: 'synthetic-org/unknown-service',
        }),
      ],
    });

    expect(removed.kind).toBe('processed');
    expect(removed.repositoryOutcomes).toHaveLength(2);
    const revokedExisting = removed.repositoryOutcomes.find(
      (outcome) => outcome.repository.githubRepositoryId === 30_001n,
    );
    expect(revokedExisting).toMatchObject({
      requestedAccess: 'REVOKED',
      repository: {
        accessRevokedAt: removedGithubUpdatedAt,
        accessUpdatedAt: removedGithubUpdatedAt,
      },
    });
    const revokedUnknown = removed.repositoryOutcomes.find(
      (outcome) => outcome.repository.githubRepositoryId === 30_002n,
    );
    expect(revokedUnknown).toMatchObject({
      kind: 'created',
      requestedAccess: 'REVOKED',
      repository: {
        accessRevokedAt: removedGithubUpdatedAt,
      },
    });

    const metadataRefresh = await persistence.upsertInstallationRepository(
      repository({ defaultBranch: 'trunk' }),
    );
    expect(metadataRefresh).toMatchObject({
      defaultBranch: 'trunk',
      accessRevokedAt: removedGithubUpdatedAt,
      accessUpdatedAt: removedGithubUpdatedAt,
    });

    currentTime = new Date('2026-08-01T10:12:00.000Z');
    const delayedAddAttemptCount = await beginDelivery(
      'delivery-installation-repository-delayed-add',
      'added',
      'installation_repositories',
    );
    const delayedAdd = await persistence.persistInstallationRepositoriesWebhook(
      {
        githubDeliveryId: 'delivery-installation-repository-delayed-add',
        expectedAttemptCount: delayedAddAttemptCount,
        action: 'added',
        installation: installation({
          githubUpdatedAt: new Date('2026-08-01T10:05:00.000Z'),
        }),
        addedRepositories: [repositoryReference()],
        removedRepositories: [],
      },
    );
    expect(delayedAdd).toMatchObject({
      kind: 'ignored_stale',
      reason: 'GITHUB_UPDATED_AT_OLDER',
      delivery: { status: 'IGNORED' },
      installation: { githubUpdatedAt: removedGithubUpdatedAt },
    });

    currentTime = new Date('2026-08-01T10:15:00.000Z');
    const addedGithubUpdatedAt = new Date('2026-08-01T10:14:00.000Z');
    const addedAttemptCount = await beginDelivery(
      'delivery-installation-repository-added',
      'added',
      'installation_repositories',
    );
    const added = await persistence.persistInstallationRepositoriesWebhook({
      githubDeliveryId: 'delivery-installation-repository-added',
      expectedAttemptCount: addedAttemptCount,
      action: 'added',
      installation: installation({
        githubUpdatedAt: addedGithubUpdatedAt,
      }),
      addedRepositories: [repositoryReference()],
      removedRepositories: [],
    });

    expect(added.kind).toBe('processed');
    expect(added.repositoryOutcomes).toHaveLength(1);
    expect(added.repositoryOutcomes[0]).toMatchObject({
      kind: 'updated',
      requestedAccess: 'ACTIVE',
      repository: {
        accessRevokedAt: null,
        accessUpdatedAt: addedGithubUpdatedAt,
      },
    });

    const [persistedRepository] = await database
      .select()
      .from(repositories)
      .where(
        eq(
          repositories.githubRepositoryId,
          repositoryReference().githubRepositoryId,
        ),
      );
    expect(persistedRepository?.accessRevokedAt).toBeNull();
  });

  it('keeps a newer deleted installation terminal when an older active event arrives', async () => {
    const activeAttemptCount = await beginDelivery(
      'delivery-installation-active',
      'created',
      'installation',
    );
    await persistence.persistInstallationWebhook({
      githubDeliveryId: 'delivery-installation-active',
      expectedAttemptCount: activeAttemptCount,
      installation: installation(),
      repositories: [],
    });

    const deletedGithubUpdatedAt = new Date('2026-08-01T11:00:00.000Z');
    const deletedAttemptCount = await beginDelivery(
      'delivery-installation-deleted',
      'deleted',
      'installation',
    );
    const deleted = await persistence.persistInstallationWebhook({
      githubDeliveryId: 'delivery-installation-deleted',
      expectedAttemptCount: deletedAttemptCount,
      installation: installation({
        status: 'DELETED',
        githubUpdatedAt: deletedGithubUpdatedAt,
      }),
      repositories: [],
    });
    expect(deleted).toMatchObject({
      kind: 'processed',
      installation: {
        status: 'DELETED',
        deletedAt: deletedGithubUpdatedAt,
      },
    });

    const delayedActiveAttemptCount = await beginDelivery(
      'delivery-installation-delayed-active',
      'unsuspend',
      'installation',
    );
    const delayedActive = await persistence.persistInstallationWebhook({
      githubDeliveryId: 'delivery-installation-delayed-active',
      expectedAttemptCount: delayedActiveAttemptCount,
      installation: installation({
        status: 'ACTIVE',
        githubUpdatedAt: new Date('2026-08-01T10:30:00.000Z'),
      }),
      repositories: [],
    });

    expect(delayedActive).toMatchObject({
      kind: 'ignored_stale',
      reason: 'GITHUB_UPDATED_AT_OLDER',
      delivery: { status: 'IGNORED' },
      installation: {
        status: 'DELETED',
        deletedAt: deletedGithubUpdatedAt,
      },
    });
  });
});

describe('pull request webhook transaction', () => {
  it('atomically persists a .github repository PR, job, and Check Run intent', async () => {
    await persistence.upsertGithubInstallation(installation());
    const githubDeliveryId = 'delivery-dot-github-opened';
    const expectedAttemptCount = await beginDelivery(githubDeliveryId);

    const outcome = await persistence.persistPullRequestWebhook({
      githubDeliveryId,
      expectedAttemptCount,
      githubInstallationId: installation().githubInstallationId,
      action: 'opened',
      repository: repository({
        name: '.github',
        fullName: 'synthetic-org/.github',
      }),
      pullRequest: pullRequest(),
    });

    expect(outcome).toMatchObject({
      kind: 'processed',
      repository: { name: '.github', fullName: 'synthetic-org/.github' },
      job: { kind: 'scheduled', disposition: 'created' },
      checkRunIntent: { kind: 'reserved' },
      delivery: { status: 'PROCESSED' },
    });
    expect(await database.select().from(pullRequests)).toHaveLength(1);
    expect(await database.select().from(backgroundJobs)).toHaveLength(1);
    const [intent] = await database.select().from(githubCheckRuns);
    expect(intent).toMatchObject({
      status: 'queued',
      headSha: FIRST_HEAD_SHA,
    });
  });

  it('keeps same-head generation idempotent', async () => {
    const opened = await persistPullRequestEvent(
      'delivery-same-head-opened',
      'opened',
    );
    currentTime = new Date('2026-08-01T10:01:00.000Z');
    const repeated = await persistPullRequestEvent(
      'delivery-same-head-sync',
      'synchronize',
      pullRequest({ previousHeadSha: FIRST_HEAD_SHA }),
    );

    expect(opened.job).toMatchObject({
      kind: 'scheduled',
      disposition: 'created',
    });
    expect(repeated.job).toMatchObject({
      kind: 'scheduled',
      disposition: 'already_exists',
    });
    expect(opened.checkRunIntent.kind).toBe('reserved');
    expect(repeated.checkRunIntent.kind).toBe('already_reserved');
    if (opened.job.kind === 'scheduled' && repeated.job.kind === 'scheduled') {
      expect(repeated.job.job.id).toBe(opened.job.job.id);
      expect(repeated.job.supersededJobs).toHaveLength(0);
    }

    const jobs = await database.select().from(backgroundJobs);
    expect(jobs).toHaveLength(1);
    const intents = await database.select().from(githubCheckRuns);
    expect(intents).toHaveLength(1);
    expect(intents[0]).toMatchObject({
      headSha: FIRST_HEAD_SHA,
      status: 'queued',
      githubCheckRunId: null,
    });
    expect(repeated.delivery.status).toBe('PROCESSED');
  });

  it.each(['SUSPENDED', 'DELETED'] as const)(
    'ignores PR events when the installation is %s',
    async (status) => {
      const opened = await persistPullRequestEvent(
        `delivery-${status.toLowerCase()}-opened`,
        'opened',
      );
      await database.insert(quizzes).values({
        repositoryId: opened.repository.id,
        pullRequestNumber: opened.pullRequest.number,
        baseSha: BASE_SHA,
        headSha: FIRST_HEAD_SHA,
        status: 'READY',
        passingScore: 80,
        questionCount: 5,
        model: 'synthetic/model',
      });

      const statusChangedAt = new Date('2026-08-01T09:55:00.000Z');
      const installationOutcome = await persistence.upsertGithubInstallation(
        installation({
          status,
          githubUpdatedAt: statusChangedAt,
        }),
      );
      expect(installationOutcome).toMatchObject({
        kind: 'updated',
        installation: { status },
      });

      const pullRequestsBefore = await database.select().from(pullRequests);
      const jobsBefore = await database.select().from(backgroundJobs);
      const quizzesBefore = await database.select().from(quizzes);
      const intentsBefore = await database.select().from(githubCheckRuns);
      const githubDeliveryId = `delivery-${status.toLowerCase()}-sync`;
      const expectedAttemptCount = await beginDelivery(
        githubDeliveryId,
        'synchronize',
      );

      const ignored = await persistence.persistPullRequestWebhook({
        githubDeliveryId,
        expectedAttemptCount,
        githubInstallationId: installation().githubInstallationId,
        action: 'synchronize',
        repository: repository(),
        pullRequest: pullRequest({
          headSha: SECOND_HEAD_SHA,
          previousHeadSha: FIRST_HEAD_SHA,
          githubUpdatedAt: new Date('2026-08-01T10:00:00.000Z'),
        }),
      });

      expect(ignored).toMatchObject({
        kind: 'ignored_unauthorized',
        reason: 'INSTALLATION_NOT_ACTIVE',
        installation: { status },
        delivery: { status: 'IGNORED' },
      });
      expect(await database.select().from(pullRequests)).toEqual(
        pullRequestsBefore,
      );
      expect(await database.select().from(backgroundJobs)).toEqual(jobsBefore);
      expect(await database.select().from(quizzes)).toEqual(quizzesBefore);
      expect(await database.select().from(githubCheckRuns)).toEqual(
        intentsBefore,
      );
    },
  );

  it('ignores PR events when repository access is revoked', async () => {
    const opened = await persistPullRequestEvent(
      'delivery-revoked-opened',
      'opened',
    );
    await database.insert(quizzes).values({
      repositoryId: opened.repository.id,
      pullRequestNumber: opened.pullRequest.number,
      baseSha: BASE_SHA,
      headSha: FIRST_HEAD_SHA,
      status: 'READY',
      passingScore: 80,
      questionCount: 5,
      model: 'synthetic/model',
    });

    const accessRevokedAt = new Date('2026-08-01T09:55:00.000Z');
    const revokeAttemptCount = await beginDelivery(
      'delivery-revoked-access',
      'removed',
      'installation_repositories',
    );
    const revoked = await persistence.persistInstallationRepositoriesWebhook({
      githubDeliveryId: 'delivery-revoked-access',
      expectedAttemptCount: revokeAttemptCount,
      action: 'removed',
      installation: installation({ githubUpdatedAt: accessRevokedAt }),
      addedRepositories: [],
      removedRepositories: [repositoryReference()],
    });
    expect(revoked).toMatchObject({
      kind: 'processed',
      repositoryOutcomes: [
        {
          requestedAccess: 'REVOKED',
          repository: { accessRevokedAt },
        },
      ],
    });

    const pullRequestsBefore = await database.select().from(pullRequests);
    const jobsBefore = await database.select().from(backgroundJobs);
    const quizzesBefore = await database.select().from(quizzes);
    const intentsBefore = await database.select().from(githubCheckRuns);
    const secondInstallation = installation({
      githubInstallationId: 10_002n,
      githubAccountId: 20_002n,
      accountLogin: 'stale-owner',
      githubUpdatedAt: new Date('2026-08-01T09:56:00.000Z'),
    });
    await persistence.upsertGithubInstallation(secondInstallation);
    const ignoredAttemptCount = await beginDelivery(
      'delivery-revoked-sync',
      'synchronize',
    );
    const ignored = await persistence.persistPullRequestWebhook({
      githubDeliveryId: 'delivery-revoked-sync',
      expectedAttemptCount: ignoredAttemptCount,
      githubInstallationId: secondInstallation.githubInstallationId,
      action: 'synchronize',
      repository: repository({
        githubInstallationId: secondInstallation.githubInstallationId,
        owner: 'stale-owner',
        fullName: 'stale-owner/review-service',
      }),
      pullRequest: pullRequest({
        headSha: SECOND_HEAD_SHA,
        previousHeadSha: FIRST_HEAD_SHA,
        githubUpdatedAt: new Date('2026-08-01T10:00:00.000Z'),
      }),
    });

    expect(ignored).toMatchObject({
      kind: 'ignored_unauthorized',
      reason: 'REPOSITORY_ACCESS_REVOKED',
      repository: { accessRevokedAt },
      delivery: { status: 'IGNORED' },
    });
    expect(await database.select().from(pullRequests)).toEqual(
      pullRequestsBefore,
    );
    expect(await database.select().from(backgroundJobs)).toEqual(jobsBefore);
    expect(await database.select().from(quizzes)).toEqual(quizzesBefore);
    expect(await database.select().from(githubCheckRuns)).toEqual(
      intentsBefore,
    );
    const [persistedRepository] = await database.select().from(repositories);
    expect(persistedRepository).toMatchObject({
      githubInstallationId: installation().githubInstallationId,
      owner: repository().owner,
      fullName: repository().fullName,
      accessRevokedAt,
    });
  });

  it('supersedes obsolete jobs and quizzes when a new head is persisted', async () => {
    const opened = await persistPullRequestEvent(
      'delivery-new-head-opened',
      'opened',
    );
    expect(opened.job.kind).toBe('scheduled');

    const [oldQuiz] = await database
      .insert(quizzes)
      .values({
        repositoryId: opened.repository.id,
        pullRequestNumber: opened.pullRequest.number,
        baseSha: BASE_SHA,
        headSha: FIRST_HEAD_SHA,
        status: 'READY',
        passingScore: 80,
        questionCount: 5,
        model: 'synthetic/model',
      })
      .returning();

    currentTime = new Date('2026-08-01T10:02:00.000Z');
    const synchronized = await persistPullRequestEvent(
      'delivery-new-head-sync',
      'synchronize',
      pullRequest({
        headSha: SECOND_HEAD_SHA,
        previousHeadSha: FIRST_HEAD_SHA,
        githubUpdatedAt: new Date('2026-08-01T09:50:00.000Z'),
      }),
    );

    expect(synchronized.pullRequest.headSha).toBe(SECOND_HEAD_SHA);
    expect(synchronized.job).toMatchObject({
      kind: 'scheduled',
      disposition: 'created',
    });
    expect(synchronized.checkRunIntent.kind).toBe('reserved');
    if (synchronized.job.kind === 'scheduled') {
      expect(synchronized.job.supersededJobs).toHaveLength(1);
      expect(synchronized.job.supersededJobs[0]).toMatchObject({
        headSha: FIRST_HEAD_SHA,
        status: 'SUPERSEDED',
        supersededByJobId: synchronized.job.job.id,
      });
      expect(synchronized.job.supersededQuizIds).toEqual([oldQuiz?.id]);
    }

    const jobs = await database
      .select()
      .from(backgroundJobs)
      .orderBy(asc(backgroundJobs.createdAt));
    expect(jobs.map((job) => [job.headSha, job.status])).toEqual([
      [FIRST_HEAD_SHA, 'SUPERSEDED'],
      [SECOND_HEAD_SHA, 'PENDING'],
    ]);
    const intents = await database
      .select()
      .from(githubCheckRuns)
      .orderBy(asc(githubCheckRuns.createdAt));
    expect(intents.map((intent) => intent.headSha)).toEqual([
      FIRST_HEAD_SHA,
      SECOND_HEAD_SHA,
    ]);

    const [persistedQuiz] = await database
      .select()
      .from(quizzes)
      .where(
        eq(quizzes.id, oldQuiz?.id ?? '00000000-0000-0000-0000-000000000000'),
      );
    expect(persistedQuiz).toMatchObject({
      status: 'SUPERSEDED',
      supersededAt: currentTime,
    });
  });

  it('reactivates an exact completed quiz when the head recurs A to B to A', async () => {
    const opened = await persistPullRequestEvent(
      'delivery-recurrence-opened-a',
      'opened',
    );
    if (opened.job.kind !== 'scheduled') {
      throw new Error('Expected head A generation to be scheduled');
    }
    const [quizA] = await database
      .insert(quizzes)
      .values({
        repositoryId: opened.repository.id,
        pullRequestNumber: opened.pullRequest.number,
        baseSha: BASE_SHA,
        headSha: FIRST_HEAD_SHA,
        status: 'READY',
        passingScore: 80,
        questionCount: 5,
        model: 'synthetic/model',
        readyAt: currentTime,
      })
      .returning();
    if (quizA === undefined) {
      throw new Error('Expected the reusable head A quiz');
    }
    await database
      .update(backgroundJobs)
      .set({
        status: 'COMPLETED',
        quizId: quizA.id,
        completedAt: currentTime,
      })
      .where(eq(backgroundJobs.id, opened.job.job.id));

    currentTime = new Date('2026-08-01T10:02:00.000Z');
    const headB = await persistPullRequestEvent(
      'delivery-recurrence-sync-b',
      'synchronize',
      pullRequest({
        headSha: SECOND_HEAD_SHA,
        previousHeadSha: FIRST_HEAD_SHA,
        githubUpdatedAt: new Date('2026-08-01T09:50:00.000Z'),
      }),
    );
    expect(headB.job).toMatchObject({
      kind: 'scheduled',
      disposition: 'created',
    });
    expect(
      await database
        .select()
        .from(backgroundJobs)
        .where(eq(backgroundJobs.id, opened.job.job.id)),
    ).toEqual([
      expect.objectContaining({
        status: 'SUPERSEDED',
        quizId: quizA.id,
      }),
    ]);

    currentTime = new Date('2026-08-01T10:04:00.000Z');
    const returnedToA = await persistPullRequestEvent(
      'delivery-recurrence-sync-a',
      'synchronize',
      pullRequest({
        baseSha: SECOND_BASE_SHA,
        headSha: FIRST_HEAD_SHA,
        previousHeadSha: SECOND_HEAD_SHA,
        githubUpdatedAt: new Date('2026-08-01T09:55:00.000Z'),
      }),
    );

    expect(returnedToA.job).toMatchObject({
      kind: 'scheduled',
      disposition: 'reactivated',
      job: {
        id: opened.job.job.id,
        status: 'PENDING',
        quizId: quizA.id,
        attemptCount: 0,
        completedAt: null,
        payload: { baseSha: SECOND_BASE_SHA },
      },
    });
    const [restoredQuiz] = await database
      .select()
      .from(quizzes)
      .where(eq(quizzes.id, quizA.id));
    expect(restoredQuiz).toMatchObject({
      baseSha: BASE_SHA,
      status: 'READY',
      supersededAt: null,
    });
  });

  it('keeps head B current when delayed synchronize deliveries describe older transitions', async () => {
    await persistPullRequestEvent('delivery-order-opened-a', 'opened');
    const synchronizedToB = await persistPullRequestEvent(
      'delivery-order-sync-b',
      'synchronize',
      pullRequest({
        headSha: SECOND_HEAD_SHA,
        previousHeadSha: FIRST_HEAD_SHA,
        githubUpdatedAt: new Date('2026-08-01T09:50:00.000Z'),
      }),
    );
    if (synchronizedToB.job.kind !== 'scheduled') {
      throw new Error('Expected head B generation to be scheduled');
    }

    const [currentQuiz] = await database
      .insert(quizzes)
      .values({
        repositoryId: synchronizedToB.repository.id,
        pullRequestNumber: synchronizedToB.pullRequest.number,
        baseSha: BASE_SHA,
        headSha: SECOND_HEAD_SHA,
        status: 'READY',
        passingScore: 80,
        questionCount: 5,
        model: 'synthetic/model',
      })
      .returning();

    const duplicateAtoB = await persistPullRequestEvent(
      'delivery-order-delayed-duplicate-b',
      'synchronize',
      pullRequest({
        headSha: SECOND_HEAD_SHA,
        previousHeadSha: FIRST_HEAD_SHA,
        githubUpdatedAt: new Date('2026-08-01T09:52:00.000Z'),
      }),
    );
    expect(duplicateAtoB.pullRequestDisposition).toBe('idempotent');
    expect(duplicateAtoB.job).toMatchObject({
      kind: 'scheduled',
      disposition: 'already_exists',
    });

    currentTime = new Date('2026-08-01T10:05:00.000Z');
    const staleAttemptCount = await beginDelivery(
      'delivery-order-delayed-stale-a',
      'synchronize',
    );
    const stale = await persistence.persistPullRequestWebhook({
      githubDeliveryId: 'delivery-order-delayed-stale-a',
      expectedAttemptCount: staleAttemptCount,
      githubInstallationId: installation().githubInstallationId,
      action: 'synchronize',
      repository: repository(),
      pullRequest: pullRequest({
        headSha: FIRST_HEAD_SHA,
        previousHeadSha: EARLIER_HEAD_SHA,
        githubUpdatedAt: new Date('2026-08-01T09:48:00.000Z'),
      }),
    });

    expect(stale).toMatchObject({
      kind: 'ignored_stale',
      reason: 'GITHUB_UPDATED_AT_OLDER',
      delivery: { status: 'IGNORED' },
      pullRequest: {
        headSha: SECOND_HEAD_SHA,
        githubUpdatedAt: new Date('2026-08-01T09:52:00.000Z'),
      },
    });

    const conflictingAttemptCount = await beginDelivery(
      'delivery-order-conflicting-transition',
      'synchronize',
    );
    const conflicting = await persistence.persistPullRequestWebhook({
      githubDeliveryId: 'delivery-order-conflicting-transition',
      expectedAttemptCount: conflictingAttemptCount,
      githubInstallationId: installation().githubInstallationId,
      action: 'synchronize',
      repository: repository(),
      pullRequest: pullRequest({
        headSha: FIRST_HEAD_SHA,
        previousHeadSha: EARLIER_HEAD_SHA,
        githubUpdatedAt: new Date('2026-08-01T09:55:00.000Z'),
      }),
    });
    expect(conflicting).toMatchObject({
      kind: 'ignored_stale',
      reason: 'HEAD_TRANSITION_CONFLICT',
      delivery: { status: 'IGNORED' },
    });

    const delayedLifecycleAttemptCount = await beginDelivery(
      'delivery-order-delayed-ready',
      'ready_for_review',
    );
    const delayedLifecycle = await persistence.persistPullRequestWebhook({
      githubDeliveryId: 'delivery-order-delayed-ready',
      expectedAttemptCount: delayedLifecycleAttemptCount,
      githubInstallationId: installation().githubInstallationId,
      action: 'ready_for_review',
      repository: repository(),
      pullRequest: pullRequest({
        githubUpdatedAt: new Date('2026-08-01T09:51:00.000Z'),
      }),
    });
    expect(delayedLifecycle).toMatchObject({
      kind: 'ignored_stale',
      reason: 'GITHUB_UPDATED_AT_OLDER',
      delivery: { status: 'IGNORED' },
    });

    const [persistedPullRequest] = await database.select().from(pullRequests);
    expect(persistedPullRequest?.headSha).toBe(SECOND_HEAD_SHA);

    const jobs = await database
      .select()
      .from(backgroundJobs)
      .orderBy(asc(backgroundJobs.createdAt));
    expect(jobs.map((job) => [job.headSha, job.status])).toEqual([
      [FIRST_HEAD_SHA, 'SUPERSEDED'],
      [SECOND_HEAD_SHA, 'PENDING'],
    ]);
    expect(jobs[1]?.id).toBe(synchronizedToB.job.job.id);

    const [persistedCurrentQuiz] = await database
      .select()
      .from(quizzes)
      .where(
        eq(
          quizzes.id,
          currentQuiz?.id ?? '00000000-0000-0000-0000-000000000000',
        ),
      );
    expect(persistedCurrentQuiz?.status).toBe('READY');
  });

  it('supersedes active generation without creating work when the PR closes', async () => {
    const opened = await persistPullRequestEvent(
      'delivery-close-opened',
      'opened',
    );
    expect(opened.job.kind).toBe('scheduled');
    if (opened.job.kind !== 'scheduled') {
      throw new Error('Expected a scheduled synthetic job');
    }

    await database
      .update(backgroundJobs)
      .set({
        status: 'RUNNING',
        attemptCount: 1,
        lockedAt: currentTime,
        lockedBy: 'synthetic-worker',
        leaseExpiresAt: new Date(currentTime.getTime() + 60_000),
        claimGeneration: 1,
        startedAt: currentTime,
      })
      .where(eq(backgroundJobs.id, opened.job.job.id));

    const [readyQuiz] = await database
      .insert(quizzes)
      .values({
        repositoryId: opened.repository.id,
        pullRequestNumber: opened.pullRequest.number,
        baseSha: BASE_SHA,
        headSha: FIRST_HEAD_SHA,
        status: 'READY',
        passingScore: 80,
        questionCount: 5,
        model: 'synthetic/model',
      })
      .returning();

    currentTime = new Date('2026-08-01T10:03:00.000Z');
    const closedAt = new Date('2026-08-01T10:02:30.000Z');
    const closed = await persistPullRequestEvent(
      'delivery-close-closed',
      'closed',
      pullRequest({
        state: 'CLOSED',
        closedAt,
        githubUpdatedAt: closedAt,
      }),
    );

    expect(closed.pullRequest).toMatchObject({
      state: 'CLOSED',
      closedAt,
    });
    expect(closed.job).toMatchObject({
      kind: 'pull_request_closed',
    });
    expect(closed.checkRunIntent).toEqual({ kind: 'pull_request_closed' });
    if (closed.job.kind === 'pull_request_closed') {
      expect(closed.job.supersededJobs).toHaveLength(1);
      expect(closed.job.supersededJobs[0]).toMatchObject({
        status: 'SUPERSEDED',
        lockedAt: null,
        lockedBy: null,
      });
    }

    expect(await database.select().from(backgroundJobs)).toHaveLength(1);
    expect(await database.select().from(githubCheckRuns)).toHaveLength(1);
    const [persistedQuiz] = await database
      .select()
      .from(quizzes)
      .where(
        eq(quizzes.id, readyQuiz?.id ?? '00000000-0000-0000-0000-000000000000'),
      );
    expect(persistedQuiz?.status).toBe('SUPERSEDED');

    currentTime = new Date('2026-08-01T10:04:00.000Z');
    const reopened = await persistPullRequestEvent(
      'delivery-close-reopened',
      'reopened',
      pullRequest({
        githubUpdatedAt: new Date('2026-08-01T10:03:30.000Z'),
      }),
    );
    expect(reopened.job).toMatchObject({
      kind: 'scheduled',
      disposition: 'reactivated',
    });
    if (reopened.job.kind === 'scheduled') {
      expect(reopened.job.job).toMatchObject({
        id: opened.job.job.id,
        status: 'PENDING',
        attemptCount: 0,
      });
    }
  });

  it('rolls back entity writes when the delivery was not claimed for processing', async () => {
    const githubDeliveryId = 'delivery-not-processing';
    await persistence.recordWebhookDelivery({
      githubDeliveryId,
      event: 'pull_request',
      action: 'opened',
    });

    await expect(
      persistence.persistPullRequestWebhook({
        githubDeliveryId,
        expectedAttemptCount: 1,
        githubInstallationId: installation().githubInstallationId,
        action: 'opened',
        repository: repository(),
        pullRequest: pullRequest(),
      }),
    ).rejects.toBeInstanceOf(InvalidWebhookDeliveryTransitionError);

    await expect(
      persistence.upsertInstallationRepository(repository()),
    ).rejects.toMatchObject({
      code: 'GITHUB_INSTALLATION_NOT_FOUND',
    });
  });

  it('requires the payload installation ID to reference persisted account metadata', async () => {
    const githubDeliveryId = 'delivery-missing-installation';
    const expectedAttemptCount = await beginDelivery(githubDeliveryId);

    await expect(
      persistence.persistPullRequestWebhook({
        githubDeliveryId,
        expectedAttemptCount,
        githubInstallationId: installation().githubInstallationId,
        action: 'opened',
        repository: repository(),
        pullRequest: pullRequest(),
      }),
    ).rejects.toMatchObject({
      code: 'GITHUB_INSTALLATION_NOT_FOUND',
    });

    expect(await database.select().from(githubInstallations)).toHaveLength(0);
    expect(await database.select().from(repositories)).toHaveLength(0);
    expect(await database.select().from(pullRequests)).toHaveLength(0);
    const [delivery] = await database.select().from(webhookDeliveries);
    expect(delivery?.status).toBe('PROCESSING');
  });

  it('atomically rolls back PR, job, and delivery completion when intent reservation fails', async () => {
    await persistence.upsertGithubInstallation(installation());
    const githubDeliveryId = 'delivery-unsafe-check-run-id';
    const expectedAttemptCount = await beginDelivery(githubDeliveryId);
    const unsafePullRequestId = BigInt(Number.MAX_SAFE_INTEGER) + 1n;

    await expect(
      persistence.persistPullRequestWebhook({
        githubDeliveryId,
        expectedAttemptCount,
        githubInstallationId: installation().githubInstallationId,
        action: 'opened',
        repository: repository(),
        pullRequest: pullRequest({
          githubPullRequestId: unsafePullRequestId,
        }),
      }),
    ).rejects.toMatchObject({ code: 'UNSAFE_GITHUB_ID' });

    expect(await database.select().from(repositories)).toHaveLength(0);
    expect(await database.select().from(pullRequests)).toHaveLength(0);
    expect(await database.select().from(backgroundJobs)).toHaveLength(0);
    expect(await database.select().from(githubCheckRuns)).toHaveLength(0);
    const [delivery] = await database.select().from(webhookDeliveries);
    expect(delivery).toMatchObject({
      githubDeliveryId,
      status: 'PROCESSING',
      attemptCount: expectedAttemptCount,
    });
  });
});
