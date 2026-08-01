import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigurationError } from '@cognitive-review/config';
import {
  GeneratedQuizPersistenceError,
  type PersistedQuizReference,
} from '@cognitive-review/database';
import { GitHubProviderError } from '@cognitive-review/github';
import {
  QuizGenerationError,
  type GeneratedQuiz,
} from '@cognitive-review/quiz-engine';
import { RepositoryAnalysisError } from '@cognitive-review/repository-analysis';

import { OpenRouterCredentialResolutionError } from './openrouter-credential.service';
import {
  GENERATED_QUIZ_PERSISTENCE,
  QUIZ_GENERATION_CHECK_RUN_OUTBOX,
  QUIZ_GENERATION_CONTEXT_PREPARER,
  QUIZ_GENERATION_CREDENTIAL_PROVIDER,
  QUIZ_GENERATION_DISPATCHER_OPTIONS,
  QUIZ_GENERATION_JOB_PERSISTENCE,
  QUIZ_GENERATOR,
  type ClaimedQuizGenerationWork,
  type QuizGenerationBatchDispatcher,
  type EnqueueQuizGenerationCheckRunOutcome,
  type QuizGenerationCheckRunOutboxPort,
  type QuizGenerationContextPreparerPort,
  type QuizGenerationCredentialProviderPort,
  type QuizGenerationDispatcherOptions,
  type QuizGenerationGeneratorPort,
  type QuizGenerationJobPersistencePort,
  type QuizGenerationPersistencePort,
} from './quiz-generation-dispatcher.ports';

const BASE_RETRY_DELAY_SECONDS = 5;
const MAX_EXPONENTIAL_RETRY_DELAY_SECONDS = 5 * 60;
const MAX_PROVIDER_RETRY_DELAY_SECONDS = 24 * 60 * 60;
const ATTACHED_QUIZ_UNAVAILABLE_ERROR_CODE = 'ATTACHED_QUIZ_UNAVAILABLE';
const MAX_ATTEMPTS_ERROR_CODE = 'MAX_ATTEMPTS_EXHAUSTED';
const NO_QUIZZABLE_SOURCE_ERROR_CODE = 'NO_QUIZZABLE_SOURCE';
const UNEXPECTED_GENERATION_ERROR_CODE = 'UNEXPECTED_GENERATION_FAILURE';

type DispatchStage =
  | 'claim'
  | 'load_quiz'
  | 'prepare_context'
  | 'resolve_credential'
  | 'generate_quiz'
  | 'persist_quiz'
  | 'enqueue_check_run'
  | 'persist_outcome';

interface ClassifiedFailure {
  readonly disposition: 'retry' | 'terminal';
  readonly safeErrorCode: string;
  readonly retryAfterSeconds: number | null;
  readonly githubFailure: 'configuration' | 'quiz_generation';
}

class QuizGenerationDispatcherError extends Error {
  constructor(
    readonly safeErrorCode: string,
    readonly disposition: 'retry' | 'terminal',
    readonly githubFailure: 'configuration' | 'quiz_generation',
  ) {
    super('Quiz generation dispatch could not continue');
    this.name = 'QuizGenerationDispatcherError';
  }
}

export function quizGenerationRetryDelaySeconds(
  generation: number,
  providerRetryAfterSeconds: number | null,
): number {
  const exponent = Math.max(0, Math.min(generation - 1, 30));
  const exponentialDelay = Math.min(
    BASE_RETRY_DELAY_SECONDS * 2 ** exponent,
    MAX_EXPONENTIAL_RETRY_DELAY_SECONDS,
  );

  const providerDelay =
    providerRetryAfterSeconds === null ||
    !Number.isFinite(providerRetryAfterSeconds)
      ? 0
      : Math.min(
          Math.max(0, Math.ceil(providerRetryAfterSeconds)),
          MAX_PROVIDER_RETRY_DELAY_SECONDS,
        );

  return Math.max(providerDelay, exponentialDelay);
}

function quizUrl(applicationUrl: string, publicId: string): string {
  const base = applicationUrl.endsWith('/')
    ? applicationUrl
    : `${applicationUrl}/`;
  return new URL(`q/${encodeURIComponent(publicId)}`, base).toString();
}

function classifyFailure(error: unknown): ClassifiedFailure {
  if (error instanceof QuizGenerationDispatcherError) {
    return {
      disposition: error.disposition,
      safeErrorCode: error.safeErrorCode,
      retryAfterSeconds: null,
      githubFailure: error.githubFailure,
    };
  }

  if (error instanceof OpenRouterCredentialResolutionError) {
    return {
      disposition: 'terminal',
      safeErrorCode: error.code,
      retryAfterSeconds: null,
      githubFailure: 'configuration',
    };
  }

  if (error instanceof ConfigurationError) {
    return {
      disposition: 'terminal',
      safeErrorCode: error.code,
      retryAfterSeconds: null,
      githubFailure: 'configuration',
    };
  }

  if (error instanceof QuizGenerationError) {
    return {
      disposition: error.retryable ? 'retry' : 'terminal',
      safeErrorCode: error.code,
      retryAfterSeconds: error.retryAfterSeconds ?? null,
      githubFailure:
        error.classification === 'configuration'
          ? 'configuration'
          : 'quiz_generation',
    };
  }

  if (error instanceof GitHubProviderError) {
    return {
      disposition: error.retryable ? 'retry' : 'terminal',
      safeErrorCode: `GITHUB_${error.code}`,
      retryAfterSeconds: error.retryAfterSeconds,
      githubFailure: 'quiz_generation',
    };
  }

  if (error instanceof RepositoryAnalysisError) {
    const retryable =
      error.code === 'CONTENT_FETCH_FAILED' ||
      error.code === 'INVALID_CONTENT_RESPONSE';
    return {
      disposition: retryable ? 'retry' : 'terminal',
      safeErrorCode: error.code,
      retryAfterSeconds: null,
      githubFailure:
        error.code === 'INVALID_REPOSITORY_CONFIG' ||
        error.code === 'REPOSITORY_CONFIG_UNAVAILABLE' ||
        error.code === 'PR_TOO_LARGE'
          ? 'configuration'
          : 'quiz_generation',
    };
  }

  if (error instanceof GeneratedQuizPersistenceError) {
    return {
      disposition: error.code === 'PERSISTENCE_CONFLICT' ? 'retry' : 'terminal',
      safeErrorCode: error.code,
      retryAfterSeconds: null,
      githubFailure: 'quiz_generation',
    };
  }

  return {
    disposition: 'retry',
    safeErrorCode: UNEXPECTED_GENERATION_ERROR_CODE,
    retryAfterSeconds: null,
    githubFailure: 'quiz_generation',
  };
}

@Injectable()
export class QuizGenerationDispatcherService implements QuizGenerationBatchDispatcher {
  private readonly logger = new Logger(QuizGenerationDispatcherService.name);

  constructor(
    @Inject(QUIZ_GENERATION_JOB_PERSISTENCE)
    private readonly jobs: QuizGenerationJobPersistencePort,
    @Inject(GENERATED_QUIZ_PERSISTENCE)
    private readonly quizzes: QuizGenerationPersistencePort,
    @Inject(QUIZ_GENERATION_CONTEXT_PREPARER)
    private readonly contexts: QuizGenerationContextPreparerPort,
    @Inject(QUIZ_GENERATION_CREDENTIAL_PROVIDER)
    private readonly credentials: QuizGenerationCredentialProviderPort,
    @Inject(QUIZ_GENERATOR)
    private readonly generator: QuizGenerationGeneratorPort,
    @Inject(QUIZ_GENERATION_CHECK_RUN_OUTBOX)
    private readonly checkRunOutbox: QuizGenerationCheckRunOutboxPort,
    @Inject(QUIZ_GENERATION_DISPATCHER_OPTIONS)
    private readonly options: QuizGenerationDispatcherOptions,
  ) {}

  async dispatchBatch(): Promise<number> {
    let claimedCount = 0;

    while (claimedCount < this.options.maxBatchSize) {
      let next: Awaited<
        ReturnType<QuizGenerationJobPersistencePort['claimNext']>
      >;
      try {
        next = await this.jobs.claimNext({
          claimantId: this.options.claimantId,
          leaseDurationSeconds: this.options.leaseDurationSeconds,
        });
      } catch {
        this.logOperationalFailure('claim', null);
        return claimedCount;
      }

      if (next.kind === 'none_available') {
        return claimedCount;
      }

      claimedCount += 1;
      const work: ClaimedQuizGenerationWork = next;
      try {
        await this.dispatchClaim(work);
      } catch {
        // The lease will be reclaimable. A single broken claim must not stop
        // the remaining independently fenced work in this batch.
        this.logOperationalFailure('persist_outcome', work.job.id);
      }
    }

    return claimedCount;
  }

  private async dispatchClaim(work: ClaimedQuizGenerationWork): Promise<void> {
    let stage: DispatchStage = 'load_quiz';

    try {
      let quiz: PersistedQuizReference;

      if (work.job.quizId !== null) {
        const attached = await this.quizzes.loadAttached({ claim: work.claim });
        if (attached.kind === 'claim_lost' || attached.kind === 'superseded') {
          this.logOutcome(work.job.id, stage, null, attached.kind);
          return;
        }
        if (attached.kind === 'not_attached') {
          throw new QuizGenerationDispatcherError(
            ATTACHED_QUIZ_UNAVAILABLE_ERROR_CODE,
            'terminal',
            'quiz_generation',
          );
        }
        quiz = attached.quiz;
      } else {
        if (work.mode === 'finalize_only') {
          await this.deliverTerminalFailure(work, {
            disposition: 'terminal',
            safeErrorCode: MAX_ATTEMPTS_ERROR_CODE,
            retryAfterSeconds: null,
            githubFailure: 'quiz_generation',
          });
          return;
        }

        stage = 'prepare_context';
        const prepared = await this.contexts.prepare({ job: work.context });
        if (prepared.kind === 'superseded') {
          await this.supersede(work, prepared.reason);
          return;
        }
        const hasQuizzableSource = prepared.context.files.some(
          (file) =>
            file.source.kind === 'text' &&
            file.source.content.trim().length > 0,
        );
        if (!hasQuizzableSource) {
          throw new QuizGenerationDispatcherError(
            NO_QUIZZABLE_SOURCE_ERROR_CODE,
            'terminal',
            'quiz_generation',
          );
        }

        stage = 'resolve_credential';
        const apiKey = await this.credentials.resolve(
          work.context.installationId,
        );

        stage = 'generate_quiz';
        const generated = await this.generator.generate({
          apiKey,
          context: prepared.context,
        });

        stage = 'persist_quiz';
        const persistedQuiz = await this.persistGeneratedQuiz(
          work,
          generated,
          prepared.context.configuration.ai.model,
          prepared.context.configuration.quiz.passing_score,
        );
        if (persistedQuiz === null) {
          return;
        }
        quiz = persistedQuiz;
      }

      stage = 'enqueue_check_run';
      await this.enqueueQuiz(work, quiz);
    } catch (error: unknown) {
      await this.handleFailure(work, stage, classifyFailure(error));
    }
  }

  private async persistGeneratedQuiz(
    work: ClaimedQuizGenerationWork,
    generated: GeneratedQuiz,
    model: string,
    passingScore: number,
  ): Promise<PersistedQuizReference | null> {
    const outcome = await this.quizzes.persist({
      claim: work.claim,
      model,
      passingScore,
      quiz: generated,
    });
    if (outcome.kind === 'claim_lost' || outcome.kind === 'superseded') {
      this.logOutcome(work.job.id, 'persist_quiz', null, outcome.kind);
      return null;
    }
    return outcome.quiz;
  }

  private async enqueueQuiz(
    work: ClaimedQuizGenerationWork,
    quiz: PersistedQuizReference,
  ): Promise<void> {
    const detailsUrl = quizUrl(this.options.applicationUrl, quiz.publicId);
    const enqueued = await this.checkRunOutbox.enqueue({
      claim: work.claim,
      payload: {
        kind: 'action_required',
        quizId: quiz.id,
        detailsUrl,
      },
    });
    if (this.stopForEnqueueOutcome(work, enqueued)) {
      return;
    }

    this.logOutcome(work.job.id, 'enqueue_check_run', null, enqueued.kind);
  }

  private async handleFailure(
    work: ClaimedQuizGenerationWork,
    stage: DispatchStage,
    failure: ClassifiedFailure,
  ): Promise<void> {
    if (failure.disposition === 'retry') {
      await this.retry(
        work,
        stage,
        failure.safeErrorCode,
        failure.retryAfterSeconds,
      );
      return;
    }

    await this.deliverTerminalFailure(work, failure);
  }

  private async deliverTerminalFailure(
    work: ClaimedQuizGenerationWork,
    failure: ClassifiedFailure,
  ): Promise<void> {
    const detailsUrl = this.options.applicationUrl;
    const enqueued = await this.checkRunOutbox.enqueue({
      claim: work.claim,
      payload: {
        kind: 'failure',
        failure: failure.githubFailure,
        detailsUrl,
        safeErrorCode: failure.safeErrorCode,
      },
    });
    if (this.stopForEnqueueOutcome(work, enqueued)) {
      return;
    }

    this.logOutcome(
      work.job.id,
      'enqueue_check_run',
      failure.safeErrorCode,
      enqueued.kind,
    );
  }

  private async supersede(
    work: ClaimedQuizGenerationWork,
    reason: 'stale_target' | 'pull_request_closed',
  ): Promise<void> {
    const safeErrorCode =
      reason === 'stale_target'
        ? 'GITHUB_TARGET_STALE'
        : 'GITHUB_PULL_REQUEST_CLOSED';
    const outcome = await this.jobs.supersede({
      claim: work.claim,
      safeErrorCode,
    });
    this.logOutcome(
      work.job.id,
      'persist_outcome',
      safeErrorCode,
      outcome.kind,
    );
  }

  private async retry(
    work: ClaimedQuizGenerationWork,
    stage: DispatchStage,
    safeErrorCode: string,
    providerRetryAfterSeconds: number | null,
  ): Promise<void> {
    if (work.job.attemptCount >= work.job.maxAttempts) {
      await this.deliverTerminalFailure(work, {
        disposition: 'terminal',
        safeErrorCode,
        retryAfterSeconds: providerRetryAfterSeconds,
        githubFailure: 'quiz_generation',
      });
      return;
    }

    const retryAfterSeconds = quizGenerationRetryDelaySeconds(
      work.claim.generation,
      providerRetryAfterSeconds,
    );
    const outcome = await this.jobs.retry({
      claim: work.claim,
      retryAfterSeconds,
      safeErrorCode,
    });
    if (outcome.kind === 'finalize_required') {
      await this.deliverTerminalFailure(work, {
        disposition: 'terminal',
        safeErrorCode,
        retryAfterSeconds: providerRetryAfterSeconds,
        githubFailure: 'quiz_generation',
      });
      return;
    }
    this.logOutcome(
      work.job.id,
      stage,
      safeErrorCode,
      outcome.kind,
      retryAfterSeconds,
    );
  }

  private stopForEnqueueOutcome(
    work: ClaimedQuizGenerationWork,
    outcome: EnqueueQuizGenerationCheckRunOutcome,
  ): outcome is Extract<
    EnqueueQuizGenerationCheckRunOutcome,
    {
      readonly kind: 'claim_lost' | 'delivery_in_flight' | 'superseded';
    }
  > {
    if (
      outcome.kind !== 'claim_lost' &&
      outcome.kind !== 'delivery_in_flight' &&
      outcome.kind !== 'superseded'
    ) {
      return false;
    }
    this.logOutcome(work.job.id, 'enqueue_check_run', null, outcome.kind);
    return true;
  }

  private logOutcome(
    jobId: string,
    stage: DispatchStage,
    safeErrorCode: string | null,
    outcome: string,
    retryAfterSeconds?: number,
  ): void {
    const metadata = {
      event: 'quiz.generation.dispatch.outcome',
      jobId,
      stage,
      outcome,
      ...(safeErrorCode === null ? {} : { safeErrorCode }),
      ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    };

    if (outcome === 'enqueued' || outcome === 'already_enqueued') {
      this.logger.log('Quiz generation dispatch outcome recorded', metadata);
      return;
    }
    this.logger.warn('Quiz generation dispatch outcome recorded', metadata);
  }

  private logOperationalFailure(
    stage: 'claim' | 'persist_outcome',
    jobId: string | null,
  ): void {
    this.logger.error('Quiz generation dispatcher persistence failed', {
      event: 'quiz.generation.dispatch.persistence_failed',
      stage,
      ...(jobId === null ? {} : { jobId }),
    });
  }
}
