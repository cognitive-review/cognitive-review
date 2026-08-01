import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';

import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createGenerateQuizJobPersistence } from './generate-quiz-jobs.js';
import type {
  GenerateQuizJobClaim,
  GenerateQuizJobPersistence,
} from './generate-quiz-jobs.types.js';
import { createGithubCheckRunDeliveryOutboxPersistence } from './github-check-run-delivery-outbox.js';
import type {
  GithubCheckRunDeliveryClaim,
  GithubCheckRunDeliveryOutboxPersistence,
} from './github-check-run-delivery-outbox.types.js';
import * as schema from './schema/index.js';
import { createGithubWebhookPersistence } from './webhook-persistence.js';
import type { GithubWebhookPersistence } from './webhook-persistence.types.js';
import {
  backgroundJobs,
  githubCheckRunDeliveries,
  githubCheckRuns,
  githubInstallations,
  pullRequests,
  quizzes,
  repositories,
} from './schema/index.js';

const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const SECOND_HEAD_SHA = 'c'.repeat(40);
const NOW = new Date('2026-08-01T16:00:00.000Z');
const migrationsDirectory = resolve(__dirname, '../migrations');

let currentTime = new Date(NOW);
let pglite: PGlite;
let database: PgliteDatabase<typeof schema>;
let jobs: GenerateQuizJobPersistence;
let outbox: GithubCheckRunDeliveryOutboxPersistence;
let webhooks: GithubWebhookPersistence;

async function applyMigrations(databaseClient: PGlite): Promise<void> {
  const files = (await readdir(migrationsDirectory))
    .filter((file) => /^\d{4}_.+\.sql$/u.test(file))
    .sort();
  for (const file of files) {
    const migration = await readFile(
      resolve(migrationsDirectory, file),
      'utf8',
    );
    for (const statement of migration.split('--> statement-breakpoint')) {
      if (statement.trim().length > 0) {
        await databaseClient.exec(statement);
      }
    }
  }
}

async function repositoryId(): Promise<string> {
  const repository = await database.query.repositories.findFirst();
  if (repository === undefined) {
    throw new Error('Expected the synthetic repository');
  }
  return repository.id;
}

async function insertPullRequest(
  number: number,
  headSha: string,
): Promise<void> {
  await database.insert(pullRequests).values({
    repositoryId: await repositoryId(),
    githubPullRequestId: BigInt(40_000 + number),
    number,
    title: `Synthetic delivery PR ${String(number)}`,
    body: null,
    state: 'OPEN',
    isDraft: false,
    authorGithubUserId: 50_001n,
    baseSha: BASE_SHA,
    headSha,
    htmlUrl: `https://github.com/synthetic-org/review-service/pull/${String(number)}`,
    openedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  });
}

async function insertCheckRun(
  number = 17,
  headSha = HEAD_SHA,
  githubCheckRunId: bigint | null = 80_001n,
): Promise<string> {
  const [checkRun] = await database
    .insert(githubCheckRuns)
    .values({
      githubCheckRunId,
      externalId: `cognitive-review:v1:30001:${String(40_000 + number)}:${headSha}`,
      repositoryId: await repositoryId(),
      pullRequestNumber: number,
      headSha,
      status: githubCheckRunId === null ? 'queued' : 'in_progress',
      conclusion: null,
      detailsUrl: 'https://app.cognitivereview.dev/',
      title: 'Generating Cognitive Review quiz',
      summary: 'Quiz generation in progress',
      startedAt: githubCheckRunId === null ? null : NOW,
      createdAt: NOW,
      updatedAt: NOW,
    })
    .returning();
  if (checkRun === undefined) {
    throw new Error('Expected the synthetic Check Run');
  }
  return checkRun.id;
}

async function claimJob(
  number = 17,
  headSha = HEAD_SHA,
  maxAttempts = 5,
): Promise<GenerateQuizJobClaim> {
  const repositoryDatabaseId = await repositoryId();
  await database.insert(backgroundJobs).values({
    type: 'GENERATE_QUIZ',
    repositoryId: repositoryDatabaseId,
    pullRequestNumber: number,
    headSha,
    payload: {
      repositoryId: repositoryDatabaseId,
      pullRequestNumber: number,
      baseSha: BASE_SHA,
      headSha,
    },
    maxAttempts,
    availableAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  });
  const claimed = await jobs.claimNext({
    claimantId: `generation-worker-${String(number)}`,
    leaseDurationSeconds: 60,
  });
  if (claimed.kind !== 'claimed') {
    throw new Error('Expected the synthetic generation job claim');
  }
  return claimed.claim;
}

async function attachReadyQuiz(
  claim: GenerateQuizJobClaim,
  number = 17,
  headSha = HEAD_SHA,
): Promise<string> {
  const [quiz] = await database
    .insert(quizzes)
    .values({
      repositoryId: await repositoryId(),
      pullRequestNumber: number,
      baseSha: BASE_SHA,
      headSha,
      status: 'READY',
      passingScore: 80,
      questionCount: 4,
      model: 'synthetic/model',
      readyAt: NOW,
      createdAt: NOW,
      updatedAt: NOW,
    })
    .returning();
  if (quiz === undefined) {
    throw new Error('Expected the synthetic READY quiz');
  }
  await database
    .update(backgroundJobs)
    .set({ quizId: quiz.id })
    .where(eq(backgroundJobs.id, claim.jobId));
  return quiz.id;
}

async function enqueueAction(
  claim: GenerateQuizJobClaim,
  quizId: string,
  detailsUrl = `https://app.cognitivereview.dev/q/${quizId}`,
) {
  return outbox.enqueue({
    claim,
    payload: { kind: 'action_required', quizId, detailsUrl },
  });
}

async function enqueueFailure(
  claim: GenerateQuizJobClaim,
  failure: 'configuration' | 'quiz_generation' = 'quiz_generation',
) {
  return outbox.enqueue({
    claim,
    payload: {
      kind: 'failure',
      failure,
      detailsUrl: 'https://app.cognitivereview.dev/',
      safeErrorCode:
        failure === 'configuration'
          ? 'QUIZ_CONFIGURATION_INVALID'
          : 'QUIZ_GENERATION_FAILED',
    },
  });
}

async function claimDelivery(
  claimantId = 'delivery-worker',
  leaseDurationSeconds = 60,
): Promise<GithubCheckRunDeliveryClaim> {
  const claimed = await outbox.claimNext({
    claimantId,
    leaseDurationSeconds,
  });
  if (claimed.kind !== 'claimed') {
    throw new Error('Expected the synthetic delivery claim');
  }
  return claimed.claim;
}

beforeAll(async () => {
  pglite = new PGlite();
  await applyMigrations(pglite);
  database = drizzle(pglite, { schema });
  const testClock = { now: () => new Date(currentTime) };
  jobs = createGenerateQuizJobPersistence(database, { testClock });
  outbox = createGithubCheckRunDeliveryOutboxPersistence(database, {
    testClock,
  });
  webhooks = createGithubWebhookPersistence(database, {
    clock: testClock,
  });
});

beforeEach(async () => {
  currentTime = new Date(NOW);
  await pglite.exec('TRUNCATE TABLE github_installations CASCADE');
  await database.insert(githubInstallations).values({
    githubInstallationId: 10_001n,
    githubAccountId: 20_001n,
    accountLogin: 'synthetic-org',
    accountType: 'Organization',
    status: 'ACTIVE',
    installedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  });
  await database.insert(repositories).values({
    githubInstallationId: 10_001n,
    githubRepositoryId: 30_001n,
    owner: 'synthetic-org',
    name: 'review-service',
    fullName: 'synthetic-org/review-service',
    defaultBranch: 'main',
    isPrivate: true,
    createdAt: NOW,
    updatedAt: NOW,
  });
  await insertPullRequest(17, HEAD_SHA);
});

afterAll(async () => pglite.close());

describe('GitHub Check Run delivery outbox', () => {
  it('atomically finalizes an action-required job and waits for provider creation', async () => {
    const claim = await claimJob();
    await insertCheckRun(17, HEAD_SHA, null);
    const quizId = await attachReadyQuiz(claim);

    const enqueued = await enqueueAction(claim, quizId);

    expect(enqueued).toMatchObject({
      kind: 'enqueued',
      job: {
        status: 'COMPLETED',
        quizId,
        lockedBy: null,
        completedAt: NOW,
      },
      delivery: {
        idempotencyKey: `quiz-ready:${quizId}`,
        status: 'PENDING',
        payload: {
          kind: 'action_required',
          quizId,
          questionCount: 4,
          passingScore: 80,
        },
      },
    });
    await expect(enqueueAction(claim, quizId)).resolves.toMatchObject({
      kind: 'already_enqueued',
      job: { status: 'COMPLETED' },
    });
    await expect(
      outbox.claimNext({
        claimantId: 'early-worker',
        leaseDurationSeconds: 60,
      }),
    ).resolves.toEqual({ kind: 'none_available' });

    await database.update(githubCheckRuns).set({
      githubCheckRunId: 80_001n,
      status: 'in_progress',
      startedAt: NOW,
    });
    await expect(
      outbox.claimNext({
        claimantId: 'ready-worker',
        leaseDurationSeconds: 60,
      }),
    ).resolves.toMatchObject({
      kind: 'claimed',
      target: {
        installationId: 10_001,
        githubRepositoryId: 30_001,
        owner: 'synthetic-org',
        repository: 'review-service',
        githubPullRequestId: 40_017,
        pullRequestNumber: 17,
        githubCheckRunId: 80_001,
        headSha: HEAD_SHA,
      },
    });
  });

  it.each(['configuration', 'quiz_generation'] as const)(
    'atomically and idempotently finalizes a %s failure intent',
    async (failure) => {
      const claim = await claimJob();
      await insertCheckRun();

      const enqueued = await enqueueFailure(claim, failure);

      expect(enqueued).toMatchObject({
        kind: 'enqueued',
        job: {
          status: 'FAILED',
          completedAt: NOW,
          lastErrorCode:
            failure === 'configuration'
              ? 'QUIZ_CONFIGURATION_INVALID'
              : 'QUIZ_GENERATION_FAILED',
        },
        delivery: {
          status: 'PENDING',
          quizId: null,
          payload: { kind: 'failure', failure },
        },
      });
      await expect(enqueueFailure(claim, failure)).resolves.toMatchObject({
        kind: 'already_enqueued',
      });
    },
  );

  it('atomically enqueues generic failure from a reclaimed finalize-only generation claim', async () => {
    const crashed = await claimJob(17, HEAD_SHA, 1);
    await insertCheckRun();
    currentTime = new Date('2026-08-01T16:01:00.000Z');
    const reclaimed = await jobs.claimNext({
      claimantId: 'finalize-only-worker',
      leaseDurationSeconds: 60,
    });
    if (reclaimed.kind !== 'claimed') {
      throw new Error('Expected the finalize-only generation claim');
    }
    expect(reclaimed).toMatchObject({
      mode: 'finalize_only',
      job: { id: crashed.jobId, attemptCount: 1 },
    });

    await expect(enqueueFailure(reclaimed.claim)).resolves.toMatchObject({
      kind: 'enqueued',
      job: {
        status: 'FAILED',
        completedAt: currentTime,
        lastErrorCode: 'QUIZ_GENERATION_FAILED',
      },
      delivery: { status: 'PENDING' },
    });
  });

  it('rejects a conflicting terminal outcome and invalid exact-head quiz', async () => {
    const claim = await claimJob();
    await insertCheckRun();
    const quizId = await attachReadyQuiz(claim);
    await enqueueAction(claim, quizId);

    await expect(enqueueFailure(claim)).rejects.toMatchObject({
      code: 'DELIVERY_CONFLICT',
    });

    await pglite.exec('TRUNCATE TABLE github_installations CASCADE');
    currentTime = new Date(NOW);
    await database.insert(githubInstallations).values({
      githubInstallationId: 10_001n,
      githubAccountId: 20_001n,
      accountLogin: 'synthetic-org',
      accountType: 'Organization',
      status: 'ACTIVE',
    });
    await database.insert(repositories).values({
      githubInstallationId: 10_001n,
      githubRepositoryId: 30_001n,
      owner: 'synthetic-org',
      name: 'review-service',
      fullName: 'synthetic-org/review-service',
    });
    await insertPullRequest(17, HEAD_SHA);
    const secondClaim = await claimJob();
    await insertCheckRun();
    const [wrongQuiz] = await database
      .insert(quizzes)
      .values({
        repositoryId: await repositoryId(),
        pullRequestNumber: 17,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
        status: 'GENERATING',
        passingScore: 80,
        questionCount: 4,
        model: 'synthetic/model',
      })
      .returning();
    if (wrongQuiz === undefined) {
      throw new Error('Expected the nonready quiz');
    }
    await database
      .update(backgroundJobs)
      .set({ quizId: wrongQuiz.id })
      .where(eq(backgroundJobs.id, secondClaim.jobId));
    await expect(
      enqueueAction(secondClaim, wrongQuiz.id),
    ).rejects.toMatchObject({ code: 'QUIZ_CONTEXT_MISMATCH' });
  });

  it('reactivates the completed exact-head delivery across A to B to A reconciliation', async () => {
    const firstClaim = await claimJob();
    await insertCheckRun();
    const quizId = await attachReadyQuiz(firstClaim);
    const first = await enqueueAction(firstClaim, quizId);
    if (first.kind !== 'enqueued') {
      throw new Error('Expected the initial delivery intent');
    }

    await database
      .update(pullRequests)
      .set({ headSha: SECOND_HEAD_SHA })
      .where(eq(pullRequests.number, 17));
    await webhooks.reconcileGenerateQuizJob({
      githubRepositoryId: 30_001n,
      pullRequestNumber: 17,
      baseSha: BASE_SHA,
      headSha: SECOND_HEAD_SHA,
      githubDeliveryId: null,
      action: 'synchronize',
    });
    await database
      .update(pullRequests)
      .set({ headSha: HEAD_SHA })
      .where(eq(pullRequests.number, 17));
    await webhooks.reconcileGenerateQuizJob({
      githubRepositoryId: 30_001n,
      pullRequestNumber: 17,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      githubDeliveryId: null,
      action: 'synchronize',
    });
    const reclaimed = await jobs.claimNext({
      claimantId: 'reopened-generation-worker',
      leaseDurationSeconds: 60,
    });
    if (reclaimed.kind !== 'claimed') {
      throw new Error('Expected the reactivated generation claim');
    }

    const reactivated = await enqueueAction(reclaimed.claim, quizId);

    expect(reactivated).toMatchObject({
      kind: 'already_enqueued',
      job: { status: 'COMPLETED', quizId },
      delivery: {
        id: first.delivery.id,
        status: 'PENDING',
        attemptCount: 0,
        claimGeneration: 1,
        completedAt: null,
      },
    });
    expect(await database.select().from(githubCheckRunDeliveries)).toHaveLength(
      1,
    );
  });

  it('replaces a failed delivery outcome after same-head close and reopen recovery', async () => {
    const firstClaim = await claimJob();
    await insertCheckRun();
    const first = await enqueueFailure(firstClaim, 'configuration');
    if (first.kind !== 'enqueued') {
      throw new Error('Expected the initial failure intent');
    }

    await database
      .update(pullRequests)
      .set({ state: 'CLOSED', closedAt: NOW })
      .where(eq(pullRequests.number, 17));
    await webhooks.reconcileGenerateQuizJob({
      githubRepositoryId: 30_001n,
      pullRequestNumber: 17,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      githubDeliveryId: null,
      action: 'closed',
    });
    await database
      .update(pullRequests)
      .set({ state: 'OPEN', closedAt: null })
      .where(eq(pullRequests.number, 17));
    await webhooks.reconcileGenerateQuizJob({
      githubRepositoryId: 30_001n,
      pullRequestNumber: 17,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      githubDeliveryId: null,
      action: 'reopened',
    });
    const reclaimed = await jobs.claimNext({
      claimantId: 'recovery-generation-worker',
      leaseDurationSeconds: 60,
    });
    if (reclaimed.kind !== 'claimed') {
      throw new Error('Expected the recovered generation claim');
    }
    const quizId = await attachReadyQuiz(reclaimed.claim);

    const recovered = await enqueueAction(reclaimed.claim, quizId);

    expect(recovered).toMatchObject({
      kind: 'already_enqueued',
      job: { status: 'COMPLETED', quizId },
      delivery: {
        id: first.delivery.id,
        idempotencyKey: `quiz-ready:${quizId}`,
        status: 'PENDING',
        quizId,
        payload: { kind: 'action_required', quizId },
      },
    });
  });

  it('waits for an incompatible prior delivery lease before replacing recurrence intent', async () => {
    const firstClaim = await claimJob();
    await insertCheckRun();
    const first = await enqueueFailure(firstClaim, 'configuration');
    if (first.kind !== 'enqueued') {
      throw new Error('Expected the initial failure intent');
    }
    await claimDelivery('old-delivery-worker', 30);

    await database
      .update(pullRequests)
      .set({ state: 'CLOSED', closedAt: NOW })
      .where(eq(pullRequests.number, 17));
    await webhooks.reconcileGenerateQuizJob({
      githubRepositoryId: 30_001n,
      pullRequestNumber: 17,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      githubDeliveryId: null,
      action: 'closed',
    });
    await database
      .update(pullRequests)
      .set({ state: 'OPEN', closedAt: null })
      .where(eq(pullRequests.number, 17));
    await webhooks.reconcileGenerateQuizJob({
      githubRepositoryId: 30_001n,
      pullRequestNumber: 17,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      githubDeliveryId: null,
      action: 'reopened',
    });
    const reclaimed = await jobs.claimNext({
      claimantId: 'new-generation-worker',
      leaseDurationSeconds: 60,
    });
    if (reclaimed.kind !== 'claimed') {
      throw new Error('Expected the reactivated job claim');
    }
    const quizId = await attachReadyQuiz(reclaimed.claim);

    await expect(enqueueAction(reclaimed.claim, quizId)).resolves.toMatchObject(
      {
        kind: 'delivery_in_flight',
        delivery: {
          id: first.delivery.id,
          status: 'RUNNING',
          leaseOwner: 'old-delivery-worker',
        },
        job: {
          status: 'RUNNING',
          leaseExpiresAt: new Date('2026-08-01T16:00:30.000Z'),
        },
        retryAt: new Date('2026-08-01T16:00:30.000Z'),
      },
    );
    currentTime = new Date('2026-08-01T16:00:30.000Z');
    const resumed = await jobs.claimNext({
      claimantId: 'resumed-generation-worker',
      leaseDurationSeconds: 60,
    });
    if (resumed.kind !== 'claimed') {
      throw new Error('Expected the released generation job claim');
    }
    await expect(enqueueAction(resumed.claim, quizId)).resolves.toMatchObject({
      kind: 'already_enqueued',
      delivery: {
        id: first.delivery.id,
        status: 'PENDING',
        payload: { kind: 'action_required', quizId },
      },
      job: { status: 'COMPLETED', quizId },
    });
  });

  it('lets concurrent workers claim distinct delivery intents', async () => {
    const firstClaim = await claimJob();
    await insertCheckRun();
    await enqueueFailure(firstClaim);
    await insertPullRequest(18, SECOND_HEAD_SHA);
    const secondClaim = await claimJob(18, SECOND_HEAD_SHA);
    await insertCheckRun(18, SECOND_HEAD_SHA, 80_002n);
    await enqueueFailure(secondClaim, 'configuration');

    const outcomes = await Promise.all([
      outbox.claimNext({ claimantId: 'worker-a', leaseDurationSeconds: 60 }),
      outbox.claimNext({ claimantId: 'worker-b', leaseDurationSeconds: 60 }),
    ]);

    expect(outcomes.every((outcome) => outcome.kind === 'claimed')).toBe(true);
    expect(
      new Set(
        outcomes.flatMap((outcome) =>
          outcome.kind === 'claimed' ? [outcome.delivery.id] : [],
        ),
      ).size,
    ).toBe(2);
  });

  it('reclaims an expired lease and fences the stale delivery generation', async () => {
    const jobClaim = await claimJob();
    await insertCheckRun();
    await enqueueFailure(jobClaim);
    const stale = await claimDelivery('stale-worker', 30);
    currentTime = new Date('2026-08-01T16:00:30.000Z');
    const current = await claimDelivery('current-worker', 60);

    await expect(
      outbox.retry({
        claim: stale,
        retryAfterSeconds: 1,
        safeErrorCode: 'STALE_RETRY',
      }),
    ).resolves.toMatchObject({ kind: 'claim_lost' });
    await expect(
      outbox.retry({
        claim: current,
        retryAfterSeconds: 1,
        safeErrorCode: 'GITHUB_UNAVAILABLE',
      }),
    ).resolves.toMatchObject({ kind: 'retried' });
  });

  it('supersedes a stale-head delivery before provider dispatch', async () => {
    const claim = await claimJob();
    await insertCheckRun();
    await enqueueFailure(claim);
    await database
      .update(pullRequests)
      .set({ headSha: SECOND_HEAD_SHA })
      .where(eq(pullRequests.number, 17));

    await expect(
      outbox.claimNext({
        claimantId: 'stale-worker',
        leaseDurationSeconds: 60,
      }),
    ).resolves.toEqual({ kind: 'none_available' });
    const delivery = await database.query.githubCheckRunDeliveries.findFirst();
    expect(delivery).toMatchObject({
      status: 'SUPERSEDED',
      completedAt: NOW,
      lastErrorCode: 'DELIVERY_CONTEXT_SUPERSEDED',
    });
  });

  it('fulfills action-required delivery and updates local Check Run atomically', async () => {
    const jobClaim = await claimJob();
    await insertCheckRun();
    const quizId = await attachReadyQuiz(jobClaim);
    await enqueueAction(jobClaim, quizId);
    const claim = await claimDelivery();

    await expect(outbox.fulfill({ claim })).resolves.toMatchObject({
      kind: 'fulfilled',
      delivery: {
        status: 'COMPLETED',
        providerDeliveredAt: NOW,
        completedAt: NOW,
        leaseOwner: null,
      },
    });
    await expect(outbox.fulfill({ claim })).resolves.toMatchObject({
      kind: 'already_fulfilled',
    });
    const checkRun = await database.query.githubCheckRuns.findFirst();
    expect(checkRun).toMatchObject({
      quizId,
      status: 'completed',
      conclusion: 'action_required',
      completedAt: NOW,
    });
  });

  it('never downgrades an exact-head Check Run that already succeeded', async () => {
    const jobClaim = await claimJob();
    await insertCheckRun();
    await enqueueFailure(jobClaim);
    await database.update(githubCheckRuns).set({
      status: 'completed',
      conclusion: 'success',
      completedAt: NOW,
    });

    await expect(
      outbox.claimNext({ claimantId: 'late-worker', leaseDurationSeconds: 60 }),
    ).resolves.toEqual({ kind: 'none_available' });
    expect(
      await database.query.githubCheckRunDeliveries.findFirst(),
    ).toMatchObject({
      status: 'SUPERSEDED',
      lastErrorCode: 'CHECK_ALREADY_SUCCESS',
    });
    expect(await database.query.githubCheckRuns.findFirst()).toMatchObject({
      conclusion: 'success',
    });
  });

  it('fences a success written after delivery claim but before local fulfillment', async () => {
    const jobClaim = await claimJob();
    await insertCheckRun();
    await enqueueFailure(jobClaim);
    const claim = await claimDelivery();
    await database.update(githubCheckRuns).set({
      status: 'completed',
      conclusion: 'success',
      completedAt: NOW,
    });

    await expect(outbox.fulfill({ claim })).resolves.toMatchObject({
      kind: 'superseded',
      delivery: { lastErrorCode: 'CHECK_ALREADY_SUCCESS' },
    });
    expect(await database.query.githubCheckRuns.findFirst()).toMatchObject({
      conclusion: 'success',
    });
  });

  it('keeps transient retries durably reclaimable after the attempt cap', async () => {
    const jobClaim = await claimJob();
    await insertCheckRun();
    const enqueued = await enqueueFailure(jobClaim);
    if (enqueued.kind !== 'enqueued') {
      throw new Error('Expected the delivery intent');
    }
    await database
      .update(githubCheckRunDeliveries)
      .set({ maxAttempts: 1 })
      .where(eq(githubCheckRunDeliveries.id, enqueued.delivery.id));
    const first = await claimDelivery('retry-one');
    await outbox.retry({
      claim: first,
      retryAfterSeconds: 0,
      safeErrorCode: 'GITHUB_UNAVAILABLE',
    });
    const second = await claimDelivery('retry-two');

    expect(second.generation).toBe(2);
    const delivery = await database.query.githubCheckRunDeliveries.findFirst();
    expect(delivery).toMatchObject({
      status: 'RUNNING',
      attemptCount: 1,
      completedAt: null,
    });
  });

  it('supports explicit terminal operator failure with safe error codes', async () => {
    const jobClaim = await claimJob();
    await insertCheckRun();
    await enqueueFailure(jobClaim);
    const claim = await claimDelivery();

    await expect(
      outbox.fail({ claim, safeErrorCode: 'GITHUB_PERMISSION_DENIED' }),
    ).resolves.toMatchObject({
      kind: 'failed',
      delivery: {
        status: 'FAILED',
        completedAt: NOW,
        lastErrorCode: 'GITHUB_PERMISSION_DENIED',
      },
    });
  });
});
