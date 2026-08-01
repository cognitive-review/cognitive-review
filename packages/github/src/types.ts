export interface GitHubUser {
  readonly id: number;
  readonly login: string;
}

export interface GitHubAccount extends GitHubUser {
  readonly type: 'User' | 'Organization';
}

export interface GitHubRepositoryReference {
  readonly id: number;
  readonly owner: string;
  readonly name: string;
  readonly fullName: string;
  readonly isPrivate: boolean;
}

export interface GitHubRepository extends GitHubRepositoryReference {
  readonly ownerId: number;
  readonly defaultBranch: string | null;
  readonly isArchived: boolean;
}

export type GitHubPullRequestState = 'OPEN' | 'CLOSED' | 'MERGED';

export interface GitHubPullRequest {
  readonly id: number;
  readonly number: number;
  readonly title: string;
  readonly body: string | null;
  readonly state: GitHubPullRequestState;
  readonly isDraft: boolean;
  readonly author: GitHubUser;
  readonly baseSha: string;
  readonly headSha: string;
  readonly htmlUrl: string;
  readonly openedAt: string;
  readonly updatedAt: string;
  readonly closedAt: string | null;
  readonly mergedAt: string | null;
}

export type GitHubPullRequestLifecycleAction =
  'opened' | 'reopened' | 'ready_for_review' | 'closed';

export type GitHubPullRequestAction =
  GitHubPullRequestLifecycleAction | 'synchronize';

interface GitHubPullRequestWebhookEventBase {
  readonly event: 'pull_request';
  readonly installationId: number;
  readonly repository: GitHubRepository;
  readonly pullRequest: GitHubPullRequest;
}

export interface GitHubPullRequestLifecycleWebhookEvent extends GitHubPullRequestWebhookEventBase {
  readonly action: GitHubPullRequestLifecycleAction;
  readonly previousHeadSha: null;
}

export interface GitHubPullRequestSynchronizeWebhookEvent extends GitHubPullRequestWebhookEventBase {
  readonly action: 'synchronize';
  readonly previousHeadSha: string;
}

export type GitHubPullRequestWebhookEvent =
  | GitHubPullRequestLifecycleWebhookEvent
  | GitHubPullRequestSynchronizeWebhookEvent;

export type GitHubPullRequestReviewAction = 'submitted' | 'dismissed';

export type GitHubPullRequestReviewState =
  'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED';

export interface GitHubPullRequestReviewWebhookEvent {
  readonly event: 'pull_request_review';
  readonly action: GitHubPullRequestReviewAction;
  readonly installationId: number;
  readonly repository: GitHubRepository;
  readonly pullRequest: GitHubPullRequest;
  readonly review: {
    readonly id: number;
    readonly user: GitHubUser;
    readonly state: GitHubPullRequestReviewState;
    readonly commitSha: string;
    readonly submittedAt: string;
  };
}

export type GitHubInstallationAction =
  'created' | 'deleted' | 'suspend' | 'unsuspend' | 'new_permissions_accepted';

export interface GitHubInstallation {
  readonly id: number;
  readonly account: GitHubAccount;
  readonly repositorySelection: 'all' | 'selected';
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly suspendedAt: string | null;
}

export interface GitHubInstallationWebhookEvent {
  readonly event: 'installation';
  readonly action: GitHubInstallationAction;
  readonly installation: GitHubInstallation;
  readonly repositories: readonly GitHubRepositoryReference[];
}

export interface GitHubInstallationRepositoriesWebhookEvent {
  readonly event: 'installation_repositories';
  readonly action: 'added' | 'removed';
  readonly installation: GitHubInstallation;
  readonly addedRepositories: readonly GitHubRepositoryReference[];
  readonly removedRepositories: readonly GitHubRepositoryReference[];
}

export type GitHubWebhookEvent =
  | GitHubPullRequestWebhookEvent
  | GitHubPullRequestReviewWebhookEvent
  | GitHubInstallationWebhookEvent
  | GitHubInstallationRepositoriesWebhookEvent;

export interface GitHubWebhookProcessResult {
  readonly disposition: 'process';
  readonly deliveryId: string;
  readonly webhook: GitHubWebhookEvent;
}

export interface GitHubWebhookIgnoredResult {
  readonly disposition: 'ignored';
  readonly deliveryId: string;
  readonly eventName: string;
  readonly action: string | null;
  readonly reason: 'unsupported_event' | 'unsupported_action';
}

export type GitHubWebhookResult =
  GitHubWebhookProcessResult | GitHubWebhookIgnoredResult;

export interface GitHubWebhookRequest {
  readonly rawBody: Uint8Array;
  readonly headers: Readonly<Record<string, unknown>>;
  readonly secret: string;
}
