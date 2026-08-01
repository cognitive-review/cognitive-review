import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import {
  InvalidWebhookDeliveryTransitionError,
  type GithubInstallationInput,
  type GithubInstallationLifecycleStatus,
  type GithubPullRequestInput,
  type GithubRepositoryInput,
  type GithubRepositoryReferenceInput,
  type WebhookDelivery,
} from '@cognitive-review/database';
import {
  GitHubWebhookError,
  type GitHubInstallation,
  type GitHubInstallationAction,
  type GitHubPullRequest,
  type GitHubRepository,
  type GitHubRepositoryReference,
  type GitHubWebhookEvent,
  type GitHubWebhookResult,
} from '@cognitive-review/github';

import githubConfig from '../configuration/namespaces/github.config';
import { GithubWebhookApplicationError } from './github-webhook.errors';
import {
  GITHUB_WEBHOOK_PARSER,
  GITHUB_WEBHOOK_PERSISTENCE,
  type GithubWebhookParser,
  type GithubWebhookPersistencePort,
} from './github-webhook.ports';

const SAFE_PROCESSING_FAILURE_MESSAGE =
  'GitHub webhook processing failed; retry is safe';
const REVIEW_PERSISTENCE_DEFERRED_REASON =
  'pull_request_review_persistence_deferred_to_merge_gate_phase';

type IgnoredReason =
  | 'ignored_stale'
  | 'ignored_unauthorized'
  | 'unsupported_action'
  | 'unsupported_event'
  | typeof REVIEW_PERSISTENCE_DEFERRED_REASON;

export type GithubWebhookAcknowledgement =
  | {
      readonly status: 'accepted';
      readonly deliveryId: string;
      readonly outcome: 'processed';
    }
  | {
      readonly status: 'accepted';
      readonly deliveryId: string;
      readonly outcome: 'ignored';
      readonly reason: IgnoredReason;
    }
  | {
      readonly status: 'accepted';
      readonly deliveryId: string;
      readonly outcome: 'duplicate';
      readonly reason: 'processing' | 'terminal';
    };

interface EventMetadata {
  readonly deliveryId: string;
  readonly event: string;
  readonly action: string | null;
}

type ClaimOutcome =
  | { readonly attemptCount: number; readonly kind: 'claimed' }
  | {
      readonly kind: 'duplicate';
      readonly reason: 'processing' | 'terminal';
    };

function toGithubId(value: number): bigint {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error('Normalized GitHub IDs must be positive safe integers');
  }

  return BigInt(value);
}

function toDate(value: string): Date {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error('Normalized GitHub timestamps must be valid dates');
  }

  return date;
}

function toNullableDate(value: string | null): Date | null {
  return value === null ? null : toDate(value);
}

function installationStatus(
  action: GitHubInstallationAction,
): GithubInstallationLifecycleStatus {
  switch (action) {
    case 'created':
    case 'new_permissions_accepted':
    case 'unsuspend':
      return 'ACTIVE';
    case 'suspend':
      return 'SUSPENDED';
    case 'deleted':
      return 'DELETED';
  }
}

function mapInstallation(
  installation: GitHubInstallation,
  action: GitHubInstallationAction,
): GithubInstallationInput {
  return mapInstallationWithStatus(installation, installationStatus(action));
}

function mapInstallationSnapshot(
  installation: GitHubInstallation,
): GithubInstallationInput {
  return mapInstallationWithStatus(
    installation,
    installation.suspendedAt === null ? 'ACTIVE' : 'SUSPENDED',
  );
}

function mapInstallationWithStatus(
  installation: GitHubInstallation,
  status: GithubInstallationLifecycleStatus,
): GithubInstallationInput {
  return {
    githubInstallationId: toGithubId(installation.id),
    githubAccountId: toGithubId(installation.account.id),
    accountLogin: installation.account.login,
    accountType: installation.account.type,
    status,
    installedAt: toDate(installation.createdAt),
    githubUpdatedAt: toDate(installation.updatedAt),
  };
}

function mapRepositoryReference(
  repository: GitHubRepositoryReference,
): GithubRepositoryReferenceInput {
  return {
    githubRepositoryId: toGithubId(repository.id),
    owner: repository.owner,
    name: repository.name,
    fullName: repository.fullName,
    isPrivate: repository.isPrivate,
  };
}

function mapRepository(
  repository: GitHubRepository,
  installationId: number,
): GithubRepositoryInput {
  return {
    githubInstallationId: toGithubId(installationId),
    githubRepositoryId: toGithubId(repository.id),
    owner: repository.owner,
    name: repository.name,
    fullName: repository.fullName,
    defaultBranch: repository.defaultBranch,
    isPrivate: repository.isPrivate,
    isArchived: repository.isArchived,
  };
}

function mapPullRequest(
  pullRequest: GitHubPullRequest,
  repositoryId: number,
  previousHeadSha: string | null,
): GithubPullRequestInput {
  return {
    githubRepositoryId: toGithubId(repositoryId),
    githubPullRequestId: toGithubId(pullRequest.id),
    number: pullRequest.number,
    title: pullRequest.title,
    body: pullRequest.body,
    state: pullRequest.state,
    isDraft: pullRequest.isDraft,
    authorGithubUserId: toGithubId(pullRequest.author.id),
    baseSha: pullRequest.baseSha,
    headSha: pullRequest.headSha,
    htmlUrl: pullRequest.htmlUrl,
    openedAt: toDate(pullRequest.openedAt),
    closedAt: toNullableDate(pullRequest.closedAt),
    mergedAt: toNullableDate(pullRequest.mergedAt),
    githubUpdatedAt: toDate(pullRequest.updatedAt),
    previousHeadSha,
  };
}

function metadataFor(result: GitHubWebhookResult): EventMetadata {
  if (result.disposition === 'ignored') {
    return {
      deliveryId: result.deliveryId,
      event: result.eventName,
      action: result.action,
    };
  }

  return {
    deliveryId: result.deliveryId,
    event: result.webhook.event,
    action: result.webhook.action,
  };
}

function duplicateReason(
  status: WebhookDelivery['status'],
): 'processing' | 'terminal' | null {
  switch (status) {
    case 'PROCESSING':
      return 'processing';
    case 'IGNORED':
    case 'PROCESSED':
      return 'terminal';
    case 'FAILED':
    case 'RECEIVED':
      return null;
  }
}

function boundaryApplicationError(
  error: GitHubWebhookError,
): GithubWebhookApplicationError {
  switch (error.kind) {
    case 'authentication':
      return new GithubWebhookApplicationError(
        'GITHUB_WEBHOOK_AUTHENTICATION_FAILED',
        'GitHub webhook authentication failed',
      );
    case 'headers':
      return new GithubWebhookApplicationError(
        'GITHUB_WEBHOOK_HEADERS_INVALID',
        'GitHub webhook headers are invalid',
      );
    case 'payload':
      return new GithubWebhookApplicationError(
        'GITHUB_WEBHOOK_PAYLOAD_INVALID',
        'GitHub webhook payload is invalid',
      );
    case 'configuration':
      return new GithubWebhookApplicationError(
        'GITHUB_WEBHOOK_CONFIGURATION_UNAVAILABLE',
        'GitHub webhook verification is unavailable',
      );
  }
}

@Injectable()
export class GithubWebhookService {
  private readonly logger = new Logger(GithubWebhookService.name);

  constructor(
    @Inject(GITHUB_WEBHOOK_PARSER)
    private readonly parser: GithubWebhookParser,
    @Inject(GITHUB_WEBHOOK_PERSISTENCE)
    private readonly persistence: GithubWebhookPersistencePort,
    @Inject(githubConfig.KEY)
    private readonly configuration: ConfigType<typeof githubConfig>,
  ) {}

  async ingest(
    rawBody: Uint8Array | undefined,
    headers: Readonly<Record<string, unknown>>,
  ): Promise<GithubWebhookAcknowledgement> {
    const result = this.parseRequest(rawBody, headers);
    const metadata = metadataFor(result);
    const claim = await this.recordAndClaim(metadata);

    if (claim.kind === 'duplicate') {
      const acknowledgement: GithubWebhookAcknowledgement = {
        status: 'accepted',
        deliveryId: metadata.deliveryId,
        outcome: 'duplicate',
        reason: claim.reason,
      };
      this.logAcknowledgement(metadata, acknowledgement);
      return acknowledgement;
    }

    try {
      const acknowledgement = await this.processClaimed(
        result,
        claim.attemptCount,
      );
      this.logAcknowledgement(metadata, acknowledgement);
      return acknowledgement;
    } catch (error: unknown) {
      await this.markFailed(metadata.deliveryId, claim.attemptCount);

      if (error instanceof GithubWebhookApplicationError) {
        throw error;
      }

      this.logger.error('GitHub webhook processing failed', {
        event: 'github.webhook.processing_failed',
        githubDeliveryId: metadata.deliveryId,
      });
      throw new GithubWebhookApplicationError(
        'GITHUB_WEBHOOK_PROCESSING_FAILED',
        'GitHub webhook processing failed',
      );
    }
  }

  private parseRequest(
    rawBody: Uint8Array | undefined,
    headers: Readonly<Record<string, unknown>>,
  ): GitHubWebhookResult {
    if (rawBody === undefined) {
      throw new GithubWebhookApplicationError(
        'GITHUB_WEBHOOK_PAYLOAD_INVALID',
        'GitHub webhook payload is invalid',
      );
    }

    try {
      return this.parser.parseAndVerify({
        rawBody,
        headers,
        secret: this.configuration.webhookSecret,
      });
    } catch (error: unknown) {
      if (error instanceof GitHubWebhookError) {
        this.logger.warn('GitHub webhook request rejected', {
          event: 'github.webhook.rejected',
          reason: error.kind,
          errorCode: error.code,
        });
        throw boundaryApplicationError(error);
      }

      this.logger.error('GitHub webhook verification failed', {
        event: 'github.webhook.verification_failed',
      });
      throw new GithubWebhookApplicationError(
        'GITHUB_WEBHOOK_PROCESSING_FAILED',
        'GitHub webhook processing failed',
      );
    }
  }

  private async recordAndClaim(metadata: EventMetadata): Promise<ClaimOutcome> {
    let recorded: Awaited<
      ReturnType<GithubWebhookPersistencePort['recordWebhookDelivery']>
    >;
    try {
      recorded = await this.persistence.recordWebhookDelivery({
        githubDeliveryId: metadata.deliveryId,
        event: metadata.event,
        action: metadata.action,
      });
    } catch {
      this.logPersistenceFailure(metadata.deliveryId, 'record');
      throw this.persistenceUnavailable();
    }

    if (recorded.kind === 'already_seen') {
      const reason = duplicateReason(recorded.status);
      if (reason === 'terminal') {
        return { kind: 'duplicate', reason };
      }
    }

    try {
      const claimedDelivery = await this.persistence.transitionWebhookDelivery({
        githubDeliveryId: metadata.deliveryId,
        to: 'PROCESSING',
      });
      return {
        kind: 'claimed',
        attemptCount: claimedDelivery.attemptCount,
      };
    } catch (error: unknown) {
      if (error instanceof InvalidWebhookDeliveryTransitionError) {
        const reason = duplicateReason(error.currentStatus);
        if (reason !== null) {
          return { kind: 'duplicate', reason };
        }
      }

      this.logPersistenceFailure(metadata.deliveryId, 'claim');
      throw this.persistenceUnavailable();
    }
  }

  private async processClaimed(
    result: GitHubWebhookResult,
    expectedAttemptCount: number,
  ): Promise<GithubWebhookAcknowledgement> {
    if (result.disposition === 'ignored') {
      await this.ignoreDelivery(result.deliveryId, expectedAttemptCount);
      return {
        status: 'accepted',
        deliveryId: result.deliveryId,
        outcome: 'ignored',
        reason: result.reason,
      };
    }

    return this.processEvent(
      result.deliveryId,
      expectedAttemptCount,
      result.webhook,
    );
  }

  private async processEvent(
    deliveryId: string,
    expectedAttemptCount: number,
    webhook: GitHubWebhookEvent,
  ): Promise<GithubWebhookAcknowledgement> {
    switch (webhook.event) {
      case 'installation': {
        const input = {
          githubDeliveryId: deliveryId,
          expectedAttemptCount,
          installation: mapInstallation(webhook.installation, webhook.action),
          repositories: webhook.repositories.map(mapRepositoryReference),
        };
        const outcome = await this.runPersistence(
          deliveryId,
          this.persistence.persistInstallationWebhook(input),
        );

        return outcome.kind === 'ignored_stale'
          ? this.ignored(deliveryId, 'ignored_stale')
          : this.processed(deliveryId);
      }
      case 'installation_repositories': {
        const input = {
          githubDeliveryId: deliveryId,
          expectedAttemptCount,
          action: webhook.action,
          installation: mapInstallationSnapshot(webhook.installation),
          addedRepositories: webhook.addedRepositories.map(
            mapRepositoryReference,
          ),
          removedRepositories: webhook.removedRepositories.map(
            mapRepositoryReference,
          ),
        };
        const outcome = await this.runPersistence(
          deliveryId,
          this.persistence.persistInstallationRepositoriesWebhook(input),
        );

        return outcome.kind === 'ignored_stale'
          ? this.ignored(deliveryId, 'ignored_stale')
          : this.processed(deliveryId);
      }
      case 'pull_request': {
        const input = {
          githubDeliveryId: deliveryId,
          expectedAttemptCount,
          githubInstallationId: toGithubId(webhook.installationId),
          action: webhook.action,
          repository: mapRepository(webhook.repository, webhook.installationId),
          pullRequest: mapPullRequest(
            webhook.pullRequest,
            webhook.repository.id,
            webhook.action === 'synchronize' ? webhook.previousHeadSha : null,
          ),
        };
        const outcome = await this.runPersistence(
          deliveryId,
          this.persistence.persistPullRequestWebhook(input),
        );

        return outcome.kind === 'processed'
          ? this.processed(deliveryId)
          : this.ignored(deliveryId, outcome.kind);
      }
      case 'pull_request_review':
        await this.ignoreDelivery(deliveryId, expectedAttemptCount);
        return this.ignored(deliveryId, REVIEW_PERSISTENCE_DEFERRED_REASON);
    }
  }

  private async ignoreDelivery(
    deliveryId: string,
    expectedAttemptCount: number,
  ): Promise<void> {
    await this.runPersistence(
      deliveryId,
      this.persistence.transitionWebhookDelivery({
        githubDeliveryId: deliveryId,
        expectedAttemptCount,
        to: 'IGNORED',
      }),
    );
  }

  private async runPersistence<T>(
    deliveryId: string,
    operation: Promise<T>,
  ): Promise<T> {
    try {
      return await operation;
    } catch {
      this.logPersistenceFailure(deliveryId, 'process');
      throw this.persistenceUnavailable();
    }
  }

  private async markFailed(
    deliveryId: string,
    expectedAttemptCount: number,
  ): Promise<void> {
    try {
      await this.persistence.transitionWebhookDelivery({
        githubDeliveryId: deliveryId,
        expectedAttemptCount,
        to: 'FAILED',
        safeErrorMessage: SAFE_PROCESSING_FAILURE_MESSAGE,
      });
    } catch {
      this.logger.error('GitHub webhook failure state could not be recorded', {
        event: 'github.webhook.failure_transition_failed',
        githubDeliveryId: deliveryId,
      });
    }
  }

  private persistenceUnavailable(): GithubWebhookApplicationError {
    return new GithubWebhookApplicationError(
      'GITHUB_WEBHOOK_PERSISTENCE_UNAVAILABLE',
      'GitHub webhook persistence is temporarily unavailable',
    );
  }

  private processed(deliveryId: string): GithubWebhookAcknowledgement {
    return { status: 'accepted', deliveryId, outcome: 'processed' };
  }

  private ignored(
    deliveryId: string,
    reason: IgnoredReason,
  ): GithubWebhookAcknowledgement {
    return { status: 'accepted', deliveryId, outcome: 'ignored', reason };
  }

  private logAcknowledgement(
    metadata: EventMetadata,
    acknowledgement: GithubWebhookAcknowledgement,
  ): void {
    this.logger.log('GitHub webhook delivery accepted', {
      event: 'github.webhook.accepted',
      githubDeliveryId: metadata.deliveryId,
      githubEvent: metadata.event,
      githubAction: metadata.action,
      outcome: acknowledgement.outcome,
      ...('reason' in acknowledgement
        ? { reason: acknowledgement.reason }
        : {}),
    });
  }

  private logPersistenceFailure(deliveryId: string, stage: string): void {
    this.logger.error('GitHub webhook persistence failed', {
      event: 'github.webhook.persistence_failed',
      githubDeliveryId: deliveryId,
      stage,
    });
  }
}
