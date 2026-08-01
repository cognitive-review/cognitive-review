import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

import {
  CognitiveReviewConfigurationError,
  issuesFromZodError,
  type ConfigurationIssue,
  type ConfigurationParseResult,
} from './errors';
import { OPENROUTER_MODEL_ID_MAX_LENGTH } from './openrouter';
import { DEFAULT_OPENROUTER_MODEL } from './runtime';

const modelSchema = z
  .string()
  .trim()
  .min(1, 'ai.model must not be empty')
  .max(
    OPENROUTER_MODEL_ID_MAX_LENGTH,
    `ai.model must contain at most ${String(OPENROUTER_MODEL_ID_MAX_LENGTH)} characters`,
  );

export const cognitiveReviewConfigSchema = z.strictObject({
  version: z.literal(1),
  ai: z.strictObject({
    model: modelSchema,
  }),
  quiz: z.strictObject({
    questions: z.number().int().min(4).max(10).default(5),
    passing_score: z.number().int().min(1).max(100).default(80),
  }),
});

export type CognitiveReviewConfig = z.infer<typeof cognitiveReviewConfigSchema>;

export const DEFAULT_COGNITIVE_REVIEW_CONFIG = Object.freeze({
  version: 1 as const,
  ai: Object.freeze({ model: DEFAULT_OPENROUTER_MODEL }),
  quiz: Object.freeze({ questions: 5, passing_score: 80 }),
});

export interface ParseCognitiveReviewConfigOptions {
  readonly defaultModel?: string;
}

function invalidConfiguration(
  issues: readonly ConfigurationIssue[],
): ConfigurationParseResult<
  CognitiveReviewConfig,
  CognitiveReviewConfigurationError
> {
  return {
    success: false,
    error: new CognitiveReviewConfigurationError(issues),
  };
}

function defaultConfiguration(
  defaultModel: string,
): ConfigurationParseResult<
  CognitiveReviewConfig,
  CognitiveReviewConfigurationError
> {
  const model = modelSchema.safeParse(defaultModel);

  if (!model.success) {
    return invalidConfiguration(
      issuesFromZodError(model.error).map((issue) => ({
        ...issue,
        path: 'defaultModel',
      })),
    );
  }

  return {
    success: true,
    data: {
      version: 1,
      ai: { model: model.data },
      quiz: { questions: 5, passing_score: 80 },
    },
  };
}

export function safeParseCognitiveReviewConfig(
  source: string | null | undefined,
  options: ParseCognitiveReviewConfigOptions = {},
): ConfigurationParseResult<
  CognitiveReviewConfig,
  CognitiveReviewConfigurationError
> {
  if (source === null || source === undefined) {
    return defaultConfiguration(
      options.defaultModel ?? DEFAULT_OPENROUTER_MODEL,
    );
  }

  let document: unknown;

  try {
    document = parseYaml(source);
  } catch {
    return invalidConfiguration([
      { path: '<root>', message: 'configuration is not valid YAML' },
    ]);
  }

  const result = cognitiveReviewConfigSchema.safeParse(document);

  if (result.success) {
    return { success: true, data: result.data };
  }

  return invalidConfiguration(issuesFromZodError(result.error));
}

export function parseCognitiveReviewConfig(
  source: string | null | undefined,
  options: ParseCognitiveReviewConfigOptions = {},
): CognitiveReviewConfig {
  const result = safeParseCognitiveReviewConfig(source, options);

  if (!result.success) {
    throw result.error;
  }

  return result.data;
}
