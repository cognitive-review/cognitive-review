import { and, eq, inArray, lte, ne, or, sql } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { z } from 'zod';

import {
  createGithubCheckRunIntentForPersistedPullRequest,
  reserveGithubCheckRunIntentInTransaction,
} from './github-check-run-intents.js';
import type * as databaseSchema from './schema/index.js';
import {
  backgroundJobs,
  githubInstallations,
  pullRequests,
  quizzes,
  repositories,
  webhookDeliveries,
  type BackgroundJob,
  type GithubInstallation,
  type PullRequest,
  type Repository,
  type WebhookDelivery,
} from './schema/index.js';
import {
  InvalidWebhookDeliveryTransitionError,
  WebhookPersistenceError,
  type GenerateQuizJobDisposition,
  type GenerateQuizJobReconciliation,
  type GithubInstallationIgnoredReason,
  type GithubInstallationInput,
  type GithubPullRequestInput,
  type GithubRepositoryInput,
  type GithubRepositoryReferenceInput,
  type GithubWebhookPersistence,
  type PersistInstallationRepositoriesWebhookInput,
  type PersistInstallationRepositoriesWebhookOutcome,
  type PersistInstallationWebhookInput,
  type PersistInstallationWebhookOutcome,
  type PersistPullRequestWebhookInput,
  type PersistPullRequestWebhookOutcome,
  type PersistenceClock,
  type PullRequestAuthorizationIgnoredReason,
  type ReconcileGenerateQuizJobInput,
  type RecordWebhookDeliveryInput,
  type RecordWebhookDeliveryOutcome,
  type RepositoryAccessMutationOutcome,
  type RepositoryAccessState,
  type StalePullRequestReason,
  StaleWebhookDeliveryClaimError,
  type UpsertGithubInstallationOutcome,
  type UpsertPullRequestOutcome,
  type WebhookDeliveryTransitionInput,
} from './webhook-persistence.types.js';

type DatabaseSchema = typeof databaseSchema;
type WebhookDatabase<TQueryResult extends PgQueryResultHKT> = PgDatabase<
  TQueryResult,
  DatabaseSchema
>;

const ACTIVE_JOB_STATUSES = ['PENDING', 'RUNNING', 'FAILED'] as const;
const HEAD_CHANGE_SUPERSEDED_JOB_STATUSES = [
  ...ACTIVE_JOB_STATUSES,
  'COMPLETED',
] as const;
const SUPERSEDED_QUIZ_STATUSES = [
  'PENDING',
  'GENERATING',
  'READY',
  'FAILED',
] as const;

const githubIdSchema = z.bigint().positive();
const shaSchema = z
  .string()
  .regex(
    /^[0-9a-f]{40,64}$/i,
    'SHA must contain 40 to 64 hexadecimal characters',
  );
const githubDeliveryIdSchema = z.string().trim().min(1).max(64);
const shortMetadataSchema = z.string().trim().min(1).max(255);
const webhookAttemptCountSchema = z.number().int().positive();
const processingLeaseDurationMsSchema = z.number().int().positive();

export const DEFAULT_WEBHOOK_PROCESSING_LEASE_DURATION_MS = 5 * 60 * 1_000;

const recordWebhookDeliveryInputSchema: z.ZodType<RecordWebhookDeliveryInput> =
  z
    .object({
      githubDeliveryId: githubDeliveryIdSchema,
      event: z.string().trim().min(1).max(64),
      action: z.string().trim().min(1).max(64).nullable(),
    })
    .strict();

const webhookDeliveryTransitionInputSchema: z.ZodType<WebhookDeliveryTransitionInput> =
  z.discriminatedUnion('to', [
    z
      .object({
        githubDeliveryId: githubDeliveryIdSchema,
        to: z.literal('PROCESSING'),
      })
      .strict(),
    z
      .object({
        githubDeliveryId: githubDeliveryIdSchema,
        expectedAttemptCount: webhookAttemptCountSchema,
        to: z.enum(['PROCESSED', 'IGNORED']),
      })
      .strict(),
    z
      .object({
        githubDeliveryId: githubDeliveryIdSchema,
        expectedAttemptCount: webhookAttemptCountSchema,
        to: z.literal('FAILED'),
        safeErrorMessage: z.string().trim().min(1).max(8_192),
      })
      .strict(),
  ]);

const githubInstallationInputSchema: z.ZodType<GithubInstallationInput> = z
  .object({
    githubInstallationId: githubIdSchema,
    githubAccountId: githubIdSchema,
    accountLogin: shortMetadataSchema,
    accountType: z.string().trim().min(1).max(32),
    status: z.enum(['ACTIVE', 'SUSPENDED', 'DELETED']),
    installedAt: z.date(),
    githubUpdatedAt: z.date(),
  })
  .strict();

const githubRepositoryInputSchema: z.ZodType<GithubRepositoryInput> = z
  .object({
    githubInstallationId: githubIdSchema,
    githubRepositoryId: githubIdSchema,
    owner: shortMetadataSchema,
    name: shortMetadataSchema,
    fullName: z.string().trim().min(1).max(512),
    defaultBranch: shortMetadataSchema.nullable(),
    isPrivate: z.boolean(),
    isArchived: z.boolean(),
  })
  .strict()
  .superRefine((repository, context) => {
    if (repository.fullName !== `${repository.owner}/${repository.name}`) {
      context.addIssue({
        code: 'custom',
        message: 'fullName must match owner/name',
        path: ['fullName'],
      });
    }
  });

const githubRepositoryReferenceInputSchema: z.ZodType<GithubRepositoryReferenceInput> =
  z
    .object({
      githubRepositoryId: githubIdSchema,
      owner: shortMetadataSchema,
      name: shortMetadataSchema,
      fullName: z.string().trim().min(1).max(512),
      isPrivate: z.boolean(),
    })
    .strict()
    .superRefine((repository, context) => {
      if (repository.fullName !== `${repository.owner}/${repository.name}`) {
        context.addIssue({
          code: 'custom',
          message: 'fullName must match owner/name',
          path: ['fullName'],
        });
      }
    });

const githubPullRequestInputSchema: z.ZodType<GithubPullRequestInput> = z
  .object({
    githubRepositoryId: githubIdSchema,
    githubPullRequestId: githubIdSchema,
    number: z.number().int().positive(),
    title: z.string().min(1),
    body: z.string().nullable(),
    state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
    isDraft: z.boolean(),
    authorGithubUserId: githubIdSchema,
    baseSha: shaSchema,
    headSha: shaSchema,
    htmlUrl: z.url().max(2_048),
    openedAt: z.date(),
    closedAt: z.date().nullable(),
    mergedAt: z.date().nullable(),
    githubUpdatedAt: z.date(),
    previousHeadSha: shaSchema.nullable(),
  })
  .strict()
  .superRefine((pullRequest, context) => {
    if (pullRequest.state === 'OPEN') {
      if (pullRequest.closedAt !== null || pullRequest.mergedAt !== null) {
        context.addIssue({
          code: 'custom',
          message: 'An open pull request cannot have closure timestamps',
          path: ['state'],
        });
      }
      return;
    }

    if (pullRequest.closedAt === null) {
      context.addIssue({
        code: 'custom',
        message: 'A closed pull request requires closedAt',
        path: ['closedAt'],
      });
    }

    if (pullRequest.state === 'CLOSED' && pullRequest.mergedAt !== null) {
      context.addIssue({
        code: 'custom',
        message: 'A non-merged pull request cannot have mergedAt',
        path: ['mergedAt'],
      });
    }

    if (pullRequest.state === 'MERGED' && pullRequest.mergedAt === null) {
      context.addIssue({
        code: 'custom',
        message: 'A merged pull request requires mergedAt',
        path: ['mergedAt'],
      });
    }
  });

const relevantPullRequestActionSchema = z.enum([
  'opened',
  'reopened',
  'synchronize',
  'ready_for_review',
  'closed',
]);

const persistInstallationWebhookInputSchema: z.ZodType<PersistInstallationWebhookInput> =
  z
    .object({
      githubDeliveryId: githubDeliveryIdSchema,
      expectedAttemptCount: webhookAttemptCountSchema,
      installation: githubInstallationInputSchema,
      repositories: z.array(githubRepositoryReferenceInputSchema),
    })
    .strict();

const persistInstallationRepositoriesWebhookInputSchema: z.ZodType<PersistInstallationRepositoriesWebhookInput> =
  z
    .object({
      githubDeliveryId: githubDeliveryIdSchema,
      expectedAttemptCount: webhookAttemptCountSchema,
      action: z.enum(['added', 'removed']),
      installation: githubInstallationInputSchema,
      addedRepositories: z.array(githubRepositoryReferenceInputSchema),
      removedRepositories: z.array(githubRepositoryReferenceInputSchema),
    })
    .strict()
    .superRefine((input, context) => {
      if (input.action === 'added' && input.removedRepositories.length > 0) {
        context.addIssue({
          code: 'custom',
          message: 'An added event cannot contain removed repositories',
          path: ['removedRepositories'],
        });
      }

      if (input.action === 'removed' && input.addedRepositories.length > 0) {
        context.addIssue({
          code: 'custom',
          message: 'A removed event cannot contain added repositories',
          path: ['addedRepositories'],
        });
      }
    });

const persistPullRequestWebhookInputSchema: z.ZodType<PersistPullRequestWebhookInput> =
  z
    .object({
      githubDeliveryId: githubDeliveryIdSchema,
      expectedAttemptCount: webhookAttemptCountSchema,
      githubInstallationId: githubIdSchema,
      action: relevantPullRequestActionSchema,
      repository: githubRepositoryInputSchema,
      pullRequest: githubPullRequestInputSchema,
    })
    .strict()
    .superRefine((input, context) => {
      if (
        input.repository.githubInstallationId !== input.githubInstallationId
      ) {
        context.addIssue({
          code: 'custom',
          message: 'Repository installation ID does not match installation',
          path: ['repository', 'githubInstallationId'],
        });
      }

      if (
        input.pullRequest.githubRepositoryId !==
        input.repository.githubRepositoryId
      ) {
        context.addIssue({
          code: 'custom',
          message: 'Pull request repository ID does not match repository',
          path: ['pullRequest', 'githubRepositoryId'],
        });
      }

      const isClosedAction = input.action === 'closed';
      const isClosedState = input.pullRequest.state !== 'OPEN';
      if (isClosedAction !== isClosedState) {
        context.addIssue({
          code: 'custom',
          message: 'Pull request action and lifecycle state do not match',
          path: ['pullRequest', 'state'],
        });
      }

      const isSynchronize = input.action === 'synchronize';
      if (isSynchronize !== (input.pullRequest.previousHeadSha !== null)) {
        context.addIssue({
          code: 'custom',
          message:
            'previousHeadSha is required only for synchronize transitions',
          path: ['pullRequest', 'previousHeadSha'],
        });
      }
    });

const reconcileGenerateQuizJobInputSchema: z.ZodType<ReconcileGenerateQuizJobInput> =
  z
    .object({
      githubRepositoryId: githubIdSchema,
      pullRequestNumber: z.number().int().positive(),
      baseSha: shaSchema,
      headSha: shaSchema,
      githubDeliveryId: githubDeliveryIdSchema.nullable(),
      action: relevantPullRequestActionSchema,
    })
    .strict();

const systemClock: PersistenceClock = {
  now: () => new Date(),
};

function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) {
    return result.data;
  }

  throw new WebhookPersistenceError(
    'INVALID_INPUT',
    result.error.issues[0]?.message ?? 'Invalid persistence input',
    { cause: result.error },
  );
}

function requireRow<T>(row: T | undefined, message: string): T {
  if (row !== undefined) {
    return row;
  }

  throw new WebhookPersistenceError('PERSISTENCE_CONFLICT', message);
}

function hasDatabaseCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string' &&
    error.code === code
  );
}

async function findDelivery<TQueryResult extends PgQueryResultHKT>(
  database: WebhookDatabase<TQueryResult>,
  githubDeliveryId: string,
): Promise<WebhookDelivery | undefined> {
  const [delivery] = await database
    .select()
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.githubDeliveryId, githubDeliveryId))
    .limit(1);

  return delivery;
}

async function requireDelivery<TQueryResult extends PgQueryResultHKT>(
  database: WebhookDatabase<TQueryResult>,
  githubDeliveryId: string,
): Promise<WebhookDelivery> {
  const delivery = await findDelivery(database, githubDeliveryId);
  if (delivery !== undefined) {
    return delivery;
  }

  throw new WebhookPersistenceError(
    'WEBHOOK_DELIVERY_NOT_FOUND',
    `Webhook delivery ${githubDeliveryId} was not recorded`,
  );
}

function assertExpectedProcessingClaim(
  delivery: WebhookDelivery,
  githubDeliveryId: string,
  expectedAttemptCount: number,
  requestedStatus: WebhookDelivery['status'],
): void {
  if (delivery.status !== 'PROCESSING') {
    throw new InvalidWebhookDeliveryTransitionError(
      githubDeliveryId,
      delivery.status,
      requestedStatus,
    );
  }

  if (delivery.attemptCount !== expectedAttemptCount) {
    throw new StaleWebhookDeliveryClaimError(
      githubDeliveryId,
      delivery.attemptCount,
      expectedAttemptCount,
    );
  }
}

async function requireProcessingClaimForUpdate<
  TQueryResult extends PgQueryResultHKT,
>(
  database: WebhookDatabase<TQueryResult>,
  githubDeliveryId: string,
  expectedAttemptCount: number,
): Promise<WebhookDelivery> {
  const [delivery] = await database
    .select()
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.githubDeliveryId, githubDeliveryId))
    .limit(1)
    .for('update');

  if (delivery === undefined) {
    throw new WebhookPersistenceError(
      'WEBHOOK_DELIVERY_NOT_FOUND',
      `Webhook delivery ${githubDeliveryId} was not recorded`,
    );
  }

  assertExpectedProcessingClaim(
    delivery,
    githubDeliveryId,
    expectedAttemptCount,
    'PROCESSED',
  );
  return delivery;
}

async function transitionWebhookDelivery<TQueryResult extends PgQueryResultHKT>(
  database: WebhookDatabase<TQueryResult>,
  input: WebhookDeliveryTransitionInput,
  now: Date,
  processingLeaseDurationMs = DEFAULT_WEBHOOK_PROCESSING_LEASE_DURATION_MS,
): Promise<WebhookDelivery> {
  let transitioned: WebhookDelivery | undefined;

  if (input.to === 'PROCESSING') {
    [transitioned] = await database
      .update(webhookDeliveries)
      .set({
        status: 'PROCESSING',
        attemptCount: sql`${webhookDeliveries.attemptCount} + 1`,
        lastError: null,
        processedAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(webhookDeliveries.githubDeliveryId, input.githubDeliveryId),
          or(
            inArray(webhookDeliveries.status, ['RECEIVED', 'FAILED']),
            and(
              eq(webhookDeliveries.status, 'PROCESSING'),
              lte(
                webhookDeliveries.updatedAt,
                new Date(now.getTime() - processingLeaseDurationMs),
              ),
            ),
          ),
        ),
      )
      .returning();
  } else if (input.to === 'FAILED') {
    [transitioned] = await database
      .update(webhookDeliveries)
      .set({
        status: 'FAILED',
        lastError: input.safeErrorMessage,
        processedAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(webhookDeliveries.githubDeliveryId, input.githubDeliveryId),
          eq(webhookDeliveries.status, 'PROCESSING'),
          eq(webhookDeliveries.attemptCount, input.expectedAttemptCount),
        ),
      )
      .returning();
  } else {
    [transitioned] = await database
      .update(webhookDeliveries)
      .set({
        status: input.to,
        lastError: null,
        processedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(webhookDeliveries.githubDeliveryId, input.githubDeliveryId),
          eq(webhookDeliveries.status, 'PROCESSING'),
          eq(webhookDeliveries.attemptCount, input.expectedAttemptCount),
        ),
      )
      .returning();
  }

  if (transitioned !== undefined) {
    return transitioned;
  }

  const current = await requireDelivery(database, input.githubDeliveryId);
  if (
    input.to !== 'PROCESSING' &&
    current.status === 'PROCESSING' &&
    current.attemptCount !== input.expectedAttemptCount
  ) {
    throw new StaleWebhookDeliveryClaimError(
      input.githubDeliveryId,
      current.attemptCount,
      input.expectedAttemptCount,
    );
  }
  throw new InvalidWebhookDeliveryTransitionError(
    input.githubDeliveryId,
    current.status,
    input.to,
  );
}

function installationLifecycleTimestamps(
  input: GithubInstallationInput,
  current: GithubInstallation | undefined,
): {
  suspendedAt: Date | null;
  deletedAt: Date | null;
} {
  switch (input.status) {
    case 'ACTIVE':
      return { suspendedAt: null, deletedAt: null };
    case 'SUSPENDED':
      return { suspendedAt: input.githubUpdatedAt, deletedAt: null };
    case 'DELETED':
      return {
        suspendedAt: current?.suspendedAt ?? null,
        deletedAt: input.githubUpdatedAt,
      };
  }
}

async function findInstallationForUpdate<TQueryResult extends PgQueryResultHKT>(
  database: WebhookDatabase<TQueryResult>,
  githubInstallationId: bigint,
): Promise<GithubInstallation | undefined> {
  const [installation] = await database
    .select()
    .from(githubInstallations)
    .where(eq(githubInstallations.githubInstallationId, githubInstallationId))
    .limit(1)
    .for('update');

  return installation;
}

function isSameInstallationSnapshot(
  current: GithubInstallation,
  input: GithubInstallationInput,
): boolean {
  return (
    current.githubInstallationId === input.githubInstallationId &&
    current.githubAccountId === input.githubAccountId &&
    current.accountLogin === input.accountLogin &&
    current.accountType === input.accountType &&
    current.status === input.status &&
    datesEqual(current.installedAt, input.installedAt) &&
    datesEqual(current.githubUpdatedAt, input.githubUpdatedAt)
  );
}

function decideInstallationTransition(
  current: GithubInstallation,
  input: GithubInstallationInput,
):
  | { kind: 'updated' | 'idempotent' }
  | { kind: 'ignored_stale'; reason: GithubInstallationIgnoredReason } {
  const currentGithubUpdatedAt = current.githubUpdatedAt?.getTime();
  const incomingGithubUpdatedAt = input.githubUpdatedAt.getTime();

  if (
    currentGithubUpdatedAt !== undefined &&
    incomingGithubUpdatedAt < currentGithubUpdatedAt
  ) {
    return { kind: 'ignored_stale', reason: 'GITHUB_UPDATED_AT_OLDER' };
  }

  if (
    currentGithubUpdatedAt !== undefined &&
    incomingGithubUpdatedAt === currentGithubUpdatedAt
  ) {
    if (isSameInstallationSnapshot(current, input)) {
      return { kind: 'idempotent' };
    }

    return {
      kind: 'ignored_stale',
      reason: 'GITHUB_UPDATED_AT_TIE_CONFLICT',
    };
  }

  if (current.status === 'DELETED' && input.status !== 'DELETED') {
    return {
      kind: 'ignored_stale',
      reason: 'DELETED_INSTALLATION_TERMINAL',
    };
  }

  return { kind: 'updated' };
}

async function insertGithubInstallation<TQueryResult extends PgQueryResultHKT>(
  database: WebhookDatabase<TQueryResult>,
  input: GithubInstallationInput,
  now: Date,
): Promise<GithubInstallation | undefined> {
  const lifecycle = installationLifecycleTimestamps(input, undefined);
  const [installation] = await database
    .insert(githubInstallations)
    .values({
      githubInstallationId: input.githubInstallationId,
      githubAccountId: input.githubAccountId,
      accountLogin: input.accountLogin,
      accountType: input.accountType,
      status: input.status,
      installedAt: input.installedAt,
      suspendedAt: lifecycle.suspendedAt,
      deletedAt: lifecycle.deletedAt,
      githubUpdatedAt: input.githubUpdatedAt,
      updatedAt: now,
    })
    .onConflictDoNothing({
      target: githubInstallations.githubInstallationId,
    })
    .returning();

  return installation;
}

async function updateGithubInstallation<TQueryResult extends PgQueryResultHKT>(
  database: WebhookDatabase<TQueryResult>,
  current: GithubInstallation,
  input: GithubInstallationInput,
  now: Date,
): Promise<GithubInstallation> {
  const lifecycle = installationLifecycleTimestamps(input, current);
  const [installation] = await database
    .update(githubInstallations)
    .set({
      githubAccountId: input.githubAccountId,
      accountLogin: input.accountLogin,
      accountType: input.accountType,
      status: input.status,
      installedAt: input.installedAt,
      suspendedAt: lifecycle.suspendedAt,
      deletedAt: lifecycle.deletedAt,
      githubUpdatedAt: input.githubUpdatedAt,
      updatedAt: now,
    })
    .where(
      eq(
        githubInstallations.githubInstallationId,
        current.githubInstallationId,
      ),
    )
    .returning();

  return requireRow(installation, 'GitHub installation update returned no row');
}

async function persistGithubInstallationTransition<
  TQueryResult extends PgQueryResultHKT,
>(
  database: WebhookDatabase<TQueryResult>,
  input: GithubInstallationInput,
  now: Date,
): Promise<UpsertGithubInstallationOutcome> {
  let current = await findInstallationForUpdate(
    database,
    input.githubInstallationId,
  );

  if (current === undefined) {
    const inserted = await insertGithubInstallation(database, input, now);
    if (inserted !== undefined) {
      return { kind: 'created', installation: inserted };
    }

    current = requireRow(
      await findInstallationForUpdate(database, input.githubInstallationId),
      'Conflicting GitHub installation could not be loaded',
    );
  }

  const decision = decideInstallationTransition(current, input);
  if (decision.kind === 'ignored_stale') {
    return {
      kind: 'ignored_stale',
      reason: decision.reason,
      installation: current,
    };
  }

  if (decision.kind === 'idempotent') {
    return { kind: 'idempotent', installation: current };
  }

  return {
    kind: 'updated',
    installation: await updateGithubInstallation(database, current, input, now),
  };
}

async function requireInstallation<TQueryResult extends PgQueryResultHKT>(
  database: WebhookDatabase<TQueryResult>,
  githubInstallationId: bigint,
): Promise<GithubInstallation> {
  const [installation] = await database
    .select()
    .from(githubInstallations)
    .where(eq(githubInstallations.githubInstallationId, githubInstallationId))
    .limit(1);

  if (installation !== undefined) {
    return installation;
  }

  throw new WebhookPersistenceError(
    'GITHUB_INSTALLATION_NOT_FOUND',
    'The GitHub installation must be persisted before its repositories',
  );
}

async function requireInstallationForUpdate<
  TQueryResult extends PgQueryResultHKT,
>(
  database: WebhookDatabase<TQueryResult>,
  githubInstallationId: bigint,
): Promise<GithubInstallation> {
  const installation = await findInstallationForUpdate(
    database,
    githubInstallationId,
  );
  if (installation !== undefined) {
    return installation;
  }

  throw new WebhookPersistenceError(
    'GITHUB_INSTALLATION_NOT_FOUND',
    'The GitHub installation must be persisted before its repositories',
  );
}

async function upsertInstallationRepository<
  TQueryResult extends PgQueryResultHKT,
>(
  database: WebhookDatabase<TQueryResult>,
  input: GithubRepositoryInput,
  now: Date,
): Promise<Repository> {
  await requireInstallation(database, input.githubInstallationId);

  const [repository] = await database
    .insert(repositories)
    .values({
      githubInstallationId: input.githubInstallationId,
      githubRepositoryId: input.githubRepositoryId,
      owner: input.owner,
      name: input.name,
      fullName: input.fullName,
      defaultBranch: input.defaultBranch,
      isPrivate: input.isPrivate,
      isArchived: input.isArchived,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: repositories.githubRepositoryId,
      set: {
        githubInstallationId: input.githubInstallationId,
        owner: input.owner,
        name: input.name,
        fullName: input.fullName,
        defaultBranch: input.defaultBranch,
        isPrivate: input.isPrivate,
        isArchived: input.isArchived,
        updatedAt: now,
      },
    })
    .returning();

  return requireRow(repository, 'Repository upsert returned no row');
}

function repositoryAccessState(repository: Repository): RepositoryAccessState {
  return repository.accessRevokedAt === null ? 'ACTIVE' : 'REVOKED';
}

function pullRequestAuthorizationIgnoredReason(
  installation: GithubInstallation,
  repository: Repository | undefined,
): PullRequestAuthorizationIgnoredReason | null {
  if (installation.status !== 'ACTIVE') {
    return 'INSTALLATION_NOT_ACTIVE';
  }

  if (repository !== undefined && repository.accessRevokedAt !== null) {
    return 'REPOSITORY_ACCESS_REVOKED';
  }

  return null;
}

async function insertRepositoryAccess<TQueryResult extends PgQueryResultHKT>(
  database: WebhookDatabase<TQueryResult>,
  githubInstallationId: bigint,
  input: GithubRepositoryReferenceInput,
  requestedAccess: RepositoryAccessState,
  githubUpdatedAt: Date,
  now: Date,
): Promise<Repository | undefined> {
  const [repository] = await database
    .insert(repositories)
    .values({
      githubInstallationId,
      githubRepositoryId: input.githubRepositoryId,
      owner: input.owner,
      name: input.name,
      fullName: input.fullName,
      defaultBranch: null,
      isPrivate: input.isPrivate,
      isArchived: false,
      accessRevokedAt: requestedAccess === 'REVOKED' ? githubUpdatedAt : null,
      accessUpdatedAt: githubUpdatedAt,
      updatedAt: now,
    })
    .onConflictDoNothing({
      target: repositories.githubRepositoryId,
    })
    .returning();

  return repository;
}

async function updateRepositoryAccess<TQueryResult extends PgQueryResultHKT>(
  database: WebhookDatabase<TQueryResult>,
  current: Repository,
  githubInstallationId: bigint,
  input: GithubRepositoryReferenceInput,
  requestedAccess: RepositoryAccessState,
  githubUpdatedAt: Date,
  now: Date,
): Promise<Repository> {
  const [repository] = await database
    .update(repositories)
    .set({
      githubInstallationId,
      owner: input.owner,
      name: input.name,
      fullName: input.fullName,
      isPrivate: input.isPrivate,
      accessRevokedAt: requestedAccess === 'REVOKED' ? githubUpdatedAt : null,
      accessUpdatedAt: githubUpdatedAt,
      updatedAt: now,
    })
    .where(eq(repositories.id, current.id))
    .returning();

  return requireRow(repository, 'Repository access update returned no row');
}

async function persistRepositoryAccessTransition<
  TQueryResult extends PgQueryResultHKT,
>(
  database: WebhookDatabase<TQueryResult>,
  githubInstallationId: bigint,
  input: GithubRepositoryReferenceInput,
  requestedAccess: RepositoryAccessState,
  githubUpdatedAt: Date,
  now: Date,
): Promise<RepositoryAccessMutationOutcome> {
  let current = await findRepositoryByGithubIdForUpdate(
    database,
    input.githubRepositoryId,
  );

  if (current === undefined) {
    const inserted = await insertRepositoryAccess(
      database,
      githubInstallationId,
      input,
      requestedAccess,
      githubUpdatedAt,
      now,
    );
    if (inserted !== undefined) {
      return { kind: 'created', requestedAccess, repository: inserted };
    }

    current = requireRow(
      await findRepositoryByGithubIdForUpdate(
        database,
        input.githubRepositoryId,
      ),
      'Conflicting repository access row could not be loaded',
    );
  }

  const currentAccessUpdatedAt = current.accessUpdatedAt?.getTime();
  const incomingAccessUpdatedAt = githubUpdatedAt.getTime();

  if (
    currentAccessUpdatedAt !== undefined &&
    incomingAccessUpdatedAt < currentAccessUpdatedAt
  ) {
    return {
      kind: 'ignored_stale',
      requestedAccess,
      reason: 'ACCESS_UPDATED_AT_OLDER',
      repository: current,
    };
  }

  if (
    currentAccessUpdatedAt !== undefined &&
    incomingAccessUpdatedAt === currentAccessUpdatedAt
  ) {
    if (
      current.githubInstallationId === githubInstallationId &&
      repositoryAccessState(current) === requestedAccess
    ) {
      return { kind: 'idempotent', requestedAccess, repository: current };
    }

    return {
      kind: 'ignored_stale',
      requestedAccess,
      reason: 'ACCESS_UPDATED_AT_TIE_CONFLICT',
      repository: current,
    };
  }

  if (
    requestedAccess === 'REVOKED' &&
    current.githubInstallationId !== githubInstallationId
  ) {
    return {
      kind: 'ignored_stale',
      requestedAccess,
      reason: 'ACCESS_INSTALLATION_CONFLICT',
      repository: current,
    };
  }

  return {
    kind: 'updated',
    requestedAccess,
    repository: await updateRepositoryAccess(
      database,
      current,
      githubInstallationId,
      input,
      requestedAccess,
      githubUpdatedAt,
      now,
    ),
  };
}

async function findRepositoryByGithubId<TQueryResult extends PgQueryResultHKT>(
  database: WebhookDatabase<TQueryResult>,
  githubRepositoryId: bigint,
): Promise<Repository | undefined> {
  const [repository] = await database
    .select()
    .from(repositories)
    .where(eq(repositories.githubRepositoryId, githubRepositoryId))
    .limit(1);

  return repository;
}

async function findRepositoryByGithubIdForUpdate<
  TQueryResult extends PgQueryResultHKT,
>(
  database: WebhookDatabase<TQueryResult>,
  githubRepositoryId: bigint,
): Promise<Repository | undefined> {
  const [repository] = await database
    .select()
    .from(repositories)
    .where(eq(repositories.githubRepositoryId, githubRepositoryId))
    .limit(1)
    .for('update');

  return repository;
}

async function requireRepositoryByGithubId<
  TQueryResult extends PgQueryResultHKT,
>(
  database: WebhookDatabase<TQueryResult>,
  githubRepositoryId: bigint,
): Promise<Repository> {
  const repository = await findRepositoryByGithubId(
    database,
    githubRepositoryId,
  );
  if (repository !== undefined) {
    return repository;
  }

  throw new WebhookPersistenceError(
    'REPOSITORY_NOT_FOUND',
    'The repository must be persisted before its pull requests',
  );
}

function datesEqual(left: Date | null, right: Date | null): boolean {
  if (left === null || right === null) {
    return left === right;
  }

  return left.getTime() === right.getTime();
}

function isSamePullRequestSnapshot(
  current: PullRequest,
  repositoryId: string,
  input: GithubPullRequestInput,
): boolean {
  return (
    current.repositoryId === repositoryId &&
    current.githubPullRequestId === input.githubPullRequestId &&
    current.number === input.number &&
    current.title === input.title &&
    current.body === input.body &&
    current.state === input.state &&
    current.isDraft === input.isDraft &&
    current.authorGithubUserId === input.authorGithubUserId &&
    current.baseSha === input.baseSha &&
    current.headSha === input.headSha &&
    current.htmlUrl === input.htmlUrl &&
    datesEqual(current.openedAt, input.openedAt) &&
    datesEqual(current.closedAt, input.closedAt) &&
    datesEqual(current.mergedAt, input.mergedAt) &&
    datesEqual(current.githubUpdatedAt, input.githubUpdatedAt)
  );
}

type PullRequestTransitionDecision =
  | { kind: 'updated' | 'idempotent' | 'idempotent_advance_watermark' }
  | { kind: 'ignored_stale'; reason: StalePullRequestReason };

function decidePullRequestTransition(
  current: PullRequest,
  repositoryId: string,
  input: GithubPullRequestInput,
): PullRequestTransitionDecision {
  if (current.githubPullRequestId !== input.githubPullRequestId) {
    throw new WebhookPersistenceError(
      'PERSISTENCE_CONFLICT',
      'Pull request identity conflicts with an existing repository/number pair',
    );
  }

  const currentGithubUpdatedAt = current.githubUpdatedAt?.getTime();
  const incomingGithubUpdatedAt = input.githubUpdatedAt.getTime();

  if (input.previousHeadSha !== null && current.headSha === input.headSha) {
    if (
      currentGithubUpdatedAt === undefined ||
      incomingGithubUpdatedAt > currentGithubUpdatedAt
    ) {
      return { kind: 'idempotent_advance_watermark' };
    }

    return { kind: 'idempotent' };
  }

  if (
    currentGithubUpdatedAt !== undefined &&
    incomingGithubUpdatedAt < currentGithubUpdatedAt
  ) {
    return { kind: 'ignored_stale', reason: 'GITHUB_UPDATED_AT_OLDER' };
  }

  if (
    currentGithubUpdatedAt !== undefined &&
    incomingGithubUpdatedAt === currentGithubUpdatedAt
  ) {
    if (isSamePullRequestSnapshot(current, repositoryId, input)) {
      return { kind: 'idempotent' };
    }

    return {
      kind: 'ignored_stale',
      reason: 'GITHUB_UPDATED_AT_TIE_CONFLICT',
    };
  }

  if (
    input.previousHeadSha !== null &&
    current.headSha !== input.previousHeadSha
  ) {
    return { kind: 'ignored_stale', reason: 'HEAD_TRANSITION_CONFLICT' };
  }

  return { kind: 'updated' };
}

async function insertPullRequestForRepository<
  TQueryResult extends PgQueryResultHKT,
>(
  database: WebhookDatabase<TQueryResult>,
  repositoryId: string,
  input: GithubPullRequestInput,
  now: Date,
): Promise<PullRequest> {
  try {
    const [pullRequest] = await database
      .insert(pullRequests)
      .values({
        repositoryId,
        githubPullRequestId: input.githubPullRequestId,
        number: input.number,
        title: input.title,
        body: input.body,
        state: input.state,
        isDraft: input.isDraft,
        authorGithubUserId: input.authorGithubUserId,
        baseSha: input.baseSha,
        headSha: input.headSha,
        htmlUrl: input.htmlUrl,
        openedAt: input.openedAt,
        closedAt: input.closedAt,
        mergedAt: input.mergedAt,
        githubUpdatedAt: input.githubUpdatedAt,
        updatedAt: now,
      })
      .returning();

    return requireRow(pullRequest, 'Pull request insert returned no row');
  } catch (error: unknown) {
    if (hasDatabaseCode(error, '23505')) {
      throw new WebhookPersistenceError(
        'PERSISTENCE_CONFLICT',
        'Pull request identity conflicts with an existing repository/number pair',
        { cause: error },
      );
    }

    throw error;
  }
}

async function updatePullRequest<TQueryResult extends PgQueryResultHKT>(
  database: WebhookDatabase<TQueryResult>,
  current: PullRequest,
  repositoryId: string,
  input: GithubPullRequestInput,
  now: Date,
): Promise<PullRequest> {
  const [pullRequest] = await database
    .update(pullRequests)
    .set({
      repositoryId,
      number: input.number,
      title: input.title,
      body: input.body,
      state: input.state,
      isDraft: input.isDraft,
      authorGithubUserId: input.authorGithubUserId,
      baseSha: input.baseSha,
      headSha: input.headSha,
      htmlUrl: input.htmlUrl,
      openedAt: input.openedAt,
      closedAt: input.closedAt,
      mergedAt: input.mergedAt,
      githubUpdatedAt: input.githubUpdatedAt,
      updatedAt: now,
    })
    .where(eq(pullRequests.id, current.id))
    .returning();

  return requireRow(pullRequest, 'Pull request update returned no row');
}

async function advancePullRequestGithubUpdatedAt<
  TQueryResult extends PgQueryResultHKT,
>(
  database: WebhookDatabase<TQueryResult>,
  current: PullRequest,
  githubUpdatedAt: Date,
  now: Date,
): Promise<PullRequest> {
  const [pullRequest] = await database
    .update(pullRequests)
    .set({
      githubUpdatedAt,
      updatedAt: now,
    })
    .where(eq(pullRequests.id, current.id))
    .returning();

  return requireRow(
    pullRequest,
    'Pull request ordering watermark update returned no row',
  );
}

async function findPullRequestForUpdate<TQueryResult extends PgQueryResultHKT>(
  database: WebhookDatabase<TQueryResult>,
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
    .for('update');

  return pullRequest;
}

async function persistPullRequestTransition<
  TQueryResult extends PgQueryResultHKT,
>(
  database: WebhookDatabase<TQueryResult>,
  repository: Repository,
  input: GithubPullRequestInput,
  now: Date,
): Promise<UpsertPullRequestOutcome> {
  const current = await findPullRequestForUpdate(
    database,
    repository.id,
    input.number,
  );

  if (current === undefined) {
    return {
      kind: 'created',
      pullRequest: await insertPullRequestForRepository(
        database,
        repository.id,
        input,
        now,
      ),
    };
  }

  const decision = decidePullRequestTransition(current, repository.id, input);
  if (decision.kind === 'ignored_stale') {
    return {
      kind: 'ignored_stale',
      reason: decision.reason,
      pullRequest: current,
    };
  }

  if (decision.kind === 'idempotent') {
    return { kind: 'idempotent', pullRequest: current };
  }

  if (decision.kind === 'idempotent_advance_watermark') {
    return {
      kind: 'idempotent',
      pullRequest: await advancePullRequestGithubUpdatedAt(
        database,
        current,
        input.githubUpdatedAt,
        now,
      ),
    };
  }

  return {
    kind: 'updated',
    pullRequest: await updatePullRequest(
      database,
      current,
      repository.id,
      input,
      now,
    ),
  };
}

function assertCurrentPullRequest(
  pullRequest: PullRequest,
  input: Pick<ReconcileGenerateQuizJobInput, 'action' | 'baseSha' | 'headSha'>,
): void {
  if (
    pullRequest.baseSha !== input.baseSha ||
    pullRequest.headSha !== input.headSha
  ) {
    throw new WebhookPersistenceError(
      'STALE_PULL_REQUEST_HEAD',
      'The requested job is not tied to the persisted current pull request SHAs',
    );
  }

  const shouldBeClosed = input.action === 'closed';
  const isClosed = pullRequest.state !== 'OPEN';
  if (shouldBeClosed !== isClosed) {
    throw new WebhookPersistenceError(
      'STALE_PULL_REQUEST_HEAD',
      'The requested job action does not match the current pull request state',
    );
  }
}

async function findJobForHead<TQueryResult extends PgQueryResultHKT>(
  database: WebhookDatabase<TQueryResult>,
  repositoryId: string,
  pullRequestNumber: number,
  headSha: string,
): Promise<BackgroundJob | undefined> {
  const [job] = await database
    .select()
    .from(backgroundJobs)
    .where(
      and(
        eq(backgroundJobs.type, 'GENERATE_QUIZ'),
        eq(backgroundJobs.repositoryId, repositoryId),
        eq(backgroundJobs.pullRequestNumber, pullRequestNumber),
        eq(backgroundJobs.headSha, headSha),
      ),
    )
    .limit(1);

  return job;
}

async function scheduleGenerateQuizJob<TQueryResult extends PgQueryResultHKT>(
  database: WebhookDatabase<TQueryResult>,
  pullRequest: PullRequest,
  webhookDeliveryDatabaseId: string | null,
  now: Date,
): Promise<GenerateQuizJobReconciliation> {
  const payload = {
    repositoryId: pullRequest.repositoryId,
    pullRequestNumber: pullRequest.number,
    baseSha: pullRequest.baseSha,
    headSha: pullRequest.headSha,
  } as const;

  const [insertedJob] = await database
    .insert(backgroundJobs)
    .values({
      type: 'GENERATE_QUIZ',
      repositoryId: pullRequest.repositoryId,
      pullRequestNumber: pullRequest.number,
      headSha: pullRequest.headSha,
      webhookDeliveryId: webhookDeliveryDatabaseId,
      payload,
      availableAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({
      target: [
        backgroundJobs.type,
        backgroundJobs.repositoryId,
        backgroundJobs.pullRequestNumber,
        backgroundJobs.headSha,
      ],
    })
    .returning();

  let job = insertedJob;
  let disposition: GenerateQuizJobDisposition = 'created';

  if (job === undefined) {
    job = await findJobForHead(
      database,
      pullRequest.repositoryId,
      pullRequest.number,
      pullRequest.headSha,
    );
    job = requireRow(job, 'Conflicting generate-quiz job could not be loaded');
    disposition = 'already_exists';

    if (job.status === 'SUPERSEDED') {
      if (job.quizId !== null) {
        const [reactivatedQuiz] = await database
          .update(quizzes)
          .set({
            status: 'READY',
            supersededAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(quizzes.id, job.quizId),
              eq(quizzes.repositoryId, pullRequest.repositoryId),
              eq(quizzes.pullRequestNumber, pullRequest.number),
              eq(quizzes.headSha, pullRequest.headSha),
              eq(quizzes.status, 'SUPERSEDED'),
            ),
          )
          .returning({ id: quizzes.id });
        if (reactivatedQuiz === undefined) {
          throw new WebhookPersistenceError(
            'PERSISTENCE_CONFLICT',
            'A superseded completed job must retain its exact reusable quiz',
          );
        }
      }

      const [reactivatedJob] = await database
        .update(backgroundJobs)
        .set({
          status: 'PENDING',
          webhookDeliveryId: webhookDeliveryDatabaseId,
          payload,
          attemptCount: 0,
          availableAt: now,
          lockedAt: null,
          lockedBy: null,
          leaseExpiresAt: null,
          startedAt: null,
          completedAt: null,
          lastError: null,
          lastErrorCode: null,
          supersededByJobId: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(backgroundJobs.id, job.id),
            eq(backgroundJobs.status, 'SUPERSEDED'),
          ),
        )
        .returning();

      if (reactivatedJob !== undefined) {
        job = reactivatedJob;
        disposition = 'reactivated';
      } else {
        job = requireRow(
          await findJobForHead(
            database,
            pullRequest.repositoryId,
            pullRequest.number,
            pullRequest.headSha,
          ),
          'Generate-quiz job changed while being reconciled',
        );
      }
    }
  }

  const supersededJobs = await database
    .update(backgroundJobs)
    .set({
      status: 'SUPERSEDED',
      lockedAt: null,
      lockedBy: null,
      leaseExpiresAt: null,
      completedAt: sql`coalesce(${backgroundJobs.completedAt}, ${now})`,
      lastError: null,
      lastErrorCode: 'JOB_SUPERSEDED',
      supersededByJobId: job.id,
      updatedAt: now,
    })
    .where(
      and(
        eq(backgroundJobs.repositoryId, pullRequest.repositoryId),
        eq(backgroundJobs.pullRequestNumber, pullRequest.number),
        ne(backgroundJobs.headSha, pullRequest.headSha),
        inArray(backgroundJobs.status, HEAD_CHANGE_SUPERSEDED_JOB_STATUSES),
      ),
    )
    .returning();

  const supersededQuizzes = await database
    .update(quizzes)
    .set({
      status: 'SUPERSEDED',
      supersededAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(quizzes.repositoryId, pullRequest.repositoryId),
        eq(quizzes.pullRequestNumber, pullRequest.number),
        ne(quizzes.headSha, pullRequest.headSha),
        inArray(quizzes.status, SUPERSEDED_QUIZ_STATUSES),
      ),
    )
    .returning({ id: quizzes.id });

  return {
    kind: 'scheduled',
    disposition,
    job,
    supersededJobs,
    supersededQuizIds: supersededQuizzes.map((quiz) => quiz.id),
  };
}

async function supersedeJobsForClosedPullRequest<
  TQueryResult extends PgQueryResultHKT,
>(
  database: WebhookDatabase<TQueryResult>,
  pullRequest: PullRequest,
  now: Date,
): Promise<GenerateQuizJobReconciliation> {
  const supersededJobs = await database
    .update(backgroundJobs)
    .set({
      status: 'SUPERSEDED',
      lockedAt: null,
      lockedBy: null,
      leaseExpiresAt: null,
      completedAt: now,
      lastError: null,
      lastErrorCode: 'JOB_SUPERSEDED',
      supersededByJobId: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(backgroundJobs.repositoryId, pullRequest.repositoryId),
        eq(backgroundJobs.pullRequestNumber, pullRequest.number),
        inArray(backgroundJobs.status, HEAD_CHANGE_SUPERSEDED_JOB_STATUSES),
      ),
    )
    .returning();

  await database
    .update(quizzes)
    .set({
      status: 'SUPERSEDED',
      supersededAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(quizzes.repositoryId, pullRequest.repositoryId),
        eq(quizzes.pullRequestNumber, pullRequest.number),
        inArray(quizzes.status, SUPERSEDED_QUIZ_STATUSES),
      ),
    );

  return {
    kind: 'pull_request_closed',
    supersededJobs,
  };
}

async function resolveWebhookDeliveryDatabaseId<
  TQueryResult extends PgQueryResultHKT,
>(
  database: WebhookDatabase<TQueryResult>,
  githubDeliveryId: string | null,
): Promise<string | null> {
  if (githubDeliveryId === null) {
    return null;
  }

  const delivery = await requireDelivery(database, githubDeliveryId);
  if (delivery.status !== 'PROCESSING') {
    throw new InvalidWebhookDeliveryTransitionError(
      githubDeliveryId,
      delivery.status,
      'PROCESSED',
    );
  }

  return delivery.id;
}

async function reconcileGenerateQuizJob<TQueryResult extends PgQueryResultHKT>(
  database: WebhookDatabase<TQueryResult>,
  pullRequest: PullRequest,
  input: Pick<
    ReconcileGenerateQuizJobInput,
    'action' | 'baseSha' | 'githubDeliveryId' | 'headSha'
  >,
  now: Date,
): Promise<GenerateQuizJobReconciliation> {
  assertCurrentPullRequest(pullRequest, input);
  const webhookDeliveryDatabaseId = await resolveWebhookDeliveryDatabaseId(
    database,
    input.githubDeliveryId,
  );

  if (input.action === 'closed') {
    return supersedeJobsForClosedPullRequest(database, pullRequest, now);
  }

  return scheduleGenerateQuizJob(
    database,
    pullRequest,
    webhookDeliveryDatabaseId,
    now,
  );
}

class DrizzleGithubWebhookPersistence<
  TQueryResult extends PgQueryResultHKT,
> implements GithubWebhookPersistence {
  constructor(
    private readonly database: WebhookDatabase<TQueryResult>,
    private readonly clock: PersistenceClock,
    private readonly processingLeaseDurationMs: number,
  ) {}

  async recordWebhookDelivery(
    value: RecordWebhookDeliveryInput,
  ): Promise<RecordWebhookDeliveryOutcome> {
    const input = parseInput(recordWebhookDeliveryInputSchema, value);
    const now = this.clock.now();
    const [delivery] = await this.database
      .insert(webhookDeliveries)
      .values({
        githubDeliveryId: input.githubDeliveryId,
        event: input.event,
        action: input.action,
        payload: {},
        receivedAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({
        target: webhookDeliveries.githubDeliveryId,
      })
      .returning();

    if (delivery !== undefined) {
      return { kind: 'recorded', delivery };
    }

    return {
      kind: 'already_seen',
      delivery: await requireDelivery(this.database, input.githubDeliveryId),
    };
  }

  async transitionWebhookDelivery(
    value: WebhookDeliveryTransitionInput,
  ): Promise<WebhookDelivery> {
    const input = parseInput(webhookDeliveryTransitionInputSchema, value);
    return transitionWebhookDelivery(
      this.database,
      input,
      this.clock.now(),
      this.processingLeaseDurationMs,
    );
  }

  async upsertGithubInstallation(
    value: GithubInstallationInput,
  ): Promise<UpsertGithubInstallationOutcome> {
    const input = parseInput(githubInstallationInputSchema, value);
    const now = this.clock.now();

    return this.database.transaction(async (transaction) =>
      persistGithubInstallationTransition(transaction, input, now),
    );
  }

  async upsertInstallationRepository(
    value: GithubRepositoryInput,
  ): Promise<Repository> {
    const input = parseInput(githubRepositoryInputSchema, value);
    return upsertInstallationRepository(this.database, input, this.clock.now());
  }

  async upsertPullRequest(
    value: GithubPullRequestInput,
  ): Promise<UpsertPullRequestOutcome> {
    const input = parseInput(githubPullRequestInputSchema, value);
    const now = this.clock.now();

    return this.database.transaction(async (transaction) => {
      const repository = await findRepositoryByGithubIdForUpdate(
        transaction,
        input.githubRepositoryId,
      );
      if (repository === undefined) {
        throw new WebhookPersistenceError(
          'REPOSITORY_NOT_FOUND',
          'The repository must be persisted before its pull requests',
        );
      }

      return persistPullRequestTransition(transaction, repository, input, now);
    });
  }

  async reconcileGenerateQuizJob(
    value: ReconcileGenerateQuizJobInput,
  ): Promise<GenerateQuizJobReconciliation> {
    const input = parseInput(reconcileGenerateQuizJobInputSchema, value);
    const now = this.clock.now();

    return this.database.transaction(async (transaction) => {
      const repository = await requireRepositoryByGithubId(
        transaction,
        input.githubRepositoryId,
      );
      const pullRequest = await findPullRequestForUpdate(
        transaction,
        repository.id,
        input.pullRequestNumber,
      );
      if (pullRequest === undefined) {
        throw new WebhookPersistenceError(
          'PULL_REQUEST_NOT_FOUND',
          'The pull request must be persisted before its generation job',
        );
      }

      return reconcileGenerateQuizJob(transaction, pullRequest, input, now);
    });
  }

  async persistInstallationWebhook(
    value: PersistInstallationWebhookInput,
  ): Promise<PersistInstallationWebhookOutcome> {
    const input = parseInput(persistInstallationWebhookInputSchema, value);
    const now = this.clock.now();

    return this.database.transaction(async (transaction) => {
      await requireProcessingClaimForUpdate(
        transaction,
        input.githubDeliveryId,
        input.expectedAttemptCount,
      );

      const installationOutcome = await persistGithubInstallationTransition(
        transaction,
        input.installation,
        now,
      );
      if (installationOutcome.kind === 'ignored_stale') {
        const delivery = await transitionWebhookDelivery(
          transaction,
          {
            githubDeliveryId: input.githubDeliveryId,
            expectedAttemptCount: input.expectedAttemptCount,
            to: 'IGNORED',
          },
          now,
        );

        return {
          kind: 'ignored_stale',
          reason: installationOutcome.reason,
          installation: installationOutcome.installation,
          repositoryOutcomes: [],
          delivery,
        };
      }

      const repositoryOutcomes: RepositoryAccessMutationOutcome[] = [];
      for (const repository of input.repositories) {
        repositoryOutcomes.push(
          await persistRepositoryAccessTransition(
            transaction,
            installationOutcome.installation.githubInstallationId,
            repository,
            'ACTIVE',
            input.installation.githubUpdatedAt,
            now,
          ),
        );
      }

      const firstIgnoredRepository = repositoryOutcomes.find(
        (outcome) => outcome.kind === 'ignored_stale',
      );
      if (
        repositoryOutcomes.length > 0 &&
        repositoryOutcomes.every(
          (outcome) => outcome.kind === 'ignored_stale',
        ) &&
        firstIgnoredRepository?.kind === 'ignored_stale'
      ) {
        const delivery = await transitionWebhookDelivery(
          transaction,
          {
            githubDeliveryId: input.githubDeliveryId,
            expectedAttemptCount: input.expectedAttemptCount,
            to: 'IGNORED',
          },
          now,
        );

        return {
          kind: 'ignored_stale',
          reason: firstIgnoredRepository.reason,
          installation: installationOutcome.installation,
          repositoryOutcomes,
          delivery,
        };
      }

      const delivery = await transitionWebhookDelivery(
        transaction,
        {
          githubDeliveryId: input.githubDeliveryId,
          expectedAttemptCount: input.expectedAttemptCount,
          to: 'PROCESSED',
        },
        now,
      );

      return {
        kind: 'processed',
        installationDisposition: installationOutcome.kind,
        installation: installationOutcome.installation,
        repositoryOutcomes,
        delivery,
      };
    });
  }

  async persistInstallationRepositoriesWebhook(
    value: PersistInstallationRepositoriesWebhookInput,
  ): Promise<PersistInstallationRepositoriesWebhookOutcome> {
    const input = parseInput(
      persistInstallationRepositoriesWebhookInputSchema,
      value,
    );
    const now = this.clock.now();

    return this.database.transaction(async (transaction) => {
      await requireProcessingClaimForUpdate(
        transaction,
        input.githubDeliveryId,
        input.expectedAttemptCount,
      );

      const installationOutcome = await persistGithubInstallationTransition(
        transaction,
        input.installation,
        now,
      );
      if (installationOutcome.kind === 'ignored_stale') {
        const delivery = await transitionWebhookDelivery(
          transaction,
          {
            githubDeliveryId: input.githubDeliveryId,
            expectedAttemptCount: input.expectedAttemptCount,
            to: 'IGNORED',
          },
          now,
        );

        return {
          kind: 'ignored_stale',
          reason: installationOutcome.reason,
          installation: installationOutcome.installation,
          repositoryOutcomes: [],
          delivery,
        };
      }

      const repositoryOutcomes: RepositoryAccessMutationOutcome[] = [];
      for (const repository of input.addedRepositories) {
        repositoryOutcomes.push(
          await persistRepositoryAccessTransition(
            transaction,
            installationOutcome.installation.githubInstallationId,
            repository,
            'ACTIVE',
            input.installation.githubUpdatedAt,
            now,
          ),
        );
      }

      for (const repository of input.removedRepositories) {
        repositoryOutcomes.push(
          await persistRepositoryAccessTransition(
            transaction,
            installationOutcome.installation.githubInstallationId,
            repository,
            'REVOKED',
            input.installation.githubUpdatedAt,
            now,
          ),
        );
      }

      const firstIgnoredRepository = repositoryOutcomes.find(
        (outcome) => outcome.kind === 'ignored_stale',
      );
      if (
        repositoryOutcomes.length > 0 &&
        repositoryOutcomes.every(
          (outcome) => outcome.kind === 'ignored_stale',
        ) &&
        firstIgnoredRepository?.kind === 'ignored_stale'
      ) {
        const delivery = await transitionWebhookDelivery(
          transaction,
          {
            githubDeliveryId: input.githubDeliveryId,
            expectedAttemptCount: input.expectedAttemptCount,
            to: 'IGNORED',
          },
          now,
        );

        return {
          kind: 'ignored_stale',
          reason: firstIgnoredRepository.reason,
          installation: installationOutcome.installation,
          repositoryOutcomes,
          delivery,
        };
      }

      const delivery = await transitionWebhookDelivery(
        transaction,
        {
          githubDeliveryId: input.githubDeliveryId,
          expectedAttemptCount: input.expectedAttemptCount,
          to: 'PROCESSED',
        },
        now,
      );

      return {
        kind: 'processed',
        installationDisposition: installationOutcome.kind,
        installation: installationOutcome.installation,
        repositoryOutcomes,
        delivery,
      };
    });
  }

  async persistPullRequestWebhook(
    value: PersistPullRequestWebhookInput,
  ): Promise<PersistPullRequestWebhookOutcome> {
    const input = parseInput(persistPullRequestWebhookInputSchema, value);
    const now = this.clock.now();

    return this.database.transaction(async (transaction) => {
      await requireProcessingClaimForUpdate(
        transaction,
        input.githubDeliveryId,
        input.expectedAttemptCount,
      );

      const installation = await requireInstallationForUpdate(
        transaction,
        input.githubInstallationId,
      );
      let repository = await findRepositoryByGithubIdForUpdate(
        transaction,
        input.repository.githubRepositoryId,
      );

      const authorizationIgnoredReason = pullRequestAuthorizationIgnoredReason(
        installation,
        repository,
      );

      if (authorizationIgnoredReason !== null) {
        const delivery = await transitionWebhookDelivery(
          transaction,
          {
            githubDeliveryId: input.githubDeliveryId,
            expectedAttemptCount: input.expectedAttemptCount,
            to: 'IGNORED',
          },
          now,
        );

        return {
          kind: 'ignored_unauthorized',
          reason: authorizationIgnoredReason,
          installation,
          repository: repository ?? null,
          delivery,
        };
      }

      repository ??= await upsertInstallationRepository(
        transaction,
        input.repository,
        now,
      );

      const pullRequestOutcome = await persistPullRequestTransition(
        transaction,
        repository,
        input.pullRequest,
        now,
      );

      if (pullRequestOutcome.kind === 'ignored_stale') {
        const delivery = await transitionWebhookDelivery(
          transaction,
          {
            githubDeliveryId: input.githubDeliveryId,
            expectedAttemptCount: input.expectedAttemptCount,
            to: 'IGNORED',
          },
          now,
        );

        return {
          kind: 'ignored_stale',
          reason: pullRequestOutcome.reason,
          installation,
          repository,
          pullRequest: pullRequestOutcome.pullRequest,
          delivery,
        };
      }

      repository = await upsertInstallationRepository(
        transaction,
        input.repository,
        now,
      );
      const pullRequest = pullRequestOutcome.pullRequest;
      const job = await reconcileGenerateQuizJob(
        transaction,
        pullRequest,
        {
          action: input.action,
          baseSha: input.pullRequest.baseSha,
          headSha: input.pullRequest.headSha,
          githubDeliveryId: input.githubDeliveryId,
        },
        now,
      );
      const checkRunIntent =
        job.kind === 'pull_request_closed'
          ? ({ kind: 'pull_request_closed' } as const)
          : await reserveGithubCheckRunIntentInTransaction(
              transaction,
              {
                intent: createGithubCheckRunIntentForPersistedPullRequest(
                  repository,
                  pullRequest,
                ),
              },
              now,
            );
      const delivery = await transitionWebhookDelivery(
        transaction,
        {
          githubDeliveryId: input.githubDeliveryId,
          expectedAttemptCount: input.expectedAttemptCount,
          to: 'PROCESSED',
        },
        now,
      );

      return {
        kind: 'processed',
        installation,
        repository,
        pullRequest,
        pullRequestDisposition: pullRequestOutcome.kind,
        job,
        checkRunIntent,
        delivery,
      };
    });
  }
}

export interface CreateGithubWebhookPersistenceOptions {
  clock?: PersistenceClock | undefined;
  processingLeaseDurationMs?: number | undefined;
}

export function createGithubWebhookPersistence<
  TQueryResult extends PgQueryResultHKT,
>(
  database: WebhookDatabase<TQueryResult>,
  options: CreateGithubWebhookPersistenceOptions = {},
): GithubWebhookPersistence {
  const processingLeaseDurationMs = parseInput(
    processingLeaseDurationMsSchema,
    options.processingLeaseDurationMs ??
      DEFAULT_WEBHOOK_PROCESSING_LEASE_DURATION_MS,
  );

  return new DrizzleGithubWebhookPersistence(
    database,
    options.clock ?? systemClock,
    processingLeaseDurationMs,
  );
}
