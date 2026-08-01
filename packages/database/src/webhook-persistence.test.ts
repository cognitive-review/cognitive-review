import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { PGlite } from '@electric-sql/pglite';
import { asc, eq } from 'drizzle-orm';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import * as schema from './schema/index.js';
import { backgroundJobs, quizzes, webhookDeliveries } from './schema/index.js';
import { createGithubWebhookPersistence } from './webhook-persistence.js';
import {
  InvalidWebhookDeliveryTransitionError,
  type GithubInstallationInput,
  type GithubPullRequestInput,
  type GithubRepositoryInput,
  type GithubWebhookPersistence,
  type PersistPullRequestWebhookOutcome,
  type RelevantPullRequestAction,
} from './webhook-persistence.types.js';

const FIRST_HEAD_SHA = 'a'.repeat(40);
const SECOND_HEAD_SHA = 'b'.repeat(40);
const BASE_SHA = 'c'.repeat(40);
const INSTALLED_AT = new Date('2026-07-01T09:00:00.000Z');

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
    statusChangedAt: INSTALLED_AT,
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
    ...overrides,
  };
}

async function beginDelivery(
  githubDeliveryId: string,
  action = 'opened',
): Promise<void> {
  await persistence.recordWebhookDelivery({
    githubDeliveryId,
    event: 'pull_request',
    action,
  });
  await persistence.transitionWebhookDelivery({
    githubDeliveryId,
    to: 'PROCESSING',
  });
}

async function persistPullRequestEvent(
  githubDeliveryId: string,
  action: RelevantPullRequestAction,
  pullRequestInput: GithubPullRequestInput = pullRequest(),
): Promise<PersistPullRequestWebhookOutcome> {
  await beginDelivery(githubDeliveryId, action);
  return persistence.persistPullRequestWebhook({
    githubDeliveryId,
    action,
    installation: installation(),
    repository: repository(),
    pullRequest: pullRequestInput,
  });
}

beforeAll(async () => {
  pglite = new PGlite();
  const migration = await readFile(
    resolve(__dirname, '../migrations/0000_initial_schema.sql'),
    'utf8',
  );

  for (const statement of migration.split('--> statement-breakpoint')) {
    if (statement.trim().length > 0) {
      await pglite.exec(statement);
    }
  }

  database = drizzle(pglite, { schema });
  persistence = createGithubWebhookPersistence(database, {
    clock: {
      now: () => new Date(currentTime),
    },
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
      to: 'PROCESSED',
    });
    expect(processed.processedAt).toEqual(currentTime);

    await expect(
      persistence.transitionWebhookDelivery({
        githubDeliveryId,
        to: 'FAILED',
        safeErrorMessage: 'must not overwrite a terminal outcome',
      }),
    ).rejects.toBeInstanceOf(InvalidWebhookDeliveryTransitionError);

    const ignoredDeliveryId = 'delivery-ignored-1';
    await beginDelivery(ignoredDeliveryId, 'unsupported_action');
    const ignored = await persistence.transitionWebhookDelivery({
      githubDeliveryId: ignoredDeliveryId,
      to: 'IGNORED',
    });
    expect(ignored).toMatchObject({
      status: 'IGNORED',
      attemptCount: 1,
      processedAt: currentTime,
    });
  });
});

describe('normalized GitHub entity upserts', () => {
  it('updates repeated installation, repository, and pull request inputs by immutable IDs', async () => {
    const activeInstallation =
      await persistence.upsertGithubInstallation(installation());
    const initialRepository =
      await persistence.upsertInstallationRepository(repository());
    const initialPullRequest =
      await persistence.upsertPullRequest(pullRequest());

    currentTime = new Date('2026-08-01T11:00:00.000Z');
    const suspendedAt = new Date('2026-08-01T10:59:00.000Z');
    const suspendedInstallation = await persistence.upsertGithubInstallation(
      installation({
        accountLogin: 'synthetic-org-renamed',
        status: 'SUSPENDED',
        statusChangedAt: suspendedAt,
      }),
    );
    const updatedRepository = await persistence.upsertInstallationRepository(
      repository({
        owner: 'synthetic-org-renamed',
        fullName: 'synthetic-org-renamed/review-service',
        isArchived: true,
      }),
    );
    const updatedPullRequest = await persistence.upsertPullRequest(
      pullRequest({
        title: 'Update synthetic review behavior',
        baseSha: SECOND_HEAD_SHA,
        headSha: BASE_SHA,
      }),
    );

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
    const deletedInstallation = await persistence.upsertGithubInstallation(
      installation({
        status: 'DELETED',
        statusChangedAt: deletedAt,
      }),
    );
    expect(deletedInstallation).toMatchObject({
      status: 'DELETED',
      suspendedAt: null,
      deletedAt,
    });
  });
});

describe('pull request webhook transaction', () => {
  it('keeps same-head generation idempotent', async () => {
    const opened = await persistPullRequestEvent(
      'delivery-same-head-opened',
      'opened',
    );
    currentTime = new Date('2026-08-01T10:01:00.000Z');
    const repeated = await persistPullRequestEvent(
      'delivery-same-head-sync',
      'synchronize',
    );

    expect(opened.job).toMatchObject({
      kind: 'scheduled',
      disposition: 'created',
    });
    expect(repeated.job).toMatchObject({
      kind: 'scheduled',
      disposition: 'already_exists',
    });
    if (opened.job.kind === 'scheduled' && repeated.job.kind === 'scheduled') {
      expect(repeated.job.job.id).toBe(opened.job.job.id);
      expect(repeated.job.supersededJobs).toHaveLength(0);
    }

    const jobs = await database.select().from(backgroundJobs);
    expect(jobs).toHaveLength(1);
    expect(repeated.delivery.status).toBe('PROCESSED');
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
      pullRequest({ headSha: SECOND_HEAD_SHA }),
    );

    expect(synchronized.pullRequest.headSha).toBe(SECOND_HEAD_SHA);
    expect(synchronized.job).toMatchObject({
      kind: 'scheduled',
      disposition: 'created',
    });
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
        lockedAt: currentTime,
        lockedBy: 'synthetic-worker',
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
      }),
    );

    expect(closed.pullRequest).toMatchObject({
      state: 'CLOSED',
      closedAt,
    });
    expect(closed.job).toMatchObject({
      kind: 'pull_request_closed',
    });
    if (closed.job.kind === 'pull_request_closed') {
      expect(closed.job.supersededJobs).toHaveLength(1);
      expect(closed.job.supersededJobs[0]).toMatchObject({
        status: 'SUPERSEDED',
        lockedAt: null,
        lockedBy: null,
      });
    }

    expect(await database.select().from(backgroundJobs)).toHaveLength(1);
    const [persistedQuiz] = await database
      .select()
      .from(quizzes)
      .where(
        eq(quizzes.id, readyQuiz?.id ?? '00000000-0000-0000-0000-000000000000'),
      );
    expect(persistedQuiz?.status).toBe('READY');

    currentTime = new Date('2026-08-01T10:04:00.000Z');
    const reopened = await persistPullRequestEvent(
      'delivery-close-reopened',
      'reopened',
      pullRequest(),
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
        action: 'opened',
        installation: installation(),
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
});
