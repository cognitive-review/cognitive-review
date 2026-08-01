import type {
  PersistInstallationRepositoriesWebhookInput,
  PersistInstallationWebhookInput,
  PersistPullRequestWebhookInput,
  RecordWebhookDeliveryInput,
  WebhookDelivery,
  WebhookDeliveryTransitionInput,
} from '@cognitive-review/database';
import type {
  GitHubWebhookRequest,
  GitHubWebhookResult,
} from '@cognitive-review/github';

export const GITHUB_WEBHOOK_PARSER = Symbol('GITHUB_WEBHOOK_PARSER');
export const GITHUB_WEBHOOK_PERSISTENCE = Symbol('GITHUB_WEBHOOK_PERSISTENCE');

export interface GithubWebhookParser {
  parseAndVerify(input: GitHubWebhookRequest): GitHubWebhookResult;
}

export interface GithubWebhookPersistencePort {
  recordWebhookDelivery(input: RecordWebhookDeliveryInput): Promise<{
    readonly kind: 'already_seen' | 'recorded';
    readonly status: WebhookDelivery['status'];
  }>;

  transitionWebhookDelivery(
    input: WebhookDeliveryTransitionInput,
  ): Promise<{ readonly attemptCount: number }>;

  persistInstallationWebhook(
    input: PersistInstallationWebhookInput,
  ): Promise<{ readonly kind: 'ignored_stale' | 'processed' }>;

  persistInstallationRepositoriesWebhook(
    input: PersistInstallationRepositoriesWebhookInput,
  ): Promise<{ readonly kind: 'ignored_stale' | 'processed' }>;

  persistPullRequestWebhook(input: PersistPullRequestWebhookInput): Promise<{
    readonly kind: 'ignored_stale' | 'ignored_unauthorized' | 'processed';
  }>;
}
