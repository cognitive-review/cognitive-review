import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';

import { PGlite } from '@electric-sql/pglite';
import { createCognitiveReviewCheckRunIntent } from '@cognitive-review/github';
import { eq } from 'drizzle-orm';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createGithubCheckRunIntentPersistence } from './github-check-run-intents.js';
import {
  type GithubCheckRunIntentPersistence,
  GithubCheckRunIntentPersistenceError,
} from './github-check-run-intents.types.js';
import * as schema from './schema/index.js';
import {
  githubCheckRuns,
  githubInstallations,
  pullRequests,
  repositories,
} from './schema/index.js';

const HEAD_SHA = 'a'.repeat(40);
const STALE_HEAD_SHA = 'b'.repeat(40);
const BASE_SHA = 'c'.repeat(40);
const DETAILS_URL = 'https://app.cognitivereview.dev/q/synthetic-quiz';
const NOW = new Date('2026-08-01T10:00:00.000Z');

let currentTime = new Date(NOW);
let clockReadCount = 0;
let pglite: PGlite;
let database: PgliteDatabase<typeof schema>;
let persistence: GithubCheckRunIntentPersistence;

const migrationsDirectory = resolve(__dirname, '../migrations');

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

function checkRunIntent(headSha = HEAD_SHA) {
  return createCognitiveReviewCheckRunIntent({
    repositoryId: 30_001,
    owner: 'synthetic-org',
    repository: 'review-service',
    pullRequestId: 40_001,
    pullRequestNumber: 17,
    headSha,
  });
}

async function reserveIntent() {
  return persistence.reserve({ intent: checkRunIntent() });
}

async function capturePersistenceError(
  operation: Promise<unknown>,
): Promise<GithubCheckRunIntentPersistenceError> {
  try {
    await operation;
  } catch (error: unknown) {
    if (error instanceof GithubCheckRunIntentPersistenceError) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected a GithubCheckRunIntentPersistenceError');
}

function createBarrier() {
  let releaseBarrier: (() => void) | null = null;
  const wait = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });
  return {
    wait,
    release(): void {
      if (releaseBarrier === null) {
        throw new Error('Barrier was not initialized');
      }
      releaseBarrier();
    },
  } as const;
}

beforeAll(async () => {
  pglite = new PGlite();
  await applyMigrations(pglite);
  database = drizzle(pglite, { schema });
  persistence = createGithubCheckRunIntentPersistence(database, {
    clock: {
      now: () => {
        clockReadCount += 1;
        return new Date(currentTime);
      },
    },
  });
});

beforeEach(async () => {
  currentTime = new Date(NOW);
  clockReadCount = 0;
  await pglite.exec('TRUNCATE TABLE github_installations CASCADE');
  await database.insert(githubInstallations).values({
    githubInstallationId: 10_001n,
    githubAccountId: 20_001n,
    accountLogin: 'synthetic-org',
    accountType: 'Organization',
    status: 'ACTIVE',
    installedAt: new Date('2026-07-01T09:00:00.000Z'),
    githubUpdatedAt: new Date('2026-07-01T09:00:00.000Z'),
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
    throw new Error('Expected synthetic repository');
  }
  await database.insert(pullRequests).values({
    repositoryId: repository.id,
    githubPullRequestId: 40_001n,
    number: 17,
    title: 'Add synthetic Check Run persistence',
    body: 'Synthetic pull request fixture.',
    state: 'OPEN',
    isDraft: false,
    authorGithubUserId: 50_001n,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    htmlUrl: 'https://github.com/synthetic-org/review-service/pull/17',
    openedAt: new Date('2026-08-01T09:00:00.000Z'),
    githubUpdatedAt: new Date('2026-08-01T09:30:00.000Z'),
    createdAt: NOW,
    updatedAt: NOW,
  });
});

afterAll(async () => {
  await pglite.close();
});

describe('GitHub Check Run intent persistence', () => {
  it('atomically reserves one row for concurrent immutable intents', async () => {
    const outcomes = await Promise.all([reserveIntent(), reserveIntent()]);

    expect(outcomes.map((outcome) => outcome.kind).sort()).toEqual([
      'already_reserved',
      'reserved',
    ]);
    expect(new Set(outcomes.map((outcome) => outcome.intent.id)).size).toBe(1);
    expect(await database.select().from(githubCheckRuns)).toHaveLength(1);
    expect(outcomes[0].intent).toMatchObject({
      externalId: checkRunIntent().externalId,
      githubCheckRunId: null,
      status: 'queued',
      claimGeneration: 0,
    });
  });

  it('Zod-validates deterministic reserve, claim, and fulfill contracts', async () => {
    const deterministicError = await capturePersistenceError(
      persistence.reserve({
        intent: {
          ...checkRunIntent(),
          externalId: checkRunIntent(STALE_HEAD_SHA).externalId,
        },
      }),
    );
    const claimError = await capturePersistenceError(
      persistence.claim({
        externalId: checkRunIntent().externalId,
        claimantId: 'worker-a',
        leaseDurationSeconds: 0,
      }),
    );
    const fulfillError = await capturePersistenceError(
      persistence.fulfill({
        claim: {
          externalId: checkRunIntent().externalId,
          claimantId: 'worker-a',
          generation: 1,
          leaseExpiresAt: new Date(NOW),
        },
        githubCheckRunId: 70_001,
        detailsUrl: 'http://app.cognitivereview.dev/q/synthetic-quiz',
      }),
    );

    expect(deterministicError).toMatchObject({ code: 'INVALID_INPUT' });
    expect(deterministicError.issues.map((issue) => issue.path)).toContain(
      'intent.externalId',
    );
    expect(claimError).toMatchObject({ code: 'INVALID_INPUT' });
    expect(claimError.issues.map((issue) => issue.path)).toContain(
      'leaseDurationSeconds',
    );
    expect(fulfillError).toMatchObject({ code: 'INVALID_INPUT' });
    expect(fulfillError.issues.map((issue) => issue.path)).toContain(
      'detailsUrl',
    );
    expect(await database.select().from(githubCheckRuns)).toHaveLength(0);
  });

  it('uses a validated PostgreSQL clock by default', async () => {
    const databaseClockPersistence =
      createGithubCheckRunIntentPersistence(database);
    await databaseClockPersistence.reserve({ intent: checkRunIntent() });

    const claimed = await databaseClockPersistence.claim({
      externalId: checkRunIntent().externalId,
      claimantId: 'database-clock-worker',
      leaseDurationSeconds: 60,
    });

    expect(claimed.kind).toBe('claimed');
    if (claimed.kind === 'claimed') {
      expect(
        claimed.claim.leaseExpiresAt.getTime() -
          claimed.intent.updatedAt.getTime(),
      ).toBe(60_000);
      expect(Number.isFinite(claimed.intent.updatedAt.getTime())).toBe(true);
    }
    expect(clockReadCount).toBe(0);
  });

  it('rejects an invalid injected clock without reserving an intent', async () => {
    const invalidClockPersistence = createGithubCheckRunIntentPersistence(
      database,
      {
        clock: { now: () => new Date(Number.NaN) },
      },
    );

    const error = await capturePersistenceError(
      invalidClockPersistence.reserve({ intent: checkRunIntent() }),
    );

    expect(error.code).toBe('PERSISTENCE_CONFLICT');
    expect(error.message).toBe(
      'The authoritative Check Run intent clock returned an invalid time',
    );
    expect(await database.select().from(githubCheckRuns)).toHaveLength(0);
  });

  it('lets only one concurrent worker claim an unfulfilled intent', async () => {
    await reserveIntent();

    const outcomes = await Promise.all([
      persistence.claim({
        externalId: checkRunIntent().externalId,
        claimantId: 'worker-a',
        leaseDurationSeconds: 60,
      }),
      persistence.claim({
        externalId: checkRunIntent().externalId,
        claimantId: 'worker-b',
        leaseDurationSeconds: 60,
      }),
    ]);

    expect(outcomes.map((outcome) => outcome.kind).sort()).toEqual([
      'claimed',
      'lease_held',
    ]);
    const claimed = outcomes.find((outcome) => outcome.kind === 'claimed');
    expect(claimed?.claim.generation).toBe(1);
  });

  it('refuses a queued intent when the pull request head changes before claim', async () => {
    const reserved = await reserveIntent();
    await database
      .update(pullRequests)
      .set({ headSha: STALE_HEAD_SHA })
      .where(eq(pullRequests.githubPullRequestId, 40_001n));

    const error = await capturePersistenceError(
      persistence.claim({
        externalId: reserved.intent.externalId,
        claimantId: 'worker-a',
        leaseDurationSeconds: 60,
      }),
    );
    const [intent] = await database.select().from(githubCheckRuns);

    expect(error.code).toBe('STALE_PULL_REQUEST_HEAD');
    expect(intent).toMatchObject({
      leaseOwner: null,
      leaseExpiresAt: null,
      claimGeneration: 0,
    });
  });

  it('refuses a queued intent after installation suspension or access revocation', async () => {
    const reserved = await reserveIntent();
    await database
      .update(githubInstallations)
      .set({ status: 'SUSPENDED' })
      .where(eq(githubInstallations.githubInstallationId, 10_001n));

    const inactiveError = await capturePersistenceError(
      persistence.claim({
        externalId: reserved.intent.externalId,
        claimantId: 'worker-a',
        leaseDurationSeconds: 60,
      }),
    );
    await database
      .update(githubInstallations)
      .set({ status: 'ACTIVE' })
      .where(eq(githubInstallations.githubInstallationId, 10_001n));
    await database
      .update(repositories)
      .set({ accessRevokedAt: NOW })
      .where(eq(repositories.githubRepositoryId, 30_001n));
    const revokedError = await capturePersistenceError(
      persistence.claim({
        externalId: reserved.intent.externalId,
        claimantId: 'worker-b',
        leaseDurationSeconds: 60,
      }),
    );
    const [intent] = await database.select().from(githubCheckRuns);

    expect(inactiveError.code).toBe('INSTALLATION_NOT_ACTIVE');
    expect(revokedError.code).toBe('REPOSITORY_ACCESS_REVOKED');
    expect(intent).toMatchObject({
      leaseOwner: null,
      leaseExpiresAt: null,
      claimGeneration: 0,
    });
  });

  it('holds a fresh lease and recovers it with a higher fence after expiry', async () => {
    await reserveIntent();
    const first = await persistence.claim({
      externalId: checkRunIntent().externalId,
      claimantId: 'worker-a',
      leaseDurationSeconds: 60,
    });
    if (first.kind !== 'claimed') {
      throw new Error('Expected the first claim');
    }

    currentTime = new Date('2026-08-01T10:00:30.000Z');
    const fresh = await persistence.claim({
      externalId: checkRunIntent().externalId,
      claimantId: 'worker-b',
      leaseDurationSeconds: 60,
    });
    expect(fresh.kind).toBe('lease_held');

    currentTime = new Date('2026-08-01T10:01:00.000Z');
    const recovered = await persistence.claim({
      externalId: checkRunIntent().externalId,
      claimantId: 'worker-b',
      leaseDurationSeconds: 60,
    });
    expect(recovered.kind).toBe('claimed');
    if (recovered.kind === 'claimed') {
      expect(recovered.claim.generation).toBe(first.claim.generation + 1);
      expect(recovered.claim.claimantId).toBe('worker-b');
    }
  });

  it('starts the lease clock only after lock contention clears', async () => {
    const reserved = await reserveIntent();
    const lockAcquired = createBarrier();
    const releaseLock = createBarrier();
    const blocker = database.transaction(async (transaction) => {
      await transaction
        .select()
        .from(githubCheckRuns)
        .where(eq(githubCheckRuns.externalId, reserved.intent.externalId))
        .for('update');
      lockAcquired.release();
      await releaseLock.wait;
    });
    await lockAcquired.wait;

    const pendingClaim = persistence.claim({
      externalId: reserved.intent.externalId,
      claimantId: 'worker-after-contention',
      leaseDurationSeconds: 60,
    });
    currentTime = new Date('2026-08-01T10:05:00.000Z');
    releaseLock.release();
    await blocker;
    const claimed = await pendingClaim;

    expect(claimed.kind).toBe('claimed');
    if (claimed.kind === 'claimed') {
      expect(claimed.claim.leaseExpiresAt).toEqual(
        new Date('2026-08-01T10:06:00.000Z'),
      );
    }
  });

  it('rejects fulfillment after lease expiry even without a new claimant', async () => {
    await reserveIntent();
    const claimed = await persistence.claim({
      externalId: checkRunIntent().externalId,
      claimantId: 'worker-a',
      leaseDurationSeconds: 30,
    });
    if (claimed.kind !== 'claimed') {
      throw new Error('Expected a claim');
    }
    currentTime = new Date('2026-08-01T10:00:31.000Z');

    const outcome = await persistence.fulfill({
      claim: {
        ...claimed.claim,
        leaseExpiresAt: new Date('2099-01-01T00:00:00.000Z'),
      },
      githubCheckRunId: 70_001,
      detailsUrl: DETAILS_URL,
    });

    expect(outcome.kind).toBe('claim_lost');
    expect(outcome.intent.githubCheckRunId).toBeNull();
  });

  it('samples the fulfillment clock after a contended intent lock clears', async () => {
    const reserved = await reserveIntent();
    const claimed = await persistence.claim({
      externalId: reserved.intent.externalId,
      claimantId: 'worker-after-contention',
      leaseDurationSeconds: 30,
    });
    if (claimed.kind !== 'claimed') {
      throw new Error('Expected a claim');
    }
    const lockAcquired = createBarrier();
    const releaseLock = createBarrier();
    const blocker = database.transaction(async (transaction) => {
      await transaction
        .select()
        .from(githubCheckRuns)
        .where(eq(githubCheckRuns.externalId, reserved.intent.externalId))
        .for('update');
      lockAcquired.release();
      await releaseLock.wait;
    });
    await lockAcquired.wait;
    const readsBeforeFulfill = clockReadCount;

    const pendingFulfill = persistence.fulfill({
      claim: claimed.claim,
      githubCheckRunId: 70_001,
      detailsUrl: DETAILS_URL,
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect(clockReadCount).toBe(readsBeforeFulfill);

    currentTime = new Date('2026-08-01T10:00:31.000Z');
    releaseLock.release();
    await blocker;
    const outcome = await pendingFulfill;
    const [intent] = await database.select().from(githubCheckRuns);

    expect(outcome.kind).toBe('claim_lost');
    expect(clockReadCount).toBe(readsBeforeFulfill + 1);
    expect(intent).toMatchObject({
      githubCheckRunId: null,
      leaseOwner: claimed.claim.claimantId,
      claimGeneration: claimed.claim.generation,
    });
  });

  it('refuses fulfillment when the pull request head changes after claim', async () => {
    await reserveIntent();
    const claimed = await persistence.claim({
      externalId: checkRunIntent().externalId,
      claimantId: 'worker-a',
      leaseDurationSeconds: 60,
    });
    if (claimed.kind !== 'claimed') {
      throw new Error('Expected a claim');
    }
    await database
      .update(pullRequests)
      .set({ headSha: STALE_HEAD_SHA })
      .where(eq(pullRequests.githubPullRequestId, 40_001n));
    const readsBeforeFulfill = clockReadCount;

    const error = await capturePersistenceError(
      persistence.fulfill({
        claim: claimed.claim,
        githubCheckRunId: 70_001,
        detailsUrl: DETAILS_URL,
      }),
    );
    const [intent] = await database.select().from(githubCheckRuns);

    expect(error.code).toBe('STALE_PULL_REQUEST_HEAD');
    expect(clockReadCount).toBe(readsBeforeFulfill);
    expect(intent).toMatchObject({
      githubCheckRunId: null,
      leaseOwner: claimed.claim.claimantId,
      claimGeneration: claimed.claim.generation,
    });
  });

  it('refuses fulfillment after installation suspension or access revocation', async () => {
    await reserveIntent();
    const claimed = await persistence.claim({
      externalId: checkRunIntent().externalId,
      claimantId: 'worker-a',
      leaseDurationSeconds: 60,
    });
    if (claimed.kind !== 'claimed') {
      throw new Error('Expected a claim');
    }
    await database
      .update(githubInstallations)
      .set({ status: 'SUSPENDED' })
      .where(eq(githubInstallations.githubInstallationId, 10_001n));
    const readsBeforeFulfill = clockReadCount;

    const inactiveError = await capturePersistenceError(
      persistence.fulfill({
        claim: claimed.claim,
        githubCheckRunId: 70_001,
        detailsUrl: DETAILS_URL,
      }),
    );
    await database
      .update(githubInstallations)
      .set({ status: 'ACTIVE' })
      .where(eq(githubInstallations.githubInstallationId, 10_001n));
    await database
      .update(repositories)
      .set({ accessRevokedAt: NOW })
      .where(eq(repositories.githubRepositoryId, 30_001n));
    const revokedError = await capturePersistenceError(
      persistence.fulfill({
        claim: claimed.claim,
        githubCheckRunId: 70_002,
        detailsUrl: DETAILS_URL,
      }),
    );
    const [intent] = await database.select().from(githubCheckRuns);

    expect(inactiveError.code).toBe('INSTALLATION_NOT_ACTIVE');
    expect(revokedError.code).toBe('REPOSITORY_ACCESS_REVOKED');
    expect(clockReadCount).toBe(readsBeforeFulfill);
    expect(intent).toMatchObject({
      githubCheckRunId: null,
      leaseOwner: claimed.claim.claimantId,
      claimGeneration: claimed.claim.generation,
    });
  });

  it('fences a stale claimant after expired-lease recovery', async () => {
    await reserveIntent();
    const first = await persistence.claim({
      externalId: checkRunIntent().externalId,
      claimantId: 'worker-a',
      leaseDurationSeconds: 30,
    });
    if (first.kind !== 'claimed') {
      throw new Error('Expected a first claim');
    }
    currentTime = new Date('2026-08-01T10:00:31.000Z');
    const recovered = await persistence.claim({
      externalId: checkRunIntent().externalId,
      claimantId: 'worker-b',
      leaseDurationSeconds: 30,
    });
    if (recovered.kind !== 'claimed') {
      throw new Error('Expected an expired lease recovery');
    }

    const staleOutcome = await persistence.fulfill({
      claim: first.claim,
      githubCheckRunId: 70_001,
      detailsUrl: DETAILS_URL,
    });
    const currentOutcome = await persistence.fulfill({
      claim: recovered.claim,
      githubCheckRunId: 70_001,
      detailsUrl: DETAILS_URL,
    });

    expect(staleOutcome.kind).toBe('claim_lost');
    expect(currentOutcome.kind).toBe('fulfilled');
    expect(currentOutcome.intent).toMatchObject({
      githubCheckRunId: 70_001n,
      status: 'in_progress',
      detailsUrl: DETAILS_URL,
      title: 'Generating Cognitive Review quiz',
      summary: 'Quiz generation in progress',
      leaseOwner: null,
      leaseExpiresAt: null,
      claimGeneration: recovered.claim.generation,
    });
  });

  it('makes fulfillment idempotent for the same immutable GitHub ID', async () => {
    await reserveIntent();
    const claimed = await persistence.claim({
      externalId: checkRunIntent().externalId,
      claimantId: 'worker-a',
      leaseDurationSeconds: 60,
    });
    if (claimed.kind !== 'claimed') {
      throw new Error('Expected a claim');
    }
    const input = {
      claim: claimed.claim,
      githubCheckRunId: 70_001,
      detailsUrl: DETAILS_URL,
    } as const;

    const first = await persistence.fulfill(input);
    const second = await persistence.fulfill(input);
    const conflicting = await persistence.fulfill({
      ...input,
      githubCheckRunId: 70_002,
    });

    expect(first.kind).toBe('fulfilled');
    expect(second.kind).toBe('already_fulfilled');
    expect(conflicting.kind).toBe('claim_lost');
  });

  it('retains provider ID uniqueness across immutable intents', async () => {
    await reserveIntent();
    const firstClaim = await persistence.claim({
      externalId: checkRunIntent().externalId,
      claimantId: 'worker-a',
      leaseDurationSeconds: 60,
    });
    if (firstClaim.kind !== 'claimed') {
      throw new Error('Expected a first claim');
    }
    await persistence.fulfill({
      claim: firstClaim.claim,
      githubCheckRunId: 70_001,
      detailsUrl: DETAILS_URL,
    });
    await database
      .update(pullRequests)
      .set({ headSha: STALE_HEAD_SHA })
      .where(eq(pullRequests.githubPullRequestId, 40_001n));
    await persistence.reserve({ intent: checkRunIntent(STALE_HEAD_SHA) });
    const secondClaim = await persistence.claim({
      externalId: checkRunIntent(STALE_HEAD_SHA).externalId,
      claimantId: 'worker-b',
      leaseDurationSeconds: 60,
    });
    if (secondClaim.kind !== 'claimed') {
      throw new Error('Expected a second claim');
    }

    const error = await capturePersistenceError(
      persistence.fulfill({
        claim: secondClaim.claim,
        githubCheckRunId: 70_001,
        detailsUrl: DETAILS_URL,
      }),
    );

    expect(error.code).toBe('PERSISTENCE_CONFLICT');
    const rows = await database.select().from(githubCheckRuns);
    expect(rows).toHaveLength(2);
    expect(
      rows.find(
        (row) => row.externalId === checkRunIntent(STALE_HEAD_SHA).externalId,
      )?.githubCheckRunId,
    ).toBeNull();
  });

  it('rejects stale-head reservation without persisting an intent', async () => {
    const error = await capturePersistenceError(
      persistence.reserve({ intent: checkRunIntent(STALE_HEAD_SHA) }),
    );

    expect(error.code).toBe('STALE_PULL_REQUEST_HEAD');
    expect(await database.select().from(githubCheckRuns)).toHaveLength(0);
  });

  it('does not reserve through inactive or revoked repository access', async () => {
    await database
      .update(githubInstallations)
      .set({ status: 'SUSPENDED' })
      .where(eq(githubInstallations.githubInstallationId, 10_001n));
    const inactiveError = await capturePersistenceError(reserveIntent());
    expect(inactiveError.code).toBe('INSTALLATION_NOT_ACTIVE');

    await database
      .update(githubInstallations)
      .set({ status: 'ACTIVE' })
      .where(eq(githubInstallations.githubInstallationId, 10_001n));
    await database
      .update(repositories)
      .set({ accessRevokedAt: NOW })
      .where(eq(repositories.githubRepositoryId, 30_001n));
    const revokedError = await capturePersistenceError(reserveIntent());

    expect(revokedError.code).toBe('REPOSITORY_ACCESS_REVOKED');
    expect(await database.select().from(githubCheckRuns)).toHaveLength(0);
  });

  it('safely backfills existing provider rows in the additive migration', async () => {
    const legacyDatabase = new PGlite();
    try {
      await applyMigrations(legacyDatabase, 1);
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
          id, repository_id, github_pull_request_id, number, title, state,
          is_draft, author_github_user_id, base_sha, head_sha, html_url,
          opened_at
        ) VALUES (
          '22222222-2222-4222-8222-222222222222',
          '11111111-1111-4111-8111-111111111111', 40001, 17,
          'Legacy synthetic pull request', 'OPEN', false, 50001,
          '${BASE_SHA}', '${HEAD_SHA}',
          'https://github.com/synthetic-org/review-service/pull/17', now()
        );
        INSERT INTO github_check_runs (
          id, github_check_run_id, repository_id, pull_request_number,
          head_sha, status, title, started_at
        ) VALUES (
          '33333333-3333-4333-8333-333333333333', 70001,
          '11111111-1111-4111-8111-111111111111', 17, '${HEAD_SHA}',
          'in_progress', 'Generating Cognitive Review quiz', now()
        );
      `);

      await applyMigrationFile(
        legacyDatabase,
        '0002_github_check_run_intents.sql',
      );
      const migrated = await legacyDatabase.query<{
        external_id: string;
        github_check_run_id: number;
        claim_generation: number;
      }>(
        'SELECT external_id, github_check_run_id, claim_generation FROM github_check_runs',
      );
      const columns = await legacyDatabase.query<{
        column_name: string;
        is_nullable: 'YES' | 'NO';
      }>(`
        SELECT column_name, is_nullable
        FROM information_schema.columns
        WHERE table_name = 'github_check_runs'
          AND column_name IN ('external_id', 'github_check_run_id')
        ORDER BY column_name
      `);

      expect(migrated.rows).toEqual([
        {
          external_id: checkRunIntent().externalId,
          github_check_run_id: 70_001,
          claim_generation: 0,
        },
      ]);
      expect(columns.rows).toEqual([
        { column_name: 'external_id', is_nullable: 'NO' },
        { column_name: 'github_check_run_id', is_nullable: 'YES' },
      ]);
    } finally {
      await legacyDatabase.close();
    }
  });
});
