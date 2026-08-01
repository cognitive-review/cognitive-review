import type {
  BackgroundJob,
  GenerateQuizJobContext,
  PersistedQuizReference,
} from '@cognitive-review/database';
import {
  QuizGenerationError,
  type GeneratedQuiz,
} from '@cognitive-review/quiz-engine';
import type { RepositoryAnalysisContext } from '@cognitive-review/repository-analysis';

import { OpenRouterCredentialResolutionError } from './openrouter-credential.service';
import type {
  QuizGenerationCheckRunOutboxPort,
  QuizGenerationContextPreparerPort,
  QuizGenerationCredentialProviderPort,
  QuizGenerationGeneratorPort,
  QuizGenerationJobPersistencePort,
  QuizGenerationPersistencePort,
} from './quiz-generation-dispatcher.ports';
import {
  QuizGenerationDispatcherService,
  quizGenerationRetryDelaySeconds,
} from './quiz-generation-dispatcher.service';

const NOW = new Date('2026-08-01T12:00:00.000Z');
const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const JOB_ID = '10000000-0000-4000-8000-000000000001';
const REPOSITORY_ID = '20000000-0000-4000-8000-000000000002';
const QUIZ_ID = '30000000-0000-4000-8000-000000000003';
const PUBLIC_ID = 'public-quiz-123';

const context: GenerateQuizJobContext = {
  installationId: 30_001,
  repository: {
    id: REPOSITORY_ID,
    githubRepositoryId: 10_001,
    owner: 'synthetic-org',
    name: 'synthetic-repository',
    fullName: 'synthetic-org/synthetic-repository',
    defaultBranch: 'main',
    isPrivate: true,
  },
  pullRequest: {
    githubPullRequestId: 20_001,
    number: 42,
    title: 'Add idempotent payment capture',
    body: 'Prevents duplicate captures.',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    isDraft: false,
  },
  payload: {
    repositoryId: REPOSITORY_ID,
    pullRequestNumber: 42,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
  },
};

const backgroundJob: BackgroundJob = {
  id: JOB_ID,
  type: 'GENERATE_QUIZ',
  status: 'RUNNING',
  repositoryId: REPOSITORY_ID,
  pullRequestNumber: 42,
  headSha: HEAD_SHA,
  quizId: null,
  webhookDeliveryId: null,
  payload: context.payload,
  attemptCount: 1,
  maxAttempts: 5,
  availableAt: NOW,
  lockedAt: NOW,
  lockedBy: 'quiz-worker',
  leaseExpiresAt: new Date('2026-08-01T12:01:00.000Z'),
  claimGeneration: 1,
  startedAt: NOW,
  completedAt: null,
  lastError: null,
  lastErrorCode: null,
  supersededByJobId: null,
  createdAt: NOW,
  updatedAt: NOW,
};

const claim = {
  jobId: JOB_ID,
  claimantId: 'quiz-worker',
  generation: 1,
  leaseExpiresAt: new Date('2026-08-01T12:01:00.000Z'),
};

const analysisContext: RepositoryAnalysisContext = {
  version: 1,
  pullRequest: {
    owner: context.repository.owner,
    repository: context.repository.name,
    number: context.pullRequest.number,
    title: context.pullRequest.title,
    description: context.pullRequest.body,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
  },
  configuration: {
    version: 1,
    ai: { model: 'synthetic/model' },
    quiz: { questions: 4, passing_score: 80 },
  },
  limits: {
    maxDiffCharacters: 150_000,
    maxFiles: 30,
    maxTotalSourceCharacters: 300_000,
  },
  overflowStrategy: 'error',
  diff: {
    text: 'diff --git a/src/payment.ts b/src/payment.ts',
    originalCharacters: 45,
    includedCharacters: 45,
    truncated: false,
  },
  files: [
    {
      descriptor: {
        path: 'src/payment.ts',
        previousPath: null,
        changeType: 'modified',
        additions: 5,
        deletions: 1,
        changes: 6,
        isBinary: false,
      },
      source: {
        kind: 'text',
        ref: HEAD_SHA,
        content: 'export const idempotent = true;',
        originalCharacters: 31,
        includedCharacters: 31,
        truncated: false,
      },
    },
  ],
  omittedFiles: [],
  selection: {
    originalFileCount: 1,
    selectedFileCount: 1,
    omittedFileCount: 0,
    filesTruncated: false,
    originalSourceCharacters: 31,
    includedSourceCharacters: 31,
    sourceTruncated: false,
  },
};

const generatedQuiz: GeneratedQuiz = {
  version: 1,
  questions: Array.from({ length: 4 }, (_, index) => ({
    type: 'single_choice' as const,
    prompt: `What protects capture ${String(index + 1)}?`,
    codeSnippet: null,
    options: [
      { id: 'A' as const, text: 'An idempotency key' },
      { id: 'B' as const, text: 'A random delay' },
      { id: 'C' as const, text: 'A global variable' },
      { id: 'D' as const, text: 'A UI refresh' },
    ],
    correctOptionId: 'A' as const,
    gradingRubric: 'Select the idempotency key.',
    explanation: 'The key deduplicates repeated capture attempts.',
    concepts: ['payment idempotency'],
    evidence: [
      {
        path: 'src/payment.ts',
        startLine: 10,
        endLine: 12,
        explanation: 'The implementation checks the key.',
      },
    ],
  })),
};

const persistedQuiz: PersistedQuizReference = {
  id: QUIZ_ID,
  publicId: PUBLIC_ID,
  questionCount: 4,
  passingScore: 80,
  model: 'synthetic/model',
};

function claimed(job: BackgroundJob = backgroundJob) {
  return {
    kind: 'claimed' as const,
    mode: 'generate' as const,
    job,
    claim,
    context,
  };
}

function createJobs() {
  return {
    claimNext: jest.fn<
      ReturnType<QuizGenerationJobPersistencePort['claimNext']>,
      Parameters<QuizGenerationJobPersistencePort['claimNext']>
    >(),
    retry: jest.fn<
      ReturnType<QuizGenerationJobPersistencePort['retry']>,
      Parameters<QuizGenerationJobPersistencePort['retry']>
    >(),
    supersede: jest.fn<
      ReturnType<QuizGenerationJobPersistencePort['supersede']>,
      Parameters<QuizGenerationJobPersistencePort['supersede']>
    >(),
  } satisfies QuizGenerationJobPersistencePort;
}

function createQuizzes() {
  return {
    persist: jest.fn<
      ReturnType<QuizGenerationPersistencePort['persist']>,
      Parameters<QuizGenerationPersistencePort['persist']>
    >(),
    loadAttached: jest.fn<
      ReturnType<QuizGenerationPersistencePort['loadAttached']>,
      Parameters<QuizGenerationPersistencePort['loadAttached']>
    >(),
  } satisfies QuizGenerationPersistencePort;
}

function createContexts() {
  return {
    prepare: jest.fn<
      ReturnType<QuizGenerationContextPreparerPort['prepare']>,
      Parameters<QuizGenerationContextPreparerPort['prepare']>
    >(),
  } satisfies QuizGenerationContextPreparerPort;
}

function createCredentials() {
  return {
    resolve: jest.fn<
      ReturnType<QuizGenerationCredentialProviderPort['resolve']>,
      Parameters<QuizGenerationCredentialProviderPort['resolve']>
    >(),
  } satisfies QuizGenerationCredentialProviderPort;
}

function createGenerator() {
  return {
    generate: jest.fn<
      ReturnType<QuizGenerationGeneratorPort['generate']>,
      Parameters<QuizGenerationGeneratorPort['generate']>
    >(),
  } satisfies QuizGenerationGeneratorPort;
}

function createOutbox() {
  return {
    enqueue: jest.fn<
      ReturnType<QuizGenerationCheckRunOutboxPort['enqueue']>,
      Parameters<QuizGenerationCheckRunOutboxPort['enqueue']>
    >(),
  } satisfies QuizGenerationCheckRunOutboxPort;
}

function createDependencies(maxBatchSize = 10) {
  const jobs = createJobs();
  const quizzes = createQuizzes();
  const contexts = createContexts();
  const credentials = createCredentials();
  const generator = createGenerator();
  const outbox = createOutbox();

  jobs.claimNext
    .mockResolvedValueOnce(claimed())
    .mockResolvedValue({ kind: 'none_available' });
  jobs.retry.mockResolvedValue({
    kind: 'retried',
    job: { ...backgroundJob, status: 'PENDING' },
  });
  jobs.supersede.mockResolvedValue({ kind: 'superseded' });
  quizzes.persist.mockResolvedValue({
    kind: 'persisted',
    job: { ...backgroundJob, quizId: QUIZ_ID },
    quiz: persistedQuiz,
  });
  quizzes.loadAttached.mockResolvedValue({
    kind: 'not_attached',
    job: backgroundJob,
  });
  contexts.prepare.mockResolvedValue({
    kind: 'prepared',
    context: analysisContext,
  });
  credentials.resolve.mockResolvedValue('synthetic-secret-key');
  generator.generate.mockResolvedValue(generatedQuiz);
  outbox.enqueue.mockResolvedValue({ kind: 'enqueued' });

  const service = new QuizGenerationDispatcherService(
    jobs,
    quizzes,
    contexts,
    credentials,
    generator,
    outbox,
    {
      claimantId: 'quiz-worker',
      applicationUrl: 'https://review.example',
      leaseDurationSeconds: 60,
      maxBatchSize,
      pollIntervalMs: 1_000,
    },
  );

  return {
    service,
    jobs,
    quizzes,
    contexts,
    credentials,
    generator,
    outbox,
  };
}

describe('QuizGenerationDispatcherService', () => {
  it('generates, attaches, and atomically finalizes delivery in order', async () => {
    const dependencies = createDependencies();
    const order: string[] = [];
    dependencies.contexts.prepare.mockImplementation(async () => {
      order.push('prepare');
      return await Promise.resolve({
        kind: 'prepared',
        context: analysisContext,
      });
    });
    dependencies.credentials.resolve.mockImplementation(async () => {
      order.push('credential');
      return await Promise.resolve('synthetic-secret-key');
    });
    dependencies.generator.generate.mockImplementation(async () => {
      order.push('generate');
      return await Promise.resolve(generatedQuiz);
    });
    dependencies.quizzes.persist.mockImplementation(async () => {
      order.push('persist_quiz');
      return await Promise.resolve({
        kind: 'persisted',
        job: { ...backgroundJob, quizId: QUIZ_ID },
        quiz: persistedQuiz,
      });
    });
    dependencies.outbox.enqueue.mockImplementation(async () => {
      order.push('enqueue');
      return await Promise.resolve({ kind: 'enqueued' });
    });
    await expect(dependencies.service.dispatchBatch()).resolves.toBe(1);

    expect(order).toEqual([
      'prepare',
      'credential',
      'generate',
      'persist_quiz',
      'enqueue',
    ]);
    expect(dependencies.generator.generate).toHaveBeenCalledWith({
      apiKey: 'synthetic-secret-key',
      context: analysisContext,
    });
    expect(dependencies.quizzes.persist).toHaveBeenCalledWith({
      claim,
      model: 'synthetic/model',
      passingScore: 80,
      quiz: generatedQuiz,
    });
    expect(dependencies.outbox.enqueue).toHaveBeenCalledWith({
      claim,
      payload: {
        kind: 'action_required',
        quizId: QUIZ_ID,
        detailsUrl: `https://review.example/q/${PUBLIC_ID}`,
      },
    });
  });

  it('reuses an attached quiz without loading context or calling the model', async () => {
    const dependencies = createDependencies();
    dependencies.jobs.claimNext
      .mockReset()
      .mockResolvedValueOnce(claimed({ ...backgroundJob, quizId: QUIZ_ID }))
      .mockResolvedValue({ kind: 'none_available' });
    dependencies.quizzes.loadAttached.mockResolvedValue({
      kind: 'reused',
      job: { ...backgroundJob, quizId: QUIZ_ID },
      quiz: persistedQuiz,
    });

    await dependencies.service.dispatchBatch();

    expect(dependencies.quizzes.loadAttached).toHaveBeenCalledWith({ claim });
    expect(dependencies.contexts.prepare).not.toHaveBeenCalled();
    expect(dependencies.credentials.resolve).not.toHaveBeenCalled();
    expect(dependencies.generator.generate).not.toHaveBeenCalled();
    expect(dependencies.quizzes.persist).not.toHaveBeenCalled();
    expect(dependencies.outbox.enqueue).toHaveBeenCalledWith({
      claim,
      payload: {
        kind: 'action_required',
        quizId: QUIZ_ID,
        detailsUrl: `https://review.example/q/${PUBLIC_ID}`,
      },
    });
  });

  it.each([
    ['stale_target', 'GITHUB_TARGET_STALE'],
    ['pull_request_closed', 'GITHUB_PULL_REQUEST_CLOSED'],
  ] as const)(
    'supersedes a GitHub %s target',
    async (reason, safeErrorCode) => {
      const dependencies = createDependencies();
      dependencies.contexts.prepare.mockResolvedValue(
        reason === 'stale_target'
          ? {
              kind: 'superseded',
              reason,
              expected: {
                pullRequestId: 20_001,
                baseSha: BASE_SHA,
                headSha: HEAD_SHA,
              },
              actual: {
                pullRequestId: 20_001,
                baseSha: BASE_SHA,
                headSha: 'c'.repeat(40),
              },
            }
          : { kind: 'superseded', reason, merged: false },
      );

      await dependencies.service.dispatchBatch();

      expect(dependencies.jobs.supersede).toHaveBeenCalledWith({
        claim,
        safeErrorCode,
      });
      expect(dependencies.generator.generate).not.toHaveBeenCalled();
      expect(dependencies.outbox.enqueue).not.toHaveBeenCalled();
    },
  );

  it('terminally rejects a context without non-empty text source', async () => {
    const dependencies = createDependencies();
    dependencies.contexts.prepare.mockResolvedValue({
      kind: 'prepared',
      context: {
        ...analysisContext,
        files: [
          {
            descriptor: {
              path: 'src/payment.ts',
              previousPath: null,
              changeType: 'modified',
              additions: 5,
              deletions: 1,
              changes: 6,
              isBinary: false,
            },
            source: {
              kind: 'text' as const,
              ref: HEAD_SHA,
              content: '   \n',
              originalCharacters: 4,
              includedCharacters: 4,
              truncated: false,
            },
          },
        ],
      },
    });

    await dependencies.service.dispatchBatch();

    expect(dependencies.credentials.resolve).not.toHaveBeenCalled();
    expect(dependencies.generator.generate).not.toHaveBeenCalled();
    expect(dependencies.outbox.enqueue).toHaveBeenCalledWith({
      claim,
      payload: {
        kind: 'failure',
        failure: 'quiz_generation',
        detailsUrl: 'https://review.example',
        safeErrorCode: 'NO_QUIZZABLE_SOURCE',
      },
    });
  });

  it('retries a transient model error with exponential and provider backoff', async () => {
    const dependencies = createDependencies();
    dependencies.generator.generate.mockRejectedValue(
      new QuizGenerationError('synthetic provider failure', {
        code: 'OPENROUTER_RATE_LIMITED',
        classification: 'transient',
        retryable: true,
        retryAfterSeconds: 45,
      }),
    );

    await dependencies.service.dispatchBatch();

    expect(dependencies.jobs.retry).toHaveBeenCalledWith({
      claim,
      retryAfterSeconds: 45,
      safeErrorCode: 'OPENROUTER_RATE_LIMITED',
    });
    expect(dependencies.outbox.enqueue).not.toHaveBeenCalled();
  });

  it('atomically finalizes when retry persistence requires finalization', async () => {
    const dependencies = createDependencies();
    dependencies.generator.generate.mockRejectedValue(
      new QuizGenerationError('synthetic timeout', {
        code: 'OPENROUTER_TIMEOUT',
        classification: 'transient',
        retryable: true,
      }),
    );
    dependencies.jobs.retry.mockResolvedValue({
      kind: 'finalize_required',
      job: { ...backgroundJob, attemptCount: 5 },
    });

    await dependencies.service.dispatchBatch();

    expect(dependencies.outbox.enqueue).toHaveBeenCalledWith({
      claim,
      payload: {
        kind: 'failure',
        failure: 'quiz_generation',
        detailsUrl: 'https://review.example',
        safeErrorCode: 'OPENROUTER_TIMEOUT',
      },
    });
  });

  it('atomically finalizes a durable configuration failure', async () => {
    const dependencies = createDependencies();
    const order: string[] = [];
    dependencies.credentials.resolve.mockRejectedValue(
      new OpenRouterCredentialResolutionError('OPENROUTER_CREDENTIAL_MISSING'),
    );
    dependencies.outbox.enqueue.mockImplementation(async () => {
      order.push('enqueue_failure');
      return await Promise.resolve({ kind: 'enqueued' });
    });
    await dependencies.service.dispatchBatch();

    expect(order).toEqual(['enqueue_failure']);
    expect(dependencies.outbox.enqueue).toHaveBeenCalledWith({
      claim,
      payload: {
        kind: 'failure',
        failure: 'configuration',
        detailsUrl: 'https://review.example',
        safeErrorCode: 'OPENROUTER_CREDENTIAL_MISSING',
      },
    });
  });

  it('maps configuration-classified invalid model output to configuration failure', async () => {
    const dependencies = createDependencies();
    dependencies.generator.generate.mockRejectedValue(
      new QuizGenerationError('synthetic invalid output', {
        code: 'OPENROUTER_INVALID_RESPONSE',
        classification: 'configuration',
        retryable: false,
      }),
    );

    await dependencies.service.dispatchBatch();

    expect(dependencies.outbox.enqueue).toHaveBeenCalledWith({
      claim,
      payload: {
        kind: 'failure',
        failure: 'configuration',
        detailsUrl: 'https://review.example',
        safeErrorCode: 'OPENROUTER_INVALID_RESPONSE',
      },
    });
  });

  it('retries a transient outbox persistence failure before completing', async () => {
    const dependencies = createDependencies();
    dependencies.outbox.enqueue.mockRejectedValue(
      new Error('synthetic storage failure'),
    );

    await dependencies.service.dispatchBatch();

    expect(dependencies.jobs.retry).toHaveBeenCalledWith({
      claim,
      retryAfterSeconds: 5,
      safeErrorCode: 'UNEXPECTED_GENERATION_FAILURE',
    });
  });

  it('enqueues a durable failure instead of retrying an exhausted claim', async () => {
    const dependencies = createDependencies();
    const exhausted = { ...backgroundJob, attemptCount: 5, maxAttempts: 5 };
    dependencies.jobs.claimNext
      .mockReset()
      .mockResolvedValueOnce(claimed(exhausted))
      .mockResolvedValue({ kind: 'none_available' });
    dependencies.generator.generate.mockRejectedValue(
      new QuizGenerationError('synthetic timeout', {
        code: 'OPENROUTER_TIMEOUT',
        classification: 'transient',
        retryable: true,
      }),
    );

    await dependencies.service.dispatchBatch();

    expect(dependencies.jobs.retry).not.toHaveBeenCalled();
    expect(dependencies.outbox.enqueue).toHaveBeenCalledWith({
      claim,
      payload: {
        kind: 'failure',
        failure: 'quiz_generation',
        detailsUrl: 'https://review.example',
        safeErrorCode: 'OPENROUTER_TIMEOUT',
      },
    });
  });

  it('immediately finalizes a reclaimed finalize-only claim', async () => {
    const dependencies = createDependencies();
    const exhausted = { ...backgroundJob, attemptCount: 5, maxAttempts: 5 };
    dependencies.jobs.claimNext
      .mockReset()
      .mockResolvedValueOnce({
        ...claimed(exhausted),
        mode: 'finalize_only',
      })
      .mockResolvedValue({ kind: 'none_available' });

    await dependencies.service.dispatchBatch();

    expect(dependencies.contexts.prepare).not.toHaveBeenCalled();
    expect(dependencies.credentials.resolve).not.toHaveBeenCalled();
    expect(dependencies.generator.generate).not.toHaveBeenCalled();
    expect(dependencies.quizzes.persist).not.toHaveBeenCalled();
    expect(dependencies.jobs.retry).not.toHaveBeenCalled();
    expect(dependencies.outbox.enqueue).toHaveBeenCalledWith({
      claim,
      payload: {
        kind: 'failure',
        failure: 'quiz_generation',
        detailsUrl: 'https://review.example',
        safeErrorCode: 'MAX_ATTEMPTS_EXHAUSTED',
      },
    });
  });

  it('publishes an attached READY quiz after a final-attempt crash', async () => {
    const dependencies = createDependencies();
    const exhaustedWithQuiz = {
      ...backgroundJob,
      attemptCount: 5,
      maxAttempts: 5,
      quizId: QUIZ_ID,
    };
    dependencies.jobs.claimNext
      .mockReset()
      .mockResolvedValueOnce({
        ...claimed(exhaustedWithQuiz),
        mode: 'finalize_only',
      })
      .mockResolvedValue({ kind: 'none_available' });
    dependencies.quizzes.loadAttached.mockResolvedValue({
      kind: 'reused',
      job: exhaustedWithQuiz,
      quiz: persistedQuiz,
    });

    await dependencies.service.dispatchBatch();

    expect(dependencies.quizzes.loadAttached).toHaveBeenCalledWith({ claim });
    expect(dependencies.contexts.prepare).not.toHaveBeenCalled();
    expect(dependencies.credentials.resolve).not.toHaveBeenCalled();
    expect(dependencies.generator.generate).not.toHaveBeenCalled();
    expect(dependencies.quizzes.persist).not.toHaveBeenCalled();
    expect(dependencies.outbox.enqueue).toHaveBeenCalledWith({
      claim,
      payload: {
        kind: 'action_required',
        quizId: QUIZ_ID,
        detailsUrl: `https://review.example/q/${PUBLIC_ID}`,
      },
    });
  });

  it('stops without downstream effects when a persistence claim is lost', async () => {
    const dependencies = createDependencies();
    dependencies.quizzes.persist.mockResolvedValue({
      kind: 'claim_lost',
      job: { ...backgroundJob, lockedBy: 'another-worker' },
    });

    await dependencies.service.dispatchBatch();

    expect(dependencies.outbox.enqueue).not.toHaveBeenCalled();
    expect(dependencies.jobs.retry).not.toHaveBeenCalled();
  });

  it('does not complete when the outbox enqueue loses its claim', async () => {
    const dependencies = createDependencies();
    dependencies.outbox.enqueue.mockResolvedValue({ kind: 'claim_lost' });

    await dependencies.service.dispatchBatch();

    expect(dependencies.jobs.retry).not.toHaveBeenCalled();
  });

  it('stops safely while an incompatible prior delivery drains', async () => {
    const dependencies = createDependencies();
    const jobWithQuiz = { ...backgroundJob, quizId: QUIZ_ID };
    dependencies.jobs.claimNext.mockReset();
    dependencies.jobs.claimNext
      .mockResolvedValueOnce(claimed(jobWithQuiz))
      .mockResolvedValue({ kind: 'none_available' });
    dependencies.quizzes.loadAttached.mockResolvedValue({
      kind: 'reused',
      job: jobWithQuiz,
      quiz: persistedQuiz,
    });
    dependencies.outbox.enqueue.mockResolvedValue({
      kind: 'delivery_in_flight',
      retryAt: new Date('2026-08-01T12:00:30.000Z'),
    });

    await expect(dependencies.service.dispatchBatch()).resolves.toBe(1);

    expect(dependencies.outbox.enqueue).toHaveBeenCalledTimes(1);
    expect(dependencies.jobs.retry).not.toHaveBeenCalled();
    expect(dependencies.contexts.prepare).not.toHaveBeenCalled();
    expect(dependencies.generator.generate).not.toHaveBeenCalled();
  });

  it('continues after one claim fails and respects the batch cap', async () => {
    const dependencies = createDependencies();
    const secondJob = {
      ...backgroundJob,
      id: '40000000-0000-4000-8000-000000000004',
      quizId: QUIZ_ID,
    };
    const secondClaim = {
      ...claim,
      jobId: secondJob.id,
      generation: 2,
    };
    dependencies.jobs.claimNext.mockReset();
    dependencies.jobs.claimNext
      .mockResolvedValueOnce(claimed())
      .mockResolvedValueOnce({
        kind: 'claimed',
        mode: 'generate',
        job: secondJob,
        claim: secondClaim,
        context,
      })
      .mockResolvedValue({ kind: 'none_available' });
    dependencies.contexts.prepare.mockRejectedValueOnce(
      new Error('synthetic operational failure'),
    );
    dependencies.quizzes.loadAttached.mockResolvedValue({
      kind: 'reused',
      job: secondJob,
      quiz: persistedQuiz,
    });

    await expect(dependencies.service.dispatchBatch()).resolves.toBe(2);
    expect(dependencies.jobs.retry).toHaveBeenCalledTimes(1);
    expect(dependencies.outbox.enqueue).toHaveBeenCalledWith({
      claim: secondClaim,
      payload: {
        kind: 'action_required',
        quizId: QUIZ_ID,
        detailsUrl: `https://review.example/q/${PUBLIC_ID}`,
      },
    });

    const capped = createDependencies(2);
    capped.jobs.claimNext.mockReset().mockResolvedValue(
      claimed({
        ...backgroundJob,
        quizId: QUIZ_ID,
      }),
    );
    capped.quizzes.loadAttached.mockResolvedValue({
      kind: 'reused',
      job: { ...backgroundJob, quizId: QUIZ_ID },
      quiz: persistedQuiz,
    });

    await expect(capped.service.dispatchBatch()).resolves.toBe(2);
    expect(capped.jobs.claimNext).toHaveBeenCalledTimes(2);
  });
});

describe('quizGenerationRetryDelaySeconds', () => {
  it('bounds exponential delay while honoring safe Retry-After values', () => {
    expect(quizGenerationRetryDelaySeconds(1, null)).toBe(5);
    expect(quizGenerationRetryDelaySeconds(8, null)).toBe(300);
    expect(quizGenerationRetryDelaySeconds(50, 900)).toBe(900);
    expect(quizGenerationRetryDelaySeconds(1, Number.POSITIVE_INFINITY)).toBe(
      5,
    );
    expect(quizGenerationRetryDelaySeconds(1, 200_000)).toBe(86_400);
  });
});
