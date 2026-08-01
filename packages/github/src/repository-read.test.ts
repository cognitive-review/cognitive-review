import { describe, expect, it } from 'vitest';

import { createCognitiveReviewGitHubClient } from './outbound-client';
import { GitHubProviderError } from './provider-errors';
import type {
  GitHubOutboundRoute,
  GitHubPullRequestAnalysisTarget,
  GitHubPullRequestTarget,
  GitHubRequestAdapter,
} from './outbound-types';

const HEAD_SHA = 'a'.repeat(40);
const BASE_SHA = 'b'.repeat(40);
const BLOB_SHA = 'c'.repeat(40);
const TARGET: GitHubPullRequestAnalysisTarget = {
  repositoryId: 10_001,
  owner: 'cognitive-review',
  repository: 'cognitive-review',
  pullRequestId: 20_001,
  pullRequestNumber: 42,
  headSha: HEAD_SHA,
  baseSha: BASE_SHA,
};
const FILE_TARGET: GitHubPullRequestTarget = {
  repositoryId: TARGET.repositoryId,
  owner: TARGET.owner,
  repository: TARGET.repository,
  pullRequestId: TARGET.pullRequestId,
  pullRequestNumber: TARGET.pullRequestNumber,
  headSha: TARGET.headSha,
};

interface RecordedRequest {
  readonly route: GitHubOutboundRoute;
  readonly parameters: Readonly<Record<string, unknown>>;
}

class RecordingAdapter implements GitHubRequestAdapter {
  readonly requests: RecordedRequest[] = [];

  constructor(
    private readonly responses: readonly (
      { readonly data: unknown } | { readonly error: unknown }
    )[],
  ) {}

  async request(
    route: GitHubOutboundRoute,
    parameters: Readonly<Record<string, unknown>>,
  ): Promise<{ readonly data: unknown }> {
    const response = this.responses[this.requests.length];
    this.requests.push({ route, parameters });
    if (response === undefined) {
      throw new Error(`Unexpected request: ${route}`);
    }
    if ('error' in response) {
      throw response.error;
    }
    return await Promise.resolve(response);
  }
}

function clientFor(adapter: GitHubRequestAdapter) {
  return createCognitiveReviewGitHubClient({
    appId: 30_001,
    requestAdapter: adapter,
  });
}

function identity(
  overrides: Partial<{
    readonly id: number;
    readonly headSha: string;
    readonly baseSha: string;
    readonly state: 'open' | 'closed';
    readonly merged: boolean;
    readonly title: string;
    readonly body: string | null;
  }> = {},
) {
  return {
    id: overrides.id ?? TARGET.pullRequestId,
    title: overrides.title ?? 'Current pull request title',
    body:
      overrides.body === undefined
        ? 'Current pull request body'
        : overrides.body,
    state: overrides.state ?? 'open',
    merged: overrides.merged ?? false,
    head: { sha: overrides.headSha ?? TARGET.headSha },
    base: { sha: overrides.baseSha ?? TARGET.baseSha },
  };
}

function contentResponse(
  text: string,
  overrides: Readonly<Record<string, unknown>> = {},
) {
  const content = Buffer.from(text, 'utf8');
  return {
    type: 'file',
    path: 'src/review.ts',
    sha: BLOB_SHA,
    size: content.length,
    encoding: 'base64',
    content: content.toString('base64'),
    ...overrides,
  };
}

function changedFile(
  index: number,
  overrides: Readonly<Record<string, unknown>> = {},
) {
  return {
    sha: index.toString(16).padStart(40, '0'),
    filename: `src/file-${String(index)}.ts`,
    status: 'modified',
    additions: 2,
    deletions: 1,
    changes: 3,
    patch: '@@ -1 +1 @@\n-old\n+new',
    ...overrides,
  };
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
  throw new Error('Expected GitHubProviderError');
}

describe('GitHub repository read boundary', () => {
  it('loads the repository configuration as text at the exact head ref', async () => {
    const text = 'questions: 4\npassing_score: 80\n';
    const adapter = new RecordingAdapter([
      {
        data: contentResponse(text, { path: '.cognitive-review.yml' }),
      },
    ]);

    await expect(
      clientFor(adapter).loadCognitiveReviewConfiguration({
        target: FILE_TARGET,
        maxBytes: 64 * 1_024,
      }),
    ).resolves.toMatchObject({
      kind: 'loaded',
      path: '.cognitive-review.yml',
      ref: HEAD_SHA,
      blobSha: BLOB_SHA,
      text,
    });
    expect(adapter.requests).toEqual([
      {
        route: 'GET /repos/{owner}/{repo}/contents/{path}',
        parameters: {
          owner: TARGET.owner,
          repo: TARGET.repository,
          path: '.cognitive-review.yml',
          ref: HEAD_SHA,
          headers: { accept: 'application/vnd.github.object+json' },
        },
      },
    ]);
  });

  it('distinguishes a missing configuration from access and auth failures', async () => {
    const missing = new RecordingAdapter([
      { error: Object.assign(new Error('not found'), { status: 404 }) },
      { data: { id: TARGET.repositoryId } },
    ]);
    await expect(
      clientFor(missing).loadCognitiveReviewConfiguration({
        target: FILE_TARGET,
        maxBytes: 1_024,
      }),
    ).resolves.toEqual({
      kind: 'missing',
      path: '.cognitive-review.yml',
      ref: HEAD_SHA,
    });
    expect(missing.requests[1]).toEqual({
      route: 'GET /repos/{owner}/{repo}',
      parameters: {
        owner: TARGET.owner,
        repo: TARGET.repository,
        headers: { accept: 'application/vnd.github+json' },
      },
    });

    const inaccessible = new RecordingAdapter([
      { error: Object.assign(new Error('not found'), { status: 404 }) },
      { error: Object.assign(new Error('still not found'), { status: 404 }) },
    ]);
    await expect(
      clientFor(inaccessible).loadCognitiveReviewConfiguration({
        target: FILE_TARGET,
        maxBytes: 1_024,
      }),
    ).rejects.toMatchObject({
      code: 'PERMISSION_OR_NOT_FOUND',
      operation: 'load_repository_configuration',
      status: 404,
    });

    for (const status of [401, 403]) {
      const denied = new RecordingAdapter([
        {
          error: Object.assign(new Error('secret provider detail'), { status }),
        },
      ]);
      const error = await captureProviderError(
        clientFor(denied).loadCognitiveReviewConfiguration({
          target: FILE_TARGET,
          maxBytes: 1_024,
        }),
      );
      expect(error).toMatchObject({
        operation: 'load_repository_configuration',
        status,
      });
      expect(JSON.stringify(error)).not.toContain('secret provider detail');
    }
  });

  it.each([
    '/etc/passwd',
    '../secret',
    'src/../../secret',
    'src\\secret',
    'src//file',
  ])(
    'rejects unsafe repository path %s without making a request',
    async (path) => {
      const adapter = new RecordingAdapter([]);
      const error = await captureProviderError(
        clientFor(adapter).loadRepositoryFile({
          target: FILE_TARGET,
          path,
          maxBytes: 1_024,
        }),
      );
      expect(error).toMatchObject({
        code: 'VALIDATION_FAILED',
        operation: 'load_repository_file',
      });
      expect(error.issues.map((issue) => issue.path)).toContain('path');
      expect(adapter.requests).toHaveLength(0);
    },
  );

  it('returns an inactive target when the pull request is closed', async () => {
    const adapter = new RecordingAdapter([
      { data: 'diff --git a/a b/a\n' },
      { data: identity({ state: 'closed', merged: true }) },
    ]);

    await expect(
      clientFor(adapter).getPullRequestDiff({
        target: TARGET,
        maxBytes: 1_024,
      }),
    ).resolves.toEqual({
      kind: 'inactive_target',
      state: 'closed',
      merged: true,
    });
  });

  it('rejects malformed, noncanonical, and size-mismatched base64 responses', async () => {
    const malformedResponses = [
      contentResponse('', { content: '!!!=', size: 2 }),
      contentResponse('', { content: 'YQ', size: 1 }),
      contentResponse('', { content: 'YQ==', size: 2 }),
    ];

    for (const data of malformedResponses) {
      const error = await captureProviderError(
        clientFor(new RecordingAdapter([{ data }])).loadRepositoryFile({
          target: FILE_TARGET,
          path: 'src/review.ts',
          maxBytes: 1_024,
        }),
      );
      expect(error).toMatchObject({
        code: 'INVALID_PROVIDER_RESPONSE',
        operation: 'load_repository_file',
      });
      expect(error.issues.map((issue) => issue.path)).toContain('content');
    }
  });

  it.each([
    [{ type: 'dir', path: 'src/review.ts' }, 'directory'],
    [{ type: 'symlink', path: 'src/review.ts', target: 'real.ts' }, 'symlink'],
    [
      {
        type: 'file',
        path: 'src/review.ts',
        submodule_git_url: 'https://github.com/example/module.git',
      },
      'submodule',
    ],
    [{ type: 'mystery', path: 'src/review.ts' }, 'unknown'],
  ] as const)(
    'returns the explicit %s non-file state',
    async (data, fileType) => {
      await expect(
        clientFor(new RecordingAdapter([{ data }])).loadRepositoryFile({
          target: FILE_TARGET,
          path: 'src/review.ts',
          maxBytes: 1_024,
        }),
      ).resolves.toMatchObject({ kind: 'non_file', fileType });
    },
  );

  it('returns explicit removed, large, and binary states', async () => {
    const removedAdapter = new RecordingAdapter([]);
    await expect(
      clientFor(removedAdapter).loadRepositoryFile({
        target: FILE_TARGET,
        path: 'src/removed.ts',
        status: 'removed',
        maxBytes: 1_024,
      }),
    ).resolves.toMatchObject({ kind: 'removed' });
    expect(removedAdapter.requests).toHaveLength(0);

    await expect(
      clientFor(
        new RecordingAdapter([
          { data: contentResponse('too large', { size: 10_000 }) },
        ]),
      ).loadRepositoryFile({
        target: FILE_TARGET,
        path: 'src/review.ts',
        maxBytes: 8,
      }),
    ).resolves.toMatchObject({ kind: 'too_large', sizeBytes: 10_000 });

    const binary = Buffer.from([0, 1, 2, 3]);
    await expect(
      clientFor(
        new RecordingAdapter([
          {
            data: contentResponse('', {
              size: binary.length,
              content: binary.toString('base64'),
            }),
          },
        ]),
      ).loadRepositoryFile({
        target: FILE_TARGET,
        path: 'src/review.ts',
        maxBytes: 1_024,
      }),
    ).resolves.toMatchObject({ kind: 'binary', sizeBytes: binary.length });
  });

  it('classifies object-media encoding none as explicitly too large', async () => {
    const sizeBytes = 1_100_000;
    await expect(
      clientFor(
        new RecordingAdapter([
          {
            data: contentResponse('', {
              size: sizeBytes,
              encoding: 'none',
              content: '',
            }),
          },
        ]),
      ).loadRepositoryFile({
        target: FILE_TARGET,
        path: 'src/review.ts',
        maxBytes: 1_200_000,
      }),
    ).resolves.toEqual({
      kind: 'too_large',
      maxBytes: 1_048_576,
      path: 'src/review.ts',
      ref: HEAD_SHA,
      sizeBytes,
    });
  });

  it('loads the PR diff with its media type, then verifies PR identity and size', async () => {
    const diff = 'diff --git a/a.ts b/a.ts\n+const value = 1;\n';
    const adapter = new RecordingAdapter([
      { data: diff },
      { data: identity() },
    ]);
    await expect(
      clientFor(adapter).getPullRequestDiff({ target: TARGET, maxBytes: 8 }),
    ).resolves.toEqual({
      kind: 'too_large',
      maxBytes: 8,
      sizeBytes: Buffer.byteLength(diff),
    });
    expect(adapter.requests[0]).toMatchObject({
      route: 'GET /repos/{owner}/{repo}/pulls/{pull_number}',
      parameters: {
        pull_number: TARGET.pullRequestNumber,
        headers: { accept: 'application/vnd.github.diff' },
      },
    });
    expect(adapter.requests[1]).toMatchObject({
      parameters: { headers: { accept: 'application/vnd.github+json' } },
    });
  });

  it.each([
    { id: TARGET.pullRequestId + 1 },
    { headSha: 'd'.repeat(40) },
    { baseSha: 'e'.repeat(40) },
  ])(
    'returns a stale diff target after a $id/$headSha/$baseSha mismatch',
    async (mismatch) => {
      const adapter = new RecordingAdapter([
        { data: 'diff --git a/a b/a\n' },
        { data: identity(mismatch) },
      ]);
      await expect(
        clientFor(adapter).getPullRequestDiff({
          target: TARGET,
          maxBytes: 1_024,
        }),
      ).resolves.toMatchObject({
        kind: 'stale_target',
        expected: {
          pullRequestId: TARGET.pullRequestId,
          headSha: TARGET.headSha,
          baseSha: TARGET.baseSha,
        },
      });
    },
  );

  it('paginates changed files, validates metadata, bounds patches, and verifies the PR', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) =>
      changedFile(index + 1),
    );
    const secondPage = [
      changedFile(101, { previous_filename: 'src/old.ts', status: 'renamed' }),
      changedFile(102, { patch: undefined, sha: null }),
    ];
    const adapter = new RecordingAdapter([
      { data: firstPage },
      { data: secondPage },
      { data: identity() },
    ]);
    const result = await clientFor(adapter).listPullRequestFiles({
      target: TARGET,
      maxFiles: 150,
      maxPatchBytes: 8,
    });

    expect(result).toMatchObject({ kind: 'complete' });
    if (result.kind !== 'complete') {
      throw new Error('Expected complete files');
    }
    expect(result.files).toHaveLength(102);
    expect(result.pullRequest).toEqual({
      title: 'Current pull request title',
      body: 'Current pull request body',
    });
    expect(result.files[100]).toMatchObject({
      status: 'renamed',
      previousPath: 'src/old.ts',
      patch: { kind: 'too_large' },
    });
    expect(result.files[101]?.patch).toEqual({ kind: 'unavailable' });
    expect(result.files[101]?.sha).toBeNull();
    expect(
      adapter.requests.map((request) => request.parameters['page']),
    ).toEqual([1, 2, undefined]);
  });

  it('returns a bounded file-count outcome only after verifying the current PR', async () => {
    const adapter = new RecordingAdapter([
      {
        data: Array.from({ length: 100 }, (_, index) => changedFile(index + 1)),
      },
      { data: identity() },
    ]);
    await expect(
      clientFor(adapter).listPullRequestFiles({
        target: TARGET,
        maxFiles: 30,
        maxPatchBytes: 1_024,
      }),
    ).resolves.toEqual({
      kind: 'too_many_files',
      maxFiles: 30,
      observedAtLeast: 100,
    });
  });

  it('returns stale_target when PR files no longer match the exact PR identity', async () => {
    const adapter = new RecordingAdapter([
      { data: [changedFile(1)] },
      { data: identity({ headSha: 'd'.repeat(40) }) },
    ]);
    await expect(
      clientFor(adapter).listPullRequestFiles({
        target: TARGET,
        maxFiles: 30,
        maxPatchBytes: 1_024,
      }),
    ).resolves.toMatchObject({
      kind: 'stale_target',
      actual: { headSha: 'd'.repeat(40) },
    });
  });

  it("reports GitHub's 3000-file ceiling as provider truncation", async () => {
    const pages = Array.from({ length: 30 }, (_, page) => ({
      data: Array.from({ length: 100 }, (_unused, index) =>
        changedFile(page * 100 + index + 1),
      ),
    }));
    const adapter = new RecordingAdapter([...pages, { data: identity() }]);

    await expect(
      clientFor(adapter).listPullRequestFiles({
        target: TARGET,
        maxFiles: 3_000,
        maxPatchBytes: 1_024,
      }),
    ).resolves.toEqual({
      kind: 'provider_truncated',
      observedFiles: 3_000,
    });
    expect(adapter.requests).toHaveLength(31);
  });

  it('rejects unsafe or malformed changed-file metadata', async () => {
    const adapter = new RecordingAdapter([
      { data: [changedFile(1, { filename: '../secret', status: 'invented' })] },
    ]);
    const error = await captureProviderError(
      clientFor(adapter).listPullRequestFiles({
        target: TARGET,
        maxFiles: 30,
        maxPatchBytes: 1_024,
      }),
    );
    expect(error).toMatchObject({
      code: 'INVALID_PROVIDER_RESPONSE',
      operation: 'list_pull_request_files',
    });
    expect(error.issues.map((issue) => issue.path)).toEqual(
      expect.arrayContaining(['0.filename', '0.status']),
    );
  });
});
