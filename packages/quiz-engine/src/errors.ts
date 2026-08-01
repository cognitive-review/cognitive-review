import type {
  QuizGenerationErrorClassification,
  QuizGenerationErrorCode,
} from './types';

export interface QuizGenerationErrorOptions {
  readonly code: QuizGenerationErrorCode;
  readonly classification: QuizGenerationErrorClassification;
  readonly retryable: boolean;
  readonly retryAfterSeconds?: number;
}

export class QuizGenerationError extends Error {
  readonly code: QuizGenerationErrorCode;
  readonly classification: QuizGenerationErrorClassification;
  readonly retryable: boolean;
  readonly retryAfterSeconds?: number;

  constructor(message: string, options: QuizGenerationErrorOptions) {
    super(message);
    this.name = 'QuizGenerationError';
    this.code = options.code;
    this.classification = options.classification;
    this.retryable = options.retryable;
    if (options.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }

  toJSON(): Readonly<{
    name: 'QuizGenerationError';
    message: string;
    code: QuizGenerationErrorCode;
    classification: QuizGenerationErrorClassification;
    retryable: boolean;
    retryAfterSeconds?: number;
  }> {
    return Object.freeze({
      name: 'QuizGenerationError',
      message: this.message,
      code: this.code,
      classification: this.classification,
      retryable: this.retryable,
      ...(this.retryAfterSeconds === undefined
        ? {}
        : { retryAfterSeconds: this.retryAfterSeconds }),
    });
  }
}
