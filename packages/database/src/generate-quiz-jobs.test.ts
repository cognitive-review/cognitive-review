import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';

import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createGenerateQuizJobPersistence } from './generate-quiz-jobs.js';
import {
  type GenerateQuizJobPersistence,
  GenerateQuizJobPersistenceError,
} from './generate-quiz-jobs.types.js';
import * as schema from './schema/index.js';
import {
  backgroundJobs,
  githubInstallations,
  pullRequests,
  quizzes,
  repositories,
  type BackgroundJob,
} from './schema/index.js';

const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const SECOND_HEAD_SHA = 'c'.repeat(40);
const NOW = new Date('2026-08-01T12:00:00.000Z');
const migrationsDirectory = resolve(__dirname, '../migrations');

let currentTime = new Date(NOW);
let pglite: PGlite;
let database: PgliteDatabase<typeof schema>;
let persistence: GenerateQuizJobPersistence;

async function applyMigrationFile(
  databaseClient: PGlite,
  migrationFile: string,
): Promise<void> {
  const migration = await readFile(
    resolve(migrationsDirectory, migrationFile),
    'utf8',
  );
  for (const statement of migration.split('--> statement-breakpoint')) {
    if (statement.trim().length > 0) {
      await databaseClient.exec(statement);
    }
  }
}

async function applyMigrations(
  databaseClient: PGlite,
  maximumIndex = Number.POSITIVE_INFINITY,
): Promise<void> {
  const migrationFiles = (await readdir(migrationsDirectory))
    .filter((file) => {
      const match = /^(\d{4})_.+\.sql$/.exec(file);
      return match !== null && Number(match[1]) <= maximumIndex;
    })
    .sort();
  for (const migrationFile of migrationFiles) {
    await applyMigrationFile(databaseClient, migrationFile);
  }
}

async function repositoryId(): Promise<string> {
  const [repository] = await database.select().from(repositories).limit(1);
  if (repository === undefined) {
    throw new Error('Expected the synthetic repository');
  }
  return repository.id;
}

async function insertSecondPullRequest(): Promise<void> {
  await database.insert(pullRequests).values({
    repositoryId: await repositoryId(),
    githubPullRequestId: 40_002n,
    number: 18,
    title: 'Add another quiz queue fixture',
    body: null,
    state: 'OPEN',
    isDraft: true,
    authorGithubUserId: 50_002n,
    baseSha: BASE_SHA,
    headSha: SECOND_HEAD_SHA,
    htmlUrl: 'https://github.com/synthetic-org/review-service/pull/18',
    openedAt: NOW,
    githubUpdatedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  });
}

async function insertJob(
  pullRequestNumber = 17,
  options: {
    readonly availableAt?: Date;
    readonly maxAttempts?: number;
  } = {},
): Promise<BackgroundJob> {
  const repositoryDatabaseId = await repositoryId();
  const [pullRequest] = await database
    .select()
    .from(pullRequests)
    .where(eq(pullRequests.number, pullRequestNumber))
    .limit(1);
  if (pullRequest === undefined) {
    throw new Error('Expected the synthetic pull request');
  }
  const [job] = await database
    .insert(backgroundJobs)
    .values({
      type: 'GENERATE_QUIZ',
      repositoryId: repositoryDatabaseId,
      pullRequestNumber,
      headSha: pullRequest.headSha,
      payload: {
        repositoryId: repositoryDatabaseId,
        pullRequestNumber,
        baseSha: pullRequest.baseSha,
        headSha: pullRequest.headSha,
      },
      availableAt: options.availableAt ?? NOW,
      maxAttempts: options.maxAttempts ?? 5,
      createdAt: NOW,
      updatedAt: NOW,
    })
    .returning();
  if (job === undefined) {
    throw new Error('Expected the synthetic job');
  }
  return job;
}

async function claimNext(claimantId = 'worker-a', leaseDurationSeconds = 60) {
  return persistence.claimNext({ claimantId, leaseDurationSeconds });
}

async function capturePersistenceError(
  operation: Promise<unknown>,
): Promise<GenerateQuizJobPersistenceError> {
  try {
    await operation;
  } catch (error: unknown) {
    if (error instanceof GenerateQuizJobPersistenceError) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected a GenerateQuizJobPersistenceError');
}

beforeAll(async () => {
  pglite = new PGlite();
  await applyMigrations(pglite);
  database = drizzle(pglite, { schema });
  persistence = createGenerateQuizJobPersistence(database, {
    testClock: { now: () => new Date(currentTime) },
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
    githubUpdatedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  });
  const [repository] = await database
    .insert(repositories)
    .values({
      githubInstallationId: 10_001n,
      githubRepositoryId: 30_001n,
      owner: 'synthetic-org',
      name: 'review-service',
      fullName: 'synthetic-org/review-service',
      defaultBranch: 'main',
      isPrivate: true,
      isArchived: false,
      accessRevokedAt: null,
      accessUpdatedAt: NOW,
      createdAt: NOW,
      updatedAt: NOW,
    })
    .returning();
  if (repository === undefined) {
    throw new Error('Expected the synthetic repository');
  }
  await database.insert(pullRequests).values({
    repositoryId: repository.id,
    githubPullRequestId: 40_001n,
    number: 17,
    title: 'Generate a durable synthetic quiz',
    body: 'Synthetic pull request body.',
    state: 'OPEN',
    isDraft: false,
    authorGithubUserId: 50_001n,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    htmlUrl: 'https://github.com/synthetic-org/review-service/pull/17',
    openedAt: NOW,
    githubUpdatedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  });
});

afterAll(async () => {
  await pglite.close();
});

describe('generate-quiz job persistence', () => {
  it('claims due work with an immutable authorized context', async () => {
    const job = await insertJob();

    const claimed = await claimNext();

    expect(claimed).toMatchObject({
      kind: 'claimed',
      job: {
        id: job.id,
        status: 'RUNNING',
        attemptCount: 1,
        claimGeneration: 1,
        lockedBy: 'worker-a',
      },
      claim: {
        jobId: job.id,
        claimantId: 'worker-a',
        generation: 1,
        leaseExpiresAt: new Date('2026-08-01T12:01:00.000Z'),
      },
      context: {
        installationId: 10_001,
        repository: {
          githubRepositoryId: 30_001,
          owner: 'synthetic-org',
          name: 'review-service',
        },
        pullRequest: {
          githubPullRequestId: 40_001,
          number: 17,
          title: 'Generate a durable synthetic quiz',
          body: 'Synthetic pull request body.',
          baseSha: BASE_SHA,
          headSha: HEAD_SHA,
        },
      },
    });
  });

  it('lets concurrent workers claim distinct eligible jobs', async () => {
    await insertJob();
    await insertSecondPullRequest();
    await insertJob(18);

    const outcomes = await Promise.all([
      claimNext('worker-a'),
      claimNext('worker-b'),
    ]);

    expect(outcomes.every((outcome) => outcome.kind === 'claimed')).toBe(true);
    expect(
      new Set(
        outcomes.flatMap((outcome) =>
          outcome.kind === 'claimed' ? [outcome.claim.jobId] : [],
        ),
      ).size,
    ).toBe(2);
  });

  it('uses the authoritative clock for retry readiness', async () => {
    await insertJob();
    const claimed = await claimNext('retry-worker');
    if (claimed.kind !== 'claimed') {
      throw new Error('Expected the synthetic claim');
    }

    const retried = await persistence.retry({
      claim: claimed.claim,
      retryAfterSeconds: 120,
      safeErrorCode: 'OPENROUTER_RATE_LIMITED',
    });

    expect(retried).toMatchObject({
      kind: 'retried',
      job: {
        status: 'FAILED',
        availableAt: new Date('2026-08-01T12:02:00.000Z'),
        lockedBy: null,
        leaseExpiresAt: null,
        lastError: null,
        lastErrorCode: 'OPENROUTER_RATE_LIMITED',
      },
    });
    currentTime = new Date('2026-08-01T12:01:59.999Z');
    expect(await claimNext('early-worker')).toEqual({
      kind: 'none_available',
    });
    currentTime = new Date('2026-08-01T12:02:00.000Z');
    expect(await claimNext('due-worker')).toMatchObject({
      kind: 'claimed',
      job: { attemptCount: 2, claimGeneration: 2 },
    });
  });

  it('reclaims an expired lease and fences the stale claimant', async () => {
    await insertJob();
    const first = await claimNext('stale-worker', 30);
    if (first.kind !== 'claimed') {
      throw new Error('Expected the first synthetic claim');
    }
    currentTime = new Date('2026-08-01T12:00:30.000Z');

    const current = await claimNext('current-worker', 60);
    if (current.kind !== 'claimed') {
      throw new Error('Expected the reclaimed synthetic job');
    }
    expect(current).toMatchObject({
      job: { attemptCount: 2, claimGeneration: 2 },
    });
    expect(
      await persistence.fail({
        claim: first.claim,
        safeErrorCode: 'STALE_WORKER_FAILURE',
      }),
    ).toMatchObject({ kind: 'claim_lost' });
    expect(
      await persistence.retry({
        claim: current.claim,
        retryAfterSeconds: 1,
        safeErrorCode: 'CURRENT_WORKER_RETRY',
      }),
    ).toMatchObject({ kind: 'retried' });
  });

  it('keeps the final attempt durably claimable for failure finalization', async () => {
    await insertJob(17, { maxAttempts: 1 });
    const claimed = await claimNext('final-worker', 30);
    if (claimed.kind !== 'claimed') {
      throw new Error('Expected the final synthetic claim');
    }

    expect(
      await persistence.retry({
        claim: claimed.claim,
        retryAfterSeconds: 60,
        safeErrorCode: 'FINAL_RETRY_FAILURE',
      }),
    ).toMatchObject({
      kind: 'finalize_required',
      job: { status: 'RUNNING', completedAt: null },
    });

    currentTime = new Date('2026-08-01T12:00:30.000Z');
    const finalize = await claimNext('finalizer-worker', 30);
    expect(finalize).toMatchObject({
      kind: 'claimed',
      mode: 'finalize_only',
      job: { status: 'RUNNING', attemptCount: 1, claimGeneration: 2 },
    });
    currentTime = new Date('2026-08-01T12:01:00.000Z');
    expect(await claimNext('second-finalizer', 30)).toMatchObject({
      kind: 'claimed',
      mode: 'finalize_only',
      job: { status: 'RUNNING', attemptCount: 1, claimGeneration: 3 },
    });
  });

  it.each(['closed', 'stale_head', 'revoked', 'inactive'] as const)(
    'supersedes %s work instead of claiming it',
    async (condition) => {
      const job = await insertJob();
      if (condition === 'closed') {
        await database
          .update(pullRequests)
          .set({ state: 'CLOSED', closedAt: NOW })
          .where(eq(pullRequests.number, 17));
      } else if (condition === 'stale_head') {
        await database
          .update(pullRequests)
          .set({ headSha: SECOND_HEAD_SHA })
          .where(eq(pullRequests.number, 17));
      } else if (condition === 'revoked') {
        await database.update(repositories).set({ accessRevokedAt: NOW });
      } else {
        await database.update(githubInstallations).set({ status: 'SUSPENDED' });
      }

      expect(await claimNext()).toEqual({ kind: 'none_available' });
      const [superseded] = await database
        .select()
        .from(backgroundJobs)
        .where(eq(backgroundJobs.id, job.id));
      expect(superseded).toMatchObject({
        status: 'SUPERSEDED',
        completedAt: NOW,
        lastErrorCode: 'JOB_CONTEXT_SUPERSEDED',
      });
    },
  );

  it('quarantines a malformed payload and continues to valid work', async () => {
    const malformed = await insertJob();
    await database
      .update(backgroundJobs)
      .set({
        payload: {
          repositoryId: await repositoryId(),
          pullRequestNumber: 17,
          baseSha: BASE_SHA,
          headSha: 'invalid',
        },
      })
      .where(eq(backgroundJobs.id, malformed.id));
    await insertSecondPullRequest();
    const valid = await insertJob(18);

    expect(await claimNext()).toMatchObject({
      kind: 'claimed',
      job: { id: valid.id },
    });
    expect(await claimNext('cleanup-worker')).toEqual({
      kind: 'none_available',
    });
    const [quarantined] = await database
      .select()
      .from(backgroundJobs)
      .where(eq(backgroundJobs.id, malformed.id));
    expect(quarantined).toMatchObject({
      status: 'SUPERSEDED',
      lastErrorCode: 'JOB_CONTEXT_SUPERSEDED',
    });
  });

  it('completes only with a READY quiz for the exact claimed head', async () => {
    await insertJob();
    const claimed = await claimNext('completion-worker');
    if (claimed.kind !== 'claimed') {
      throw new Error('Expected the completion claim');
    }
    const [wrongHeadQuiz] = await database
      .insert(quizzes)
      .values({
        repositoryId: await repositoryId(),
        pullRequestNumber: 17,
        baseSha: BASE_SHA,
        headSha: SECOND_HEAD_SHA,
        status: 'READY',
        passingScore: 80,
        questionCount: 5,
        model: 'synthetic/model',
        readyAt: NOW,
        createdAt: NOW,
        updatedAt: NOW,
      })
      .returning();
    if (wrongHeadQuiz === undefined) {
      throw new Error('Expected the wrong-head quiz fixture');
    }
    expect(
      await capturePersistenceError(
        persistence.complete({
          claim: claimed.claim,
          quizId: wrongHeadQuiz.id,
        }),
      ),
    ).toMatchObject({ code: 'QUIZ_CONTEXT_MISMATCH' });
    const [quiz] = await database
      .insert(quizzes)
      .values({
        repositoryId: await repositoryId(),
        pullRequestNumber: 17,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
        status: 'PENDING',
        passingScore: 80,
        questionCount: 5,
        model: 'synthetic/model',
        createdAt: NOW,
        updatedAt: NOW,
      })
      .returning();
    if (quiz === undefined) {
      throw new Error('Expected the synthetic quiz');
    }

    expect(
      await capturePersistenceError(
        persistence.complete({ claim: claimed.claim, quizId: quiz.id }),
      ),
    ).toMatchObject({ code: 'QUIZ_NOT_READY' });
    await database
      .update(quizzes)
      .set({ status: 'READY', readyAt: NOW })
      .where(eq(quizzes.id, quiz.id));

    expect(
      await persistence.complete({ claim: claimed.claim, quizId: quiz.id }),
    ).toMatchObject({
      kind: 'completed',
      job: {
        status: 'COMPLETED',
        quizId: quiz.id,
        completedAt: NOW,
        lockedBy: null,
      },
    });
  });

  it('reuses an exact-head quiz when only the base branch has advanced', async () => {
    await insertJob();
    const claimed = await claimNext('base-advance-worker');
    if (claimed.kind !== 'claimed') {
      throw new Error('Expected the base-advance claim');
    }
    const [quiz] = await database
      .insert(quizzes)
      .values({
        repositoryId: await repositoryId(),
        pullRequestNumber: 17,
        baseSha: SECOND_HEAD_SHA,
        headSha: HEAD_SHA,
        status: 'READY',
        passingScore: 80,
        questionCount: 5,
        model: 'synthetic/model',
        readyAt: NOW,
        createdAt: NOW,
        updatedAt: NOW,
      })
      .returning();
    if (quiz === undefined) {
      throw new Error('Expected the exact-head quiz fixture');
    }

    await expect(
      persistence.complete({ claim: claimed.claim, quizId: quiz.id }),
    ).resolves.toMatchObject({
      kind: 'completed',
      job: { status: 'COMPLETED', quizId: quiz.id },
    });
  });

  it('supersedes a live claim when its head changes before a terminal write', async () => {
    await insertJob();
    const claimed = await claimNext('superseded-worker');
    if (claimed.kind !== 'claimed') {
      throw new Error('Expected the superseded claim');
    }
    await database
      .update(pullRequests)
      .set({ headSha: SECOND_HEAD_SHA })
      .where(eq(pullRequests.number, 17));

    expect(
      await persistence.fail({
        claim: claimed.claim,
        safeErrorCode: 'PROVIDER_FAILURE',
      }),
    ).toMatchObject({
      kind: 'superseded',
      job: { status: 'SUPERSEDED' },
    });
  });

  it('explicitly supersedes a fenced live claim with a validated safe code', async () => {
    await insertJob();
    const claimed = await claimNext('github-stale-worker');
    if (claimed.kind !== 'claimed') {
      throw new Error('Expected the explicit supersession claim');
    }

    await expect(
      persistence.supersede({
        claim: claimed.claim,
        safeErrorCode: 'GITHUB_TARGET_STALE',
      }),
    ).resolves.toMatchObject({
      kind: 'superseded',
      job: {
        status: 'SUPERSEDED',
        completedAt: NOW,
        lockedAt: null,
        lockedBy: null,
        leaseExpiresAt: null,
        lastError: null,
        lastErrorCode: 'GITHUB_TARGET_STALE',
      },
    });
  });

  it('rejects unsafe supersession codes and fences expired supersession claims', async () => {
    await insertJob();
    const claimed = await claimNext('github-closed-worker', 30);
    if (claimed.kind !== 'claimed') {
      throw new Error('Expected the fenced supersession claim');
    }

    await expect(
      capturePersistenceError(
        persistence.supersede({
          claim: claimed.claim,
          safeErrorCode: 'closed because provider said so',
        }),
      ),
    ).resolves.toMatchObject({ code: 'INVALID_INPUT' });
    currentTime = new Date('2026-08-01T12:00:30.000Z');
    await expect(
      persistence.supersede({
        claim: claimed.claim,
        safeErrorCode: 'GITHUB_PULL_REQUEST_CLOSED',
      }),
    ).resolves.toMatchObject({
      kind: 'claim_lost',
      job: { status: 'RUNNING', lockedBy: 'github-closed-worker' },
    });
  });

  it('validates safe error codes without persisting provider text', async () => {
    await insertJob();
    const claimed = await claimNext('failure-worker');
    if (claimed.kind !== 'claimed') {
      throw new Error('Expected the failure claim');
    }

    const error = await capturePersistenceError(
      persistence.fail({
        claim: claimed.claim,
        safeErrorCode: 'provider exposed repository source',
      }),
    );
    expect(error.code).toBe('INVALID_INPUT');
    expect(
      await persistence.fail({
        claim: claimed.claim,
        safeErrorCode: 'PROVIDER_VALIDATION_FAILED',
      }),
    ).toMatchObject({
      kind: 'failed',
      job: {
        status: 'FAILED',
        lastError: null,
        lastErrorCode: 'PROVIDER_VALIDATION_FAILED',
      },
    });
  });

  it('normalizes legacy running, exhausted, and unsafe-error rows', async () => {
    const legacyDatabase = new PGlite();
    try {
      await applyMigrations(legacyDatabase, 3);
      await legacyDatabase.exec(`
        INSERT INTO github_installations (
          github_installation_id, github_account_id, account_login,
          account_type, status, installed_at
        ) VALUES (10001, 20001, 'synthetic-org', 'Organization', 'ACTIVE', now());
        INSERT INTO repositories (
          id, github_installation_id, github_repository_id, owner, name,
          full_name, is_private, is_archived
        ) VALUES (
          '11111111-1111-4111-8111-111111111111', 10001, 30001,
          'synthetic-org', 'review-service', 'synthetic-org/review-service',
          true, false
        );
        INSERT INTO pull_requests (
          repository_id, github_pull_request_id, number, title, state,
          is_draft, author_github_user_id, base_sha, head_sha, html_url,
          opened_at
        ) VALUES (
          '11111111-1111-4111-8111-111111111111', 40001, 17,
          'Legacy job PR', 'OPEN', false, 50001, '${BASE_SHA}', '${HEAD_SHA}',
          'https://github.com/synthetic-org/review-service/pull/17', now()
        );
        INSERT INTO background_jobs (
          id, type, status, repository_id, pull_request_number, head_sha,
          payload, attempt_count, max_attempts, locked_at, locked_by, last_error
        ) VALUES
        (
          '22222222-2222-4222-8222-222222222222', 'GENERATE_QUIZ', 'RUNNING',
          '11111111-1111-4111-8111-111111111111', 17, '${HEAD_SHA}',
          '{}', 1, 5, now(), 'legacy-worker', 'unsafe legacy provider text'
        ),
        (
          '33333333-3333-4333-8333-333333333333', 'GENERATE_QUIZ', 'PENDING',
          '11111111-1111-4111-8111-111111111111', 17, '${SECOND_HEAD_SHA}',
          '{}', 5, 5, null, null, 'unsafe exhausted error'
        );
      `);

      await applyMigrationFile(
        legacyDatabase,
        '0004_generate_quiz_job_dispatch.sql',
      );
      const migrated = await legacyDatabase.query<{
        status: string;
        attempt_count: number;
        completed_at: Date | null;
        locked_by: string | null;
        lease_expires_at: Date | null;
        claim_generation: number;
        last_error: string | null;
        last_error_code: string | null;
      }>(`
        SELECT status, attempt_count, completed_at, locked_by,
          lease_expires_at, claim_generation, last_error, last_error_code
        FROM background_jobs
        ORDER BY id
      `);

      expect(migrated.rows).toEqual([
        expect.objectContaining({
          status: 'FAILED',
          attempt_count: 1,
          completed_at: null,
          locked_by: null,
          lease_expires_at: null,
          claim_generation: 0,
          last_error: null,
          last_error_code: 'LEGACY_RUNNING_REQUEUED',
        }),
        expect.objectContaining({
          status: 'FAILED',
          attempt_count: 5,
          locked_by: null,
          lease_expires_at: null,
          claim_generation: 0,
          last_error: null,
          last_error_code: 'MAX_ATTEMPTS_EXHAUSTED',
        }),
      ]);
      expect(migrated.rows[1]?.completed_at).toBeInstanceOf(Date);
    } finally {
      await legacyDatabase.close();
    }
  });
});
