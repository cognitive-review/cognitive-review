import type {
  BackgroundJob,
  GithubInstallation,
  PullRequest,
  Repository,
  WebhookDelivery,
} from './schema/index.js';
import type { ReserveGithubCheckRunIntentOutcome } from './github-check-run-intents.types.js';

export type GithubInstallationLifecycleStatus =
  'ACTIVE' | 'SUSPENDED' | 'DELETED';

export type PullRequestLifecycleState = 'OPEN' | 'CLOSED' | 'MERGED';

export type RelevantPullRequestAction =
  'opened' | 'reopened' | 'synchronize' | 'ready_for_review' | 'closed';

export interface RecordWebhookDeliveryInput {
  githubDeliveryId: string;
  event: string;
  action: string | null;
}

export type RecordWebhookDeliveryOutcome =
  | {
      kind: 'recorded';
      delivery: WebhookDelivery;
    }
  | {
      kind: 'already_seen';
      delivery: WebhookDelivery;
    };

export type WebhookDeliveryTransitionInput =
  | {
      githubDeliveryId: string;
      to: 'PROCESSING';
    }
  | {
      githubDeliveryId: string;
      expectedAttemptCount: number;
      to: 'PROCESSED' | 'IGNORED';
    }
  | {
      githubDeliveryId: string;
      expectedAttemptCount: number;
      to: 'FAILED';
      safeErrorMessage: string;
    };

export interface GithubInstallationInput {
  githubInstallationId: bigint;
  githubAccountId: bigint;
  accountLogin: string;
  accountType: string;
  status: GithubInstallationLifecycleStatus;
  installedAt: Date;
  githubUpdatedAt: Date;
}

export interface GithubRepositoryInput {
  githubInstallationId: bigint;
  githubRepositoryId: bigint;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string | null;
  isPrivate: boolean;
  isArchived: boolean;
}

export interface GithubRepositoryReferenceInput {
  githubRepositoryId: bigint;
  owner: string;
  name: string;
  fullName: string;
  isPrivate: boolean;
}

export interface GithubPullRequestInput {
  githubRepositoryId: bigint;
  githubPullRequestId: bigint;
  number: number;
  title: string;
  body: string | null;
  state: PullRequestLifecycleState;
  isDraft: boolean;
  authorGithubUserId: bigint;
  baseSha: string;
  headSha: string;
  htmlUrl: string;
  openedAt: Date;
  closedAt: Date | null;
  mergedAt: Date | null;
  githubUpdatedAt: Date;
  previousHeadSha: string | null;
}

export interface PersistInstallationWebhookInput {
  githubDeliveryId: string;
  expectedAttemptCount: number;
  installation: GithubInstallationInput;
  repositories: readonly GithubRepositoryReferenceInput[];
}

export type InstallationRepositoriesAction = 'added' | 'removed';

export interface PersistInstallationRepositoriesWebhookInput {
  githubDeliveryId: string;
  expectedAttemptCount: number;
  action: InstallationRepositoriesAction;
  installation: GithubInstallationInput;
  addedRepositories: readonly GithubRepositoryReferenceInput[];
  removedRepositories: readonly GithubRepositoryReferenceInput[];
}

export interface PersistPullRequestWebhookInput {
  githubDeliveryId: string;
  expectedAttemptCount: number;
  githubInstallationId: bigint;
  action: RelevantPullRequestAction;
  repository: GithubRepositoryInput;
  pullRequest: GithubPullRequestInput;
}

export type GithubInstallationWriteDisposition =
  'created' | 'updated' | 'idempotent';

export type GithubInstallationIgnoredReason =
  | 'GITHUB_UPDATED_AT_OLDER'
  | 'GITHUB_UPDATED_AT_TIE_CONFLICT'
  | 'DELETED_INSTALLATION_TERMINAL';

export type UpsertGithubInstallationOutcome =
  | {
      kind: GithubInstallationWriteDisposition;
      installation: GithubInstallation;
    }
  | {
      kind: 'ignored_stale';
      reason: GithubInstallationIgnoredReason;
      installation: GithubInstallation;
    };

export type RepositoryAccessState = 'ACTIVE' | 'REVOKED';

export type RepositoryAccessIgnoredReason =
  | 'ACCESS_UPDATED_AT_OLDER'
  | 'ACCESS_UPDATED_AT_TIE_CONFLICT'
  | 'ACCESS_INSTALLATION_CONFLICT';

export type RepositoryAccessMutationOutcome =
  | {
      kind: 'created' | 'updated' | 'idempotent';
      requestedAccess: RepositoryAccessState;
      repository: Repository;
    }
  | {
      kind: 'ignored_stale';
      requestedAccess: RepositoryAccessState;
      reason: RepositoryAccessIgnoredReason;
      repository: Repository;
    };

export type PersistInstallationWebhookOutcome =
  | {
      kind: 'processed';
      installationDisposition: GithubInstallationWriteDisposition;
      installation: GithubInstallation;
      repositoryOutcomes: readonly RepositoryAccessMutationOutcome[];
      delivery: WebhookDelivery;
    }
  | {
      kind: 'ignored_stale';
      reason: GithubInstallationIgnoredReason | RepositoryAccessIgnoredReason;
      installation: GithubInstallation;
      repositoryOutcomes: readonly RepositoryAccessMutationOutcome[];
      delivery: WebhookDelivery;
    };

export type PersistInstallationRepositoriesWebhookOutcome =
  | {
      kind: 'processed';
      installationDisposition: GithubInstallationWriteDisposition;
      installation: GithubInstallation;
      repositoryOutcomes: readonly RepositoryAccessMutationOutcome[];
      delivery: WebhookDelivery;
    }
  | {
      kind: 'ignored_stale';
      reason: GithubInstallationIgnoredReason | RepositoryAccessIgnoredReason;
      installation: GithubInstallation;
      repositoryOutcomes: readonly RepositoryAccessMutationOutcome[];
      delivery: WebhookDelivery;
    };

export type GenerateQuizJobDisposition =
  'created' | 'already_exists' | 'reactivated';

export type GenerateQuizJobReconciliation =
  | {
      kind: 'scheduled';
      disposition: GenerateQuizJobDisposition;
      job: BackgroundJob;
      supersededJobs: readonly BackgroundJob[];
      supersededQuizIds: readonly string[];
    }
  | {
      kind: 'pull_request_closed';
      supersededJobs: readonly BackgroundJob[];
    };

export type PullRequestCheckRunIntentReconciliation =
  | ReserveGithubCheckRunIntentOutcome
  | {
      kind: 'pull_request_closed';
    };

export interface ReconcileGenerateQuizJobInput {
  githubRepositoryId: bigint;
  pullRequestNumber: number;
  baseSha: string;
  headSha: string;
  githubDeliveryId: string | null;
  action: RelevantPullRequestAction;
}

export type PullRequestWriteDisposition = 'created' | 'updated' | 'idempotent';

export type StalePullRequestReason =
  | 'GITHUB_UPDATED_AT_OLDER'
  | 'GITHUB_UPDATED_AT_TIE_CONFLICT'
  | 'HEAD_TRANSITION_CONFLICT';

export type PullRequestAuthorizationIgnoredReason =
  'INSTALLATION_NOT_ACTIVE' | 'REPOSITORY_ACCESS_REVOKED';

export type UpsertPullRequestOutcome =
  | {
      kind: PullRequestWriteDisposition;
      pullRequest: PullRequest;
    }
  | {
      kind: 'ignored_stale';
      reason: StalePullRequestReason;
      pullRequest: PullRequest;
    };

export type PersistPullRequestWebhookOutcome =
  | {
      kind: 'processed';
      installation: GithubInstallation;
      repository: Repository;
      pullRequest: PullRequest;
      pullRequestDisposition: PullRequestWriteDisposition;
      job: GenerateQuizJobReconciliation;
      checkRunIntent: PullRequestCheckRunIntentReconciliation;
      delivery: WebhookDelivery;
    }
  | {
      kind: 'ignored_stale';
      reason: StalePullRequestReason;
      installation: GithubInstallation;
      repository: Repository;
      pullRequest: PullRequest;
      delivery: WebhookDelivery;
    }
  | {
      kind: 'ignored_unauthorized';
      reason: PullRequestAuthorizationIgnoredReason;
      installation: GithubInstallation;
      repository: Repository | null;
      delivery: WebhookDelivery;
    };

export interface PersistenceClock {
  now(): Date;
}

export interface GithubWebhookPersistence {
  recordWebhookDelivery(
    input: RecordWebhookDeliveryInput,
  ): Promise<RecordWebhookDeliveryOutcome>;

  transitionWebhookDelivery(
    input: WebhookDeliveryTransitionInput,
  ): Promise<WebhookDelivery>;

  upsertGithubInstallation(
    input: GithubInstallationInput,
  ): Promise<UpsertGithubInstallationOutcome>;

  upsertInstallationRepository(
    input: GithubRepositoryInput,
  ): Promise<Repository>;

  upsertPullRequest(
    input: GithubPullRequestInput,
  ): Promise<UpsertPullRequestOutcome>;

  reconcileGenerateQuizJob(
    input: ReconcileGenerateQuizJobInput,
  ): Promise<GenerateQuizJobReconciliation>;

  persistInstallationWebhook(
    input: PersistInstallationWebhookInput,
  ): Promise<PersistInstallationWebhookOutcome>;

  persistInstallationRepositoriesWebhook(
    input: PersistInstallationRepositoriesWebhookInput,
  ): Promise<PersistInstallationRepositoriesWebhookOutcome>;

  persistPullRequestWebhook(
    input: PersistPullRequestWebhookInput,
  ): Promise<PersistPullRequestWebhookOutcome>;
}

export type WebhookPersistenceErrorCode =
  | 'INVALID_INPUT'
  | 'WEBHOOK_DELIVERY_NOT_FOUND'
  | 'INVALID_WEBHOOK_DELIVERY_TRANSITION'
  | 'STALE_WEBHOOK_DELIVERY_CLAIM'
  | 'GITHUB_INSTALLATION_NOT_FOUND'
  | 'REPOSITORY_NOT_FOUND'
  | 'PULL_REQUEST_NOT_FOUND'
  | 'STALE_PULL_REQUEST_HEAD'
  | 'PERSISTENCE_CONFLICT';

export class WebhookPersistenceError extends Error {
  readonly code: WebhookPersistenceErrorCode;

  constructor(
    code: WebhookPersistenceErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'WebhookPersistenceError';
    this.code = code;
  }
}

export class InvalidWebhookDeliveryTransitionError extends WebhookPersistenceError {
  readonly currentStatus: WebhookDelivery['status'];
  readonly requestedStatus: WebhookDelivery['status'];

  constructor(
    githubDeliveryId: string,
    currentStatus: WebhookDelivery['status'],
    requestedStatus: WebhookDelivery['status'],
  ) {
    super(
      'INVALID_WEBHOOK_DELIVERY_TRANSITION',
      `Webhook delivery ${githubDeliveryId} cannot transition from ${currentStatus} to ${requestedStatus}`,
    );
    this.name = 'InvalidWebhookDeliveryTransitionError';
    this.currentStatus = currentStatus;
    this.requestedStatus = requestedStatus;
  }
}

export class StaleWebhookDeliveryClaimError extends WebhookPersistenceError {
  readonly currentAttemptCount: number;
  readonly expectedAttemptCount: number;

  constructor(
    githubDeliveryId: string,
    currentAttemptCount: number,
    expectedAttemptCount: number,
  ) {
    super(
      'STALE_WEBHOOK_DELIVERY_CLAIM',
      `Webhook delivery ${githubDeliveryId} is claimed by attempt ${String(currentAttemptCount)}, not ${String(expectedAttemptCount)}`,
    );
    this.name = 'StaleWebhookDeliveryClaimError';
    this.currentAttemptCount = currentAttemptCount;
    this.expectedAttemptCount = expectedAttemptCount;
  }
}
