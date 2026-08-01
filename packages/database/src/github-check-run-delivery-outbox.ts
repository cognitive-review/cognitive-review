import { isDeepStrictEqual } from 'node:util';

import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  sql,
} from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { z } from 'zod';

import type {
  GenerateQuizJobClaim,
  GenerateQuizJobTestClock,
} from './generate-quiz-jobs.types.js';
import {
  type ClaimNextGithubCheckRunDeliveryInput,
  type ClaimNextGithubCheckRunDeliveryOutcome,
  type EnqueueGithubCheckRunDeliveryInput,
  type EnqueueGithubCheckRunDeliveryOutcome,
  type FailGithubCheckRunDeliveryInput,
  type FailGithubCheckRunDeliveryOutcome,
  type FulfillGithubCheckRunDeliveryInput,
  type FulfillGithubCheckRunDeliveryOutcome,
  type GithubCheckRunDeliveryClaim,
  type GithubCheckRunDeliveryOutboxPersistence,
  GithubCheckRunDeliveryOutboxError,
  type GithubCheckRunDeliveryOutboxValidationIssue,
  type GithubCheckRunDeliveryTarget,
  type RetryGithubCheckRunDeliveryInput,
  type RetryGithubCheckRunDeliveryOutcome,
} from './github-check-run-delivery-outbox.types.js';
import type * as databaseSchema from './schema/index.js';
import {
  backgroundJobs,
  githubCheckRunDeliveries,
  githubCheckRuns,
  githubInstallations,
  pullRequests,
  quizzes,
  repositories,
  type BackgroundJob,
  type GithubCheckRun,
  type GithubCheckRunDelivery,
  type GithubCheckRunDeliveryPayload,
  type GithubInstallation,
  type PullRequest,
  type Repository,
} from './schema/index.js';

type DatabaseSchema = typeof databaseSchema;
type OutboxDatabase<TQueryResult extends PgQueryResultHKT> = PgDatabase<
  TQueryResult,
  DatabaseSchema
>;

const MAX_LEASE_DURATION_SECONDS = 3_600;
const MAX_RETRY_AFTER_SECONDS = 86_400;
const MAX_SAFE_ERROR_CODE_LENGTH = 64;
const MAX_CLEANUPS_PER_CLAIM = 100;
const STALE_ERROR_CODE = 'DELIVERY_CONTEXT_SUPERSEDED';
const UNSAFE_GITHUB_ID_ERROR_CODE = 'UNSAFE_GITHUB_ID';
const claimantIdSchema = z.string().trim().min(1).max(255);
const safeErrorCodeSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_SAFE_ERROR_CODE_LENGTH)
  .regex(/^[A-Z][A-Z0-9_]*$/);
const detailsUrlSchema = z
  .url()
  .max(2_048)
  .refine((value) => {
    const url = new URL(value);
    return (
      url.protocol === 'https:' ||
      (url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    );
  })
  .refine((value) => {
    const url = new URL(value);
    return url.username.length === 0 && url.password.length === 0;
  });
const jobClaimSchema = z
  .object({
    jobId: z.uuid(),
    claimantId: claimantIdSchema,
    generation: z.number().int().positive(),
    leaseExpiresAt: z.date(),
  })
  .strict();
const enqueueInputSchema: z.ZodType<EnqueueGithubCheckRunDeliveryInput> = z
  .object({
    claim: jobClaimSchema,
    payload: z.discriminatedUnion('kind', [
      z
        .object({
          kind: z.literal('action_required'),
          quizId: z.uuid(),
          detailsUrl: detailsUrlSchema,
        })
        .strict(),
      z
        .object({
          kind: z.literal('failure'),
          failure: z.enum(['configuration', 'quiz_generation']),
          detailsUrl: detailsUrlSchema,
          safeErrorCode: safeErrorCodeSchema,
        })
        .strict(),
    ]),
  })
  .strict();
const deliveryClaimSchema = z
  .object({
    deliveryId: z.uuid(),
    claimantId: claimantIdSchema,
    generation: z.number().int().positive(),
    leaseExpiresAt: z.date(),
  })
  .strict();
const claimNextInputSchema: z.ZodType<ClaimNextGithubCheckRunDeliveryInput> = z
  .object({
    claimantId: claimantIdSchema,
    leaseDurationSeconds: z
      .number()
      .int()
      .positive()
      .max(MAX_LEASE_DURATION_SECONDS),
  })
  .strict();
const fulfillInputSchema: z.ZodType<FulfillGithubCheckRunDeliveryInput> = z
  .object({ claim: deliveryClaimSchema })
  .strict();
const retryInputSchema: z.ZodType<RetryGithubCheckRunDeliveryInput> = z
  .object({
    claim: deliveryClaimSchema,
    retryAfterSeconds: z.number().int().min(0).max(MAX_RETRY_AFTER_SECONDS),
    safeErrorCode: safeErrorCodeSchema,
  })
  .strict();
const failInputSchema: z.ZodType<FailGithubCheckRunDeliveryInput> = z
  .object({
    claim: deliveryClaimSchema,
    safeErrorCode: safeErrorCodeSchema,
  })
  .strict();
const storedPayloadSchema: z.ZodType<GithubCheckRunDeliveryPayload> =
  z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('action_required'),
        quizId: z.uuid(),
        detailsUrl: detailsUrlSchema,
        questionCount: z.number().int().min(4).max(10),
        passingScore: z.number().int().min(1).max(100),
      })
      .strict(),
    z
      .object({
        kind: z.literal('failure'),
        failure: z.enum(['configuration', 'quiz_generation']),
        detailsUrl: detailsUrlSchema,
      })
      .strict(),
  ]);
const databaseTimestampSchema = z.preprocess(
  (value) => (typeof value === 'string' ? new Date(value) : value),
  z.date(),
);

interface JobLockIdentity {
  readonly jobId: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly githubInstallationId: bigint;
}

interface LockedJobContext {
  readonly job: BackgroundJob;
  readonly installation: GithubInstallation;
  readonly repository: Repository;
  readonly pullRequest: PullRequest;
}

interface DeliveryContextRows {
  readonly delivery: GithubCheckRunDelivery;
  readonly checkRun: GithubCheckRun;
  readonly installation: GithubInstallation;
  readonly repository: Repository;
  readonly pullRequest: PullRequest;
}

function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) {
    return parsed.data;
  }
  const issues: GithubCheckRunDeliveryOutboxValidationIssue[] =
    parsed.error.issues.map((issue) => ({
      path:
        issue.path.length === 0 ? '<root>' : issue.path.map(String).join('.'),
      message: issue.message,
    }));
  throw new GithubCheckRunDeliveryOutboxError(
    'INVALID_INPUT',
    'The GitHub Check Run delivery outbox input is invalid',
    issues,
  );
}

async function mapPersistenceErrors<T>(
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error: unknown) {
    if (error instanceof GithubCheckRunDeliveryOutboxError) {
      throw error;
    }
    throw new GithubCheckRunDeliveryOutboxError(
      'PERSISTENCE_CONFLICT',
      'The GitHub Check Run delivery outbox operation failed',
    );
  }
}

async function clockNow<TQueryResult extends PgQueryResultHKT>(
  database: OutboxDatabase<TQueryResult>,
  testClock: GenerateQuizJobTestClock | undefined,
): Promise<Date> {
  const value =
    testClock === undefined
      ? (
          await database
            .select({ now: sql<unknown>`clock_timestamp()` })
            .from(sql`(values (1)) as "check_delivery_clock_source"`)
        )[0]?.now
      : testClock.now();
  const parsed = databaseTimestampSchema.safeParse(value);
  if (!parsed.success || !Number.isFinite(parsed.data.getTime())) {
    throw new GithubCheckRunDeliveryOutboxError(
      'PERSISTENCE_CONFLICT',
      'The authoritative delivery outbox clock is invalid',
    );
  }
  return new Date(parsed.data.getTime());
}

function jobClaimMatches(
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

function deliveryClaimMatches(
  delivery: GithubCheckRunDelivery,
  claim: GithubCheckRunDeliveryClaim,
  now: Date,
): boolean {
  return (
    delivery.status === 'RUNNING' &&
    delivery.completedAt === null &&
    delivery.leaseOwner === claim.claimantId &&
    delivery.claimGeneration === claim.generation &&
    delivery.leaseExpiresAt !== null &&
    delivery.leaseExpiresAt.getTime() === claim.leaseExpiresAt.getTime() &&
    delivery.leaseExpiresAt.getTime() > now.getTime()
  );
}

function contextIsEligible(context: LockedJobContext): boolean {
  return (
    context.installation.status === 'ACTIVE' &&
    context.repository.accessRevokedAt === null &&
    context.pullRequest.state === 'OPEN' &&
    context.job.repositoryId === context.repository.id &&
    context.job.pullRequestNumber === context.pullRequest.number &&
    context.job.headSha === context.pullRequest.headSha
  );
}

async function findJobLockIdentity<TQueryResult extends PgQueryResultHKT>(
  database: OutboxDatabase<TQueryResult>,
  jobId: string,
): Promise<JobLockIdentity | undefined> {
  const [identity] = await database
    .select({
      jobId: backgroundJobs.id,
      repositoryId: backgroundJobs.repositoryId,
      pullRequestNumber: backgroundJobs.pullRequestNumber,
      githubInstallationId: repositories.githubInstallationId,
    })
    .from(backgroundJobs)
    .innerJoin(repositories, eq(repositories.id, backgroundJobs.repositoryId))
    .where(eq(backgroundJobs.id, jobId))
    .limit(1);
  return identity;
}

async function lockJobContextInCanonicalOrder<
  TQueryResult extends PgQueryResultHKT,
>(
  database: OutboxDatabase<TQueryResult>,
  jobId: string,
): Promise<LockedJobContext | undefined> {
  const identity = await findJobLockIdentity(database, jobId);
  if (identity === undefined) {
    return undefined;
  }
  const [installation] = await database
    .select()
    .from(githubInstallations)
    .where(
      eq(
        githubInstallations.githubInstallationId,
        identity.githubInstallationId,
      ),
    )
    .limit(1)
    .for('update', { of: githubInstallations });
  const [repository] = await database
    .select()
    .from(repositories)
    .where(eq(repositories.id, identity.repositoryId))
    .limit(1)
    .for('update', { of: repositories });
  const [pullRequest] = await database
    .select()
    .from(pullRequests)
    .where(
      and(
        eq(pullRequests.repositoryId, identity.repositoryId),
        eq(pullRequests.number, identity.pullRequestNumber),
      ),
    )
    .limit(1)
    .for('update', { of: pullRequests });
  const [job] = await database
    .select()
    .from(backgroundJobs)
    .where(eq(backgroundJobs.id, identity.jobId))
    .limit(1)
    .for('update', { of: backgroundJobs });
  if (
    installation === undefined ||
    repository === undefined ||
    pullRequest === undefined ||
    job === undefined ||
    repository.githubInstallationId !== identity.githubInstallationId ||
    job.repositoryId !== identity.repositoryId ||
    job.pullRequestNumber !== identity.pullRequestNumber
  ) {
    return undefined;
  }
  return { job, installation, repository, pullRequest };
}

async function supersedeJobClaim<TQueryResult extends PgQueryResultHKT>(
  database: OutboxDatabase<TQueryResult>,
  job: BackgroundJob,
  claim: GenerateQuizJobClaim,
  now: Date,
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
      lastErrorCode: 'JOB_CONTEXT_SUPERSEDED',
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

function safeGithubId(value: bigint | null): number | null {
  return value !== null &&
    value > 0n &&
    value <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(value)
    : null;
}

function deliveryTarget(
  rows: DeliveryContextRows,
): GithubCheckRunDeliveryTarget | null {
  const installationId = safeGithubId(rows.installation.githubInstallationId);
  const githubRepositoryId = safeGithubId(rows.repository.githubRepositoryId);
  const githubPullRequestId = safeGithubId(
    rows.pullRequest.githubPullRequestId,
  );
  const githubCheckRunId = safeGithubId(rows.checkRun.githubCheckRunId);
  if (
    installationId === null ||
    githubRepositoryId === null ||
    githubPullRequestId === null ||
    githubCheckRunId === null
  ) {
    return null;
  }
  return Object.freeze({
    installationId,
    githubRepositoryId,
    owner: rows.repository.owner,
    repository: rows.repository.name,
    githubPullRequestId,
    pullRequestNumber: rows.pullRequest.number,
    githubCheckRunId,
    headSha: rows.delivery.headSha,
  });
}

function deliveryContextEligible(rows: DeliveryContextRows): boolean {
  return (
    rows.installation.status === 'ACTIVE' &&
    rows.repository.accessRevokedAt === null &&
    rows.pullRequest.state === 'OPEN' &&
    rows.pullRequest.headSha === rows.delivery.headSha &&
    rows.checkRun.repositoryId === rows.delivery.repositoryId &&
    rows.checkRun.pullRequestNumber === rows.delivery.pullRequestNumber &&
    rows.checkRun.headSha === rows.delivery.headSha
  );
}

async function findDeliveryForUpdate<TQueryResult extends PgQueryResultHKT>(
  database: OutboxDatabase<TQueryResult>,
  deliveryId: string,
): Promise<GithubCheckRunDelivery | undefined> {
  const [delivery] = await database
    .select()
    .from(githubCheckRunDeliveries)
    .where(eq(githubCheckRunDeliveries.id, deliveryId))
    .limit(1)
    .for('update', { of: githubCheckRunDeliveries });
  return delivery;
}

async function loadDeliveryContext<TQueryResult extends PgQueryResultHKT>(
  database: OutboxDatabase<TQueryResult>,
  deliveryId: string,
): Promise<DeliveryContextRows | undefined> {
  const [rows] = await database
    .select({
      delivery: githubCheckRunDeliveries,
      checkRun: githubCheckRuns,
      installation: githubInstallations,
      repository: repositories,
      pullRequest: pullRequests,
    })
    .from(githubCheckRunDeliveries)
    .innerJoin(
      githubCheckRuns,
      eq(githubCheckRuns.id, githubCheckRunDeliveries.checkRunId),
    )
    .innerJoin(
      repositories,
      eq(repositories.id, githubCheckRunDeliveries.repositoryId),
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
        eq(pullRequests.repositoryId, githubCheckRunDeliveries.repositoryId),
        eq(pullRequests.number, githubCheckRunDeliveries.pullRequestNumber),
      ),
    )
    .where(eq(githubCheckRunDeliveries.id, deliveryId))
    .limit(1);
  return rows;
}

async function supersedeDelivery<TQueryResult extends PgQueryResultHKT>(
  database: OutboxDatabase<TQueryResult>,
  delivery: GithubCheckRunDelivery,
  now: Date,
  safeErrorCode = STALE_ERROR_CODE,
): Promise<GithubCheckRunDelivery> {
  const [superseded] = await database
    .update(githubCheckRunDeliveries)
    .set({
      status: 'SUPERSEDED',
      lockedAt: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastErrorCode: safeErrorCode,
      completedAt: now,
      updatedAt: now,
    })
    .where(eq(githubCheckRunDeliveries.id, delivery.id))
    .returning();
  if (superseded === undefined) {
    throw new GithubCheckRunDeliveryOutboxError(
      'PERSISTENCE_CONFLICT',
      'The stale Check Run delivery could not be superseded',
    );
  }
  return superseded;
}

function completedCheckRunMatches(
  checkRun: GithubCheckRun,
  delivery: GithubCheckRunDelivery,
  payload: GithubCheckRunDeliveryPayload,
): boolean {
  return payload.kind === 'action_required'
    ? checkRun.status === 'completed' &&
        checkRun.conclusion === 'action_required' &&
        checkRun.quizId === payload.quizId &&
        checkRun.detailsUrl === payload.detailsUrl
    : checkRun.status === 'completed' &&
        checkRun.conclusion === 'failure' &&
        checkRun.quizId === null &&
        checkRun.detailsUrl === payload.detailsUrl &&
        checkRun.title ===
          (payload.failure === 'configuration'
            ? 'Cognitive Review configuration error'
            : 'Cognitive Review quiz generation failed') &&
        delivery.quizId === null;
}

function terminalIntentMatches(
  job: BackgroundJob,
  delivery: GithubCheckRunDelivery,
  input: EnqueueGithubCheckRunDeliveryInput,
): boolean {
  const payload = storedPayloadSchema.safeParse(delivery.payload);
  if (!payload.success || delivery.jobId !== job.id) {
    return false;
  }
  if (input.payload.kind === 'action_required') {
    return (
      job.status === 'COMPLETED' &&
      job.completedAt !== null &&
      job.quizId === input.payload.quizId &&
      payload.data.kind === 'action_required' &&
      payload.data.quizId === input.payload.quizId &&
      payload.data.detailsUrl === input.payload.detailsUrl
    );
  }
  return (
    job.status === 'FAILED' &&
    job.completedAt !== null &&
    job.lastErrorCode === input.payload.safeErrorCode &&
    payload.data.kind === 'failure' &&
    payload.data.failure === input.payload.failure &&
    payload.data.detailsUrl === input.payload.detailsUrl
  );
}

class DrizzleGithubCheckRunDeliveryOutbox<
  TQueryResult extends PgQueryResultHKT,
> implements GithubCheckRunDeliveryOutboxPersistence {
  constructor(
    private readonly database: OutboxDatabase<TQueryResult>,
    private readonly testClock: GenerateQuizJobTestClock | undefined,
  ) {}

  async enqueue(value: unknown): Promise<EnqueueGithubCheckRunDeliveryOutcome> {
    const input = parseInput(enqueueInputSchema, value);
    return mapPersistenceErrors(
      async () =>
        await this.database.transaction(async (transaction) => {
          const context = await lockJobContextInCanonicalOrder(
            transaction,
            input.claim.jobId,
          );
          if (context === undefined) {
            throw new GithubCheckRunDeliveryOutboxError(
              'JOB_NOT_FOUND',
              'The generate-quiz job does not exist',
            );
          }
          const now = await clockNow(transaction, this.testClock);
          if (!jobClaimMatches(context.job, input.claim, now)) {
            const [existing] = await transaction
              .select()
              .from(githubCheckRunDeliveries)
              .where(eq(githubCheckRunDeliveries.jobId, context.job.id))
              .limit(1)
              .for('update', { of: githubCheckRunDeliveries });
            if (
              existing !== undefined &&
              terminalIntentMatches(context.job, existing, input)
            ) {
              return {
                kind: 'already_enqueued',
                delivery: existing,
                job: context.job,
              };
            }
            if (existing !== undefined) {
              throw new GithubCheckRunDeliveryOutboxError(
                'DELIVERY_CONFLICT',
                'The generation job is already finalized with another delivery intent',
              );
            }
            return { kind: 'claim_lost', job: context.job };
          }
          if (!contextIsEligible(context)) {
            const superseded = await supersedeJobClaim(
              transaction,
              context.job,
              input.claim,
              now,
            );
            return superseded === undefined
              ? { kind: 'claim_lost', job: context.job }
              : { kind: 'superseded', job: superseded };
          }

          const [checkRun] = await transaction
            .select()
            .from(githubCheckRuns)
            .where(
              and(
                eq(githubCheckRuns.repositoryId, context.job.repositoryId),
                eq(
                  githubCheckRuns.pullRequestNumber,
                  context.job.pullRequestNumber,
                ),
                eq(githubCheckRuns.headSha, context.job.headSha),
              ),
            )
            .limit(1)
            .for('update', { of: githubCheckRuns });
          if (checkRun === undefined) {
            throw new GithubCheckRunDeliveryOutboxError(
              'CHECK_RUN_NOT_FOUND',
              'The exact-head GitHub Check Run intent does not exist',
            );
          }

          let payload: GithubCheckRunDeliveryPayload;
          let quizId: string | null = null;
          let idempotencyKey: string;
          if (input.payload.kind === 'action_required') {
            if (context.job.quizId !== input.payload.quizId) {
              throw new GithubCheckRunDeliveryOutboxError(
                'QUIZ_CONTEXT_MISMATCH',
                'The READY quiz is not attached to the live job claim',
              );
            }
            const [quiz] = await transaction
              .select()
              .from(quizzes)
              .where(eq(quizzes.id, input.payload.quizId))
              .limit(1)
              .for('share', { of: quizzes });
            if (quiz === undefined) {
              throw new GithubCheckRunDeliveryOutboxError(
                'QUIZ_NOT_FOUND',
                'The generated quiz does not exist',
              );
            }
            if (
              quiz.status !== 'READY' ||
              quiz.repositoryId !== context.job.repositoryId ||
              quiz.pullRequestNumber !== context.job.pullRequestNumber ||
              quiz.headSha !== context.job.headSha
            ) {
              throw new GithubCheckRunDeliveryOutboxError(
                'QUIZ_CONTEXT_MISMATCH',
                'The generated quiz is not READY for the live job context',
              );
            }
            quizId = quiz.id;
            payload = {
              kind: 'action_required',
              quizId: quiz.id,
              detailsUrl: input.payload.detailsUrl,
              questionCount: quiz.questionCount,
              passingScore: quiz.passingScore,
            };
            idempotencyKey = `quiz-ready:${quiz.id}`;
          } else {
            payload = {
              kind: 'failure',
              failure: input.payload.failure,
              detailsUrl: input.payload.detailsUrl,
            };
            idempotencyKey = `generation-failed:${context.job.id}:${input.payload.failure}`;
          }

          const [existing] = await transaction
            .select()
            .from(githubCheckRunDeliveries)
            .where(eq(githubCheckRunDeliveries.jobId, context.job.id))
            .limit(1)
            .for('update', { of: githubCheckRunDeliveries });
          let delivery: GithubCheckRunDelivery;
          let enqueueKind: 'enqueued' | 'already_enqueued';
          if (existing === undefined) {
            const [inserted] = await transaction
              .insert(githubCheckRunDeliveries)
              .values({
                idempotencyKey,
                jobId: context.job.id,
                checkRunId: checkRun.id,
                repositoryId: context.job.repositoryId,
                pullRequestNumber: context.job.pullRequestNumber,
                headSha: context.job.headSha,
                quizId,
                payload,
                availableAt: now,
                createdAt: now,
                updatedAt: now,
              })
              .onConflictDoNothing()
              .returning();
            if (inserted === undefined) {
              throw new GithubCheckRunDeliveryOutboxError(
                'DELIVERY_CONFLICT',
                'The generation job is already bound to another delivery intent',
              );
            }
            delivery = inserted;
            enqueueKind = 'enqueued';
          } else {
            const sameIntent =
              existing.idempotencyKey === idempotencyKey &&
              existing.checkRunId === checkRun.id &&
              existing.repositoryId === context.job.repositoryId &&
              existing.pullRequestNumber === context.job.pullRequestNumber &&
              existing.headSha === context.job.headSha &&
              existing.quizId === quizId &&
              isDeepStrictEqual(existing.payload, payload);
            const activePriorLease =
              existing.status === 'RUNNING' &&
              existing.leaseExpiresAt !== null &&
              existing.leaseExpiresAt.getTime() > now.getTime();
            if (activePriorLease && !sameIntent) {
              const shortenedLease = new Date(
                Math.min(
                  input.claim.leaseExpiresAt.getTime(),
                  existing.leaseExpiresAt?.getTime() ??
                    input.claim.leaseExpiresAt.getTime(),
                ),
              );
              const [releasedJob] = await transaction
                .update(backgroundJobs)
                .set({ leaseExpiresAt: shortenedLease, updatedAt: now })
                .where(
                  and(
                    eq(backgroundJobs.id, context.job.id),
                    eq(backgroundJobs.status, 'RUNNING'),
                    eq(backgroundJobs.lockedBy, input.claim.claimantId),
                    eq(backgroundJobs.claimGeneration, input.claim.generation),
                    eq(
                      backgroundJobs.leaseExpiresAt,
                      input.claim.leaseExpiresAt,
                    ),
                    gt(backgroundJobs.leaseExpiresAt, now),
                  ),
                )
                .returning();
              if (releasedJob === undefined) {
                throw new GithubCheckRunDeliveryOutboxError(
                  'PERSISTENCE_CONFLICT',
                  'The reactivated generation claim changed while waiting for its prior delivery',
                );
              }
              return {
                kind: 'delivery_in_flight',
                delivery: existing,
                job: releasedJob,
                retryAt: shortenedLease,
              };
            }
            if (activePriorLease) {
              delivery = existing;
            } else {
              const [reactivated] = await transaction
                .update(githubCheckRunDeliveries)
                .set({
                  idempotencyKey,
                  checkRunId: checkRun.id,
                  repositoryId: context.job.repositoryId,
                  pullRequestNumber: context.job.pullRequestNumber,
                  headSha: context.job.headSha,
                  quizId,
                  payload,
                  status: 'PENDING',
                  attemptCount: 0,
                  availableAt: now,
                  lockedAt: null,
                  leaseOwner: null,
                  leaseExpiresAt: null,
                  claimGeneration: sql`${githubCheckRunDeliveries.claimGeneration} + 1`,
                  lastErrorCode: null,
                  providerDeliveredAt: null,
                  completedAt: null,
                  updatedAt: now,
                })
                .where(eq(githubCheckRunDeliveries.id, existing.id))
                .returning();
              if (reactivated === undefined) {
                throw new GithubCheckRunDeliveryOutboxError(
                  'PERSISTENCE_CONFLICT',
                  'The prior delivery intent could not be replaced for the reactivated job',
                );
              }
              delivery = reactivated;
            }
            enqueueKind = 'already_enqueued';
          }

          const terminalValues =
            input.payload.kind === 'action_required'
              ? {
                  status: 'COMPLETED' as const,
                  quizId: input.payload.quizId,
                  lockedAt: null,
                  lockedBy: null,
                  leaseExpiresAt: null,
                  completedAt: now,
                  lastError: null,
                  lastErrorCode: null,
                  updatedAt: now,
                }
              : {
                  status: 'FAILED' as const,
                  lockedAt: null,
                  lockedBy: null,
                  leaseExpiresAt: null,
                  completedAt: now,
                  lastError: null,
                  lastErrorCode: input.payload.safeErrorCode,
                  updatedAt: now,
                };
          const [terminalJob] = await transaction
            .update(backgroundJobs)
            .set(terminalValues)
            .where(
              and(
                eq(backgroundJobs.id, context.job.id),
                eq(backgroundJobs.status, 'RUNNING'),
                eq(backgroundJobs.lockedBy, input.claim.claimantId),
                eq(backgroundJobs.claimGeneration, input.claim.generation),
                eq(backgroundJobs.leaseExpiresAt, input.claim.leaseExpiresAt),
                gt(backgroundJobs.leaseExpiresAt, now),
              ),
            )
            .returning();
          if (terminalJob === undefined) {
            throw new GithubCheckRunDeliveryOutboxError(
              'PERSISTENCE_CONFLICT',
              'The generation claim changed while finalizing its delivery intent',
            );
          }
          return { kind: enqueueKind, delivery, job: terminalJob };
        }),
    );
  }

  async claimNext(
    value: unknown,
  ): Promise<ClaimNextGithubCheckRunDeliveryOutcome> {
    const input = parseInput(claimNextInputSchema, value);
    return mapPersistenceErrors(
      async () =>
        await this.database.transaction(async (transaction) => {
          const selectionTime = await clockNow(transaction, this.testClock);

          for (let count = 0; count < MAX_CLEANUPS_PER_CLAIM; count += 1) {
            const [stale] = await transaction
              .select({ id: githubCheckRunDeliveries.id })
              .from(githubCheckRunDeliveries)
              .innerJoin(
                repositories,
                eq(repositories.id, githubCheckRunDeliveries.repositoryId),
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
                  eq(
                    pullRequests.repositoryId,
                    githubCheckRunDeliveries.repositoryId,
                  ),
                  eq(
                    pullRequests.number,
                    githubCheckRunDeliveries.pullRequestNumber,
                  ),
                ),
              )
              .where(
                and(
                  inArray(githubCheckRunDeliveries.status, [
                    'PENDING',
                    'RUNNING',
                    'FAILED',
                  ]),
                  isNull(githubCheckRunDeliveries.completedAt),
                  or(
                    ne(githubInstallations.status, 'ACTIVE'),
                    isNotNull(repositories.accessRevokedAt),
                    ne(pullRequests.state, 'OPEN'),
                    ne(pullRequests.headSha, githubCheckRunDeliveries.headSha),
                  ),
                ),
              )
              .orderBy(
                asc(githubCheckRunDeliveries.createdAt),
                asc(githubCheckRunDeliveries.id),
              )
              .limit(1)
              .for('update', {
                of: githubCheckRunDeliveries,
                skipLocked: true,
              });
            if (stale === undefined) {
              break;
            }
            const delivery = await findDeliveryForUpdate(transaction, stale.id);
            if (delivery !== undefined) {
              await supersedeDelivery(transaction, delivery, selectionTime);
            }
          }

          for (let count = 0; count < MAX_CLEANUPS_PER_CLAIM; count += 1) {
            const [candidate] = await transaction
              .select({
                delivery: githubCheckRunDeliveries,
                checkRun: githubCheckRuns,
                installation: githubInstallations,
                repository: repositories,
                pullRequest: pullRequests,
              })
              .from(githubCheckRunDeliveries)
              .innerJoin(
                githubCheckRuns,
                eq(githubCheckRuns.id, githubCheckRunDeliveries.checkRunId),
              )
              .innerJoin(
                repositories,
                eq(repositories.id, githubCheckRunDeliveries.repositoryId),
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
                  eq(
                    pullRequests.repositoryId,
                    githubCheckRunDeliveries.repositoryId,
                  ),
                  eq(
                    pullRequests.number,
                    githubCheckRunDeliveries.pullRequestNumber,
                  ),
                ),
              )
              .where(
                and(
                  isNull(githubCheckRunDeliveries.completedAt),
                  eq(githubInstallations.status, 'ACTIVE'),
                  isNull(repositories.accessRevokedAt),
                  eq(pullRequests.state, 'OPEN'),
                  eq(pullRequests.headSha, githubCheckRunDeliveries.headSha),
                  isNotNull(githubCheckRuns.githubCheckRunId),
                  or(
                    and(
                      eq(githubCheckRunDeliveries.status, 'PENDING'),
                      lte(githubCheckRunDeliveries.availableAt, selectionTime),
                    ),
                    and(
                      eq(githubCheckRunDeliveries.status, 'RUNNING'),
                      lte(
                        githubCheckRunDeliveries.leaseExpiresAt,
                        selectionTime,
                      ),
                    ),
                  ),
                ),
              )
              .orderBy(
                asc(githubCheckRunDeliveries.availableAt),
                asc(githubCheckRunDeliveries.createdAt),
                asc(githubCheckRunDeliveries.id),
              )
              .limit(1)
              .for('update', {
                of: githubCheckRunDeliveries,
                skipLocked: true,
              });
            if (candidate === undefined) {
              return { kind: 'none_available' };
            }
            if (
              candidate.checkRun.status === 'completed' &&
              candidate.checkRun.conclusion === 'success'
            ) {
              await supersedeDelivery(
                transaction,
                candidate.delivery,
                selectionTime,
                'CHECK_ALREADY_SUCCESS',
              );
              continue;
            }
            const parsedPayload = storedPayloadSchema.safeParse(
              candidate.delivery.payload,
            );
            const target = deliveryTarget(candidate);
            if (!parsedPayload.success || target === null) {
              await transaction
                .update(githubCheckRunDeliveries)
                .set({
                  status: 'FAILED',
                  lockedAt: null,
                  leaseOwner: null,
                  leaseExpiresAt: null,
                  lastErrorCode: UNSAFE_GITHUB_ID_ERROR_CODE,
                  completedAt: selectionTime,
                  updatedAt: selectionTime,
                })
                .where(eq(githubCheckRunDeliveries.id, candidate.delivery.id));
              continue;
            }

            const now = await clockNow(transaction, this.testClock);
            const leaseExpiresAt = new Date(
              now.getTime() + input.leaseDurationSeconds * 1_000,
            );
            const [claimed] = await transaction
              .update(githubCheckRunDeliveries)
              .set({
                status: 'RUNNING',
                attemptCount: sql`least(${githubCheckRunDeliveries.attemptCount} + 1, ${githubCheckRunDeliveries.maxAttempts})`,
                claimGeneration: sql`${githubCheckRunDeliveries.claimGeneration} + 1`,
                lockedAt: now,
                leaseOwner: input.claimantId,
                leaseExpiresAt,
                lastErrorCode: null,
                completedAt: null,
                updatedAt: now,
              })
              .where(
                and(
                  eq(githubCheckRunDeliveries.id, candidate.delivery.id),
                  eq(
                    githubCheckRunDeliveries.status,
                    candidate.delivery.status,
                  ),
                  eq(
                    githubCheckRunDeliveries.claimGeneration,
                    candidate.delivery.claimGeneration,
                  ),
                  eq(
                    githubCheckRunDeliveries.attemptCount,
                    candidate.delivery.attemptCount,
                  ),
                  isNull(githubCheckRunDeliveries.completedAt),
                ),
              )
              .returning();
            if (claimed === undefined) {
              throw new GithubCheckRunDeliveryOutboxError(
                'PERSISTENCE_CONFLICT',
                'The next Check Run delivery changed while being claimed',
              );
            }
            return {
              kind: 'claimed',
              delivery: claimed,
              claim: {
                deliveryId: claimed.id,
                claimantId: input.claimantId,
                generation: claimed.claimGeneration,
                leaseExpiresAt,
              },
              target,
              payload: parsedPayload.data,
            };
          }
          return { kind: 'none_available' };
        }),
    );
  }

  async fulfill(value: unknown): Promise<FulfillGithubCheckRunDeliveryOutcome> {
    const input = parseInput(fulfillInputSchema, value);
    return mapPersistenceErrors(
      async () =>
        await this.database.transaction(async (transaction) => {
          const delivery = await findDeliveryForUpdate(
            transaction,
            input.claim.deliveryId,
          );
          if (delivery === undefined) {
            throw new GithubCheckRunDeliveryOutboxError(
              'DELIVERY_NOT_FOUND',
              'The GitHub Check Run delivery does not exist',
            );
          }
          if (
            delivery.status === 'COMPLETED' &&
            delivery.claimGeneration === input.claim.generation &&
            delivery.providerDeliveredAt !== null
          ) {
            return { kind: 'already_fulfilled', delivery };
          }
          const now = await clockNow(transaction, this.testClock);
          if (!deliveryClaimMatches(delivery, input.claim, now)) {
            return { kind: 'claim_lost', delivery };
          }
          const context = await loadDeliveryContext(transaction, delivery.id);
          if (context === undefined || !deliveryContextEligible(context)) {
            return {
              kind: 'superseded',
              delivery: await supersedeDelivery(transaction, delivery, now),
            };
          }
          const parsedPayload = storedPayloadSchema.safeParse(delivery.payload);
          if (!parsedPayload.success) {
            throw new GithubCheckRunDeliveryOutboxError(
              'DELIVERY_CONFLICT',
              'The claimed Check Run delivery payload is invalid',
            );
          }
          const payload = parsedPayload.data;
          const [checkRun] = await transaction
            .select()
            .from(githubCheckRuns)
            .where(eq(githubCheckRuns.id, delivery.checkRunId))
            .limit(1)
            .for('update', { of: githubCheckRuns });
          if (checkRun === undefined) {
            throw new GithubCheckRunDeliveryOutboxError(
              'CHECK_RUN_NOT_FOUND',
              'The local GitHub Check Run does not exist',
            );
          }
          if (
            checkRun.status === 'completed' &&
            checkRun.conclusion === 'success'
          ) {
            return {
              kind: 'superseded',
              delivery: await supersedeDelivery(
                transaction,
                delivery,
                now,
                'CHECK_ALREADY_SUCCESS',
              ),
            };
          }
          if (!completedCheckRunMatches(checkRun, delivery, payload)) {
            if (checkRun.status === 'completed') {
              throw new GithubCheckRunDeliveryOutboxError(
                'CHECK_RUN_CONFLICT',
                'The local Check Run is already in an incompatible terminal state',
              );
            }
            const values =
              payload.kind === 'action_required'
                ? {
                    quizId: payload.quizId,
                    status: 'completed' as const,
                    conclusion: 'action_required' as const,
                    detailsUrl: payload.detailsUrl,
                    title: 'Reviewer comprehension required',
                    summary: `Questions: ${String(payload.questionCount)}\nRequired score: ${String(payload.passingScore)}%\nCurrent head SHA: \`${delivery.headSha}\``,
                    completedAt: now,
                    updatedAt: now,
                  }
                : {
                    quizId: null,
                    status: 'completed' as const,
                    conclusion: 'failure' as const,
                    detailsUrl: payload.detailsUrl,
                    title:
                      payload.failure === 'configuration'
                        ? 'Cognitive Review configuration error'
                        : 'Cognitive Review quiz generation failed',
                    summary:
                      payload.failure === 'configuration'
                        ? 'Cognitive Review could not generate a quiz because its configuration is invalid.'
                        : 'Cognitive Review could not generate a valid quiz for this pull request.',
                    completedAt: now,
                    updatedAt: now,
                  };
            const [updatedCheckRun] = await transaction
              .update(githubCheckRuns)
              .set(values)
              .where(
                and(
                  eq(githubCheckRuns.id, checkRun.id),
                  eq(githubCheckRuns.status, checkRun.status),
                ),
              )
              .returning({ id: githubCheckRuns.id });
            if (updatedCheckRun === undefined) {
              throw new GithubCheckRunDeliveryOutboxError(
                'PERSISTENCE_CONFLICT',
                'The local Check Run changed while delivery was fulfilled',
              );
            }
          }

          const [fulfilled] = await transaction
            .update(githubCheckRunDeliveries)
            .set({
              status: 'COMPLETED',
              lockedAt: null,
              leaseOwner: null,
              leaseExpiresAt: null,
              lastErrorCode: null,
              providerDeliveredAt: now,
              completedAt: now,
              updatedAt: now,
            })
            .where(
              and(
                eq(githubCheckRunDeliveries.id, delivery.id),
                eq(githubCheckRunDeliveries.status, 'RUNNING'),
                eq(githubCheckRunDeliveries.leaseOwner, input.claim.claimantId),
                eq(
                  githubCheckRunDeliveries.claimGeneration,
                  input.claim.generation,
                ),
                eq(
                  githubCheckRunDeliveries.leaseExpiresAt,
                  input.claim.leaseExpiresAt,
                ),
                gt(githubCheckRunDeliveries.leaseExpiresAt, now),
              ),
            )
            .returning();
          if (fulfilled === undefined) {
            throw new GithubCheckRunDeliveryOutboxError(
              'PERSISTENCE_CONFLICT',
              'The Check Run delivery claim changed while being fulfilled',
            );
          }
          return { kind: 'fulfilled', delivery: fulfilled };
        }),
    );
  }

  async retry(value: unknown): Promise<RetryGithubCheckRunDeliveryOutcome> {
    const input = parseInput(retryInputSchema, value);
    return this.transitionFailure(input, false);
  }

  async fail(value: unknown): Promise<FailGithubCheckRunDeliveryOutcome> {
    const input = parseInput(failInputSchema, value);
    return this.transitionFailure(input, true);
  }

  private async transitionFailure(
    input: RetryGithubCheckRunDeliveryInput,
    terminal: false,
  ): Promise<RetryGithubCheckRunDeliveryOutcome>;
  private async transitionFailure(
    input: FailGithubCheckRunDeliveryInput,
    terminal: true,
  ): Promise<FailGithubCheckRunDeliveryOutcome>;
  private async transitionFailure(
    input: RetryGithubCheckRunDeliveryInput | FailGithubCheckRunDeliveryInput,
    terminal: boolean,
  ): Promise<
    RetryGithubCheckRunDeliveryOutcome | FailGithubCheckRunDeliveryOutcome
  > {
    return mapPersistenceErrors(
      async () =>
        await this.database.transaction(async (transaction) => {
          const delivery = await findDeliveryForUpdate(
            transaction,
            input.claim.deliveryId,
          );
          if (delivery === undefined) {
            throw new GithubCheckRunDeliveryOutboxError(
              'DELIVERY_NOT_FOUND',
              'The GitHub Check Run delivery does not exist',
            );
          }
          const now = await clockNow(transaction, this.testClock);
          if (!deliveryClaimMatches(delivery, input.claim, now)) {
            return { kind: 'claim_lost', delivery };
          }
          const context = await loadDeliveryContext(transaction, delivery.id);
          if (context === undefined || !deliveryContextEligible(context)) {
            return {
              kind: 'superseded',
              delivery: await supersedeDelivery(transaction, delivery, now),
            };
          }
          const exhausted = terminal;
          const retryAfterSeconds =
            'retryAfterSeconds' in input ? input.retryAfterSeconds : 0;
          const [updated] = await transaction
            .update(githubCheckRunDeliveries)
            .set({
              status: terminal ? 'FAILED' : 'PENDING',
              availableAt: new Date(now.getTime() + retryAfterSeconds * 1_000),
              lockedAt: null,
              leaseOwner: null,
              leaseExpiresAt: null,
              lastErrorCode: input.safeErrorCode,
              completedAt: exhausted ? now : null,
              updatedAt: now,
            })
            .where(
              and(
                eq(githubCheckRunDeliveries.id, delivery.id),
                eq(githubCheckRunDeliveries.status, 'RUNNING'),
                eq(githubCheckRunDeliveries.leaseOwner, input.claim.claimantId),
                eq(
                  githubCheckRunDeliveries.claimGeneration,
                  input.claim.generation,
                ),
                eq(
                  githubCheckRunDeliveries.leaseExpiresAt,
                  input.claim.leaseExpiresAt,
                ),
                gt(githubCheckRunDeliveries.leaseExpiresAt, now),
              ),
            )
            .returning();
          if (updated === undefined) {
            return { kind: 'claim_lost', delivery };
          }
          return exhausted
            ? { kind: 'failed', delivery: updated }
            : { kind: 'retried', delivery: updated };
        }),
    );
  }
}

export interface CreateGithubCheckRunDeliveryOutboxPersistenceOptions {
  /** Test-only deterministic replacement for PostgreSQL clock_timestamp(). */
  readonly testClock?: GenerateQuizJobTestClock | undefined;
}

export function createGithubCheckRunDeliveryOutboxPersistence<
  TQueryResult extends PgQueryResultHKT,
>(
  database: OutboxDatabase<TQueryResult>,
  options: CreateGithubCheckRunDeliveryOutboxPersistenceOptions = {},
): GithubCheckRunDeliveryOutboxPersistence {
  return new DrizzleGithubCheckRunDeliveryOutbox(database, options.testClock);
}
