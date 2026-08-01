import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { z } from 'zod';

import {
  type ClaimNextGenerateQuizJobInput,
  type ClaimNextGenerateQuizJobOutcome,
  type CompleteGenerateQuizJobInput,
  type CompleteGenerateQuizJobOutcome,
  type FailGenerateQuizJobInput,
  type FailGenerateQuizJobOutcome,
  type GenerateQuizJobClaim,
  type GenerateQuizJobTestClock,
  type GenerateQuizJobContext,
  type GenerateQuizJobPayloadContext,
  type GenerateQuizJobPersistence,
  GenerateQuizJobPersistenceError,
  type GenerateQuizJobValidationIssue,
  type RetryGenerateQuizJobInput,
  type RetryGenerateQuizJobOutcome,
  type SupersedeGenerateQuizJobInput,
  type SupersedeGenerateQuizJobOutcome,
} from './generate-quiz-jobs.types.js';
import type * as databaseSchema from './schema/index.js';
import {
  backgroundJobs,
  githubInstallations,
  pullRequests,
  quizzes,
  repositories,
  type BackgroundJob,
  type GithubInstallation,
  type PullRequest,
  type Repository,
} from './schema/index.js';

type DatabaseSchema = typeof databaseSchema;
type GenerateQuizJobDatabase<TQueryResult extends PgQueryResultHKT> =
  PgDatabase<TQueryResult, DatabaseSchema>;

const MAX_LEASE_DURATION_SECONDS = 3_600;
const MAX_RETRY_AFTER_SECONDS = 86_400;
const MAX_SAFE_ERROR_CODE_LENGTH = 64;
const MAX_CLEANUPS_PER_CLAIM = 100;
const JOB_SUPERSEDED_ERROR_CODE = 'JOB_CONTEXT_SUPERSEDED';

const claimantIdSchema = z.string().trim().min(1).max(255);
const leaseDurationSecondsSchema = z
  .number()
  .int()
  .positive()
  .max(MAX_LEASE_DURATION_SECONDS);
const shaSchema = z.string().regex(/^[0-9a-f]{40,64}$/i);
const safeErrorCodeSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_SAFE_ERROR_CODE_LENGTH)
  .regex(/^[A-Z][A-Z0-9_]*$/);
const claimSchema = z
  .object({
    jobId: z.uuid(),
    claimantId: claimantIdSchema,
    generation: z.number().int().positive(),
    leaseExpiresAt: z.date(),
  })
  .strict();
const claimNextInputSchema: z.ZodType<ClaimNextGenerateQuizJobInput> = z
  .object({
    claimantId: claimantIdSchema,
    leaseDurationSeconds: leaseDurationSecondsSchema,
  })
  .strict();
const completeInputSchema: z.ZodType<CompleteGenerateQuizJobInput> = z
  .object({
    claim: claimSchema,
    quizId: z.uuid(),
  })
  .strict();
const retryInputSchema: z.ZodType<RetryGenerateQuizJobInput> = z
  .object({
    claim: claimSchema,
    retryAfterSeconds: z.number().int().min(0).max(MAX_RETRY_AFTER_SECONDS),
    safeErrorCode: safeErrorCodeSchema,
  })
  .strict();
const failInputSchema: z.ZodType<FailGenerateQuizJobInput> = z
  .object({
    claim: claimSchema,
    safeErrorCode: safeErrorCodeSchema,
  })
  .strict();
const supersedeInputSchema: z.ZodType<SupersedeGenerateQuizJobInput> = z
  .object({
    claim: claimSchema,
    safeErrorCode: safeErrorCodeSchema,
  })
  .strict();
const payloadSchema: z.ZodType<GenerateQuizJobPayloadContext> = z
  .object({
    repositoryId: z.uuid(),
    pullRequestNumber: z.number().int().positive(),
    baseSha: shaSchema,
    headSha: shaSchema,
  })
  .strict();
const databaseTimestampSchema = z.preprocess(
  (value) => (typeof value === 'string' ? new Date(value) : value),
  z.date(),
);

type ActiveJobStatus = 'PENDING' | 'RUNNING' | 'FAILED';
const ACTIVE_JOB_STATUSES: readonly ActiveJobStatus[] = [
  'PENDING',
  'RUNNING',
  'FAILED',
];
const READY_JOB_STATUSES = ['PENDING', 'FAILED'] as const;

interface JobContextRows {
  readonly job: BackgroundJob;
  readonly installation: GithubInstallation;
  readonly repository: Repository;
  readonly pullRequest: PullRequest;
}

function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) {
    return result.data;
  }

  const issues: GenerateQuizJobValidationIssue[] = result.error.issues.map(
    (issue) => ({
      path:
        issue.path.length === 0 ? '<root>' : issue.path.map(String).join('.'),
      message: issue.message,
    }),
  );
  throw new GenerateQuizJobPersistenceError(
    'INVALID_INPUT',
    'The generate-quiz job persistence input is invalid',
    issues,
  );
}

async function clockNow<TQueryResult extends PgQueryResultHKT>(
  database: GenerateQuizJobDatabase<TQueryResult>,
  testClock: GenerateQuizJobTestClock | undefined,
): Promise<Date> {
  const value =
    testClock === undefined
      ? (
          await database
            .select({ now: sql<unknown>`clock_timestamp()` })
            .from(sql`(values (1)) as "job_clock_source"`)
        )[0]?.now
      : testClock.now();
  const parsed = databaseTimestampSchema.safeParse(value);
  if (!parsed.success || !Number.isFinite(parsed.data.getTime())) {
    throw new GenerateQuizJobPersistenceError(
      'PERSISTENCE_CONFLICT',
      'The authoritative generate-quiz job clock returned an invalid time',
    );
  }
  return new Date(parsed.data.getTime());
}

function safeGithubId(value: bigint): number | null {
  return value > 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(value)
    : null;
}

function immutableContext(rows: JobContextRows): GenerateQuizJobContext | null {
  const parsedPayload = payloadSchema.safeParse(rows.job.payload);
  const installationId = safeGithubId(rows.installation.githubInstallationId);
  const githubRepositoryId = safeGithubId(rows.repository.githubRepositoryId);
  const githubPullRequestId = safeGithubId(
    rows.pullRequest.githubPullRequestId,
  );
  if (
    !parsedPayload.success ||
    installationId === null ||
    githubRepositoryId === null ||
    githubPullRequestId === null
  ) {
    return null;
  }

  const payload = parsedPayload.data;
  if (
    rows.installation.status !== 'ACTIVE' ||
    rows.repository.accessRevokedAt !== null ||
    rows.pullRequest.state !== 'OPEN' ||
    rows.job.repositoryId !== rows.repository.id ||
    rows.job.pullRequestNumber !== rows.pullRequest.number ||
    rows.job.headSha !== rows.pullRequest.headSha ||
    payload.repositoryId !== rows.job.repositoryId ||
    payload.pullRequestNumber !== rows.job.pullRequestNumber ||
    payload.baseSha !== rows.pullRequest.baseSha ||
    payload.headSha !== rows.job.headSha
  ) {
    return null;
  }

  return Object.freeze({
    installationId,
    repository: Object.freeze({
      id: rows.repository.id,
      githubRepositoryId,
      owner: rows.repository.owner,
      name: rows.repository.name,
      fullName: rows.repository.fullName,
      defaultBranch: rows.repository.defaultBranch,
      isPrivate: rows.repository.isPrivate,
    }),
    pullRequest: Object.freeze({
      githubPullRequestId,
      number: rows.pullRequest.number,
      title: rows.pullRequest.title,
      body: rows.pullRequest.body,
      baseSha: rows.pullRequest.baseSha,
      headSha: rows.pullRequest.headSha,
      isDraft: rows.pullRequest.isDraft,
    }),
    payload: Object.freeze(payload),
  });
}

async function findJobForUpdate<TQueryResult extends PgQueryResultHKT>(
  database: GenerateQuizJobDatabase<TQueryResult>,
  jobId: string,
): Promise<BackgroundJob | undefined> {
  const [job] = await database
    .select()
    .from(backgroundJobs)
    .where(eq(backgroundJobs.id, jobId))
    .limit(1)
    .for('update', { of: backgroundJobs });
  return job;
}

async function loadJobContext<TQueryResult extends PgQueryResultHKT>(
  database: GenerateQuizJobDatabase<TQueryResult>,
  jobId: string,
): Promise<JobContextRows | undefined> {
  const [context] = await database
    .select({
      job: backgroundJobs,
      installation: githubInstallations,
      repository: repositories,
      pullRequest: pullRequests,
    })
    .from(backgroundJobs)
    .innerJoin(repositories, eq(repositories.id, backgroundJobs.repositoryId))
    .innerJoin(
      githubInstallations,
      eq(
        githubInstallations.githubInstallationId,
        repositories.githubInstallationId,
      ),
    )
    .innerJoin(
      pullRequests,
      and(
        eq(pullRequests.repositoryId, backgroundJobs.repositoryId),
        eq(pullRequests.number, backgroundJobs.pullRequestNumber),
      ),
    )
    .where(eq(backgroundJobs.id, jobId))
    .limit(1);
  return context;
}

function claimMatches(
  job: BackgroundJob,
  claim: GenerateQuizJobClaim,
  now: Date,
): boolean {
  return (
    job.status === 'RUNNING' &&
    job.completedAt === null &&
    job.lockedBy === claim.claimantId &&
    job.claimGeneration === claim.generation &&
    job.leaseExpiresAt !== null &&
    job.leaseExpiresAt.getTime() === claim.leaseExpiresAt.getTime() &&
    job.leaseExpiresAt.getTime() > now.getTime()
  );
}

async function supersedeClaim<TQueryResult extends PgQueryResultHKT>(
  database: GenerateQuizJobDatabase<TQueryResult>,
  job: BackgroundJob,
  claim: GenerateQuizJobClaim,
  now: Date,
  safeErrorCode = JOB_SUPERSEDED_ERROR_CODE,
): Promise<BackgroundJob | undefined> {
  const [superseded] = await database
    .update(backgroundJobs)
    .set({
      status: 'SUPERSEDED',
      lockedAt: null,
      lockedBy: null,
      leaseExpiresAt: null,
      completedAt: now,
      lastError: null,
      lastErrorCode: safeErrorCode,
      updatedAt: now,
    })
    .where(
      and(
        eq(backgroundJobs.id, job.id),
        eq(backgroundJobs.status, 'RUNNING'),
        eq(backgroundJobs.lockedBy, claim.claimantId),
        eq(backgroundJobs.claimGeneration, claim.generation),
        eq(backgroundJobs.leaseExpiresAt, claim.leaseExpiresAt),
        gt(backgroundJobs.leaseExpiresAt, now),
      ),
    )
    .returning();
  return superseded;
}

class DrizzleGenerateQuizJobPersistence<
  TQueryResult extends PgQueryResultHKT,
> implements GenerateQuizJobPersistence {
  constructor(
    private readonly database: GenerateQuizJobDatabase<TQueryResult>,
    private readonly testClock: GenerateQuizJobTestClock | undefined,
  ) {}

  async claimNext(
    value: ClaimNextGenerateQuizJobInput,
  ): Promise<ClaimNextGenerateQuizJobOutcome> {
    const input = parseInput(claimNextInputSchema, value);

    return this.database.transaction(async (transaction) => {
      const selectionTime = await clockNow(transaction, this.testClock);

      for (
        let cleanupCount = 0;
        cleanupCount < MAX_CLEANUPS_PER_CLAIM;
        cleanupCount += 1
      ) {
        const [ineligible] = await transaction
          .select({ id: backgroundJobs.id })
          .from(backgroundJobs)
          .innerJoin(
            repositories,
            eq(repositories.id, backgroundJobs.repositoryId),
          )
          .innerJoin(
            githubInstallations,
            eq(
              githubInstallations.githubInstallationId,
              repositories.githubInstallationId,
            ),
          )
          .innerJoin(
            pullRequests,
            and(
              eq(pullRequests.repositoryId, backgroundJobs.repositoryId),
              eq(pullRequests.number, backgroundJobs.pullRequestNumber),
            ),
          )
          .where(
            and(
              eq(backgroundJobs.type, 'GENERATE_QUIZ'),
              inArray(backgroundJobs.status, ACTIVE_JOB_STATUSES),
              isNull(backgroundJobs.completedAt),
              or(
                ne(githubInstallations.status, 'ACTIVE'),
                isNotNull(repositories.accessRevokedAt),
                ne(pullRequests.state, 'OPEN'),
                ne(pullRequests.headSha, backgroundJobs.headSha),
              ),
            ),
          )
          .orderBy(asc(backgroundJobs.createdAt), asc(backgroundJobs.id))
          .limit(1)
          .for('update', { of: backgroundJobs, skipLocked: true });
        if (ineligible === undefined) {
          break;
        }

        await transaction
          .update(backgroundJobs)
          .set({
            status: 'SUPERSEDED',
            lockedAt: null,
            lockedBy: null,
            leaseExpiresAt: null,
            completedAt: selectionTime,
            lastError: null,
            lastErrorCode: JOB_SUPERSEDED_ERROR_CODE,
            updatedAt: selectionTime,
          })
          .where(eq(backgroundJobs.id, ineligible.id));
      }

      for (
        let scanCount = 0;
        scanCount < MAX_CLEANUPS_PER_CLAIM;
        scanCount += 1
      ) {
        const [candidate] = await transaction
          .select({
            job: backgroundJobs,
            installation: githubInstallations,
            repository: repositories,
            pullRequest: pullRequests,
          })
          .from(backgroundJobs)
          .innerJoin(
            repositories,
            eq(repositories.id, backgroundJobs.repositoryId),
          )
          .innerJoin(
            githubInstallations,
            eq(
              githubInstallations.githubInstallationId,
              repositories.githubInstallationId,
            ),
          )
          .innerJoin(
            pullRequests,
            and(
              eq(pullRequests.repositoryId, backgroundJobs.repositoryId),
              eq(pullRequests.number, backgroundJobs.pullRequestNumber),
            ),
          )
          .where(
            and(
              eq(backgroundJobs.type, 'GENERATE_QUIZ'),
              isNull(backgroundJobs.completedAt),
              eq(githubInstallations.status, 'ACTIVE'),
              isNull(repositories.accessRevokedAt),
              eq(pullRequests.state, 'OPEN'),
              eq(pullRequests.headSha, backgroundJobs.headSha),
              or(
                and(
                  lt(backgroundJobs.attemptCount, backgroundJobs.maxAttempts),
                  or(
                    and(
                      inArray(backgroundJobs.status, READY_JOB_STATUSES),
                      lte(backgroundJobs.availableAt, selectionTime),
                    ),
                    and(
                      eq(backgroundJobs.status, 'RUNNING'),
                      lte(backgroundJobs.leaseExpiresAt, selectionTime),
                    ),
                  ),
                ),
                and(
                  eq(backgroundJobs.attemptCount, backgroundJobs.maxAttempts),
                  eq(backgroundJobs.status, 'RUNNING'),
                  lte(backgroundJobs.leaseExpiresAt, selectionTime),
                ),
              ),
            ),
          )
          .orderBy(
            asc(backgroundJobs.availableAt),
            asc(backgroundJobs.createdAt),
            asc(backgroundJobs.id),
          )
          .limit(1)
          .for('update', { of: backgroundJobs, skipLocked: true });
        if (candidate === undefined) {
          return { kind: 'none_available' };
        }

        const context = immutableContext(candidate);
        if (context === null) {
          await transaction
            .update(backgroundJobs)
            .set({
              status: 'SUPERSEDED',
              lockedAt: null,
              lockedBy: null,
              leaseExpiresAt: null,
              completedAt: selectionTime,
              lastError: null,
              lastErrorCode: JOB_SUPERSEDED_ERROR_CODE,
              updatedAt: selectionTime,
            })
            .where(eq(backgroundJobs.id, candidate.job.id));
          continue;
        }

        const now = await clockNow(transaction, this.testClock);
        const mode =
          candidate.job.attemptCount >= candidate.job.maxAttempts
            ? 'finalize_only'
            : 'generate';
        const leaseExpiresAt = new Date(
          now.getTime() + input.leaseDurationSeconds * 1_000,
        );
        const [claimed] = await transaction
          .update(backgroundJobs)
          .set({
            status: 'RUNNING',
            attemptCount:
              mode === 'generate'
                ? sql`${backgroundJobs.attemptCount} + 1`
                : backgroundJobs.attemptCount,
            claimGeneration: sql`${backgroundJobs.claimGeneration} + 1`,
            lockedAt: now,
            lockedBy: input.claimantId,
            leaseExpiresAt,
            startedAt: sql`coalesce(${backgroundJobs.startedAt}, ${now})`,
            completedAt: null,
            lastError: null,
            lastErrorCode: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(backgroundJobs.id, candidate.job.id),
              eq(backgroundJobs.status, candidate.job.status),
              eq(backgroundJobs.claimGeneration, candidate.job.claimGeneration),
              eq(backgroundJobs.attemptCount, candidate.job.attemptCount),
              isNull(backgroundJobs.completedAt),
            ),
          )
          .returning();
        if (claimed === undefined) {
          throw new GenerateQuizJobPersistenceError(
            'PERSISTENCE_CONFLICT',
            'The next generate-quiz job changed while being claimed',
          );
        }

        return {
          kind: 'claimed',
          mode,
          job: claimed,
          claim: {
            jobId: claimed.id,
            claimantId: input.claimantId,
            generation: claimed.claimGeneration,
            leaseExpiresAt,
          },
          context,
        };
      }

      return { kind: 'none_available' };
    });
  }

  async complete(
    value: CompleteGenerateQuizJobInput,
  ): Promise<CompleteGenerateQuizJobOutcome> {
    const input = parseInput(completeInputSchema, value);

    return this.database.transaction(async (transaction) => {
      const job = await findJobForUpdate(transaction, input.claim.jobId);
      if (job === undefined) {
        throw new GenerateQuizJobPersistenceError(
          'JOB_NOT_FOUND',
          'The generate-quiz job does not exist',
        );
      }
      const now = await clockNow(transaction, this.testClock);
      if (!claimMatches(job, input.claim, now)) {
        return { kind: 'claim_lost', job };
      }

      const rows = await loadJobContext(transaction, job.id);
      if (rows === undefined || immutableContext(rows) === null) {
        const superseded = await supersedeClaim(
          transaction,
          job,
          input.claim,
          now,
        );
        return superseded === undefined
          ? { kind: 'claim_lost', job }
          : { kind: 'superseded', job: superseded };
      }

      const [quiz] = await transaction
        .select()
        .from(quizzes)
        .where(eq(quizzes.id, input.quizId))
        .limit(1)
        .for('share', { of: quizzes });
      if (quiz === undefined) {
        throw new GenerateQuizJobPersistenceError(
          'QUIZ_NOT_FOUND',
          'The generated quiz does not exist',
        );
      }
      if (quiz.status !== 'READY') {
        throw new GenerateQuizJobPersistenceError(
          'QUIZ_NOT_READY',
          'The generated quiz is not ready',
        );
      }
      if (
        quiz.repositoryId !== job.repositoryId ||
        quiz.pullRequestNumber !== job.pullRequestNumber ||
        // The documented MVP identity and uniqueness invariant is the exact
        // PR head. A base branch can advance without changing that code.
        quiz.headSha !== job.headSha
      ) {
        throw new GenerateQuizJobPersistenceError(
          'QUIZ_CONTEXT_MISMATCH',
          'The generated quiz does not match the claimed job context',
        );
      }

      const [completed] = await transaction
        .update(backgroundJobs)
        .set({
          status: 'COMPLETED',
          quizId: quiz.id,
          lockedAt: null,
          lockedBy: null,
          leaseExpiresAt: null,
          completedAt: now,
          lastError: null,
          lastErrorCode: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(backgroundJobs.id, job.id),
            eq(backgroundJobs.status, 'RUNNING'),
            eq(backgroundJobs.lockedBy, input.claim.claimantId),
            eq(backgroundJobs.claimGeneration, input.claim.generation),
            gt(backgroundJobs.leaseExpiresAt, now),
          ),
        )
        .returning();
      return completed === undefined
        ? { kind: 'claim_lost', job }
        : { kind: 'completed', job: completed };
    });
  }

  async retry(
    value: RetryGenerateQuizJobInput,
  ): Promise<RetryGenerateQuizJobOutcome> {
    const input = parseInput(retryInputSchema, value);

    return this.database.transaction(async (transaction) => {
      const job = await findJobForUpdate(transaction, input.claim.jobId);
      if (job === undefined) {
        throw new GenerateQuizJobPersistenceError(
          'JOB_NOT_FOUND',
          'The generate-quiz job does not exist',
        );
      }
      const now = await clockNow(transaction, this.testClock);
      if (!claimMatches(job, input.claim, now)) {
        return { kind: 'claim_lost', job };
      }

      const rows = await loadJobContext(transaction, job.id);
      if (rows === undefined || immutableContext(rows) === null) {
        const superseded = await supersedeClaim(
          transaction,
          job,
          input.claim,
          now,
        );
        return superseded === undefined
          ? { kind: 'claim_lost', job }
          : { kind: 'superseded', job: superseded };
      }

      const exhausted = job.attemptCount >= job.maxAttempts;
      if (exhausted) {
        return { kind: 'finalize_required', job };
      }
      const availableAt = new Date(
        now.getTime() + input.retryAfterSeconds * 1_000,
      );
      const [updated] = await transaction
        .update(backgroundJobs)
        .set({
          status: 'FAILED',
          availableAt,
          lockedAt: null,
          lockedBy: null,
          leaseExpiresAt: null,
          completedAt: null,
          lastError: null,
          lastErrorCode: input.safeErrorCode,
          updatedAt: now,
        })
        .where(
          and(
            eq(backgroundJobs.id, job.id),
            eq(backgroundJobs.status, 'RUNNING'),
            eq(backgroundJobs.lockedBy, input.claim.claimantId),
            eq(backgroundJobs.claimGeneration, input.claim.generation),
            gt(backgroundJobs.leaseExpiresAt, now),
          ),
        )
        .returning();
      if (updated === undefined) {
        return { kind: 'claim_lost', job };
      }
      return { kind: 'retried', job: updated };
    });
  }

  async fail(
    value: FailGenerateQuizJobInput,
  ): Promise<FailGenerateQuizJobOutcome> {
    const input = parseInput(failInputSchema, value);

    return this.database.transaction(async (transaction) => {
      const job = await findJobForUpdate(transaction, input.claim.jobId);
      if (job === undefined) {
        throw new GenerateQuizJobPersistenceError(
          'JOB_NOT_FOUND',
          'The generate-quiz job does not exist',
        );
      }
      const now = await clockNow(transaction, this.testClock);
      if (!claimMatches(job, input.claim, now)) {
        return { kind: 'claim_lost', job };
      }

      const rows = await loadJobContext(transaction, job.id);
      if (rows === undefined || immutableContext(rows) === null) {
        const superseded = await supersedeClaim(
          transaction,
          job,
          input.claim,
          now,
        );
        return superseded === undefined
          ? { kind: 'claim_lost', job }
          : { kind: 'superseded', job: superseded };
      }

      const [failed] = await transaction
        .update(backgroundJobs)
        .set({
          status: 'FAILED',
          lockedAt: null,
          lockedBy: null,
          leaseExpiresAt: null,
          completedAt: now,
          lastError: null,
          lastErrorCode: input.safeErrorCode,
          updatedAt: now,
        })
        .where(
          and(
            eq(backgroundJobs.id, job.id),
            eq(backgroundJobs.status, 'RUNNING'),
            eq(backgroundJobs.lockedBy, input.claim.claimantId),
            eq(backgroundJobs.claimGeneration, input.claim.generation),
            gt(backgroundJobs.leaseExpiresAt, now),
          ),
        )
        .returning();
      return failed === undefined
        ? { kind: 'claim_lost', job }
        : { kind: 'failed', job: failed };
    });
  }

  async supersede(
    value: SupersedeGenerateQuizJobInput,
  ): Promise<SupersedeGenerateQuizJobOutcome> {
    const input = parseInput(supersedeInputSchema, value);

    return this.database.transaction(async (transaction) => {
      const job = await findJobForUpdate(transaction, input.claim.jobId);
      if (job === undefined) {
        throw new GenerateQuizJobPersistenceError(
          'JOB_NOT_FOUND',
          'The generate-quiz job does not exist',
        );
      }
      const now = await clockNow(transaction, this.testClock);
      if (!claimMatches(job, input.claim, now)) {
        return { kind: 'claim_lost', job };
      }

      const superseded = await supersedeClaim(
        transaction,
        job,
        input.claim,
        now,
        input.safeErrorCode,
      );
      return superseded === undefined
        ? { kind: 'claim_lost', job }
        : { kind: 'superseded', job: superseded };
    });
  }
}

export interface CreateGenerateQuizJobPersistenceOptions {
  /** Test-only deterministic replacement for PostgreSQL clock_timestamp(). */
  readonly testClock?: GenerateQuizJobTestClock | undefined;
}

export function createGenerateQuizJobPersistence<
  TQueryResult extends PgQueryResultHKT,
>(
  database: GenerateQuizJobDatabase<TQueryResult>,
  options: CreateGenerateQuizJobPersistenceOptions = {},
): GenerateQuizJobPersistence {
  return new DrizzleGenerateQuizJobPersistence(database, options.testClock);
}
