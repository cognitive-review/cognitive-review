import type {
  GenerateQuizJobClaim,
  GenerateQuizJobContext,
  GeneratedQuizPersistence,
  ClaimNextGenerateQuizJobOutcome,
  RetryGenerateQuizJobOutcome,
} from '@cognitive-review/database';
import type { QuizGenerator } from '@cognitive-review/quiz-engine';

import type { QuizGenerationCredentialProvider } from './openrouter-credential.ports';
import type {
  PrepareQuizGenerationContextInput,
  PrepareQuizGenerationContextOutcome,
} from './quiz-generation-context.ports';

export const QUIZ_GENERATION_BATCH_DISPATCHER = Symbol(
  'QUIZ_GENERATION_BATCH_DISPATCHER',
);
export const QUIZ_GENERATION_DISPATCHER_OPTIONS = Symbol(
  'QUIZ_GENERATION_DISPATCHER_OPTIONS',
);
export const QUIZ_GENERATION_JOB_PERSISTENCE = Symbol(
  'QUIZ_GENERATION_JOB_PERSISTENCE',
);
export const GENERATED_QUIZ_PERSISTENCE = Symbol('GENERATED_QUIZ_PERSISTENCE');
export const QUIZ_GENERATOR = Symbol('QUIZ_GENERATOR');
export const QUIZ_GENERATION_CONTEXT_PREPARER = Symbol(
  'QUIZ_GENERATION_CONTEXT_PREPARER',
);
export const QUIZ_GENERATION_CREDENTIAL_PROVIDER = Symbol(
  'QUIZ_GENERATION_CREDENTIAL_PROVIDER',
);
export const QUIZ_GENERATION_CHECK_RUN_OUTBOX = Symbol(
  'QUIZ_GENERATION_CHECK_RUN_OUTBOX',
);

export interface QuizGenerationDispatcherOptions {
  readonly claimantId: string;
  readonly applicationUrl: string;
  readonly leaseDurationSeconds: number;
  readonly maxBatchSize: number;
  readonly pollIntervalMs: number;
}

export interface QuizGenerationBatchDispatcher {
  dispatchBatch(): Promise<number>;
}

export type SupersedeGenerateQuizJobOutcome =
  { readonly kind: 'superseded' } | { readonly kind: 'claim_lost' };

export interface QuizGenerationJobPersistencePort {
  claimNext(input: {
    readonly claimantId: string;
    readonly leaseDurationSeconds: number;
  }): Promise<ClaimNextGenerateQuizJobOutcome>;

  retry(input: {
    readonly claim: GenerateQuizJobClaim;
    readonly retryAfterSeconds: number;
    readonly safeErrorCode: string;
  }): Promise<RetryGenerateQuizJobOutcome>;

  supersede(input: {
    readonly claim: GenerateQuizJobClaim;
    readonly safeErrorCode: string;
  }): Promise<SupersedeGenerateQuizJobOutcome>;
}

export type QuizGenerationPersistencePort = GeneratedQuizPersistence;
export type QuizGenerationGeneratorPort = QuizGenerator;
export type QuizGenerationCredentialProviderPort =
  QuizGenerationCredentialProvider;

export interface QuizGenerationContextPreparerPort {
  prepare(
    input: PrepareQuizGenerationContextInput,
  ): Promise<PrepareQuizGenerationContextOutcome>;
}

export type QuizGenerationCheckRunOutboxPayload =
  | {
      readonly kind: 'action_required';
      readonly quizId: string;
      readonly detailsUrl: string;
    }
  | {
      readonly kind: 'failure';
      readonly failure: 'configuration' | 'quiz_generation';
      readonly detailsUrl: string;
      readonly safeErrorCode: string;
    };

export type EnqueueQuizGenerationCheckRunOutcome =
  | { readonly kind: 'enqueued' | 'already_enqueued' }
  | { readonly kind: 'delivery_in_flight'; readonly retryAt: Date }
  | { readonly kind: 'superseded' }
  | { readonly kind: 'claim_lost' };

export interface QuizGenerationCheckRunOutboxPort {
  enqueue(input: {
    readonly claim: GenerateQuizJobClaim;
    readonly payload: QuizGenerationCheckRunOutboxPayload;
  }): Promise<EnqueueQuizGenerationCheckRunOutcome>;
}

export interface ClaimedQuizGenerationWork {
  readonly mode: Extract<
    ClaimNextGenerateQuizJobOutcome,
    { readonly kind: 'claimed' }
  >['mode'];
  readonly job: Extract<
    ClaimNextGenerateQuizJobOutcome,
    { readonly kind: 'claimed' }
  >['job'];
  readonly claim: GenerateQuizJobClaim;
  readonly context: GenerateQuizJobContext;
}
