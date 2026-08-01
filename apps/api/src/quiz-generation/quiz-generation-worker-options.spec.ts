import { MAX_REPOSITORY_ANALYSIS_FILES } from '@cognitive-review/config';

import {
  createQuizCheckRunDeliveryOptions,
  createQuizGenerationDispatcherOptions,
  quizGenerationLeaseDurationSeconds,
} from './quiz-generation-worker-options';

describe('quiz generation worker options', () => {
  it('uses a 30-minute floor for the default thirty-file analysis', () => {
    expect(quizGenerationLeaseDurationSeconds(30)).toBe(30 * 60);
  });

  it('budgets two provider requests per file at the supported maximum', () => {
    expect(
      quizGenerationLeaseDurationSeconds(MAX_REPOSITORY_ANALYSIS_FILES),
    ).toBe(3_410);
  });

  it.each([0, 1.5, MAX_REPOSITORY_ANALYSIS_FILES + 1])(
    'rejects unsupported file budget %s',
    (maxFiles) => {
      expect(() => quizGenerationLeaseDurationSeconds(maxFiles)).toThrow(
        RangeError,
      );
    },
  );

  it('creates immutable dispatcher options with a canonical URL', () => {
    const options = createQuizGenerationDispatcherOptions(
      'https://review.example.test',
      30,
      'worker-1',
    );

    expect(options).toEqual({
      claimantId: 'worker-1',
      applicationUrl: 'https://review.example.test/',
      leaseDurationSeconds: 1_800,
      maxBatchSize: 2,
      pollIntervalMs: 1_000,
    });
    expect(Object.isFrozen(options)).toBe(true);
  });

  it('creates an immutable, provider-bounded Check Run delivery budget', () => {
    const options = createQuizCheckRunDeliveryOptions('delivery-1');

    expect(options).toEqual({
      claimantId: 'delivery-1',
      leaseDurationSeconds: 120,
      maxBatchSize: 10,
      pollIntervalMs: 1_000,
    });
    expect(Object.isFrozen(options)).toBe(true);
  });
});
