import { describe, expect, it } from 'vitest';

import { RepositoryAnalysisLimitsError } from './errors';
import {
  DEFAULT_REPOSITORY_ANALYSIS_LIMITS,
  parseRepositoryAnalysisLimits,
  safeParseRepositoryAnalysisLimits,
} from './repository-analysis';

describe('repository analysis limits', () => {
  it('uses the limits documented by the MVP specification', () => {
    expect(parseRepositoryAnalysisLimits()).toEqual(
      DEFAULT_REPOSITORY_ANALYSIS_LIMITS,
    );
    expect(parseRepositoryAnalysisLimits()).toEqual({
      maxDiffCharacters: 150_000,
      maxFiles: 30,
      maxTotalSourceCharacters: 300_000,
    });
  });

  it('allows a partial internal override while retaining other defaults', () => {
    expect(parseRepositoryAnalysisLimits({ maxFiles: 10 })).toEqual({
      maxDiffCharacters: 150_000,
      maxFiles: 10,
      maxTotalSourceCharacters: 300_000,
    });
  });

  it.each([
    [{ maxDiffCharacters: 0 }, 'maxDiffCharacters'],
    [{ maxFiles: 1.5 }, 'maxFiles'],
    [{ maxTotalSourceCharacters: -1 }, 'maxTotalSourceCharacters'],
    [{ maxFiles: 76 }, 'maxFiles'],
    [{ maxFiles: Number.MAX_SAFE_INTEGER + 1 }, 'maxFiles'],
  ])('rejects unsafe limits', (input, path) => {
    const result = safeParseRepositoryAnalysisLimits(input);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeInstanceOf(RepositoryAnalysisLimitsError);
      expect(result.error.code).toBe('INVALID_REPOSITORY_ANALYSIS_LIMITS');
      expect(result.error.issues.map((issue) => issue.path)).toContain(path);
    }
  });

  it('rejects unknown limit names to catch configuration mistakes', () => {
    expect(
      safeParseRepositoryAnalysisLimits({ maximumFiles: 10 }).success,
    ).toBe(false);
  });

  it('throws the typed limits error from strict parsing', () => {
    expect(() => parseRepositoryAnalysisLimits(null)).toThrow(
      RepositoryAnalysisLimitsError,
    );
  });
});
