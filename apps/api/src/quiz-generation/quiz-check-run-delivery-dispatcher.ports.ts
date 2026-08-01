import type { GithubCheckRunDeliveryOutboxPersistence } from '@cognitive-review/database';
import type { GitHubInstallationClientFactory } from '@cognitive-review/github';

export const QUIZ_CHECK_RUN_DELIVERY_PERSISTENCE = Symbol(
  'QUIZ_CHECK_RUN_DELIVERY_PERSISTENCE',
);
export const QUIZ_CHECK_RUN_DELIVERY_CLIENT_FACTORY = Symbol(
  'QUIZ_CHECK_RUN_DELIVERY_CLIENT_FACTORY',
);
export const QUIZ_CHECK_RUN_DELIVERY_OPTIONS = Symbol(
  'QUIZ_CHECK_RUN_DELIVERY_OPTIONS',
);
export const QUIZ_CHECK_RUN_DELIVERY_BATCH_DISPATCHER = Symbol(
  'QUIZ_CHECK_RUN_DELIVERY_BATCH_DISPATCHER',
);

export interface QuizCheckRunDeliveryOptions {
  readonly claimantId: string;
  readonly leaseDurationSeconds: number;
  readonly maxBatchSize: number;
  readonly pollIntervalMs: number;
}

export interface QuizCheckRunDeliveryBatchDispatcher {
  dispatchBatch(): Promise<number>;
}

export type QuizCheckRunDeliveryPersistencePort =
  GithubCheckRunDeliveryOutboxPersistence;
export type QuizCheckRunDeliveryClientFactoryPort =
  GitHubInstallationClientFactory;
