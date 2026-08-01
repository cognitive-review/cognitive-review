import type { z } from 'zod';

import {
  invalidProviderResponse,
  GitHubProviderError,
  toGitHubProviderError,
  validationErrorFromZod,
  type GitHubProviderOperation,
  type GitHubProviderValidationIssue,
} from './provider-errors';
import {
  checkRunResponseSchema,
  createCheckRunInputSchema,
  issueCommentListResponseSchema,
  issueCommentResponseSchema,
  updateCheckRunInputSchema,
  upsertCommentInputSchema,
} from './outbound-schemas';
import {
  COGNITIVE_REVIEW_CHECK_NAME,
  COGNITIVE_REVIEW_COMMENT_MARKER,
  type CognitiveReviewGitHubClient,
  type CreateCognitiveReviewCheckRunInput,
  type GitHubCheckRunReference,
  type GitHubOutboundRoute,
  type GitHubPullRequestCommentReference,
  type GitHubPullRequestTarget,
  type GitHubRequestAdapter,
  type UpdateCognitiveReviewCheckRunInput,
  type UpsertCognitiveReviewCommentInput,
} from './outbound-types';

const COMMENT_PAGE_SIZE = 100;
const MAX_COMMENT_PAGES = 100;
const MAX_COMMENT_BODY_LENGTH = 65_536;

type ParsedUpdateCheckRunInput = z.infer<typeof updateCheckRunInputSchema>;
type ParsedUpsertCommentInput = z.infer<typeof upsertCommentInputSchema>;

interface CompletedCheckOutput {
  readonly conclusion: 'action_required' | 'success' | 'failure' | 'cancelled';
  readonly title: string;
  readonly summary: string;
}

function issuesFromZod(error: z.ZodError): GitHubProviderValidationIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.length === 0 ? '<root>' : issue.path.map(String).join('.'),
    message: issue.message,
  }));
}

function parseInput<T>(
  schema: z.ZodType<T>,
  input: unknown,
  operation: GitHubProviderOperation,
): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw validationErrorFromZod(operation, result.error);
  }

  return result.data;
}

function parseProviderResponse<T>(
  schema: z.ZodType<T>,
  data: unknown,
  operation: GitHubProviderOperation,
): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw invalidProviderResponse(operation, issuesFromZod(result.error));
  }

  return result.data;
}

function markdownDestination(value: string): string {
  return value
    .replaceAll('\\', '%5C')
    .replaceAll('<', '%3C')
    .replaceAll('>', '%3E')
    .replaceAll('(', '%28')
    .replaceAll(')', '%29');
}

function renderReviewSummary(
  input: Extract<
    ParsedUpdateCheckRunInput,
    { readonly state: 'action_required' | 'success' }
  >,
): string {
  const reviewerLines =
    input.passedReviewers.length === 0
      ? ['- None']
      : input.passedReviewers.map((reviewer) => {
          const attempts =
            reviewer.attemptCount === 1
              ? '1 attempt'
              : `${String(reviewer.attemptCount)} attempts`;
          return `- @${reviewer.login} — best score ${String(reviewer.bestScore)}%, ${attempts}`;
        });

  return [
    `Questions: ${String(input.questionCount)}`,
    `Required score: ${String(input.passingScore)}%`,
    `Current head SHA: \`${input.target.headSha}\``,
    '',
    'Passed reviewers:',
    ...reviewerLines,
    '',
    `[Open Cognitive Review quiz](<${markdownDestination(input.detailsUrl)}>)`,
  ].join('\n');
}

function completedCheckOutput(
  input: ParsedUpdateCheckRunInput,
): CompletedCheckOutput {
  switch (input.state) {
    case 'action_required':
      return {
        conclusion: 'action_required',
        title: 'Reviewer comprehension required',
        summary: renderReviewSummary(input),
      };
    case 'success':
      return {
        conclusion: 'success',
        title: 'Cognitive Review passed',
        summary: renderReviewSummary(input),
      };
    case 'failure':
      return {
        conclusion: 'failure',
        title:
          input.failure === 'configuration'
            ? 'Cognitive Review configuration error'
            : 'Quiz generation failed',
        summary:
          input.failure === 'configuration'
            ? 'Cognitive Review could not load a valid repository configuration.'
            : 'Cognitive Review could not generate a valid quiz. Retry generation or review the configured model.',
      };
    case 'superseded':
      return {
        conclusion: 'cancelled',
        title: 'Cognitive Review superseded',
        summary:
          'Previous results were invalidated because the pull request changed.',
      };
    case 'cancelled':
      return {
        conclusion: 'cancelled',
        title: 'Cognitive Review cancelled',
        summary:
          'Cognitive Review was cancelled because the pull request was closed.',
      };
  }
}

function commentApprovalLabel(
  approval: ParsedUpsertCommentInput['reviewers'][number]['githubApproval'],
): string {
  switch (approval) {
    case 'approved':
      return 'Approved';
    case 'not_approved':
      return 'Not approved';
  }
}

function commentResultLabel(
  result: ParsedUpsertCommentInput['reviewers'][number]['result'],
): string {
  switch (result) {
    case 'passed':
      return 'Passed';
    case 'not_passed':
      return 'Not passed';
  }
}

function renderParsedComment(input: ParsedUpsertCommentInput): string {
  const rows = input.reviewers.map(
    (reviewer) =>
      `| @${reviewer.login} | ${String(reviewer.score)}% | ${String(reviewer.attempt)} | ${commentApprovalLabel(reviewer.githubApproval)} | ${commentResultLabel(reviewer.result)} |`,
  );

  const supersededNotice = input.superseded
    ? [
        '',
        'Previous results were invalidated because the pull request changed.',
      ]
    : [];

  return [
    COGNITIVE_REVIEW_COMMENT_MARKER,
    '## Cognitive Review',
    '',
    `Commit: \`${input.target.headSha.slice(0, 7)}\``,
    `Passing score: ${String(input.passingScore)}%`,
    ...supersededNotice,
    '',
    '| Reviewer | Score | Attempt | GitHub approval | Result |',
    '|---|---:|---:|---|---|',
    ...rows,
    '',
    `[Open Cognitive Review quiz](<${markdownDestination(input.quizUrl)}>)`,
  ].join('\n');
}

function commentTooLargeError(): GitHubProviderError {
  return new GitHubProviderError({
    code: 'VALIDATION_FAILED',
    kind: 'validation',
    operation: 'create_pull_request_comment',
    message: 'The rendered Cognitive Review comment is too large',
    retryable: false,
    status: null,
    retryAfterSeconds: null,
    issues: [
      {
        path: 'reviewers',
        message: 'rendered comment exceeds the GitHub content limit',
      },
    ],
  });
}

export function renderCognitiveReviewPullRequestComment(
  input: UpsertCognitiveReviewCommentInput,
): string {
  const parsed = parseInput(
    upsertCommentInputSchema,
    input,
    'create_pull_request_comment',
  );
  const body = renderParsedComment(parsed);

  if (body.length > MAX_COMMENT_BODY_LENGTH) {
    throw commentTooLargeError();
  }

  return body;
}

function referenceFor(
  target: GitHubPullRequestTarget,
  checkRunId: number,
  status: GitHubCheckRunReference['status'],
  conclusion: GitHubCheckRunReference['conclusion'],
  detailsUrl: string,
): GitHubCheckRunReference {
  return Object.freeze({
    ...target,
    checkRunId,
    name: COGNITIVE_REVIEW_CHECK_NAME,
    status,
    conclusion,
    detailsUrl,
  });
}

function commentReferenceFor(
  target: GitHubPullRequestTarget,
  commentId: number,
  disposition: GitHubPullRequestCommentReference['disposition'],
): GitHubPullRequestCommentReference {
  return Object.freeze({
    ...target,
    commentId,
    disposition,
  });
}

class CognitiveReviewGitHubClientImpl implements CognitiveReviewGitHubClient {
  private readonly commentLocks = new Map<string, Promise<void>>();

  constructor(private readonly requestAdapter: GitHubRequestAdapter) {}

  async createCheckRun(
    input: CreateCognitiveReviewCheckRunInput,
  ): Promise<GitHubCheckRunReference> {
    const parsed = parseInput(
      createCheckRunInputSchema,
      input,
      'create_check_run',
    );
    const data = await this.request(
      'create_check_run',
      'POST /repos/{owner}/{repo}/check-runs',
      {
        owner: parsed.target.owner,
        repo: parsed.target.repository,
        name: COGNITIVE_REVIEW_CHECK_NAME,
        head_sha: parsed.target.headSha,
        status: 'in_progress',
        details_url: parsed.detailsUrl,
        output: {
          title: 'Generating Cognitive Review quiz',
          summary: 'Quiz generation in progress',
        },
      },
    );
    const response = parseProviderResponse(
      checkRunResponseSchema,
      data,
      'create_check_run',
    );

    this.assertCheckRunResponse(response, {
      checkRunId: response.id,
      headSha: parsed.target.headSha,
      detailsUrl: parsed.detailsUrl,
      status: 'in_progress',
      conclusion: null,
      operation: 'create_check_run',
    });

    return referenceFor(
      parsed.target,
      response.id,
      'in_progress',
      null,
      parsed.detailsUrl,
    );
  }

  async updateCheckRun(
    input: UpdateCognitiveReviewCheckRunInput,
  ): Promise<GitHubCheckRunReference> {
    const parsed = parseInput(
      updateCheckRunInputSchema,
      input,
      'update_check_run',
    );
    const output = completedCheckOutput(parsed);
    const data = await this.request(
      'update_check_run',
      'PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}',
      {
        owner: parsed.target.owner,
        repo: parsed.target.repository,
        check_run_id: parsed.checkRunId,
        name: COGNITIVE_REVIEW_CHECK_NAME,
        details_url: parsed.detailsUrl,
        status: 'completed',
        conclusion: output.conclusion,
        output: {
          title: output.title,
          summary: output.summary,
        },
      },
    );
    const response = parseProviderResponse(
      checkRunResponseSchema,
      data,
      'update_check_run',
    );

    this.assertCheckRunResponse(response, {
      checkRunId: parsed.checkRunId,
      headSha: parsed.target.headSha,
      detailsUrl: parsed.detailsUrl,
      status: 'completed',
      conclusion: output.conclusion,
      operation: 'update_check_run',
    });

    return referenceFor(
      parsed.target,
      response.id,
      'completed',
      output.conclusion,
      parsed.detailsUrl,
    );
  }

  async upsertPullRequestComment(
    input: UpsertCognitiveReviewCommentInput,
  ): Promise<GitHubPullRequestCommentReference> {
    const parsed = parseInput(
      upsertCommentInputSchema,
      input,
      'create_pull_request_comment',
    );
    const key = `${String(parsed.target.repositoryId)}:${String(parsed.target.pullRequestId)}`;

    return this.withCommentLock(key, async () => {
      const body = renderParsedComment(parsed);
      if (body.length > MAX_COMMENT_BODY_LENGTH) {
        throw commentTooLargeError();
      }

      if (parsed.storedCommentId !== null) {
        const storedComment = await this.getMarkedComment(
          parsed,
          parsed.storedCommentId,
        );
        if (storedComment !== null) {
          const updatedId = await this.updateComment(
            parsed,
            storedComment,
            body,
          );
          if (updatedId !== null) {
            return commentReferenceFor(parsed.target, updatedId, 'updated');
          }
        }
      }

      for (let recoveryAttempt = 0; recoveryAttempt < 2; recoveryAttempt += 1) {
        const recoveredCommentId = await this.findMarkedComment(parsed);
        if (recoveredCommentId === null) {
          const createdId = await this.createComment(parsed, body);
          return commentReferenceFor(parsed.target, createdId, 'created');
        }

        const updatedId = await this.updateComment(
          parsed,
          recoveredCommentId,
          body,
        );
        if (updatedId !== null) {
          return commentReferenceFor(parsed.target, updatedId, 'recovered');
        }
      }

      throw toGitHubProviderError(
        new Error('comment changed during recovery'),
        'update_pull_request_comment',
      );
    });
  }

  private async request(
    operation: GitHubProviderOperation,
    route: GitHubOutboundRoute,
    parameters: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    try {
      const response = await this.requestAdapter.request(route, parameters);
      return response.data;
    } catch (error: unknown) {
      throw toGitHubProviderError(error, operation);
    }
  }

  private assertCheckRunResponse(
    response: z.infer<typeof checkRunResponseSchema>,
    expected: {
      readonly checkRunId: number;
      readonly headSha: string;
      readonly detailsUrl: string;
      readonly status: 'in_progress' | 'completed';
      readonly conclusion: CompletedCheckOutput['conclusion'] | null;
      readonly operation: 'create_check_run' | 'update_check_run';
    },
  ): void {
    const issues: GitHubProviderValidationIssue[] = [];
    if (response.id !== expected.checkRunId) {
      issues.push({
        path: 'id',
        message: 'check run ID does not match the requested resource',
      });
    }
    if (response.name !== COGNITIVE_REVIEW_CHECK_NAME) {
      issues.push({
        path: 'name',
        message: 'check run name is not Cognitive Review',
      });
    }
    if (response.head_sha !== expected.headSha) {
      issues.push({
        path: 'head_sha',
        message: 'check run head SHA does not match the pull request target',
      });
    }
    if (response.details_url !== expected.detailsUrl) {
      issues.push({
        path: 'details_url',
        message: 'check run details URL does not match the requested URL',
      });
    }
    if (response.status !== expected.status) {
      issues.push({
        path: 'status',
        message: 'check run status does not match the requested state',
      });
    }
    if (response.conclusion !== expected.conclusion) {
      issues.push({
        path: 'conclusion',
        message: 'check run conclusion does not match the requested state',
      });
    }

    if (issues.length > 0) {
      throw invalidProviderResponse(expected.operation, issues);
    }
  }

  private async getMarkedComment(
    input: ParsedUpsertCommentInput,
    commentId: number,
  ): Promise<number | null> {
    let data: unknown;
    try {
      data = await this.request(
        'get_pull_request_comment',
        'GET /repos/{owner}/{repo}/issues/comments/{comment_id}',
        {
          owner: input.target.owner,
          repo: input.target.repository,
          comment_id: commentId,
        },
      );
    } catch (error: unknown) {
      if (error instanceof GitHubProviderError && error.status === 404) {
        return null;
      }
      throw error;
    }

    const response = parseProviderResponse(
      issueCommentResponseSchema,
      data,
      'get_pull_request_comment',
    );
    if (response.id !== commentId) {
      throw invalidProviderResponse('get_pull_request_comment', [
        {
          path: 'id',
          message: 'comment ID does not match the requested comment',
        },
      ]);
    }

    return response.body?.includes(COGNITIVE_REVIEW_COMMENT_MARKER) === true
      ? response.id
      : null;
  }

  private async findMarkedComment(
    input: ParsedUpsertCommentInput,
  ): Promise<number | null> {
    for (let page = 1; page <= MAX_COMMENT_PAGES; page += 1) {
      const data = await this.request(
        'list_pull_request_comments',
        'GET /repos/{owner}/{repo}/issues/{issue_number}/comments',
        {
          owner: input.target.owner,
          repo: input.target.repository,
          issue_number: input.target.pullRequestNumber,
          per_page: COMMENT_PAGE_SIZE,
          page,
        },
      );
      const comments = parseProviderResponse(
        issueCommentListResponseSchema,
        data,
        'list_pull_request_comments',
      );
      const markedComment = comments.find(
        (comment) =>
          comment.body?.includes(COGNITIVE_REVIEW_COMMENT_MARKER) === true,
      );
      if (markedComment !== undefined) {
        return markedComment.id;
      }

      if (comments.length < COMMENT_PAGE_SIZE) {
        return null;
      }
    }

    throw toGitHubProviderError(
      new Error('comment lookup exceeded safe pagination limit'),
      'list_pull_request_comments',
    );
  }

  private async updateComment(
    input: ParsedUpsertCommentInput,
    commentId: number,
    body: string,
  ): Promise<number | null> {
    let data: unknown;
    try {
      data = await this.request(
        'update_pull_request_comment',
        'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}',
        {
          owner: input.target.owner,
          repo: input.target.repository,
          comment_id: commentId,
          body,
        },
      );
    } catch (error: unknown) {
      if (error instanceof GitHubProviderError && error.status === 404) {
        return null;
      }
      throw error;
    }

    const response = parseProviderResponse(
      issueCommentResponseSchema,
      data,
      'update_pull_request_comment',
    );
    this.assertCommentResponse(
      response,
      commentId,
      body,
      'update_pull_request_comment',
    );
    return response.id;
  }

  private async createComment(
    input: ParsedUpsertCommentInput,
    body: string,
  ): Promise<number> {
    const data = await this.request(
      'create_pull_request_comment',
      'POST /repos/{owner}/{repo}/issues/{issue_number}/comments',
      {
        owner: input.target.owner,
        repo: input.target.repository,
        issue_number: input.target.pullRequestNumber,
        body,
      },
    );
    const response = parseProviderResponse(
      issueCommentResponseSchema,
      data,
      'create_pull_request_comment',
    );
    this.assertCommentResponse(
      response,
      response.id,
      body,
      'create_pull_request_comment',
    );
    return response.id;
  }

  private assertCommentResponse(
    response: z.infer<typeof issueCommentResponseSchema>,
    expectedId: number,
    expectedBody: string,
    operation: 'create_pull_request_comment' | 'update_pull_request_comment',
  ): void {
    const issues: GitHubProviderValidationIssue[] = [];
    if (response.id !== expectedId) {
      issues.push({
        path: 'id',
        message: 'comment ID does not match the requested comment',
      });
    }
    if (
      response.body !== expectedBody ||
      !expectedBody.includes(COGNITIVE_REVIEW_COMMENT_MARKER)
    ) {
      issues.push({
        path: 'body',
        message: 'comment body does not match the rendered persistent comment',
      });
    }

    if (issues.length > 0) {
      throw invalidProviderResponse(operation, issues);
    }
  }

  private async withCommentLock<T>(
    key: string,
    action: () => Promise<T>,
  ): Promise<T> {
    const previous = this.commentLocks.get(key) ?? Promise.resolve();
    const result = previous.then(action);
    const completion = result.then(
      () => undefined,
      () => undefined,
    );
    this.commentLocks.set(key, completion);

    try {
      return await result;
    } finally {
      if (this.commentLocks.get(key) === completion) {
        this.commentLocks.delete(key);
      }
    }
  }
}

export function createCognitiveReviewGitHubClient(
  requestAdapter: GitHubRequestAdapter,
): CognitiveReviewGitHubClient {
  return new CognitiveReviewGitHubClientImpl(requestAdapter);
}
