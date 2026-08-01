export const COGNITIVE_REVIEW_CHECK_NAME = 'Cognitive Review';
export const COGNITIVE_REVIEW_CHECK_EXTERNAL_ID_PREFIX = 'cognitive-review:v1';
export const COGNITIVE_REVIEW_COMMENT_MARKER =
  '<!-- cognitive-review:persistent-comment:v1 -->';

export type GitHubOutboundRoute =
  | 'GET /repos/{owner}/{repo}/commits/{ref}/check-runs'
  | 'POST /repos/{owner}/{repo}/check-runs'
  | 'PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}'
  | 'GET /repos/{owner}/{repo}/issues/comments/{comment_id}'
  | 'GET /repos/{owner}/{repo}/issues/{issue_number}/comments'
  | 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments'
  | 'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}';

export interface GitHubRequestResponse {
  readonly data: unknown;
}

export interface GitHubRequestAdapter {
  request(
    route: GitHubOutboundRoute,
    parameters: Readonly<Record<string, unknown>>,
  ): Promise<GitHubRequestResponse>;
}

export interface GitHubAppCredentials {
  readonly appId: number;
  readonly privateKey: string;
}

export interface GitHubAppAdapter {
  getInstallationRequestAdapter(
    installationId: number,
  ): Promise<GitHubRequestAdapter>;
}

export interface GitHubAppAdapterFactory {
  create(credentials: GitHubAppCredentials): Promise<GitHubAppAdapter>;
}

export interface GitHubAppClientFactoryDependencies {
  readonly appAdapterFactory?: GitHubAppAdapterFactory;
  readonly requestTimeoutMs?: number;
}

export interface GitHubPullRequestTarget {
  readonly repositoryId: number;
  readonly owner: string;
  readonly repository: string;
  readonly pullRequestId: number;
  readonly pullRequestNumber: number;
  readonly headSha: string;
}

export interface CognitiveReviewCheckRunIntent extends GitHubPullRequestTarget {
  readonly name: typeof COGNITIVE_REVIEW_CHECK_NAME;
  readonly externalId: string;
}

export interface CreateCognitiveReviewGitHubClientInput {
  readonly appId: number;
  readonly requestAdapter: GitHubRequestAdapter;
}

export interface CreateCognitiveReviewCheckRunInput {
  readonly target: GitHubPullRequestTarget;
  readonly detailsUrl: string;
}

export interface GitHubPassedReviewerSummary {
  readonly githubUserId: number;
  readonly login: string;
  readonly bestScore: number;
  readonly attemptCount: number;
}

interface GitHubCompletedCheckRunInputBase {
  readonly target: GitHubPullRequestTarget;
  readonly checkRunId: number;
  readonly detailsUrl: string;
}

interface GitHubReviewCheckRunInputBase extends GitHubCompletedCheckRunInputBase {
  readonly questionCount: number;
  readonly passingScore: number;
  readonly passedReviewers: readonly GitHubPassedReviewerSummary[];
}

export interface GitHubActionRequiredCheckRunInput extends GitHubReviewCheckRunInputBase {
  readonly state: 'action_required';
}

export interface GitHubSuccessCheckRunInput extends GitHubReviewCheckRunInputBase {
  readonly state: 'success';
}

export interface GitHubFailureCheckRunInput extends GitHubCompletedCheckRunInputBase {
  readonly state: 'failure';
  readonly failure: 'configuration' | 'quiz_generation';
}

export interface GitHubSupersededCheckRunInput extends GitHubCompletedCheckRunInputBase {
  readonly state: 'superseded';
}

export interface GitHubCancelledCheckRunInput extends GitHubCompletedCheckRunInputBase {
  readonly state: 'cancelled';
}

export type UpdateCognitiveReviewCheckRunInput =
  | GitHubActionRequiredCheckRunInput
  | GitHubSuccessCheckRunInput
  | GitHubFailureCheckRunInput
  | GitHubSupersededCheckRunInput
  | GitHubCancelledCheckRunInput;

export interface GitHubCheckRunReference extends GitHubPullRequestTarget {
  readonly checkRunId: number;
  readonly appId: number;
  readonly name: typeof COGNITIVE_REVIEW_CHECK_NAME;
  readonly externalId: string;
  readonly disposition: 'created' | 'reconciled' | 'updated';
  readonly status: 'in_progress' | 'completed';
  readonly conclusion:
    | 'action_required'
    | 'cancelled'
    | 'failure'
    | 'neutral'
    | 'success'
    | 'skipped'
    | 'stale'
    | 'timed_out'
    | null;
  readonly detailsUrl: string;
}

export type GitHubReviewerApproval = 'approved' | 'not_approved';
export type GitHubReviewerResult = 'passed' | 'not_passed';

export interface GitHubPullRequestCommentReviewer {
  readonly githubUserId: number;
  readonly login: string;
  readonly score: number;
  readonly attempt: number;
  readonly githubApproval: GitHubReviewerApproval;
  readonly result: GitHubReviewerResult;
}

export interface UpsertCognitiveReviewCommentInput {
  readonly target: GitHubPullRequestTarget;
  readonly storedCommentId: number | null;
  readonly passingScore: number;
  readonly reviewers: readonly GitHubPullRequestCommentReviewer[];
  readonly quizUrl: string;
  readonly superseded: boolean;
}

export interface GitHubPullRequestCommentReference extends GitHubPullRequestTarget {
  readonly commentId: number;
  readonly appId: number;
  readonly issueUrl: string;
  readonly disposition: 'created' | 'updated' | 'recovered';
}

export interface CognitiveReviewGitHubClient {
  createCheckRun(
    input: CreateCognitiveReviewCheckRunInput,
  ): Promise<GitHubCheckRunReference>;
  updateCheckRun(
    input: UpdateCognitiveReviewCheckRunInput,
  ): Promise<GitHubCheckRunReference>;
  upsertPullRequestComment(
    input: UpsertCognitiveReviewCommentInput,
  ): Promise<GitHubPullRequestCommentReference>;
}

export interface GitHubInstallationClientFactory {
  forInstallation(installationId: number): Promise<CognitiveReviewGitHubClient>;
}
