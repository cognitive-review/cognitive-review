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
import { createGeneratedQuizPersistence } from './generated-quiz-persistence.js';
import {
  type GeneratedQuizPersistence,
  GeneratedQuizPersistenceError,
  type PersistGeneratedQuizInput,
} from './generated-quiz-persistence.types.js';
import * as schema from './schema/index.js';
import {
  backgroundJobs,
  githubInstallations,
  pullRequests,
  questions,
  quizzes,
  repositories,
  type BackgroundJob,
} from './schema/index.js';

const BASE_SHA = 'a'.repeat(40);
const ADVANCED_BASE_SHA = 'c'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const NEXT_HEAD_SHA = 'd'.repeat(40);
const NOW = new Date('2026-08-01T14:00:00.000Z');
const migrationsDirectory = resolve(__dirname, '../migrations');

let currentTime = new Date(NOW);
let pglite: PGlite;
let database: PgliteDatabase<typeof schema>;
let jobPersistence: GenerateQuizJobPersistence;
let quizPersistence: GeneratedQuizPersistence;

async function applyMigrations(databaseClient: PGlite): Promise<void> {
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
        await databaseClient.exec(statement);
      }
    }
  }
}

async function repositoryId(): Promise<string> {
  const [repository] = await database.select().from(repositories).limit(1);
  if (repository === undefined) {
    throw new Error('Expected the synthetic repository');
  }
  return repository.id;
}

async function insertJob(): Promise<BackgroundJob> {
  const [job] = await database
    .insert(backgroundJobs)
    .values({
      type: 'GENERATE_QUIZ',
      repositoryId: await repositoryId(),
      pullRequestNumber: 17,
      headSha: HEAD_SHA,
      payload: {
        repositoryId: await repositoryId(),
        pullRequestNumber: 17,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
      },
      availableAt: NOW,
      createdAt: NOW,
      updatedAt: NOW,
    })
    .returning();
  if (job === undefined) {
    throw new Error('Expected the synthetic job');
  }
  return job;
}

async function claimJob(
  claimantId = 'quiz-worker',
  leaseDurationSeconds = 60,
): Promise<GenerateQuizJobClaim> {
  const outcome = await jobPersistence.claimNext({
    claimantId,
    leaseDurationSeconds,
  });
  if (outcome.kind !== 'claimed') {
    throw new Error('Expected the synthetic generate-quiz claim');
  }
  return outcome.claim;
}

function evidence(path: string, startLine: number) {
  return [
    {
      path,
      startLine,
      endLine: startLine + 2,
      explanation: `Synthetic evidence at ${path}`,
    },
  ];
}

function generatedQuizInput(
  claim: GenerateQuizJobClaim,
): PersistGeneratedQuizInput {
  const shared = {
    codeSnippet: null,
    gradingRubric: 'Award credit only for the documented behavior.',
    explanation: 'The diff explicitly implements this behavior.',
  } as const;
  return {
    claim,
    model: 'synthetic/model-v1',
    passingScore: 80,
    quiz: {
      version: 1,
      questions: [
        {
          ...shared,
          type: 'single_choice',
          prompt: 'Which operation owns the transaction?',
          options: [
            { id: 'A', text: 'The controller' },
            { id: 'B', text: 'The persistence adapter' },
            { id: 'C', text: 'The browser' },
            { id: 'D', text: 'The webhook sender' },
          ],
          correctOptionId: 'B',
          concepts: ['transaction ownership'],
          evidence: evidence('src/persistence.ts', 10),
        },
        {
          ...shared,
          type: 'single_choice',
          prompt: 'What identifies immutable quiz content?',
          codeSnippet:
            "const identity = repositoryId + ':' + number + ':' + headSha;",
          options: [
            { id: 'A', text: 'The PR title' },
            { id: 'B', text: 'The base branch name' },
            { id: 'C', text: 'The exact head SHA' },
            { id: 'D', text: 'The worker ID' },
          ],
          correctOptionId: 'C',
          concepts: ['exact head identity'],
          evidence: evidence('src/schema.ts', 22),
        },
        {
          ...shared,
          type: 'completion',
          prompt: 'A stale worker is rejected by checking ________.',
          expectedConcepts: ['claim generation', 'lease expiry'],
          forbiddenClaims: ['worker name alone is sufficient'],
          concepts: ['lease fencing'],
          evidence: evidence('src/jobs.ts', 35),
        },
        {
          ...shared,
          type: 'short_answer',
          prompt: 'Why are quiz and question writes in one transaction?',
          expectedConcepts: ['atomicity', 'no partial quiz'],
          forbiddenClaims: [],
          concepts: ['atomic persistence'],
          evidence: evidence('src/persistence.ts', 48),
        },
      ],
    },
  };
}

async function captureQuizError(
  operation: Promise<unknown>,
): Promise<GeneratedQuizPersistenceError> {
  try {
    await operation;
  } catch (error: unknown) {
    if (error instanceof GeneratedQuizPersistenceError) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected a GeneratedQuizPersistenceError');
}

beforeAll(async () => {
  pglite = new PGlite();
  await applyMigrations(pglite);
  database = drizzle(pglite, { schema });
  const testClock = { now: () => new Date(currentTime) };
  jobPersistence = createGenerateQuizJobPersistence(database, { testClock });
  quizPersistence = createGeneratedQuizPersistence(database, { testClock });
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
    title: 'Persist an immutable synthetic quiz',
    body: 'Synthetic body.',
    state: 'OPEN',
    isDraft: false,
    authorGithubUserId: 50_001n,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    htmlUrl: 'https://github.com/synthetic-org/review-service/pull/17',
    openedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  });
});

afterAll(async () => {
  await pglite.close();
});

describe('generated quiz persistence', () => {
  it('atomically maps every generated question type and attaches a READY quiz', async () => {
    await insertJob();
    const claim = await claimJob();

    const outcome = await quizPersistence.persist(generatedQuizInput(claim));

    expect(outcome).toMatchObject({
      kind: 'persisted',
      job: { status: 'RUNNING' },
      quiz: {
        questionCount: 4,
        passingScore: 80,
        model: 'synthetic/model-v1',
      },
    });
    if (outcome.kind !== 'persisted') {
      throw new Error('Expected a persisted generated quiz');
    }
    expect(typeof outcome.job.quizId).toBe('string');
    expect(typeof outcome.quiz.id).toBe('string');
    expect(typeof outcome.quiz.publicId).toBe('string');
    const [storedQuiz] = await database.select().from(quizzes);
    expect(storedQuiz).toMatchObject({
      status: 'READY',
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      readyAt: NOW,
    });
    const storedQuestions = await database
      .select()
      .from(questions)
      .orderBy(questions.position);
    expect(storedQuestions).toHaveLength(4);
    expect(storedQuestions[0]).toMatchObject({
      position: 1,
      type: 'single_choice',
      correctOptionId: 'B',
      expectedConcepts: [],
      forbiddenClaims: [],
      options: [
        { id: 'A', text: 'The controller' },
        { id: 'B', text: 'The persistence adapter' },
        { id: 'C', text: 'The browser' },
        { id: 'D', text: 'The webhook sender' },
      ],
      sourceEvidence: evidence('src/persistence.ts', 10),
    });
    expect(storedQuestions[2]).toMatchObject({
      position: 3,
      type: 'completion',
      options: null,
      correctOptionId: null,
      expectedConcepts: ['claim generation', 'lease expiry'],
    });
    expect(storedQuestions[3]).toMatchObject({
      position: 4,
      type: 'short_answer',
      expectedConcepts: ['atomicity', 'no partial quiz'],
      forbiddenClaims: [],
    });
  });

  it('rolls back the quiz, every question, and job attachment on a database failure', async () => {
    const job = await insertJob();
    const claim = await claimJob();
    await pglite.exec(
      'ALTER TABLE questions ADD CONSTRAINT test_reject_third_question CHECK (position <> 3)',
    );
    try {
      await expect(
        quizPersistence.persist(generatedQuizInput(claim)),
      ).rejects.toMatchObject({
        code: 'PERSISTENCE_CONFLICT',
        issues: [],
      });
    } finally {
      await pglite.exec(
        'ALTER TABLE questions DROP CONSTRAINT test_reject_third_question',
      );
    }

    expect(await database.select().from(quizzes)).toEqual([]);
    expect(await database.select().from(questions)).toEqual([]);
    const [storedJob] = await database
      .select()
      .from(backgroundJobs)
      .where(eq(backgroundJobs.id, job.id));
    expect(storedJob).toMatchObject({ status: 'RUNNING', quizId: null });
  });

  it('idempotently reuses an identical READY quiz without changing questions', async () => {
    await insertJob();
    const claim = await claimJob();
    const input = generatedQuizInput(claim);
    const persisted = await quizPersistence.persist(input);
    const questionsBefore = await database
      .select()
      .from(questions)
      .orderBy(questions.position);

    const reused = await quizPersistence.persist(input);

    expect(reused).toMatchObject({
      kind: 'reused',
      quiz: { id: persisted.kind === 'persisted' ? persisted.quiz.id : '' },
    });
    expect(
      await database.select().from(questions).orderBy(questions.position),
    ).toEqual(questionsBefore);
  });

  it('loads an already attached READY quiz without requiring regenerated content', async () => {
    await insertJob();
    const claim = await claimJob();
    await expect(
      quizPersistence.loadAttached({ claim }),
    ).resolves.toMatchObject({
      kind: 'not_attached',
      job: { status: 'RUNNING', quizId: null },
    });
    const persisted = await quizPersistence.persist(generatedQuizInput(claim));

    await expect(
      quizPersistence.loadAttached({ claim }),
    ).resolves.toMatchObject({
      kind: 'reused',
      job: { status: 'RUNNING' },
      quiz: {
        id: persisted.kind === 'persisted' ? persisted.quiz.id : '',
        questionCount: 4,
      },
    });
  });

  it('fences expired leases and stale claim generations without writing quiz data', async () => {
    await insertJob();
    const staleClaim = await claimJob('stale-worker', 30);
    currentTime = new Date('2026-08-01T14:00:30.000Z');
    const currentClaim = await claimJob('current-worker', 60);

    await expect(
      quizPersistence.persist(generatedQuizInput(staleClaim)),
    ).resolves.toMatchObject({ kind: 'claim_lost' });
    await expect(
      quizPersistence.persist(generatedQuizInput(currentClaim)),
    ).resolves.toMatchObject({ kind: 'persisted' });
    expect(await database.select().from(quizzes)).toHaveLength(1);
  });

  it.each(['new_head', 'closed', 'inactive', 'revoked'] as const)(
    'supersedes a live claim when its %s context is no longer authorized',
    async (condition) => {
      await insertJob();
      const claim = await claimJob();
      if (condition === 'new_head') {
        await database
          .update(pullRequests)
          .set({ headSha: NEXT_HEAD_SHA })
          .where(eq(pullRequests.number, 17));
      } else if (condition === 'closed') {
        await database
          .update(pullRequests)
          .set({ state: 'CLOSED', closedAt: NOW })
          .where(eq(pullRequests.number, 17));
      } else if (condition === 'inactive') {
        await database.update(githubInstallations).set({ status: 'SUSPENDED' });
      } else {
        await database.update(repositories).set({ accessRevokedAt: NOW });
      }

      await expect(
        quizPersistence.persist(generatedQuizInput(claim)),
      ).resolves.toMatchObject({
        kind: 'superseded',
        job: {
          status: 'SUPERSEDED',
          completedAt: NOW,
          lockedBy: null,
          leaseExpiresAt: null,
          lastErrorCode: 'JOB_CONTEXT_SUPERSEDED',
        },
      });
      expect(await database.select().from(quizzes)).toEqual([]);
    },
  );

  it('preserves exact-head identity and reuses immutable content after a base advance', async () => {
    await insertJob();
    const claim = await claimJob();
    const first = await quizPersistence.persist(generatedQuizInput(claim));
    await database
      .update(pullRequests)
      .set({ baseSha: ADVANCED_BASE_SHA })
      .where(eq(pullRequests.number, 17));

    await expect(
      quizPersistence.persist(generatedQuizInput(claim)),
    ).resolves.toMatchObject({
      kind: 'reused',
      quiz: { id: first.kind === 'persisted' ? first.quiz.id : '' },
    });
    const [storedQuiz] = await database.select().from(quizzes);
    expect(storedQuiz).toMatchObject({ baseSha: BASE_SHA, headSha: HEAD_SHA });
  });

  it('rejects nonready and mismatched exact-head quizzes with a typed safe conflict', async () => {
    await insertJob();
    const claim = await claimJob();
    const input = generatedQuizInput(claim);
    const persisted = await quizPersistence.persist(input);
    if (persisted.kind !== 'persisted') {
      throw new Error('Expected a newly persisted quiz');
    }

    const mismatch = await captureQuizError(
      quizPersistence.persist({ ...input, model: 'synthetic/other-model' }),
    );
    expect(mismatch).toMatchObject({ code: 'QUIZ_CONFLICT', issues: [] });
    await database
      .update(quizzes)
      .set({ status: 'GENERATING', readyAt: null })
      .where(eq(quizzes.id, persisted.quiz.id));
    const nonready = await captureQuizError(quizPersistence.persist(input));
    expect(nonready).toMatchObject({ code: 'QUIZ_CONFLICT', issues: [] });
    expect(await database.select().from(questions)).toHaveLength(4);
  });

  it.each([
    {
      name: 'unknown root fields',
      mutate: (input: PersistGeneratedQuizInput) => ({
        ...input,
        providerResponse: 'untrusted',
      }),
    },
    {
      name: 'cross-type answer fields',
      mutate: (input: PersistGeneratedQuizInput) => ({
        ...input,
        quiz: {
          ...input.quiz,
          questions: input.quiz.questions.map((question, index) =>
            index === 0
              ? { ...question, expectedConcepts: ['must be rejected'] }
              : question,
          ),
        },
      }),
    },
    {
      name: 'an option ID outside the four options',
      mutate: (input: PersistGeneratedQuizInput) => ({
        ...input,
        quiz: {
          ...input.quiz,
          questions: input.quiz.questions.map((question, index) =>
            index === 0 && question.type === 'single_choice'
              ? { ...question, correctOptionId: 'missing' }
              : question,
          ),
        },
      }),
    },
    {
      name: 'missing required question composition',
      mutate: (input: PersistGeneratedQuizInput) => ({
        ...input,
        quiz: {
          ...input.quiz,
          questions: input.quiz.questions.filter(
            (question) => question.type !== 'completion',
          ),
        },
      }),
    },
  ])('rejects invalid generated input: $name', async ({ mutate }) => {
    await insertJob();
    const claim = await claimJob();

    const error = await captureQuizError(
      quizPersistence.persist(mutate(generatedQuizInput(claim))),
    );

    expect(error.code).toBe('INVALID_INPUT');
    expect(error.issues.length).toBeGreaterThan(0);
    expect(await database.select().from(quizzes)).toEqual([]);
  });

  it('retains database constraints as a final defense against malformed rows', async () => {
    const [quiz] = await database
      .insert(quizzes)
      .values({
        repositoryId: await repositoryId(),
        pullRequestNumber: 17,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
        status: 'GENERATING',
        passingScore: 80,
        questionCount: 4,
        model: 'synthetic/model-v1',
      })
      .returning();
    if (quiz === undefined) {
      throw new Error('Expected the constraint-test quiz');
    }

    await expect(
      database.insert(questions).values({
        quizId: quiz.id,
        position: 1,
        type: 'single_choice',
        prompt: 'Malformed direct write',
        options: [
          { id: 'A', text: 'A' },
          { id: 'B', text: 'B' },
          { id: 'C', text: 'C' },
          { id: 'D', text: 'D' },
        ],
        correctOptionId: null,
        concepts: ['database constraints'],
      }),
    ).rejects.toThrow();
    expect(await database.select().from(questions)).toEqual([]);
  });
});
