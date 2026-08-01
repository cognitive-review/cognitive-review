import {
  COGNITIVE_REVIEW_CHECK_NAME,
  createCognitiveReviewCheckRunIntent,
  type CognitiveReviewCheckRunIntent,
  type GitHubPullRequestTarget,
} from '@cognitive-review/github';
import { and, asc, eq, gt, isNull, lt, lte, or, sql } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { z } from 'zod';

import {
  type AbandonGithubCheckRunIntentInput,
  type AbandonGithubCheckRunIntentOutcome,
  type ClaimGithubCheckRunIntentInput,
  type ClaimGithubCheckRunIntentOutcome,
  type ClaimNextGithubCheckRunIntentInput,
  type ClaimNextGithubCheckRunIntentOutcome,
  type FulfillGithubCheckRunIntentInput,
  type FulfillGithubCheckRunIntentOutcome,
  type GithubCheckRunIntentClock,
  type GithubCheckRunIntentPersistence,
  GithubCheckRunIntentPersistenceError,
  type GithubCheckRunIntentValidationIssue,
  type ReserveGithubCheckRunIntentInput,
  type ReserveGithubCheckRunIntentOutcome,
  type RetryGithubCheckRunIntentInput,
  type RetryGithubCheckRunIntentOutcome,
} from './github-check-run-intents.types.js';
import type * as databaseSchema from './schema/index.js';
import {
  githubCheckRuns,
  githubInstallations,
  pullRequests,
  repositories,
  type GithubCheckRun,
  type GithubInstallation,
  type PullRequest,
  type Repository,
} from './schema/index.js';

type DatabaseSchema = typeof databaseSchema;
type CheckRunIntentDatabase<TQueryResult extends PgQueryResultHKT> = PgDatabase<
  TQueryResult,
  DatabaseSchema
>;

const GENERATING_TITLE = 'Generating Cognitive Review quiz';
const GENERATING_SUMMARY = 'Quiz generation in progress';
const MAX_LEASE_DURATION_SECONDS = 3_600;
const MAX_RETRY_AFTER_SECONDS = 86_400;
const MAX_SAFE_ERROR_CODE_LENGTH = 64;
const EXHAUSTED_ERROR_CODE = 'MAX_ATTEMPTS_EXHAUSTED';
const MAX_EXHAUSTED_CLEANUPS_PER_CLAIM = 100;

const githubIdSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const repositoryOwnerSchema = z
  .string()
  .min(1)
  .max(39)
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/);
const repositoryNameSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9_.-]+$/);
const headShaSchema = z.string().regex(/^[0-9a-f]{40}$/);
const externalIdSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^cognitive-review:v1:[1-9]\d*:[1-9]\d*:[0-9a-f]{40}$/);
const detailsUrlSchema = z
  .url()
  .max(2_048)
  .superRefine((value, context) => {
    const url = new URL(value);
    const isLoopbackHttp =
      url.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !isLoopbackHttp) {
      context.addIssue({
        code: 'custom',
        message: 'detailsUrl must use HTTPS unless it targets loopback HTTP',
      });
    }
    if (url.username.length > 0 || url.password.length > 0) {
      context.addIssue({
        code: 'custom',
        message: 'detailsUrl must not contain credentials',
      });
    }
  })
  .transform((value) => new URL(value).toString());

const checkRunIntentSchema: z.ZodType<CognitiveReviewCheckRunIntent> = z
  .object({
    repositoryId: githubIdSchema,
    owner: repositoryOwnerSchema,
    repository: repositoryNameSchema,
    pullRequestId: githubIdSchema,
    pullRequestNumber: z.number().int().positive(),
    headSha: headShaSchema,
    name: z.literal(COGNITIVE_REVIEW_CHECK_NAME),
    externalId: externalIdSchema,
  })
  .strict()
  .superRefine((intent, context) => {
    const expected = createCognitiveReviewCheckRunIntent({
      repositoryId: intent.repositoryId,
      owner: intent.owner,
      repository: intent.repository,
      pullRequestId: intent.pullRequestId,
      pullRequestNumber: intent.pullRequestNumber,
      headSha: intent.headSha,
    });
    if (intent.externalId !== expected.externalId) {
      context.addIssue({
        code: 'custom',
        path: ['externalId'],
        message: 'externalId must match the immutable Check Run intent',
      });
    }
  });

const reserveInputSchema: z.ZodType<ReserveGithubCheckRunIntentInput> = z
  .object({
    intent: checkRunIntentSchema,
  })
  .strict();

const claimantIdSchema = z.string().trim().min(1).max(255);
const leaseDurationSecondsSchema = z
  .number()
  .int()
  .positive()
  .max(MAX_LEASE_DURATION_SECONDS);
const claimSchema = z
  .object({
    externalId: externalIdSchema,
    claimantId: claimantIdSchema,
    generation: z.number().int().positive(),
    leaseExpiresAt: z.date(),
  })
  .strict();
const safeErrorCodeSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_SAFE_ERROR_CODE_LENGTH)
  .regex(/^[A-Z][A-Z0-9_]*$/);

const claimInputSchema: z.ZodType<ClaimGithubCheckRunIntentInput> = z
  .object({
    externalId: externalIdSchema,
    claimantId: claimantIdSchema,
    leaseDurationSeconds: leaseDurationSecondsSchema,
  })
  .strict();

const claimNextInputSchema: z.ZodType<ClaimNextGithubCheckRunIntentInput> = z
  .object({
    claimantId: claimantIdSchema,
    leaseDurationSeconds: leaseDurationSecondsSchema,
  })
  .strict();

const fulfillInputSchema: z.ZodType<FulfillGithubCheckRunIntentInput> = z
  .object({
    claim: claimSchema,
    githubCheckRunId: githubIdSchema,
    detailsUrl: detailsUrlSchema,
  })
  .strict();

const retryInputSchema: z.ZodType<RetryGithubCheckRunIntentInput> = z
  .object({
    claim: claimSchema,
    retryAfterSeconds: z.number().int().min(0).max(MAX_RETRY_AFTER_SECONDS),
    safeErrorCode: safeErrorCodeSchema,
  })
  .strict();

const abandonInputSchema: z.ZodType<AbandonGithubCheckRunIntentInput> = z
  .object({
    claim: claimSchema,
    safeErrorCode: safeErrorCodeSchema,
  })
  .strict();

const databaseTimestampSchema = z.preprocess(
  (value) => (typeof value === 'string' ? new Date(value) : value),
  z.date(),
);

function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) {
    return result.data;
  }

  const issues: GithubCheckRunIntentValidationIssue[] = result.error.issues.map(
    (issue) => ({
      path:
        issue.path.length === 0 ? '<root>' : issue.path.map(String).join('.'),
      message: issue.message,
    }),
  );
  throw new GithubCheckRunIntentPersistenceError(
    'INVALID_INPUT',
    'The GitHub Check Run intent persistence input is invalid',
    issues,
  );
}

async function clockNow<TQueryResult extends PgQueryResultHKT>(
  database: CheckRunIntentDatabase<TQueryResult>,
  clock: GithubCheckRunIntentClock | undefined,
): Promise<Date> {
  const value =
    clock === undefined
      ? (
          await database
            .select({
              now: sql<unknown>`clock_timestamp()`,
            })
            .from(sql`(values (1)) as "lease_clock_source"`)
        )[0]?.now
      : clock.now();
  const parsed = databaseTimestampSchema.safeParse(value);
  if (!parsed.success || !Number.isFinite(parsed.data.getTime())) {
    throw new GithubCheckRunIntentPersistenceError(
      'PERSISTENCE_CONFLICT',
      'The authoritative Check Run intent clock returned an invalid time',
    );
  }
  return new Date(parsed.data.getTime());
}

function validatedTimestamp(value: unknown): Date {
  const parsed = databaseTimestampSchema.safeParse(value);
  if (!parsed.success || !Number.isFinite(parsed.data.getTime())) {
    throw new GithubCheckRunIntentPersistenceError(
      'PERSISTENCE_CONFLICT',
      'The authoritative Check Run intent clock returned an invalid time',
    );
  }
  return new Date(parsed.data.getTime());
}

function toSafeGithubId(value: bigint, field: string): number {
  if (value <= 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new GithubCheckRunIntentPersistenceError(
      'UNSAFE_GITHUB_ID',
      `The persisted ${field} cannot be represented as a safe GitHub ID`,
    );
  }
  return Number(value);
}

export function createGithubCheckRunIntentForPersistedPullRequest(
  repository: Pick<Repository, 'githubRepositoryId' | 'name' | 'owner'>,
  pullRequest: Pick<PullRequest, 'githubPullRequestId' | 'headSha' | 'number'>,
): CognitiveReviewCheckRunIntent {
  return createCognitiveReviewCheckRunIntent({
    repositoryId: toSafeGithubId(
      repository.githubRepositoryId,
      'repository ID',
    ),
    owner: repository.owner,
    repository: repository.name,
    pullRequestId: toSafeGithubId(
      pullRequest.githubPullRequestId,
      'pull request ID',
    ),
    pullRequestNumber: pullRequest.number,
    headSha: pullRequest.headSha,
  });
}

function hasDatabaseCode(
  error: unknown,
  code: string,
  remainingDepth = 3,
): boolean {
  if (!(error instanceof Error) || remainingDepth <= 0) {
    return false;
  }
  if (
    'code' in error &&
    typeof error.code === 'string' &&
    error.code === code
  ) {
    return true;
  }
  return hasDatabaseCode(error.cause, code, remainingDepth - 1);
}

async function findIntentByExternalId<TQueryResult extends PgQueryResultHKT>(
  database: CheckRunIntentDatabase<TQueryResult>,
  externalId: string,
): Promise<GithubCheckRun | undefined> {
  const [intent] = await database
    .select()
    .from(githubCheckRuns)
    .where(eq(githubCheckRuns.externalId, externalId))
    .limit(1);
  return intent;
}

async function findIntentByExternalIdForUpdate<
  TQueryResult extends PgQueryResultHKT,
>(
  database: CheckRunIntentDatabase<TQueryResult>,
  externalId: string,
): Promise<GithubCheckRun | undefined> {
  const [intent] = await database
    .select()
    .from(githubCheckRuns)
    .where(eq(githubCheckRuns.externalId, externalId))
    .limit(1)
    .for('update');
  return intent;
}

async function requireIntentByExternalId<TQueryResult extends PgQueryResultHKT>(
  database: CheckRunIntentDatabase<TQueryResult>,
  externalId: string,
): Promise<GithubCheckRun> {
  const intent = await findIntentByExternalId(database, externalId);
  if (intent !== undefined) {
    return intent;
  }
  throw new GithubCheckRunIntentPersistenceError(
    'INTENT_NOT_FOUND',
    'The GitHub Check Run intent was not reserved',
  );
}

async function findRepositoryByGithubId<TQueryResult extends PgQueryResultHKT>(
  database: CheckRunIntentDatabase<TQueryResult>,
  githubRepositoryId: bigint,
): Promise<Repository | undefined> {
  const [repository] = await database
    .select()
    .from(repositories)
    .where(eq(repositories.githubRepositoryId, githubRepositoryId))
    .limit(1);
  return repository;
}

async function findInstallationForShare<TQueryResult extends PgQueryResultHKT>(
  database: CheckRunIntentDatabase<TQueryResult>,
  githubInstallationId: bigint,
): Promise<GithubInstallation | undefined> {
  const [installation] = await database
    .select()
    .from(githubInstallations)
    .where(eq(githubInstallations.githubInstallationId, githubInstallationId))
    .limit(1)
    .for('share');
  return installation;
}

async function findRepositoryByIdForShare<
  TQueryResult extends PgQueryResultHKT,
>(
  database: CheckRunIntentDatabase<TQueryResult>,
  repositoryId: string,
): Promise<Repository | undefined> {
  const [repository] = await database
    .select()
    .from(repositories)
    .where(eq(repositories.id, repositoryId))
    .limit(1)
    .for('share');
  return repository;
}

async function findPullRequestForShare<TQueryResult extends PgQueryResultHKT>(
  database: CheckRunIntentDatabase<TQueryResult>,
  repositoryId: string,
  pullRequestNumber: number,
): Promise<PullRequest | undefined> {
  const [pullRequest] = await database
    .select()
    .from(pullRequests)
    .where(
      and(
        eq(pullRequests.repositoryId, repositoryId),
        eq(pullRequests.number, pullRequestNumber),
      ),
    )
    .limit(1)
    .for('share');
  return pullRequest;
}

async function findPullRequestByGithubIdForShare<
  TQueryResult extends PgQueryResultHKT,
>(
  database: CheckRunIntentDatabase<TQueryResult>,
  repositoryId: string,
  githubPullRequestId: bigint,
): Promise<PullRequest | undefined> {
  const [pullRequest] = await database
    .select()
    .from(pullRequests)
    .where(
      and(
        eq(pullRequests.repositoryId, repositoryId),
        eq(pullRequests.githubPullRequestId, githubPullRequestId),
      ),
    )
    .limit(1)
    .for('share');
  return pullRequest;
}

function assertIntentIdentity(
  intent: CognitiveReviewCheckRunIntent,
  repository: Repository,
  pullRequest: PullRequest,
): void {
  const repositoryMatches =
    repository.owner === intent.owner && repository.name === intent.repository;
  const pullRequestMatches = pullRequest.number === intent.pullRequestNumber;
  if (repositoryMatches && pullRequestMatches) {
    return;
  }

  throw new GithubCheckRunIntentPersistenceError(
    'INTENT_IDENTITY_MISMATCH',
    'The immutable GitHub Check Run intent does not match persisted identity',
  );
}

function assertCurrentHead(
  intent: CognitiveReviewCheckRunIntent,
  pullRequest: PullRequest,
): void {
  if (pullRequest.headSha === intent.headSha) {
    return;
  }
  throw new GithubCheckRunIntentPersistenceError(
    'STALE_PULL_REQUEST_HEAD',
    'The GitHub Check Run intent head is no longer current',
  );
}

function assertPullRequestOpen(pullRequest: PullRequest): void {
  if (pullRequest.state === 'OPEN') {
    return;
  }
  throw new GithubCheckRunIntentPersistenceError(
    'PULL_REQUEST_NOT_OPEN',
    'The GitHub Check Run intent pull request is not open',
  );
}

interface LockedCheckRunIntentContext {
  readonly installation: GithubInstallation;
  readonly repository: Repository;
  readonly pullRequest: PullRequest;
  readonly intent: GithubCheckRun;
}

async function lockAuthorizedIntentContext<
  TQueryResult extends PgQueryResultHKT,
>(
  database: CheckRunIntentDatabase<TQueryResult>,
  externalId: string,
): Promise<LockedCheckRunIntentContext> {
  const observedIntent = await requireIntentByExternalId(database, externalId);
  const observedRepository = await database.query.repositories.findFirst({
    where: eq(repositories.id, observedIntent.repositoryId),
  });
  if (observedRepository === undefined) {
    throw new GithubCheckRunIntentPersistenceError(
      'REPOSITORY_NOT_FOUND',
      'The Check Run intent repository no longer exists',
    );
  }

  const installation = await findInstallationForShare(
    database,
    observedRepository.githubInstallationId,
  );
  const repository = await findRepositoryByIdForShare(
    database,
    observedIntent.repositoryId,
  );
  const pullRequest = await findPullRequestForShare(
    database,
    observedIntent.repositoryId,
    observedIntent.pullRequestNumber,
  );
  const intent = await findIntentByExternalIdForUpdate(database, externalId);

  if (installation?.status !== 'ACTIVE') {
    throw new GithubCheckRunIntentPersistenceError(
      'INSTALLATION_NOT_ACTIVE',
      'The GitHub App installation is not active',
    );
  }
  if (repository === undefined) {
    throw new GithubCheckRunIntentPersistenceError(
      'REPOSITORY_NOT_FOUND',
      'The Check Run intent repository no longer exists',
    );
  }
  if (repository.accessRevokedAt !== null) {
    throw new GithubCheckRunIntentPersistenceError(
      'REPOSITORY_ACCESS_REVOKED',
      'The repository is not currently accessible to the GitHub App',
    );
  }
  if (
    repository.githubInstallationId !== observedRepository.githubInstallationId
  ) {
    throw new GithubCheckRunIntentPersistenceError(
      'PERSISTENCE_CONFLICT',
      'The Check Run intent repository installation changed while locking',
    );
  }
  if (pullRequest === undefined) {
    throw new GithubCheckRunIntentPersistenceError(
      'PULL_REQUEST_NOT_FOUND',
      'The Check Run intent pull request no longer exists',
    );
  }
  if (intent === undefined) {
    throw new GithubCheckRunIntentPersistenceError(
      'INTENT_NOT_FOUND',
      'The GitHub Check Run intent was not reserved',
    );
  }
  if (
    intent.repositoryId !== repository.id ||
    intent.pullRequestNumber !== pullRequest.number
  ) {
    throw new GithubCheckRunIntentPersistenceError(
      'PERSISTENCE_CONFLICT',
      'The immutable Check Run intent identity changed while locking',
    );
  }
  if (pullRequest.headSha !== intent.headSha) {
    throw new GithubCheckRunIntentPersistenceError(
      'STALE_PULL_REQUEST_HEAD',
      'The GitHub Check Run intent head is no longer current',
    );
  }
  assertPullRequestOpen(pullRequest);

  return { installation, repository, pullRequest, intent };
}

export async function reserveGithubCheckRunIntentInTransaction<
  TQueryResult extends PgQueryResultHKT,
>(
  database: CheckRunIntentDatabase<TQueryResult>,
  value: ReserveGithubCheckRunIntentInput,
  timestamp: Date,
): Promise<ReserveGithubCheckRunIntentOutcome> {
  const input = parseInput(reserveInputSchema, value);
  const now = validatedTimestamp(timestamp);
  const observedRepository = await findRepositoryByGithubId(
    database,
    BigInt(input.intent.repositoryId),
  );
  if (observedRepository === undefined) {
    throw new GithubCheckRunIntentPersistenceError(
      'REPOSITORY_NOT_FOUND',
      'The repository must be persisted before its Check Run intent',
    );
  }
  const installation = await findInstallationForShare(
    database,
    observedRepository.githubInstallationId,
  );
  if (installation?.status !== 'ACTIVE') {
    throw new GithubCheckRunIntentPersistenceError(
      'INSTALLATION_NOT_ACTIVE',
      'The GitHub App installation is not active',
    );
  }
  const repository = await findRepositoryByIdForShare(
    database,
    observedRepository.id,
  );
  if (
    repository?.githubRepositoryId !== BigInt(input.intent.repositoryId) ||
    repository.githubInstallationId !== installation.githubInstallationId ||
    repository.accessRevokedAt !== null
  ) {
    throw new GithubCheckRunIntentPersistenceError(
      'REPOSITORY_ACCESS_REVOKED',
      'The repository is not currently accessible to the GitHub App',
    );
  }
  const pullRequest = await findPullRequestByGithubIdForShare(
    database,
    repository.id,
    BigInt(input.intent.pullRequestId),
  );
  if (pullRequest === undefined) {
    throw new GithubCheckRunIntentPersistenceError(
      'PULL_REQUEST_NOT_FOUND',
      'The pull request must be persisted before its Check Run intent',
    );
  }
  assertIntentIdentity(input.intent, repository, pullRequest);
  assertCurrentHead(input.intent, pullRequest);
  assertPullRequestOpen(pullRequest);

  const [reserved] = await database
    .insert(githubCheckRuns)
    .values({
      externalId: input.intent.externalId,
      repositoryId: repository.id,
      pullRequestNumber: pullRequest.number,
      headSha: input.intent.headSha,
      name: COGNITIVE_REVIEW_CHECK_NAME,
      status: 'queued',
      title: GENERATING_TITLE,
      summary: null,
      nextAttemptAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .returning();
  if (reserved !== undefined) {
    return { kind: 'reserved', intent: reserved };
  }

  const existing = await findIntentByExternalId(
    database,
    input.intent.externalId,
  );
  if (
    existing?.repositoryId === repository.id &&
    existing.pullRequestNumber === pullRequest.number &&
    existing.headSha === input.intent.headSha
  ) {
    return { kind: 'already_reserved', intent: existing };
  }

  throw new GithubCheckRunIntentPersistenceError(
    'PERSISTENCE_CONFLICT',
    'The Check Run intent conflicts with an existing reservation',
  );
}

function immutableTarget(
  repository: Repository,
  pullRequest: PullRequest,
  intent: GithubCheckRun,
): GitHubPullRequestTarget {
  const expected = createGithubCheckRunIntentForPersistedPullRequest(
    repository,
    pullRequest,
  );
  if (
    expected.externalId !== intent.externalId ||
    expected.headSha !== intent.headSha
  ) {
    throw new GithubCheckRunIntentPersistenceError(
      'PERSISTENCE_CONFLICT',
      'The persisted Check Run intent does not match its GitHub target',
    );
  }
  return Object.freeze({
    repositoryId: expected.repositoryId,
    owner: expected.owner,
    repository: expected.repository,
    pullRequestId: expected.pullRequestId,
    pullRequestNumber: expected.pullRequestNumber,
    headSha: expected.headSha,
  });
}

function claimMatches(
  intent: GithubCheckRun,
  claim: RetryGithubCheckRunIntentInput['claim'],
  now: Date,
): boolean {
  return (
    intent.githubCheckRunId === null &&
    intent.abandonedAt === null &&
    intent.leaseOwner === claim.claimantId &&
    intent.claimGeneration === claim.generation &&
    intent.leaseExpiresAt !== null &&
    intent.leaseExpiresAt.getTime() > now.getTime()
  );
}

class DrizzleGithubCheckRunIntentPersistence<
  TQueryResult extends PgQueryResultHKT,
> implements GithubCheckRunIntentPersistence {
  constructor(
    private readonly database: CheckRunIntentDatabase<TQueryResult>,
    private readonly clock: GithubCheckRunIntentClock | undefined,
  ) {}

  async reserve(
    value: ReserveGithubCheckRunIntentInput,
  ): Promise<ReserveGithubCheckRunIntentOutcome> {
    return this.database.transaction(async (transaction) => {
      const now = await clockNow(transaction, this.clock);
      return reserveGithubCheckRunIntentInTransaction(transaction, value, now);
    });
  }

  async claim(
    value: ClaimGithubCheckRunIntentInput,
  ): Promise<ClaimGithubCheckRunIntentOutcome> {
    const input = parseInput(claimInputSchema, value);

    return this.database.transaction(async (transaction) => {
      const { repository, pullRequest, intent } =
        await lockAuthorizedIntentContext(transaction, input.externalId);
      if (intent.githubCheckRunId !== null) {
        return { kind: 'already_fulfilled', intent };
      }
      if (intent.abandonedAt !== null) {
        throw new GithubCheckRunIntentPersistenceError(
          'PERSISTENCE_CONFLICT',
          'The GitHub Check Run creation intent was abandoned',
        );
      }

      const now = await clockNow(transaction, this.clock);
      const leaseExpiresAt = new Date(
        now.getTime() + input.leaseDurationSeconds * 1_000,
      );

      const [claimed] = await transaction
        .update(githubCheckRuns)
        .set({
          claimGeneration: sql`${githubCheckRuns.claimGeneration} + 1`,
          leaseOwner: input.claimantId,
          leaseExpiresAt,
          updatedAt: now,
        })
        .where(
          and(
            eq(githubCheckRuns.externalId, input.externalId),
            eq(githubCheckRuns.repositoryId, repository.id),
            eq(githubCheckRuns.pullRequestNumber, pullRequest.number),
            eq(githubCheckRuns.headSha, pullRequest.headSha),
            isNull(githubCheckRuns.githubCheckRunId),
            isNull(githubCheckRuns.abandonedAt),
            or(
              isNull(githubCheckRuns.leaseExpiresAt),
              lte(githubCheckRuns.leaseExpiresAt, now),
            ),
          ),
        )
        .returning();

      if (claimed !== undefined) {
        return {
          kind: 'claimed',
          intent: claimed,
          claim: {
            externalId: claimed.externalId,
            claimantId: input.claimantId,
            generation: claimed.claimGeneration,
            leaseExpiresAt,
          },
        };
      }
      if (intent.leaseExpiresAt === null) {
        throw new GithubCheckRunIntentPersistenceError(
          'PERSISTENCE_CONFLICT',
          'The unfulfilled Check Run intent has inconsistent lease metadata',
        );
      }
      return {
        kind: 'lease_held',
        intent,
        leaseExpiresAt: intent.leaseExpiresAt,
      };
    });
  }

  async claimNext(
    value: ClaimNextGithubCheckRunIntentInput,
  ): Promise<ClaimNextGithubCheckRunIntentOutcome> {
    const input = parseInput(claimNextInputSchema, value);

    return this.database.transaction(async (transaction) => {
      const selectionTime = await clockNow(transaction, this.clock);
      for (
        let cleanupCount = 0;
        cleanupCount < MAX_EXHAUSTED_CLEANUPS_PER_CLAIM;
        cleanupCount += 1
      ) {
        const [exhausted] = await transaction
          .select({ id: githubCheckRuns.id })
          .from(githubCheckRuns)
          .where(
            and(
              isNull(githubCheckRuns.githubCheckRunId),
              isNull(githubCheckRuns.abandonedAt),
              eq(
                githubCheckRuns.creationAttemptCount,
                githubCheckRuns.maxAttempts,
              ),
              or(
                isNull(githubCheckRuns.leaseExpiresAt),
                lte(githubCheckRuns.leaseExpiresAt, selectionTime),
              ),
            ),
          )
          .orderBy(asc(githubCheckRuns.createdAt), asc(githubCheckRuns.id))
          .limit(1)
          .for('update', { of: githubCheckRuns, skipLocked: true });
        if (exhausted === undefined) {
          break;
        }
        await transaction
          .update(githubCheckRuns)
          .set({
            abandonedAt: selectionTime,
            lastErrorCode: sql`coalesce(${githubCheckRuns.lastErrorCode}, ${EXHAUSTED_ERROR_CODE})`,
            leaseOwner: null,
            leaseExpiresAt: null,
            updatedAt: selectionTime,
          })
          .where(eq(githubCheckRuns.id, exhausted.id));
      }

      const [candidate] = await transaction
        .select({
          intent: githubCheckRuns,
          installation: githubInstallations,
          repository: repositories,
          pullRequest: pullRequests,
        })
        .from(githubCheckRuns)
        .innerJoin(
          repositories,
          eq(repositories.id, githubCheckRuns.repositoryId),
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
            eq(pullRequests.repositoryId, githubCheckRuns.repositoryId),
            eq(pullRequests.number, githubCheckRuns.pullRequestNumber),
          ),
        )
        .where(
          and(
            isNull(githubCheckRuns.githubCheckRunId),
            isNull(githubCheckRuns.abandonedAt),
            lt(
              githubCheckRuns.creationAttemptCount,
              githubCheckRuns.maxAttempts,
            ),
            lte(githubCheckRuns.nextAttemptAt, selectionTime),
            or(
              isNull(githubCheckRuns.leaseExpiresAt),
              lte(githubCheckRuns.leaseExpiresAt, selectionTime),
            ),
            eq(githubInstallations.status, 'ACTIVE'),
            isNull(repositories.accessRevokedAt),
            eq(pullRequests.state, 'OPEN'),
            eq(pullRequests.headSha, githubCheckRuns.headSha),
          ),
        )
        .orderBy(
          asc(githubCheckRuns.nextAttemptAt),
          asc(githubCheckRuns.createdAt),
          asc(githubCheckRuns.externalId),
        )
        .limit(1)
        .for('update', { of: githubCheckRuns, skipLocked: true });

      if (candidate === undefined) {
        return { kind: 'none_available' };
      }

      const now = await clockNow(transaction, this.clock);
      const leaseExpiresAt = new Date(
        now.getTime() + input.leaseDurationSeconds * 1_000,
      );
      const [claimed] = await transaction
        .update(githubCheckRuns)
        .set({
          claimGeneration: sql`${githubCheckRuns.claimGeneration} + 1`,
          creationAttemptCount: sql`${githubCheckRuns.creationAttemptCount} + 1`,
          leaseOwner: input.claimantId,
          leaseExpiresAt,
          updatedAt: now,
        })
        .where(
          and(
            eq(githubCheckRuns.id, candidate.intent.id),
            eq(
              githubCheckRuns.claimGeneration,
              candidate.intent.claimGeneration,
            ),
            eq(
              githubCheckRuns.creationAttemptCount,
              candidate.intent.creationAttemptCount,
            ),
            isNull(githubCheckRuns.githubCheckRunId),
            isNull(githubCheckRuns.abandonedAt),
            lt(
              githubCheckRuns.creationAttemptCount,
              githubCheckRuns.maxAttempts,
            ),
          ),
        )
        .returning();
      if (claimed === undefined) {
        throw new GithubCheckRunIntentPersistenceError(
          'PERSISTENCE_CONFLICT',
          'The next Check Run intent changed while being claimed',
        );
      }

      return {
        kind: 'claimed',
        intent: claimed,
        claim: {
          externalId: claimed.externalId,
          claimantId: input.claimantId,
          generation: claimed.claimGeneration,
          leaseExpiresAt,
        },
        installationId: toSafeGithubId(
          candidate.installation.githubInstallationId,
          'installation ID',
        ),
        target: immutableTarget(
          candidate.repository,
          candidate.pullRequest,
          claimed,
        ),
      };
    });
  }

  async fulfill(
    value: FulfillGithubCheckRunIntentInput,
  ): Promise<FulfillGithubCheckRunIntentOutcome> {
    const input = parseInput(fulfillInputSchema, value);

    try {
      return await this.database.transaction(async (transaction) => {
        const { repository, pullRequest, intent } =
          await lockAuthorizedIntentContext(
            transaction,
            input.claim.externalId,
          );
        const githubCheckRunId = BigInt(input.githubCheckRunId);

        if (intent.githubCheckRunId !== null) {
          return intent.githubCheckRunId === githubCheckRunId
            ? { kind: 'already_fulfilled', intent }
            : { kind: 'claim_lost', intent };
        }
        if (
          intent.leaseOwner !== input.claim.claimantId ||
          intent.claimGeneration !== input.claim.generation
        ) {
          return { kind: 'claim_lost', intent };
        }

        const now = await clockNow(transaction, this.clock);
        if (
          intent.leaseExpiresAt === null ||
          intent.leaseExpiresAt.getTime() <= now.getTime()
        ) {
          return { kind: 'claim_lost', intent };
        }

        const [fulfilled] = await transaction
          .update(githubCheckRuns)
          .set({
            githubCheckRunId,
            status: 'in_progress',
            detailsUrl: input.detailsUrl,
            title: GENERATING_TITLE,
            summary: GENERATING_SUMMARY,
            startedAt: now,
            leaseOwner: null,
            leaseExpiresAt: null,
            lastErrorCode: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(githubCheckRuns.externalId, input.claim.externalId),
              eq(githubCheckRuns.repositoryId, repository.id),
              eq(githubCheckRuns.pullRequestNumber, pullRequest.number),
              eq(githubCheckRuns.headSha, pullRequest.headSha),
              isNull(githubCheckRuns.githubCheckRunId),
              eq(githubCheckRuns.leaseOwner, input.claim.claimantId),
              eq(githubCheckRuns.claimGeneration, input.claim.generation),
              gt(githubCheckRuns.leaseExpiresAt, now),
            ),
          )
          .returning();

        return fulfilled === undefined
          ? { kind: 'claim_lost', intent }
          : { kind: 'fulfilled', intent: fulfilled };
      });
    } catch (error: unknown) {
      if (hasDatabaseCode(error, '23505')) {
        throw new GithubCheckRunIntentPersistenceError(
          'PERSISTENCE_CONFLICT',
          'The GitHub Check Run ID is already attached to another intent',
        );
      }
      throw error;
    }
  }

  async retry(
    value: RetryGithubCheckRunIntentInput,
  ): Promise<RetryGithubCheckRunIntentOutcome> {
    const input = parseInput(retryInputSchema, value);

    return this.database.transaction(async (transaction) => {
      const intent = await findIntentByExternalIdForUpdate(
        transaction,
        input.claim.externalId,
      );
      if (intent === undefined) {
        throw new GithubCheckRunIntentPersistenceError(
          'INTENT_NOT_FOUND',
          'The GitHub Check Run intent was not reserved',
        );
      }
      const now = await clockNow(transaction, this.clock);
      if (!claimMatches(intent, input.claim, now)) {
        return { kind: 'claim_lost', intent };
      }

      const exhausted = intent.creationAttemptCount >= intent.maxAttempts;
      const nextAttemptAt = new Date(
        now.getTime() + input.retryAfterSeconds * 1_000,
      );
      const [updated] = await transaction
        .update(githubCheckRuns)
        .set({
          nextAttemptAt,
          lastErrorCode: input.safeErrorCode,
          abandonedAt: exhausted ? now : null,
          leaseOwner: null,
          leaseExpiresAt: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(githubCheckRuns.id, intent.id),
            isNull(githubCheckRuns.githubCheckRunId),
            isNull(githubCheckRuns.abandonedAt),
            eq(githubCheckRuns.leaseOwner, input.claim.claimantId),
            eq(githubCheckRuns.claimGeneration, input.claim.generation),
            gt(githubCheckRuns.leaseExpiresAt, now),
          ),
        )
        .returning();

      return updated === undefined
        ? { kind: 'claim_lost', intent }
        : exhausted
          ? { kind: 'abandoned', intent: updated }
          : { kind: 'retried', intent: updated };
    });
  }

  async abandon(
    value: AbandonGithubCheckRunIntentInput,
  ): Promise<AbandonGithubCheckRunIntentOutcome> {
    const input = parseInput(abandonInputSchema, value);

    return this.database.transaction(async (transaction) => {
      const intent = await findIntentByExternalIdForUpdate(
        transaction,
        input.claim.externalId,
      );
      if (intent === undefined) {
        throw new GithubCheckRunIntentPersistenceError(
          'INTENT_NOT_FOUND',
          'The GitHub Check Run intent was not reserved',
        );
      }
      const now = await clockNow(transaction, this.clock);
      if (!claimMatches(intent, input.claim, now)) {
        return { kind: 'claim_lost', intent };
      }

      const [abandoned] = await transaction
        .update(githubCheckRuns)
        .set({
          abandonedAt: now,
          lastErrorCode: input.safeErrorCode,
          leaseOwner: null,
          leaseExpiresAt: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(githubCheckRuns.id, intent.id),
            isNull(githubCheckRuns.githubCheckRunId),
            isNull(githubCheckRuns.abandonedAt),
            eq(githubCheckRuns.leaseOwner, input.claim.claimantId),
            eq(githubCheckRuns.claimGeneration, input.claim.generation),
            gt(githubCheckRuns.leaseExpiresAt, now),
          ),
        )
        .returning();

      return abandoned === undefined
        ? { kind: 'claim_lost', intent }
        : { kind: 'abandoned', intent: abandoned };
    });
  }
}

export interface CreateGithubCheckRunIntentPersistenceOptions {
  readonly clock?: GithubCheckRunIntentClock | undefined;
}

export function createGithubCheckRunIntentPersistence<
  TQueryResult extends PgQueryResultHKT,
>(
  database: CheckRunIntentDatabase<TQueryResult>,
  options: CreateGithubCheckRunIntentPersistenceOptions = {},
): GithubCheckRunIntentPersistence {
  return new DrizzleGithubCheckRunIntentPersistence(database, options.clock);
}
