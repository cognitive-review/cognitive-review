import { describe, expect, it } from 'vitest';

import {
  cognitiveReviewConfigSchema,
  DEFAULT_COGNITIVE_REVIEW_CONFIG,
  parseCognitiveReviewConfig,
  safeParseCognitiveReviewConfig,
} from './cognitive-review';
import { CognitiveReviewConfigurationError } from './errors';

const configuration = (questions = 5, passingScore = 80) => `
version: 1
ai:
  model: anthropic/claude-sonnet-4
quiz:
  questions: ${String(questions)}
  passing_score: ${String(passingScore)}
`;

describe('.cognitive-review.yml configuration', () => {
  it('uses documented defaults when the repository file is absent', () => {
    expect(parseCognitiveReviewConfig(undefined)).toEqual(
      DEFAULT_COGNITIVE_REVIEW_CONFIG,
    );
    expect(parseCognitiveReviewConfig(null)).toEqual(
      DEFAULT_COGNITIVE_REVIEW_CONFIG,
    );
  });

  it('uses the global model override only for an absent repository file', () => {
    const parsed = parseCognitiveReviewConfig(undefined, {
      defaultModel: 'openai/gpt-5',
    });

    expect(parsed.ai.model).toBe('openai/gpt-5');
  });

  it('parses the repository model and quiz settings', () => {
    expect(parseCognitiveReviewConfig(configuration(7, 90))).toEqual({
      version: 1,
      ai: { model: 'anthropic/claude-sonnet-4' },
      quiz: { questions: 7, passing_score: 90 },
    });
  });

  it('applies quiz defaults when individual settings are omitted', () => {
    const parsed = parseCognitiveReviewConfig(`
version: 1
ai:
  model: openai/gpt-5
quiz: {}
`);

    expect(parsed.quiz).toEqual({ questions: 5, passing_score: 80 });
  });

  it.each([4, 10])(
    'accepts the inclusive question boundary %i',
    (questions) => {
      expect(
        parseCognitiveReviewConfig(configuration(questions)).quiz.questions,
      ).toBe(questions);
    },
  );

  it.each([3, 11])(
    'rejects an out-of-range question count of %i',
    (questions) => {
      const result = safeParseCognitiveReviewConfig(configuration(questions));

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.map((issue) => issue.path)).toContain(
          'quiz.questions',
        );
      }
    },
  );

  it.each([1, 100])(
    'accepts the inclusive passing-score boundary %i',
    (score) => {
      expect(
        parseCognitiveReviewConfig(configuration(5, score)).quiz.passing_score,
      ).toBe(score);
    },
  );

  it.each([0, 101])('rejects an out-of-range passing score of %i', (score) => {
    const result = safeParseCognitiveReviewConfig(configuration(5, score));

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((issue) => issue.path)).toContain(
        'quiz.passing_score',
      );
    }
  });

  it('requires version, model, and quiz sections in a present file', () => {
    const result = safeParseCognitiveReviewConfig('version: 1');

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((issue) => issue.path)).toEqual(
        expect.arrayContaining(['ai', 'quiz']),
      );
    }
  });

  it('rejects unsupported versions and unknown keys', () => {
    const unsupportedVersion = safeParseCognitiveReviewConfig(
      configuration().replace('version: 1', 'version: 2'),
    );
    const unknownKey = safeParseCognitiveReviewConfig(
      `${configuration()}openrouter_api_key: must-not-live-here\n`,
    );

    expect(unsupportedVersion.success).toBe(false);
    expect(unknownKey.success).toBe(false);
  });

  it('reports malformed YAML generically without echoing source content', () => {
    const source = 'version: [do-not-echo-this-value';
    const result = safeParseCognitiveReviewConfig(source);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeInstanceOf(CognitiveReviewConfigurationError);
      expect(result.error.code).toBe('INVALID_COGNITIVE_REVIEW_CONFIGURATION');
      expect(JSON.stringify(result.error)).not.toContain(
        'do-not-echo-this-value',
      );
    }
  });

  it('treats an empty present file as invalid instead of absent', () => {
    expect(safeParseCognitiveReviewConfig('').success).toBe(false);
  });

  it('validates an invalid global default model through the typed error API', () => {
    const result = safeParseCognitiveReviewConfig(undefined, {
      defaultModel: '   ',
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((issue) => issue.path)).toContain(
        'defaultModel',
      );
    }
  });

  it('rejects repository and default model IDs that cannot fit persistence', () => {
    const oversizedModel = 'm'.repeat(256);
    const repositoryResult = safeParseCognitiveReviewConfig(
      configuration().replace('anthropic/claude-sonnet-4', oversizedModel),
    );
    const defaultResult = safeParseCognitiveReviewConfig(undefined, {
      defaultModel: oversizedModel,
    });

    expect(repositoryResult.success).toBe(false);
    expect(defaultResult.success).toBe(false);
  });

  it('exports the Zod schema for already-decoded documents', () => {
    expect(
      cognitiveReviewConfigSchema.parse({
        version: 1,
        ai: { model: 'openai/gpt-5' },
        quiz: {},
      }),
    ).toEqual({
      version: 1,
      ai: { model: 'openai/gpt-5' },
      quiz: { questions: 5, passing_score: 80 },
    });
  });

  it('throws the typed repository configuration error from strict parsing', () => {
    expect(() => parseCognitiveReviewConfig(configuration(3))).toThrow(
      CognitiveReviewConfigurationError,
    );
  });
});
