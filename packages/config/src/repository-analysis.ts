import { z } from 'zod';

import {
  RepositoryAnalysisLimitsError,
  issuesFromZodError,
  type ConfigurationParseResult,
} from './errors';

export const DEFAULT_REPOSITORY_ANALYSIS_LIMITS = Object.freeze({
  maxDiffCharacters: 150_000,
  maxFiles: 30,
  maxTotalSourceCharacters: 300_000,
});

// Generation leases are derived from this bound. Raising it requires
// revisiting the queue's maximum lease duration.
export const MAX_REPOSITORY_ANALYSIS_FILES = 75;

const positiveSafeInteger = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER);

export const repositoryAnalysisLimitsSchema = z.strictObject({
  maxDiffCharacters: positiveSafeInteger.default(
    DEFAULT_REPOSITORY_ANALYSIS_LIMITS.maxDiffCharacters,
  ),
  maxFiles: positiveSafeInteger
    .max(MAX_REPOSITORY_ANALYSIS_FILES)
    .default(DEFAULT_REPOSITORY_ANALYSIS_LIMITS.maxFiles),
  maxTotalSourceCharacters: positiveSafeInteger.default(
    DEFAULT_REPOSITORY_ANALYSIS_LIMITS.maxTotalSourceCharacters,
  ),
});

export type RepositoryAnalysisLimits = z.infer<
  typeof repositoryAnalysisLimitsSchema
>;

export function safeParseRepositoryAnalysisLimits(
  input: unknown = {},
): ConfigurationParseResult<
  RepositoryAnalysisLimits,
  RepositoryAnalysisLimitsError
> {
  const result = repositoryAnalysisLimitsSchema.safeParse(input);

  if (result.success) {
    return { success: true, data: result.data };
  }

  return {
    success: false,
    error: new RepositoryAnalysisLimitsError(issuesFromZodError(result.error)),
  };
}

export function parseRepositoryAnalysisLimits(
  input: unknown = {},
): RepositoryAnalysisLimits {
  const result = safeParseRepositoryAnalysisLimits(input);

  if (!result.success) {
    throw result.error;
  }

  return result.data;
}
