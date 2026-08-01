import { Injectable } from '@nestjs/common';
import { createGithubWebhookPersistence } from '@cognitive-review/database';

import { DatabaseService } from '../database/database.service';
import type { GithubWebhookPersistencePort } from './github-webhook.ports';

@Injectable()
export class DatabaseGithubWebhookPersistenceAdapter implements GithubWebhookPersistencePort {
  private readonly persistence;

  constructor(database: DatabaseService) {
    this.persistence = createGithubWebhookPersistence(database.db);
  }

  async recordWebhookDelivery(
    input: Parameters<GithubWebhookPersistencePort['recordWebhookDelivery']>[0],
  ): Promise<{
    readonly kind: 'already_seen' | 'recorded';
    readonly status: Awaited<
      ReturnType<GithubWebhookPersistencePort['recordWebhookDelivery']>
    >['status'];
  }> {
    const outcome = await this.persistence.recordWebhookDelivery(input);
    return { kind: outcome.kind, status: outcome.delivery.status };
  }

  async transitionWebhookDelivery(
    input: Parameters<
      GithubWebhookPersistencePort['transitionWebhookDelivery']
    >[0],
  ): Promise<{ readonly attemptCount: number }> {
    const delivery = await this.persistence.transitionWebhookDelivery(input);
    return { attemptCount: delivery.attemptCount };
  }

  async persistInstallationWebhook(
    input: Parameters<
      GithubWebhookPersistencePort['persistInstallationWebhook']
    >[0],
  ): Promise<{ readonly kind: 'ignored_stale' | 'processed' }> {
    const outcome = await this.persistence.persistInstallationWebhook(input);
    return { kind: outcome.kind };
  }

  async persistInstallationRepositoriesWebhook(
    input: Parameters<
      GithubWebhookPersistencePort['persistInstallationRepositoriesWebhook']
    >[0],
  ): Promise<{ readonly kind: 'ignored_stale' | 'processed' }> {
    const outcome =
      await this.persistence.persistInstallationRepositoriesWebhook(input);
    return { kind: outcome.kind };
  }

  async persistPullRequestWebhook(
    input: Parameters<
      GithubWebhookPersistencePort['persistPullRequestWebhook']
    >[0],
  ): Promise<{
    readonly kind: 'ignored_stale' | 'ignored_unauthorized' | 'processed';
  }> {
    const outcome = await this.persistence.persistPullRequestWebhook(input);
    return { kind: outcome.kind };
  }
}
