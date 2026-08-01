export type GithubWebhookApplicationErrorCode =
  | 'GITHUB_WEBHOOK_AUTHENTICATION_FAILED'
  | 'GITHUB_WEBHOOK_CONFIGURATION_UNAVAILABLE'
  | 'GITHUB_WEBHOOK_HEADERS_INVALID'
  | 'GITHUB_WEBHOOK_PAYLOAD_INVALID'
  | 'GITHUB_WEBHOOK_PERSISTENCE_UNAVAILABLE'
  | 'GITHUB_WEBHOOK_PROCESSING_FAILED';

export class GithubWebhookApplicationError extends Error {
  override readonly name = 'GithubWebhookApplicationError';

  constructor(
    readonly code: GithubWebhookApplicationErrorCode,
    message: string,
  ) {
    super(message);
  }
}
