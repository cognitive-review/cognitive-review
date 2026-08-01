import {
  COGNITIVE_REVIEW_CHECK_NAME,
  createCognitiveReviewCheckRunIntent,
  type CognitiveReviewCheckRunIntent,
} from '@cognitive-review/github';
import { and, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { z } from 'zod';

import {
  type ClaimGithubCheckRunIntentInput,
  type ClaimGithubCheckRunIntentOutcome,
  type FulfillGithubCheckRunIntentInput,
  type FulfillGithubCheckRunIntentOutcome,
  type GithubCheckRunIntentClock,
  type GithubCheckRunIntentPersistence,
  GithubCheckRunIntentPersistenceError,
  type GithubCheckRunIntentValidationIssue,
  type ReserveGithubCheckRunIntentInput,
  type ReserveGithubCheckRunIntentOutcome,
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

const githubIdSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const repositoryComponentSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?$/);
const headShaSchema = z.string().regex(/^[0-9a-f]{40}$/);
const externalIdSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^cognitive-review:v1:[1-9]\d*:[1-9]\d*:[0-9a-f]{40}$/);
const httpsUrlSchema = z
  .url()
  .max(2_048)
  .superRefine((value, context) => {
    const url = new URL(value);
    if (url.protocol !== 'https:') {
      context.addIssue({
        code: 'custom',
        message: 'detailsUrl must use HTTPS',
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
    owner: repositoryComponentSchema,
    repository: repositoryComponentSchema,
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

const claimInputSchema: z.ZodType<ClaimGithubCheckRunIntentInput> = z
  .object({
    externalId: externalIdSchema,
    claimantId: z.string().trim().min(1).max(255),
    leaseDurationSeconds: z
      .number()
      .int()
      .positive()
      .max(MAX_LEASE_DURATION_SECONDS),
  })
  .strict();

const fulfillInputSchema: z.ZodType<FulfillGithubCheckRunIntentInput> = z
  .object({
    claim: z
      .object({
        externalId: externalIdSchema,
        claimantId: z.string().trim().min(1).max(255),
        generation: z.number().int().positive(),
        leaseExpiresAt: z.date(),
      })
      .strict(),
    githubCheckRunId: githubIdSchema,
    detailsUrl: httpsUrlSchema,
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

interface LockedCheckRunIntentContext {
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

  return { repository, pullRequest, intent };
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
    const input = parseInput(reserveInputSchema, value);

    return this.database.transaction(async (transaction) => {
      const observedRepository = await findRepositoryByGithubId(
        transaction,
        BigInt(input.intent.repositoryId),
      );
      if (observedRepository === undefined) {
        throw new GithubCheckRunIntentPersistenceError(
          'REPOSITORY_NOT_FOUND',
          'The repository must be persisted before its Check Run intent',
        );
      }
      const installation = await findInstallationForShare(
        transaction,
        observedRepository.githubInstallationId,
      );
      if (installation?.status !== 'ACTIVE') {
        throw new GithubCheckRunIntentPersistenceError(
          'INSTALLATION_NOT_ACTIVE',
          'The GitHub App installation is not active',
        );
      }
      const repository = await findRepositoryByIdForShare(
        transaction,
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
        transaction,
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
      const now = await clockNow(transaction, this.clock);

      const [reserved] = await transaction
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
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning();
      if (reserved !== undefined) {
        return { kind: 'reserved', intent: reserved };
      }

      const existing = await findIntentByExternalId(
        transaction,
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
