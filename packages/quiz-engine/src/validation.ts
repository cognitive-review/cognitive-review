import type { RepositoryAnalysisContext } from '@cognitive-review/repository-analysis';
import { z } from 'zod';

import { QuizGenerationError } from './errors';
import type {
  GenerateQuizRequest,
  GeneratedCompletionQuestion,
  GeneratedQuiz,
  GeneratedQuizEvidence,
  GeneratedQuizOption,
  GeneratedQuizQuestion,
  GeneratedShortAnswerQuestion,
  GeneratedSingleChoiceQuestion,
} from './types';

const nonEmptyText = (maximum: number) => z.string().trim().min(1).max(maximum);
const nonNegativeSafeInteger = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER);
const positiveSafeInteger = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER);
const shaSchema = z.string().regex(/^[0-9a-f]{40}$/u);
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
const fileChangeTypeSchema = z.enum([
  'added',
  'modified',
  'removed',
  'renamed',
  'copied',
  'changed',
  'unchanged',
]);
const unavailableReasonSchema = z.enum([
  'forbidden',
  'not_found',
  'too_large',
  'transient',
  'unknown',
]);

const changedFileDescriptorSchema = z.strictObject({
  path: repositoryPathSchema,
  previousPath: repositoryPathSchema.nullable(),
  changeType: fileChangeTypeSchema,
  additions: nonNegativeSafeInteger,
  deletions: nonNegativeSafeInteger,
  changes: nonNegativeSafeInteger,
  isBinary: z.boolean(),
});

const fileSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('text'),
    ref: shaSchema,
    content: z.string(),
    originalCharacters: nonNegativeSafeInteger,
    includedCharacters: nonNegativeSafeInteger,
    truncated: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('binary'),
    ref: shaSchema,
    detectedBy: z.enum(['descriptor', 'content_fetch']),
  }),
  z.strictObject({
    kind: z.literal('removed'),
    ref: shaSchema,
  }),
  z.strictObject({
    kind: z.literal('unavailable'),
    ref: shaSchema,
    reason: unavailableReasonSchema,
  }),
]);

const repositoryAnalysisContextSchema = z
  .strictObject({
    version: z.literal(1),
    pullRequest: z.strictObject({
      owner: nonEmptyText(100),
      repository: nonEmptyText(100),
      number: positiveSafeInteger,
      title: z.string().max(10_000),
      description: z.string().max(1_000_000).nullable(),
      baseSha: shaSchema,
      headSha: shaSchema,
    }),
    configuration: z.strictObject({
      version: z.literal(1),
      ai: z.strictObject({ model: nonEmptyText(255) }),
      quiz: z.strictObject({
        questions: z.number().int().min(4).max(10),
        passing_score: z.number().int().min(1).max(100),
      }),
    }),
    limits: z.strictObject({
      maxDiffCharacters: positiveSafeInteger,
      maxFiles: positiveSafeInteger,
      maxTotalSourceCharacters: positiveSafeInteger,
    }),
    overflowStrategy: z.enum(['error', 'truncate']),
    diff: z.strictObject({
      text: z.string(),
      originalCharacters: nonNegativeSafeInteger,
      includedCharacters: nonNegativeSafeInteger,
      truncated: z.boolean(),
    }),
    files: z.array(
      z.strictObject({
        descriptor: changedFileDescriptorSchema,
        source: fileSourceSchema,
      }),
    ),
    omittedFiles: z.array(
      z.strictObject({
        descriptor: changedFileDescriptorSchema,
        reason: z.literal('file_limit'),
      }),
    ),
    selection: z.strictObject({
      originalFileCount: nonNegativeSafeInteger,
      selectedFileCount: nonNegativeSafeInteger,
      omittedFileCount: nonNegativeSafeInteger,
      filesTruncated: z.boolean(),
      originalSourceCharacters: nonNegativeSafeInteger,
      includedSourceCharacters: nonNegativeSafeInteger,
      sourceTruncated: z.boolean(),
    }),
  })
  .superRefine((value, refinement) => {
    if (
      value.diff.includedCharacters !== value.diff.text.length ||
      value.diff.includedCharacters > value.diff.originalCharacters
    ) {
      refinement.addIssue({
        code: 'custom',
        path: ['diff'],
        message: 'diff bounds are inconsistent',
      });
    }

    const paths = new Set<string>();
    value.files.forEach((file, index) => {
      if (paths.has(file.descriptor.path)) {
        refinement.addIssue({
          code: 'custom',
          path: ['files', index, 'descriptor', 'path'],
          message: 'loaded file paths must be unique',
        });
      }
      paths.add(file.descriptor.path);

      if (
        file.source.kind === 'text' &&
        (file.source.ref !==
          (file.descriptor.changeType === 'removed'
            ? value.pullRequest.baseSha
            : value.pullRequest.headSha) ||
          file.source.includedCharacters !== file.source.content.length ||
          file.source.includedCharacters > file.source.originalCharacters)
      ) {
        refinement.addIssue({
          code: 'custom',
          path: ['files', index, 'source'],
          message: 'loaded text source bounds or ref are inconsistent',
        });
      }
    });
  });

const generationRequestSchema = z.strictObject({
  apiKey: z
    .string()
    .min(1)
    .max(4_096)
    .refine((value) => value.trim().length > 0),
  context: repositoryAnalysisContextSchema,
});

const generatedOptionSchema = z.strictObject({
  id: z.enum(['A', 'B', 'C', 'D']),
  text: nonEmptyText(10_000),
});

const generatedEvidenceSchema = z.strictObject({
  path: repositoryPathSchema,
  startLine: positiveSafeInteger,
  endLine: positiveSafeInteger,
  explanation: nonEmptyText(20_000),
});

const commonQuestionShape = {
  prompt: nonEmptyText(20_000),
  codeSnippet: nonEmptyText(50_000).nullable(),
  gradingRubric: nonEmptyText(20_000),
  explanation: nonEmptyText(20_000),
  concepts: z.array(nonEmptyText(1_000)).min(1).max(50),
  evidence: z.array(generatedEvidenceSchema).min(1).max(50),
};

const singleChoiceQuestionSchema = z.strictObject({
  type: z.literal('single_choice'),
  ...commonQuestionShape,
  options: z.array(generatedOptionSchema).length(4),
  correctOptionId: z.enum(['A', 'B', 'C', 'D']),
});

const openAnswerQuestionShape = {
  ...commonQuestionShape,
  expectedConcepts: z.array(nonEmptyText(2_000)).min(1).max(50),
  forbiddenClaims: z.array(nonEmptyText(2_000)).max(50),
};

const completionQuestionSchema = z.strictObject({
  type: z.literal('completion'),
  ...openAnswerQuestionShape,
});

const shortAnswerQuestionSchema = z.strictObject({
  type: z.literal('short_answer'),
  ...openAnswerQuestionShape,
});

const generatedQuestionSchema = z.discriminatedUnion('type', [
  singleChoiceQuestionSchema,
  completionQuestionSchema,
  shortAnswerQuestionSchema,
]);

const generatedQuizSchema = z.strictObject({
  version: z.literal(1),
  questions: z.array(generatedQuestionSchema).min(4).max(10),
});

type ParsedGeneratedQuiz = z.infer<typeof generatedQuizSchema>;
type ParsedGeneratedQuestion = z.infer<typeof generatedQuestionSchema>;

function invalidGenerationInput(): never {
  throw new QuizGenerationError('Quiz generation input is invalid', {
    code: 'INVALID_GENERATION_INPUT',
    classification: 'configuration',
    retryable: false,
  });
}

function invalidProviderResponse(): never {
  throw new QuizGenerationError(
    'OpenRouter returned an invalid structured quiz',
    {
      code: 'OPENROUTER_INVALID_RESPONSE',
      classification: 'configuration',
      retryable: false,
    },
  );
}

export function parseGenerateQuizRequest(
  request: unknown,
): GenerateQuizRequest {
  const parsed = generationRequestSchema.safeParse(request);
  if (!parsed.success) {
    invalidGenerationInput();
  }
  return parsed.data;
}

function lineCount(content: string): number {
  if (content.length === 0) {
    return 0;
  }
  return content.split(/\r\n|\r|\n/u).length;
}

function hasValidComposition(
  questions: readonly ParsedGeneratedQuestion[],
): boolean {
  let singleChoiceCount = 0;
  let completionCount = 0;
  let shortAnswerCount = 0;

  for (const question of questions) {
    switch (question.type) {
      case 'single_choice':
        singleChoiceCount += 1;
        break;
      case 'completion':
        completionCount += 1;
        break;
      case 'short_answer':
        shortAnswerCount += 1;
        break;
    }
  }

  return (
    singleChoiceCount >= 2 && completionCount >= 1 && shortAnswerCount >= 1
  );
}

function hasValidOptions(question: ParsedGeneratedQuestion): boolean {
  if (question.type !== 'single_choice') {
    return true;
  }
  const optionIds = new Set(question.options.map((option) => option.id));
  return (
    optionIds.size === 4 &&
    optionIds.has('A') &&
    optionIds.has('B') &&
    optionIds.has('C') &&
    optionIds.has('D') &&
    optionIds.has(question.correctOptionId)
  );
}

function hasValidEvidence(
  question: ParsedGeneratedQuestion,
  loadedTextLineCounts: ReadonlyMap<string, number>,
): boolean {
  return question.evidence.every((evidence) => {
    const availableLines = loadedTextLineCounts.get(evidence.path);
    return (
      availableLines !== undefined &&
      evidence.startLine <= evidence.endLine &&
      evidence.endLine <= availableLines
    );
  });
}

function validateQuizSemantics(
  quiz: ParsedGeneratedQuiz,
  context: RepositoryAnalysisContext,
): void {
  if (
    quiz.questions.length !== context.configuration.quiz.questions ||
    !hasValidComposition(quiz.questions)
  ) {
    invalidProviderResponse();
  }

  const loadedTextLineCounts = new Map<string, number>();
  for (const file of context.files) {
    if (file.source.kind === 'text') {
      loadedTextLineCounts.set(
        file.descriptor.path,
        lineCount(file.source.content),
      );
    }
  }

  for (const question of quiz.questions) {
    if (
      !hasValidOptions(question) ||
      !hasValidEvidence(question, loadedTextLineCounts)
    ) {
      invalidProviderResponse();
    }
  }
}

function freezeEvidence(
  evidence: z.infer<typeof generatedEvidenceSchema>,
): GeneratedQuizEvidence {
  return Object.freeze({ ...evidence });
}

function freezeOption(
  option: z.infer<typeof generatedOptionSchema>,
): GeneratedQuizOption {
  return Object.freeze({ ...option });
}

function freezeCommonQuestion(question: ParsedGeneratedQuestion): {
  readonly prompt: string;
  readonly codeSnippet: string | null;
  readonly gradingRubric: string;
  readonly explanation: string;
  readonly concepts: readonly string[];
  readonly evidence: readonly GeneratedQuizEvidence[];
} {
  return {
    prompt: question.prompt,
    codeSnippet: question.codeSnippet,
    gradingRubric: question.gradingRubric,
    explanation: question.explanation,
    concepts: Object.freeze([...question.concepts]),
    evidence: Object.freeze(question.evidence.map(freezeEvidence)),
  };
}

function freezeQuestion(
  question: ParsedGeneratedQuestion,
): GeneratedQuizQuestion {
  const common = freezeCommonQuestion(question);
  switch (question.type) {
    case 'single_choice': {
      const result: GeneratedSingleChoiceQuestion = {
        ...common,
        type: question.type,
        options: Object.freeze(question.options.map(freezeOption)),
        correctOptionId: question.correctOptionId,
      };
      return Object.freeze(result);
    }
    case 'completion': {
      const result: GeneratedCompletionQuestion = {
        ...common,
        type: question.type,
        expectedConcepts: Object.freeze([...question.expectedConcepts]),
        forbiddenClaims: Object.freeze([...question.forbiddenClaims]),
      };
      return Object.freeze(result);
    }
    case 'short_answer': {
      const result: GeneratedShortAnswerQuestion = {
        ...common,
        type: question.type,
        expectedConcepts: Object.freeze([...question.expectedConcepts]),
        forbiddenClaims: Object.freeze([...question.forbiddenClaims]),
      };
      return Object.freeze(result);
    }
  }
}

export function parseGeneratedQuiz(
  value: unknown,
  context: RepositoryAnalysisContext,
): GeneratedQuiz {
  const parsed = generatedQuizSchema.safeParse(value);
  if (!parsed.success) {
    invalidProviderResponse();
  }
  validateQuizSemantics(parsed.data, context);
  return Object.freeze({
    version: 1,
    questions: Object.freeze(parsed.data.questions.map(freezeQuestion)),
  });
}

const textSchema = { type: 'string', minLength: 1 } as const;
const nullableCodeSchema = {
  anyOf: [textSchema, { type: 'null' }],
} as const;
const evidenceJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: textSchema,
    startLine: { type: 'integer', minimum: 1 },
    endLine: { type: 'integer', minimum: 1 },
    explanation: textSchema,
  },
  required: ['path', 'startLine', 'endLine', 'explanation'],
} as const;
const commonQuestionJsonProperties = {
  prompt: textSchema,
  codeSnippet: nullableCodeSchema,
  gradingRubric: textSchema,
  explanation: textSchema,
  concepts: { type: 'array', minItems: 1, items: textSchema },
  evidence: { type: 'array', minItems: 1, items: evidenceJsonSchema },
} as const;
const commonQuestionRequired = [
  'type',
  'prompt',
  'codeSnippet',
  'gradingRubric',
  'explanation',
  'concepts',
  'evidence',
] as const;

export function makeOpenRouterQuizJsonSchema(questionCount: number): object {
  const openAnswerProperties = {
    ...commonQuestionJsonProperties,
    expectedConcepts: { type: 'array', minItems: 1, items: textSchema },
    forbiddenClaims: { type: 'array', items: textSchema },
  } as const;
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      version: { type: 'integer', const: 1 },
      questions: {
        type: 'array',
        minItems: questionCount,
        maxItems: questionCount,
        items: {
          anyOf: [
            {
              type: 'object',
              additionalProperties: false,
              properties: {
                ...commonQuestionJsonProperties,
                type: { type: 'string', const: 'single_choice' },
                options: {
                  type: 'array',
                  minItems: 4,
                  maxItems: 4,
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      id: { type: 'string', enum: ['A', 'B', 'C', 'D'] },
                      text: textSchema,
                    },
                    required: ['id', 'text'],
                  },
                },
                correctOptionId: {
                  type: 'string',
                  enum: ['A', 'B', 'C', 'D'],
                },
              },
              required: [
                ...commonQuestionRequired,
                'options',
                'correctOptionId',
              ],
            },
            {
              type: 'object',
              additionalProperties: false,
              properties: {
                ...openAnswerProperties,
                type: { type: 'string', const: 'completion' },
              },
              required: [
                ...commonQuestionRequired,
                'expectedConcepts',
                'forbiddenClaims',
              ],
            },
            {
              type: 'object',
              additionalProperties: false,
              properties: {
                ...openAnswerProperties,
                type: { type: 'string', const: 'short_answer' },
              },
              required: [
                ...commonQuestionRequired,
                'expectedConcepts',
                'forbiddenClaims',
              ],
            },
          ],
        },
      },
    },
    required: ['version', 'questions'],
  };
}
