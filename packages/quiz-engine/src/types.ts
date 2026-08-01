import type { RepositoryAnalysisContext } from '@cognitive-review/repository-analysis';

export type GeneratedQuizQuestionType =
  'single_choice' | 'completion' | 'short_answer';

export type GeneratedQuizOptionId = 'A' | 'B' | 'C' | 'D';

export interface GeneratedQuizOption {
  readonly id: GeneratedQuizOptionId;
  readonly text: string;
}

export interface GeneratedQuizEvidence {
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
  readonly evidence: readonly GeneratedQuizEvidence[];
}

export interface GeneratedSingleChoiceQuestion extends GeneratedQuizQuestionBase {
  readonly type: 'single_choice';
  readonly options: readonly GeneratedQuizOption[];
  readonly correctOptionId: GeneratedQuizOptionId;
}

interface GeneratedOpenAnswerQuestionBase extends GeneratedQuizQuestionBase {
  readonly expectedConcepts: readonly string[];
  readonly forbiddenClaims: readonly string[];
}

export interface GeneratedCompletionQuestion extends GeneratedOpenAnswerQuestionBase {
  readonly type: 'completion';
}

export interface GeneratedShortAnswerQuestion extends GeneratedOpenAnswerQuestionBase {
  readonly type: 'short_answer';
}

export type GeneratedQuizQuestion =
  | GeneratedSingleChoiceQuestion
  | GeneratedCompletionQuestion
  | GeneratedShortAnswerQuestion;

export interface GeneratedQuiz {
  readonly version: 1;
  readonly questions: readonly GeneratedQuizQuestion[];
}

export interface GenerateQuizRequest {
  readonly apiKey: string;
  readonly context: RepositoryAnalysisContext;
}

export interface QuizGenerator {
  generate(request: GenerateQuizRequest): Promise<GeneratedQuiz>;
}

export type QuizGenerationErrorClassification = 'configuration' | 'transient';

export type QuizGenerationErrorCode =
  | 'INVALID_GENERATION_INPUT'
  | 'OPENROUTER_AUTHENTICATION_FAILED'
  | 'OPENROUTER_INSUFFICIENT_CREDITS'
  | 'OPENROUTER_FORBIDDEN'
  | 'OPENROUTER_MODEL_CONFIGURATION_ERROR'
  | 'OPENROUTER_RATE_LIMITED'
  | 'OPENROUTER_UNAVAILABLE'
  | 'OPENROUTER_TIMEOUT'
  | 'OPENROUTER_INVALID_RESPONSE'
  | 'OPENROUTER_RESPONSE_TOO_LARGE';
