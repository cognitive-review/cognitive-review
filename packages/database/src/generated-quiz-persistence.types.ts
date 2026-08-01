import type { GenerateQuizJobClaim } from './generate-quiz-jobs.types.js';
import type { BackgroundJob } from './schema/index.js';

export interface GeneratedQuizQuestionOption {
  readonly id: 'A' | 'B' | 'C' | 'D';
  readonly text: string;
}

export interface GeneratedQuizSourceEvidence {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly explanation: string;
}

interface GeneratedQuizQuestionBase {
  readonly prompt: string;
  readonly codeSnippet: string | null;
  readonly gradingRubric: string;
  readonly explanation: string;
  readonly concepts: readonly string[];
  readonly evidence: readonly GeneratedQuizSourceEvidence[];
}

export interface GeneratedSingleChoiceQuestion extends GeneratedQuizQuestionBase {
  readonly type: 'single_choice';
  readonly options: readonly GeneratedQuizQuestionOption[];
  readonly correctOptionId: 'A' | 'B' | 'C' | 'D';
}

interface GeneratedOpenQuestion extends GeneratedQuizQuestionBase {
  readonly expectedConcepts: readonly string[];
  readonly forbiddenClaims: readonly string[];
}

export interface GeneratedCompletionQuestion extends GeneratedOpenQuestion {
  readonly type: 'completion';
}

export interface GeneratedShortAnswerQuestion extends GeneratedOpenQuestion {
  readonly type: 'short_answer';
}

export type GeneratedQuizQuestion =
  | GeneratedSingleChoiceQuestion
  | GeneratedCompletionQuestion
  | GeneratedShortAnswerQuestion;

export interface GeneratedQuizInput {
  readonly version: 1;
  readonly questions: readonly GeneratedQuizQuestion[];
}

export interface PersistGeneratedQuizInput {
  readonly claim: GenerateQuizJobClaim;
  readonly model: string;
  readonly passingScore: number;
  readonly quiz: GeneratedQuizInput;
}

export interface LoadAttachedGeneratedQuizInput {
  readonly claim: GenerateQuizJobClaim;
}

export interface PersistedQuizReference {
  readonly id: string;
  readonly publicId: string;
  readonly questionCount: number;
  readonly passingScore: number;
  readonly model: string;
}

interface GeneratedQuizAttachedOutcome {
  readonly job: BackgroundJob;
  readonly quiz: PersistedQuizReference;
}

export type PersistGeneratedQuizOutcome =
  | ({ readonly kind: 'persisted' } & GeneratedQuizAttachedOutcome)
  | ({ readonly kind: 'reused' } & GeneratedQuizAttachedOutcome)
  | { readonly kind: 'superseded'; readonly job: BackgroundJob }
  | { readonly kind: 'claim_lost'; readonly job: BackgroundJob };

export type LoadAttachedGeneratedQuizOutcome =
  | ({ readonly kind: 'reused' } & GeneratedQuizAttachedOutcome)
  | { readonly kind: 'not_attached'; readonly job: BackgroundJob }
  | { readonly kind: 'superseded'; readonly job: BackgroundJob }
  | { readonly kind: 'claim_lost'; readonly job: BackgroundJob };

export interface GeneratedQuizPersistence {
  /**
   * Treats generated content as untrusted and validates it before opening a
   * transaction. The quiz and every question are committed atomically.
   */
  persist(value: unknown): Promise<PersistGeneratedQuizOutcome>;

  /**
   * Lets a worker skip generation when a recurrent exact-head job already has
   * an immutable READY quiz attached.
   */
  loadAttached(value: unknown): Promise<LoadAttachedGeneratedQuizOutcome>;
}

export type GeneratedQuizPersistenceErrorCode =
  'INVALID_INPUT' | 'JOB_NOT_FOUND' | 'QUIZ_CONFLICT' | 'PERSISTENCE_CONFLICT';

export interface GeneratedQuizValidationIssue {
  readonly path: string;
  readonly message: string;
}

export class GeneratedQuizPersistenceError extends Error {
  readonly code: GeneratedQuizPersistenceErrorCode;
  readonly issues: readonly GeneratedQuizValidationIssue[];

  constructor(
    code: GeneratedQuizPersistenceErrorCode,
    message: string,
    issues: readonly GeneratedQuizValidationIssue[] = [],
  ) {
    super(message);
    this.name = 'GeneratedQuizPersistenceError';
    this.code = code;
    this.issues = issues;
  }
}
