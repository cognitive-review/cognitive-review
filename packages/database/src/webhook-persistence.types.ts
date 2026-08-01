import type {
  BackgroundJob,
  GithubInstallation,
  PullRequest,
  Repository,
  WebhookDelivery,
} from './schema/index.js';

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
      to: 'PROCESSED' | 'IGNORED';
    }
  | {
      githubDeliveryId: string;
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
  statusChangedAt: Date;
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
}

export interface PersistInstallationWebhookInput {
  githubDeliveryId: string;
  installation: GithubInstallationInput;
}

export interface PersistInstallationRepositoriesWebhookInput {
  githubDeliveryId: string;
  installation: GithubInstallationInput;
  repositories: readonly GithubRepositoryInput[];
}

export interface PersistPullRequestWebhookInput {
  githubDeliveryId: string;
  action: RelevantPullRequestAction;
  installation: GithubInstallationInput;
  repository: GithubRepositoryInput;
  pullRequest: GithubPullRequestInput;
}

export interface PersistInstallationWebhookOutcome {
  installation: GithubInstallation;
  delivery: WebhookDelivery;
}

export interface PersistInstallationRepositoriesWebhookOutcome {
  installation: GithubInstallation;
  repositories: readonly Repository[];
  delivery: WebhookDelivery;
}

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

export interface ReconcileGenerateQuizJobInput {
  githubRepositoryId: bigint;
  pullRequestNumber: number;
  baseSha: string;
  headSha: string;
  githubDeliveryId: string | null;
  action: RelevantPullRequestAction;
}

export interface PersistPullRequestWebhookOutcome {
  installation: GithubInstallation;
  repository: Repository;
  pullRequest: PullRequest;
  job: GenerateQuizJobReconciliation;
  delivery: WebhookDelivery;
}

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
  ): Promise<GithubInstallation>;

  upsertInstallationRepository(
    input: GithubRepositoryInput,
  ): Promise<Repository>;

  upsertPullRequest(input: GithubPullRequestInput): Promise<PullRequest>;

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
