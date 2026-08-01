import { describe, expect, it } from 'vitest';

import {
  COGNITIVE_REVIEW_COMMENT_MARKER,
  createCognitiveReviewGitHubClient,
  renderCognitiveReviewPullRequestComment,
  type GitHubOutboundRoute,
  type GitHubPullRequestCommentReviewer,
  type GitHubRequestAdapter,
  type GitHubRequestResponse,
  type UpsertCognitiveReviewCommentInput,
} from './index';
import { GitHubProviderError } from './provider-errors';

const HEAD_SHA = 'b'.repeat(40);
const QUIZ_URL = 'https://app.cognitivereview.dev/q/synthetic-quiz';
const APP_ID = 12_345;

const TARGET = {
  repositoryId: 10_002,
  owner: 'example-org',
  repository: 'synthetic-repository',
  pullRequestId: 20_002,
  pullRequestNumber: 84,
  headSha: HEAD_SHA,
} as const;

const ISSUE_URL = `https://api.github.com/repos/${TARGET.owner}/${TARGET.repository}/issues/${String(TARGET.pullRequestNumber)}`;

const PASSING_REVIEWER: GitHubPullRequestCommentReviewer = {
  githubUserId: 30_001,
  login: 'passing-reviewer',
  score: 90,
  attempt: 2,
  githubApproval: 'approved',
  result: 'passed',
};

const LEARNING_REVIEWER: GitHubPullRequestCommentReviewer = {
  githubUserId: 30_002,
  login: 'learning-reviewer',
  score: 60,
  attempt: 1,
  githubApproval: 'not_approved',
  result: 'not_passed',
};

const COMMENT_INPUT: UpsertCognitiveReviewCommentInput = {
  target: TARGET,
  storedCommentId: null,
  passingScore: 80,
  reviewers: [PASSING_REVIEWER, LEARNING_REVIEWER],
  quizUrl: QUIZ_URL,
  superseded: false,
};

interface RecordedRequest {
  readonly route: GitHubOutboundRoute;
  readonly parameters: Readonly<Record<string, unknown>>;
}

interface StoredComment {
  readonly id: number;
  body: string;
  readonly issue_url: string;
  readonly performed_via_github_app: { readonly id: number } | null;
}

interface InitialComment {
  readonly id: number;
  readonly body: string;
  readonly issue_url?: string;
  readonly performed_via_github_app?: { readonly id: number } | null;
}

function notFoundError(): unknown {
  return {
    name: 'RequestError',
    status: 404,
    message: 'Not Found',
    response: {
      status: 404,
      headers: {},
      data: { secret_provider_body: 'must-not-cross-the-boundary' },
    },
  };
}

class StatefulCommentAdapter implements GitHubRequestAdapter {
  readonly requests: RecordedRequest[] = [];
  readonly comments = new Map<number, StoredComment>();
  private nextCommentId = 90_000;

  constructor(initialComments: readonly InitialComment[] = []) {
    initialComments.forEach((comment) => {
      this.comments.set(comment.id, {
        ...comment,
        issue_url: comment.issue_url ?? ISSUE_URL,
        performed_via_github_app:
          comment.performed_via_github_app === undefined
            ? { id: APP_ID }
            : comment.performed_via_github_app,
      });
    });
  }

  async request(
    route: GitHubOutboundRoute,
    parameters: Readonly<Record<string, unknown>>,
  ): Promise<GitHubRequestResponse> {
    this.requests.push({ route, parameters });

    if (route === 'GET /repos/{owner}/{repo}/issues/comments/{comment_id}') {
      const commentId = parameters['comment_id'];
      if (typeof commentId !== 'number') {
        throw new Error('Synthetic adapter expected a numeric comment ID');
      }
      const comment = this.comments.get(commentId);
      if (comment === undefined) {
        throw notFoundError();
      }
      return { data: { ...comment } };
    }

    if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}/comments') {
      await Promise.resolve();
      const page = parameters['page'];
      const perPage = parameters['per_page'];
      if (typeof page !== 'number' || typeof perPage !== 'number') {
        throw new Error('Synthetic adapter expected pagination parameters');
      }
      const comments = [...this.comments.values()].sort(
        (left, right) => left.id - right.id,
      );
      const start = (page - 1) * perPage;
      return {
        data: comments.slice(start, start + perPage).map((comment) => ({
          ...comment,
        })),
      };
    }

    if (route === 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments') {
      const body = parameters['body'];
      if (typeof body !== 'string') {
        throw new Error('Synthetic adapter expected a comment body');
      }
      const comment = {
        id: this.nextCommentId,
        body,
        issue_url: ISSUE_URL,
        performed_via_github_app: { id: APP_ID },
      };
      this.nextCommentId += 1;
      this.comments.set(comment.id, comment);
      return { data: { ...comment } };
    }

    if (route === 'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}') {
      const commentId = parameters['comment_id'];
      const body = parameters['body'];
      if (typeof commentId !== 'number' || typeof body !== 'string') {
        throw new Error('Synthetic adapter expected update parameters');
      }
      if (!this.comments.has(commentId)) {
        throw notFoundError();
      }
      const existing = this.comments.get(commentId);
      if (existing === undefined) {
        throw notFoundError();
      }
      const comment = { ...existing, body };
      this.comments.set(commentId, comment);
      return { data: { ...comment } };
    }

    throw new Error(`Unexpected synthetic route: ${route}`);
  }
}

function clientFor(adapter: GitHubRequestAdapter) {
  return createCognitiveReviewGitHubClient({
    appId: APP_ID,
    requestAdapter: adapter,
  });
}

async function captureProviderError(
  operation: Promise<unknown>,
): Promise<GitHubProviderError> {
  try {
    await operation;
  } catch (error: unknown) {
    if (error instanceof GitHubProviderError) {
      return error;
    }

    throw error;
  }

  throw new Error('Expected a GitHubProviderError');
}

describe('Cognitive Review persistent pull request comment', () => {
  it('renders the specification table with a stable hidden marker', () => {
    const body = renderCognitiveReviewPullRequestComment(COMMENT_INPUT);

    expect(body).toBe(
      [
        '<!-- cognitive-review:persistent-comment:v1 -->',
        '## Cognitive Review',
        '',
        `Commit: \`${HEAD_SHA.slice(0, 7)}\``,
        'Passing score: 80%',
        '',
        '| Reviewer | Score | Attempt | GitHub approval | Result |',
        '|---|---:|---:|---|---|',
        '| @passing-reviewer | 90% | 2 | Approved | Passed |',
        '| @learning-reviewer | 60% | 1 | Not approved | Not passed |',
        '',
        `[Open Cognitive Review quiz](<${QUIZ_URL}>)`,
      ].join('\n'),
    );
    expect(body.match(/cognitive-review:persistent-comment:v1/g)).toHaveLength(
      1,
    );
  });

  it('renders the superseded result notice without exposing full answers', () => {
    const body = renderCognitiveReviewPullRequestComment({
      ...COMMENT_INPUT,
      superseded: true,
    });

    expect(body).toContain(
      'Previous results were invalidated because the pull request changed.',
    );
    expect(body).not.toContain('correct answer');
    expect(body).not.toContain(HEAD_SHA);
  });

  it('escapes a valid URL before placing it in a Markdown destination', () => {
    const body = renderCognitiveReviewPullRequestComment({
      ...COMMENT_INPUT,
      quizUrl: 'https://app.cognitivereview.dev/q/(synthetic)',
    });

    expect(body).toContain(
      '[Open Cognitive Review quiz](<https://app.cognitivereview.dev/q/%28synthetic%29>)',
    );
    expect(body).not.toContain('/q/(synthetic)');
  });

  it('updates the stored marked comment using exact GitHub parameters', async () => {
    const existingBody = `${COGNITIVE_REVIEW_COMMENT_MARKER}\nold content`;
    const adapter = new StatefulCommentAdapter([
      { id: 70_001, body: existingBody },
    ]);
    const client = clientFor(adapter);

    const result = await client.upsertPullRequestComment({
      ...COMMENT_INPUT,
      storedCommentId: 70_001,
    });
    const renderedBody = renderCognitiveReviewPullRequestComment({
      ...COMMENT_INPUT,
      storedCommentId: 70_001,
    });

    expect(result).toEqual({
      ...TARGET,
      commentId: 70_001,
      appId: APP_ID,
      issueUrl: ISSUE_URL,
      disposition: 'updated',
    });
    expect(adapter.requests).toEqual([
      {
        route: 'GET /repos/{owner}/{repo}/issues/comments/{comment_id}',
        parameters: {
          owner: TARGET.owner,
          repo: TARGET.repository,
          comment_id: 70_001,
        },
      },
      {
        route: 'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}',
        parameters: {
          owner: TARGET.owner,
          repo: TARGET.repository,
          comment_id: 70_001,
          body: renderedBody,
        },
      },
    ]);
    expect(Object.isFrozen(result)).toBe(true);
  });

  it('recovers by marker when the stored comment ID is stale', async () => {
    const adapter = new StatefulCommentAdapter([
      {
        id: 70_002,
        body: `${COGNITIVE_REVIEW_COMMENT_MARKER}\nrecover me`,
      },
    ]);
    const client = clientFor(adapter);

    const result = await client.upsertPullRequestComment({
      ...COMMENT_INPUT,
      storedCommentId: 999_999,
    });

    expect(result).toMatchObject({
      commentId: 70_002,
      disposition: 'recovered',
    });
    expect(adapter.requests.map((request) => request.route)).toEqual([
      'GET /repos/{owner}/{repo}/issues/comments/{comment_id}',
      'GET /repos/{owner}/{repo}/issues/{issue_number}/comments',
      'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}',
    ]);
    expect(
      adapter.requests.filter((request) => request.route.startsWith('POST')),
    ).toHaveLength(0);
  });

  it('does not overwrite an unrelated comment referenced by a stale stored ID', async () => {
    const unrelatedBody = 'A human-authored comment that must remain intact.';
    const adapter = new StatefulCommentAdapter([
      { id: 70_003, body: unrelatedBody },
      {
        id: 70_004,
        body: `${COGNITIVE_REVIEW_COMMENT_MARKER}\nrecover me`,
      },
    ]);
    const client = clientFor(adapter);

    const result = await client.upsertPullRequestComment({
      ...COMMENT_INPUT,
      storedCommentId: 70_003,
    });

    expect(result).toMatchObject({
      commentId: 70_004,
      disposition: 'recovered',
    });
    expect(adapter.comments.get(70_003)?.body).toBe(unrelatedBody);
  });

  it.each([
    {
      label: 'forged marker without App attribution',
      comment: {
        id: 70_010,
        body: `${COGNITIVE_REVIEW_COMMENT_MARKER}\nforged by a user`,
        performed_via_github_app: null,
      },
    },
    {
      label: 'marked comment on another pull request',
      comment: {
        id: 70_011,
        body: `${COGNITIVE_REVIEW_COMMENT_MARKER}\nwrong pull request`,
        issue_url:
          'https://api.github.com/repos/example-org/synthetic-repository/issues/85',
      },
    },
    {
      label: 'marked comment from another GitHub App',
      comment: {
        id: 70_012,
        body: `${COGNITIVE_REVIEW_COMMENT_MARKER}\nwrong App`,
        performed_via_github_app: { id: APP_ID + 1 },
      },
    },
  ] satisfies readonly {
    readonly label: string;
    readonly comment: InitialComment;
  }[])('does not adopt a $label', async ({ comment }) => {
    const adapter = new StatefulCommentAdapter([comment]);
    const originalBody = comment.body;

    const result = await clientFor(adapter).upsertPullRequestComment({
      ...COMMENT_INPUT,
      storedCommentId: comment.id,
    });

    expect(result).toMatchObject({
      commentId: 90_000,
      disposition: 'created',
      appId: APP_ID,
      issueUrl: ISSUE_URL,
    });
    expect(adapter.comments.get(comment.id)?.body).toBe(originalBody);
    expect(
      adapter.requests.filter(
        (request) =>
          request.route ===
          'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}',
      ),
    ).toHaveLength(0);
  });

  it('creates the persistent comment only after marker lookup finds none', async () => {
    const adapter = new StatefulCommentAdapter();
    const client = clientFor(adapter);

    const result = await client.upsertPullRequestComment(COMMENT_INPUT);

    expect(result).toMatchObject({
      commentId: 90_000,
      disposition: 'created',
    });
    expect(adapter.requests.map((request) => request.route)).toEqual([
      'GET /repos/{owner}/{repo}/issues/{issue_number}/comments',
      'POST /repos/{owner}/{repo}/issues/{issue_number}/comments',
    ]);
    expect(adapter.requests[0]?.parameters).toEqual({
      owner: TARGET.owner,
      repo: TARGET.repository,
      issue_number: TARGET.pullRequestNumber,
      per_page: 100,
      page: 1,
    });
  });

  it('finds an existing marker beyond the first comment page', async () => {
    const comments = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      body: `Unrelated synthetic comment ${String(index + 1)}`,
    }));
    comments.push({
      id: 101,
      body: `${COGNITIVE_REVIEW_COMMENT_MARKER}\nexisting`,
    });
    const adapter = new StatefulCommentAdapter(comments);
    const client = clientFor(adapter);

    const result = await client.upsertPullRequestComment(COMMENT_INPUT);

    expect(result).toMatchObject({ commentId: 101, disposition: 'recovered' });
    const listRequests = adapter.requests.filter((request) =>
      request.route.includes('/comments'),
    );
    expect(listRequests[0]?.parameters['page']).toBe(1);
    expect(listRequests[1]?.parameters['page']).toBe(2);
    expect(
      adapter.requests.some((request) => request.route.startsWith('POST')),
    ).toBe(false);
  });

  it('does not duplicate a comment across repeated recovery without a stored ID', async () => {
    const adapter = new StatefulCommentAdapter();
    const client = clientFor(adapter);

    const first = await client.upsertPullRequestComment(COMMENT_INPUT);
    const second = await client.upsertPullRequestComment(COMMENT_INPUT);

    expect(first.disposition).toBe('created');
    expect(second).toMatchObject({
      commentId: first.commentId,
      disposition: 'recovered',
    });
    expect(
      adapter.requests.filter((request) => request.route.startsWith('POST')),
    ).toHaveLength(1);
  });

  it('serializes concurrent upserts to avoid creating duplicate comments', async () => {
    const adapter = new StatefulCommentAdapter();
    const client = clientFor(adapter);

    const [first, second] = await Promise.all([
      client.upsertPullRequestComment(COMMENT_INPUT),
      client.upsertPullRequestComment(COMMENT_INPUT),
    ]);

    expect(new Set([first.commentId, second.commentId])).toEqual(
      new Set([90_000]),
    );
    expect(
      adapter.requests.filter((request) => request.route.startsWith('POST')),
    ).toHaveLength(1);
  });

  it.each([
    {
      label: 'unsafe reviewer login',
      input: {
        ...COMMENT_INPUT,
        reviewers: [
          {
            ...PASSING_REVIEWER,
            login: '<script>alert-token</script>',
          },
        ],
      },
      issuePath: 'reviewers.0.login',
    },
    {
      label: 'result inconsistent with score',
      input: {
        ...COMMENT_INPUT,
        reviewers: [
          {
            ...PASSING_REVIEWER,
            score: 79,
            result: 'passed' as const,
          },
        ],
      },
      issuePath: 'reviewers.0.result',
    },
    {
      label: 'invalid reviewer ID',
      input: {
        ...COMMENT_INPUT,
        reviewers: [
          {
            ...PASSING_REVIEWER,
            githubUserId: 0,
          },
        ],
      },
      issuePath: 'reviewers.0.githubUserId',
    },
    {
      label: 'unsafe quiz URL',
      input: {
        ...COMMENT_INPUT,
        quizUrl: 'javascript:alert(1)',
      },
      issuePath: 'quizUrl',
    },
    {
      label: 'invalid stored comment ID',
      input: {
        ...COMMENT_INPUT,
        storedCommentId: -1,
      },
      issuePath: 'storedCommentId',
    },
  ])(
    'rejects $label before rendering or requesting GitHub',
    async (testCase) => {
      const adapter = new StatefulCommentAdapter();
      const client = clientFor(adapter);

      const error = await captureProviderError(
        client.upsertPullRequestComment(testCase.input),
      );

      expect(error).toMatchObject({
        code: 'VALIDATION_FAILED',
        kind: 'validation',
      });
      expect(error.issues.map((issue) => issue.path)).toContain(
        testCase.issuePath,
      );
      expect(adapter.requests).toHaveLength(0);
      expect(JSON.stringify(error)).not.toContain('alert-token');
    },
  );

  it('rejects undeclared content so answers and secrets cannot enter the comment', async () => {
    const adapter = new StatefulCommentAdapter();
    const client = clientFor(adapter);
    const inputWithForbiddenContent = {
      ...COMMENT_INPUT,
      answers: ['synthetic-correct-answer'],
      privateKey: 'synthetic-private-key',
    };

    const error = await captureProviderError(
      client.upsertPullRequestComment(inputWithForbiddenContent),
    );

    expect(error.code).toBe('VALIDATION_FAILED');
    expect(adapter.requests).toHaveLength(0);
    expect(JSON.stringify(error)).not.toContain('synthetic-correct-answer');
    expect(JSON.stringify(error)).not.toContain('synthetic-private-key');
  });
});
