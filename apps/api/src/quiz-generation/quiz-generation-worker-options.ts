import { randomUUID } from 'node:crypto';

import { MAX_REPOSITORY_ANALYSIS_FILES } from '@cognitive-review/config';

import type { QuizGenerationDispatcherOptions } from './quiz-generation-dispatcher.ports';
import type { QuizCheckRunDeliveryOptions } from './quiz-check-run-delivery-dispatcher.ports';

export const QUIZ_GENERATION_GITHUB_REQUEST_TIMEOUT_MS = 20_000;
export const QUIZ_GENERATION_OPENROUTER_TIMEOUT_MS = 90_000;
export const QUIZ_GENERATION_PERSISTENCE_MARGIN_MS = 120_000;
export const QUIZ_GENERATION_MIN_LEASE_DURATION_SECONDS = 30 * 60;
export const QUIZ_GENERATION_MAX_LEASE_DURATION_SECONDS = 60 * 60;
export const QUIZ_GENERATION_MAX_BATCH_SIZE = 2;
export const QUIZ_GENERATION_POLL_INTERVAL_MS = 1_000;
export const QUIZ_CHECK_RUN_DELIVERY_LEASE_DURATION_SECONDS = 2 * 60;
export const QUIZ_CHECK_RUN_DELIVERY_MAX_BATCH_SIZE = 10;
export const QUIZ_CHECK_RUN_DELIVERY_POLL_INTERVAL_MS = 1_000;

// Configuration, diff, file-list and access-probe calls precede the
// per-file Contents requests. The conservative budget deliberately does not
// rely on the configuration/diff pair running concurrently.
// Includes installation authentication, configuration (plus a possible
// access probe), diff plus head verification, and file-list plus verification,
// with spare capacity for provider-side reconciliation.
const BASE_GITHUB_REQUEST_BUDGET = 10;
// A missing Contents response can require a second repository-access probe.
const GITHUB_REQUESTS_PER_FILE_BUDGET = 2;

export function quizGenerationLeaseDurationSeconds(maxFiles: number): number {
  if (
    !Number.isSafeInteger(maxFiles) ||
    maxFiles < 1 ||
    maxFiles > MAX_REPOSITORY_ANALYSIS_FILES
  ) {
    throw new RangeError('maxFiles is outside the supported worker budget');
  }

  const githubBudgetMs =
    (BASE_GITHUB_REQUEST_BUDGET + maxFiles * GITHUB_REQUESTS_PER_FILE_BUDGET) *
    QUIZ_GENERATION_GITHUB_REQUEST_TIMEOUT_MS;
  const requiredSeconds = Math.ceil(
    (githubBudgetMs +
      QUIZ_GENERATION_OPENROUTER_TIMEOUT_MS +
      QUIZ_GENERATION_PERSISTENCE_MARGIN_MS) /
      1_000,
  );

  return Math.min(
    QUIZ_GENERATION_MAX_LEASE_DURATION_SECONDS,
    Math.max(QUIZ_GENERATION_MIN_LEASE_DURATION_SECONDS, requiredSeconds),
  );
}

export function createQuizGenerationDispatcherOptions(
  applicationUrl: string,
  maxFiles: number,
  claimantId = `quiz-generation:${randomUUID()}`,
): QuizGenerationDispatcherOptions {
  return Object.freeze({
    claimantId,
    applicationUrl: new URL(applicationUrl).toString(),
    leaseDurationSeconds: quizGenerationLeaseDurationSeconds(maxFiles),
    maxBatchSize: QUIZ_GENERATION_MAX_BATCH_SIZE,
    pollIntervalMs: QUIZ_GENERATION_POLL_INTERVAL_MS,
  });
}

export function createQuizCheckRunDeliveryOptions(
  claimantId = `quiz-check-run-delivery:${randomUUID()}`,
): QuizCheckRunDeliveryOptions {
  return Object.freeze({
    claimantId,
    leaseDurationSeconds: QUIZ_CHECK_RUN_DELIVERY_LEASE_DURATION_SECONDS,
    maxBatchSize: QUIZ_CHECK_RUN_DELIVERY_MAX_BATCH_SIZE,
    pollIntervalMs: QUIZ_CHECK_RUN_DELIVERY_POLL_INTERVAL_MS,
  });
}
