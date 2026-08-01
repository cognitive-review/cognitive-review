import { isDeepStrictEqual } from 'node:util';

import { and, eq, gt, sql } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { z } from 'zod';

import type { GenerateQuizJobTestClock } from './generate-quiz-jobs.types.js';
import {
  type GeneratedQuizInput,
  type GeneratedQuizPersistence,
  GeneratedQuizPersistenceError,
  type GeneratedQuizQuestion,
  type GeneratedQuizValidationIssue,
  type LoadAttachedGeneratedQuizInput,
  type LoadAttachedGeneratedQuizOutcome,
  type PersistedQuizReference,
  type PersistGeneratedQuizInput,
  type PersistGeneratedQuizOutcome,
} from './generated-quiz-persistence.types.js';
import type * as databaseSchema from './schema/index.js';
import {
  backgroundJobs,
  githubInstallations,
  pullRequests,
  questions,
  quizzes,
  repositories,
  type BackgroundJob,
  type GithubInstallation,
  type NewQuestion,
  type PullRequest,
  type Question,
  type Quiz,
  type Repository,
} from './schema/index.js';

type DatabaseSchema = typeof databaseSchema;
type GeneratedQuizDatabase<TQueryResult extends PgQueryResultHKT> = PgDatabase<
  TQueryResult,
  DatabaseSchema
>;

const JOB_CONTEXT_SUPERSEDED = 'JOB_CONTEXT_SUPERSEDED';
const shaSchema = z.string().regex(/^[0-9a-f]{40,64}$/i);
const claimantIdSchema = z.string().trim().min(1).max(255);
const claimSchema = z
  .object({
    jobId: z.uuid(),
    claimantId: claimantIdSchema,
    generation: z.number().int().positive(),
    leaseExpiresAt: z.date(),
  })
  .strict();
const nonemptyTextSchema = z.string().trim().min(1).max(20_000);
const conceptSchema = z.string().trim().min(1).max(1_000);
const expectedConceptSchema = z.string().trim().min(1).max(2_000);
const conceptListSchema = z.array(conceptSchema).min(1).max(50);
const expectedConceptListSchema = z.array(expectedConceptSchema).min(1).max(50);
const forbiddenClaimsSchema = z.array(expectedConceptSchema).max(50);
function containsControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit <= 31 || codeUnit === 127) {
      return true;
    }
  }
  return false;
}
const repositoryPathSchema = z
  .string()
  .min(1)
  .max(4_096)
  .refine(
    (path) =>
      !path.startsWith('/') &&
      !path.endsWith('/') &&
      !path.includes('\\') &&
      !containsControlCharacter(path) &&
      path
        .split('/')
        .every(
          (component) =>
            component !== '' && component !== '.' && component !== '..',
        ),
  );
const evidenceSchema = z
  .object({
    path: repositoryPathSchema,
    startLine: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    endLine: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    explanation: nonemptyTextSchema,
  })
  .strict()
  .refine((evidence) => evidence.endLine >= evidence.startLine, {
    message: 'The evidence end line must be at or after its start line',
    path: ['endLine'],
  });
const questionBaseShape = {
  prompt: nonemptyTextSchema,
  codeSnippet: z.string().trim().min(1).max(50_000).nullable(),
  gradingRubric: nonemptyTextSchema,
  explanation: nonemptyTextSchema,
  concepts: conceptListSchema,
  evidence: z.array(evidenceSchema).min(1).max(50),
};
const optionSchema = z
  .object({
    id: z.enum(['A', 'B', 'C', 'D']),
    text: z.string().trim().min(1).max(10_000),
  })
  .strict();
const singleChoiceQuestionSchema = z
  .object({
    type: z.literal('single_choice'),
    ...questionBaseShape,
    options: z.array(optionSchema).length(4),
    correctOptionId: z.enum(['A', 'B', 'C', 'D']),
  })
  .strict()
  .superRefine((question, context) => {
    const optionIds = question.options.map((option) => option.id);
    if (new Set(optionIds).size !== optionIds.length) {
      context.addIssue({
        code: 'custom',
        message: 'Single-choice option IDs must be unique',
        path: ['options'],
      });
    }
    if (!optionIds.includes(question.correctOptionId)) {
      context.addIssue({
        code: 'custom',
        message: 'The correct option ID must reference one of the four options',
        path: ['correctOptionId'],
      });
    }
  });
const completionQuestionSchema = z
  .object({
    type: z.literal('completion'),
    ...questionBaseShape,
    expectedConcepts: expectedConceptListSchema,
    forbiddenClaims: forbiddenClaimsSchema,
  })
  .strict();
const shortAnswerQuestionSchema = z
  .object({
    type: z.literal('short_answer'),
    ...questionBaseShape,
    expectedConcepts: expectedConceptListSchema,
    forbiddenClaims: forbiddenClaimsSchema,
  })
  .strict();
const generatedQuestionSchema = z.discriminatedUnion('type', [
  singleChoiceQuestionSchema,
  completionQuestionSchema,
  shortAnswerQuestionSchema,
]);
const generatedQuizSchema: z.ZodType<GeneratedQuizInput> = z
  .object({
    version: z.literal(1),
    questions: z.array(generatedQuestionSchema).min(4).max(10),
  })
  .strict()
  .superRefine((quiz, context) => {
    const counts = quiz.questions.reduce(
      (result, question) => ({
        ...result,
        [question.type]: result[question.type] + 1,
      }),
      { single_choice: 0, completion: 0, short_answer: 0 },
    );
    if (counts.single_choice < 2) {
      context.addIssue({
        code: 'custom',
        message: 'A quiz must contain at least two single-choice questions',
        path: ['questions'],
      });
    }
    if (counts.completion < 1) {
      context.addIssue({
        code: 'custom',
        message: 'A quiz must contain at least one completion question',
        path: ['questions'],
      });
    }
    if (counts.short_answer < 1) {
      context.addIssue({
        code: 'custom',
        message: 'A quiz must contain at least one short-answer question',
        path: ['questions'],
      });
    }
  });
const persistInputSchema: z.ZodType<PersistGeneratedQuizInput> = z
  .object({
    claim: claimSchema,
    model: z.string().trim().min(1).max(255),
    passingScore: z.number().int().min(1).max(100),
    quiz: generatedQuizSchema,
  })
  .strict();
const loadAttachedInputSchema: z.ZodType<LoadAttachedGeneratedQuizInput> = z
  .object({ claim: claimSchema })
  .strict();
const payloadSchema = z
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

interface JobContextRows {
  readonly job: BackgroundJob;
  readonly installation: GithubInstallation;
  readonly repository: Repository;
  readonly pullRequest: PullRequest;
}

interface JobLockIdentity {
  readonly jobId: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly githubInstallationId: bigint;
}

function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) {
    return parsed.data;
  }
  const issues: GeneratedQuizValidationIssue[] = parsed.error.issues.map(
    (issue) => ({
      path:
        issue.path.length === 0 ? '<root>' : issue.path.map(String).join('.'),
      message: issue.message,
    }),
  );
  throw new GeneratedQuizPersistenceError(
    'INVALID_INPUT',
    'The generated quiz persistence input is invalid',
    issues,
  );
}

async function mapPersistenceErrors<T>(
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error: unknown) {
    if (error instanceof GeneratedQuizPersistenceError) {
      throw error;
    }
    throw new GeneratedQuizPersistenceError(
      'PERSISTENCE_CONFLICT',
      'The generated quiz could not be persisted atomically',
    );
  }
}

async function clockNow<TQueryResult extends PgQueryResultHKT>(
  database: GeneratedQuizDatabase<TQueryResult>,
  testClock: GenerateQuizJobTestClock | undefined,
): Promise<Date> {
  const value =
    testClock === undefined
      ? (
          await database
            .select({ now: sql<unknown>`clock_timestamp()` })
            .from(sql`(values (1)) as "generated_quiz_clock_source"`)
        )[0]?.now
      : testClock.now();
  const parsed = databaseTimestampSchema.safeParse(value);
  if (!parsed.success || !Number.isFinite(parsed.data.getTime())) {
    throw new GeneratedQuizPersistenceError(
      'PERSISTENCE_CONFLICT',
      'The authoritative generated-quiz persistence clock is invalid',
    );
  }
  return new Date(parsed.data.getTime());
}

function claimMatches(
  job: BackgroundJob,
  claim: PersistGeneratedQuizInput['claim'],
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

function contextIsLive(rows: JobContextRows): boolean {
  const payload = payloadSchema.safeParse(rows.job.payload);
  return (
    payload.success &&
    rows.installation.status === 'ACTIVE' &&
    rows.repository.accessRevokedAt === null &&
    rows.pullRequest.state === 'OPEN' &&
    rows.job.repositoryId === rows.repository.id &&
    rows.job.pullRequestNumber === rows.pullRequest.number &&
    rows.job.headSha === rows.pullRequest.headSha &&
    payload.data.repositoryId === rows.job.repositoryId &&
    payload.data.pullRequestNumber === rows.job.pullRequestNumber &&
    payload.data.headSha === rows.job.headSha
  );
}

async function findJobLockIdentity<TQueryResult extends PgQueryResultHKT>(
  database: GeneratedQuizDatabase<TQueryResult>,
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
  database: GeneratedQuizDatabase<TQueryResult>,
  jobId: string,
): Promise<JobContextRows | undefined> {
  const identity = await findJobLockIdentity(database, jobId);
  if (identity === undefined) {
    return undefined;
  }

  // This intentionally matches webhook persistence's parent-to-child lock
  // order. Quiz insertion takes an FK lock on the pull request, so locking the
  // job first could deadlock with a synchronize webhook that already owns the
  // pull-request row and is waiting to supersede the job.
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

async function supersedeClaim<TQueryResult extends PgQueryResultHKT>(
  database: GeneratedQuizDatabase<TQueryResult>,
  job: BackgroundJob,
  claim: PersistGeneratedQuizInput['claim'],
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
      lastErrorCode: JOB_CONTEXT_SUPERSEDED,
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

function quizReference(quiz: Quiz): PersistedQuizReference {
  return Object.freeze({
    id: quiz.id,
    publicId: quiz.publicId,
    questionCount: quiz.questionCount,
    passingScore: quiz.passingScore,
    model: quiz.model,
  });
}

function questionRows(
  quizId: string,
  generatedQuestions: readonly GeneratedQuizQuestion[],
): NewQuestion[] {
  return generatedQuestions.map((question, index) => {
    const shared = {
      quizId,
      position: index + 1,
      type: question.type,
      prompt: question.prompt,
      codeSnippet: question.codeSnippet,
      gradingRubric: question.gradingRubric,
      explanation: question.explanation,
      concepts: [...question.concepts],
      sourceEvidence: question.evidence.map((evidence) => ({ ...evidence })),
    };
    return question.type === 'single_choice'
      ? {
          ...shared,
          options: question.options.map((option) => ({ ...option })),
          correctOptionId: question.correctOptionId,
          expectedConcepts: [],
          forbiddenClaims: [],
        }
      : {
          ...shared,
          options: null,
          correctOptionId: null,
          expectedConcepts: [...question.expectedConcepts],
          forbiddenClaims: [...question.forbiddenClaims],
        };
  });
}

function existingQuizMatches(
  quiz: Quiz,
  storedQuestions: readonly Question[],
  input: PersistGeneratedQuizInput,
): boolean {
  if (
    quiz.status !== 'READY' ||
    quiz.readyAt === null ||
    quiz.supersededAt !== null ||
    quiz.failureCode !== null ||
    quiz.failureMessage !== null ||
    quiz.passingScore !== input.passingScore ||
    quiz.questionCount !== input.quiz.questions.length ||
    quiz.model !== input.model ||
    storedQuestions.length !== input.quiz.questions.length
  ) {
    return false;
  }

  const expectedRows = questionRows(quiz.id, input.quiz.questions);
  return storedQuestions.every((stored, index) => {
    const expected = expectedRows[index];
    if (expected === undefined) {
      return false;
    }
    return (
      stored.quizId === expected.quizId &&
      stored.position === expected.position &&
      stored.type === expected.type &&
      stored.prompt === expected.prompt &&
      stored.codeSnippet === expected.codeSnippet &&
      stored.correctOptionId === expected.correctOptionId &&
      stored.gradingRubric === expected.gradingRubric &&
      stored.explanation === expected.explanation &&
      isDeepStrictEqual(stored.options, expected.options) &&
      isDeepStrictEqual(stored.expectedConcepts, expected.expectedConcepts) &&
      isDeepStrictEqual(stored.forbiddenClaims, expected.forbiddenClaims) &&
      isDeepStrictEqual(stored.concepts, expected.concepts) &&
      isDeepStrictEqual(stored.sourceEvidence, expected.sourceEvidence)
    );
  });
}

class DrizzleGeneratedQuizPersistence<
  TQueryResult extends PgQueryResultHKT,
> implements GeneratedQuizPersistence {
  constructor(
    private readonly database: GeneratedQuizDatabase<TQueryResult>,
    private readonly testClock: GenerateQuizJobTestClock | undefined,
  ) {}

  async persist(value: unknown): Promise<PersistGeneratedQuizOutcome> {
    const input = parseInput(persistInputSchema, value);
    return mapPersistenceErrors(
      async () =>
        await this.database.transaction(async (transaction) => {
          const context = await lockJobContextInCanonicalOrder(
            transaction,
            input.claim.jobId,
          );
          if (context === undefined) {
            throw new GeneratedQuizPersistenceError(
              'JOB_NOT_FOUND',
              'The generate-quiz job does not exist',
            );
          }
          const job = context.job;
          const now = await clockNow(transaction, this.testClock);
          if (!claimMatches(job, input.claim, now)) {
            return { kind: 'claim_lost', job };
          }

          if (!contextIsLive(context)) {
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

          const [existingQuiz] = await transaction
            .select()
            .from(quizzes)
            .where(
              and(
                eq(quizzes.repositoryId, job.repositoryId),
                eq(quizzes.pullRequestNumber, job.pullRequestNumber),
                eq(quizzes.headSha, job.headSha),
              ),
            )
            .limit(1)
            .for('update', { of: quizzes });

          let quiz: Quiz;
          let kind: 'persisted' | 'reused';
          if (existingQuiz !== undefined) {
            const storedQuestions = await transaction
              .select()
              .from(questions)
              .where(eq(questions.quizId, existingQuiz.id))
              .orderBy(questions.position);
            if (!existingQuizMatches(existingQuiz, storedQuestions, input)) {
              throw new GeneratedQuizPersistenceError(
                'QUIZ_CONFLICT',
                'An incompatible quiz already exists for the exact pull-request head',
              );
            }
            quiz = existingQuiz;
            kind = 'reused';
          } else {
            const [insertedQuiz] = await transaction
              .insert(quizzes)
              .values({
                repositoryId: job.repositoryId,
                pullRequestNumber: job.pullRequestNumber,
                baseSha: context.pullRequest.baseSha,
                headSha: job.headSha,
                status: 'GENERATING',
                passingScore: input.passingScore,
                questionCount: input.quiz.questions.length,
                model: input.model,
                createdAt: now,
                updatedAt: now,
              })
              .returning();
            if (insertedQuiz === undefined) {
              throw new GeneratedQuizPersistenceError(
                'PERSISTENCE_CONFLICT',
                'The generated quiz could not be created',
              );
            }
            await transaction
              .insert(questions)
              .values(questionRows(insertedQuiz.id, input.quiz.questions));
            const [readyQuiz] = await transaction
              .update(quizzes)
              .set({ status: 'READY', readyAt: now, updatedAt: now })
              .where(
                and(
                  eq(quizzes.id, insertedQuiz.id),
                  eq(quizzes.status, 'GENERATING'),
                ),
              )
              .returning();
            if (readyQuiz === undefined) {
              throw new GeneratedQuizPersistenceError(
                'PERSISTENCE_CONFLICT',
                'The generated quiz could not be made ready',
              );
            }
            quiz = readyQuiz;
            kind = 'persisted';
          }

          const [attachedJob] = await transaction
            .update(backgroundJobs)
            .set({ quizId: quiz.id, updatedAt: now })
            .where(
              and(
                eq(backgroundJobs.id, job.id),
                eq(backgroundJobs.status, 'RUNNING'),
                eq(backgroundJobs.lockedBy, input.claim.claimantId),
                eq(backgroundJobs.claimGeneration, input.claim.generation),
                eq(backgroundJobs.leaseExpiresAt, input.claim.leaseExpiresAt),
                gt(backgroundJobs.leaseExpiresAt, now),
              ),
            )
            .returning();
          if (attachedJob === undefined) {
            throw new GeneratedQuizPersistenceError(
              'PERSISTENCE_CONFLICT',
              'The generated quiz claim changed while its quiz was being attached',
            );
          }
          return { kind, job: attachedJob, quiz: quizReference(quiz) };
        }),
    );
  }

  async loadAttached(
    value: unknown,
  ): Promise<LoadAttachedGeneratedQuizOutcome> {
    const input = parseInput(loadAttachedInputSchema, value);
    return mapPersistenceErrors(
      async () =>
        await this.database.transaction(async (transaction) => {
          const context = await lockJobContextInCanonicalOrder(
            transaction,
            input.claim.jobId,
          );
          if (context === undefined) {
            throw new GeneratedQuizPersistenceError(
              'JOB_NOT_FOUND',
              'The generate-quiz job does not exist',
            );
          }
          const job = context.job;
          const now = await clockNow(transaction, this.testClock);
          if (!claimMatches(job, input.claim, now)) {
            return { kind: 'claim_lost', job };
          }
          if (!contextIsLive(context)) {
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
          if (job.quizId === null) {
            return { kind: 'not_attached', job };
          }
          const [quiz] = await transaction
            .select()
            .from(quizzes)
            .where(eq(quizzes.id, job.quizId))
            .limit(1)
            .for('share', { of: quizzes });
          if (quiz === undefined) {
            throw new GeneratedQuizPersistenceError(
              'QUIZ_CONFLICT',
              'The quiz attached to the live claim is not a compatible READY quiz',
            );
          }
          const attachedQuestions = await transaction
            .select({ position: questions.position })
            .from(questions)
            .where(eq(questions.quizId, quiz.id))
            .orderBy(questions.position);
          if (
            quiz.status !== 'READY' ||
            quiz.readyAt === null ||
            quiz.supersededAt !== null ||
            quiz.failureCode !== null ||
            quiz.failureMessage !== null ||
            quiz.repositoryId !== job.repositoryId ||
            quiz.pullRequestNumber !== job.pullRequestNumber ||
            quiz.headSha !== job.headSha ||
            attachedQuestions.length !== quiz.questionCount ||
            attachedQuestions.some(
              (question, index) => question.position !== index + 1,
            )
          ) {
            throw new GeneratedQuizPersistenceError(
              'QUIZ_CONFLICT',
              'The quiz attached to the live claim is not a compatible READY quiz',
            );
          }
          return { kind: 'reused', job, quiz: quizReference(quiz) };
        }),
    );
  }
}

export interface CreateGeneratedQuizPersistenceOptions {
  /** Test-only deterministic replacement for PostgreSQL clock_timestamp(). */
  readonly testClock?: GenerateQuizJobTestClock | undefined;
}

export function createGeneratedQuizPersistence<
  TQueryResult extends PgQueryResultHKT,
>(
  database: GeneratedQuizDatabase<TQueryResult>,
  options: CreateGeneratedQuizPersistenceOptions = {},
): GeneratedQuizPersistence {
  return new DrizzleGeneratedQuizPersistence(database, options.testClock);
}
