import type { GenerateQuizJobContext } from '@cognitive-review/database';
import type {
  GitHubRepositoryReadClient,
  GitHubStalePullRequestTargetOutcome,
} from '@cognitive-review/github';

import { QuizGenerationContextService } from './quiz-generation-context.service';
import type { QuizGenerationGithubClientFactoryPort } from './quiz-generation-context.ports';

const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const CURRENT_TITLE = 'Current GitHub title';
const CURRENT_BODY = 'Current GitHub body';

const job: GenerateQuizJobContext = {
  installationId: 30_001,
  repository: {
    id: '10000000-0000-4000-8000-000000000001',
    githubRepositoryId: 10_001,
    owner: 'synthetic-org',
    name: 'synthetic-repository',
    fullName: 'synthetic-org/synthetic-repository',
    defaultBranch: 'main',
    isPrivate: true,
  },
  pullRequest: {
    githubPullRequestId: 40_001,
    number: 42,
    title: 'Add idempotent payment capture',
    body: 'Prevents duplicate captures during webhook retries.',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    isDraft: false,
  },
  payload: {
    repositoryId: '10000000-0000-4000-8000-000000000001',
    pullRequestNumber: 42,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
  },
};

function createClient() {
  return {
    getPullRequestDiff: jest.fn<
      ReturnType<GitHubRepositoryReadClient['getPullRequestDiff']>,
      Parameters<GitHubRepositoryReadClient['getPullRequestDiff']>
    >(),
    listPullRequestFiles: jest.fn<
      ReturnType<GitHubRepositoryReadClient['listPullRequestFiles']>,
      Parameters<GitHubRepositoryReadClient['listPullRequestFiles']>
    >(),
    loadCognitiveReviewConfiguration: jest.fn<
      ReturnType<
        GitHubRepositoryReadClient['loadCognitiveReviewConfiguration']
      >,
      Parameters<GitHubRepositoryReadClient['loadCognitiveReviewConfiguration']>
    >(),
    loadRepositoryFile: jest.fn<
      ReturnType<GitHubRepositoryReadClient['loadRepositoryFile']>,
      Parameters<GitHubRepositoryReadClient['loadRepositoryFile']>
    >(),
  } satisfies GitHubRepositoryReadClient;
}

function createFactory(client: GitHubRepositoryReadClient) {
  return {
    forInstallation: jest.fn<
      ReturnType<QuizGenerationGithubClientFactoryPort['forInstallation']>,
      Parameters<QuizGenerationGithubClientFactoryPort['forInstallation']>
    >(async () => await Promise.resolve(client)),
  } satisfies QuizGenerationGithubClientFactoryPort;
}

function createService(
  client: GitHubRepositoryReadClient,
): QuizGenerationContextService {
  return new QuizGenerationContextService(
    createFactory(client),
    {
      maxDiffCharacters: 150_000,
      maxFiles: 30,
      maxTotalSourceCharacters: 300_000,
    },
    {
      apiKey: 'synthetic-openrouter-key',
      credentialSource: 'environment',
      encryptionMasterKey: 'a'.repeat(64),
      model: 'synthetic/default-model',
    },
  );
}

function arrangeSuccessfulReads(client: ReturnType<typeof createClient>): void {
  client.loadCognitiveReviewConfiguration.mockResolvedValue({
    kind: 'missing',
    path: '.cognitive-review.yml',
    ref: HEAD_SHA,
  });
  client.getPullRequestDiff.mockResolvedValue({
    kind: 'loaded',
    diff: 'diff --git a/src/payment.ts b/src/payment.ts',
    sizeBytes: 45,
    pullRequest: { title: CURRENT_TITLE, body: CURRENT_BODY },
  });
  client.listPullRequestFiles.mockResolvedValue({
    kind: 'complete',
    pullRequest: { title: CURRENT_TITLE, body: CURRENT_BODY },
    files: [
      {
        path: 'src/payment.ts',
        previousPath: null,
        sha: 'c'.repeat(40),
        status: 'modified',
        additions: 12,
        deletions: 2,
        changes: 14,
        patch: { kind: 'unavailable' },
      },
      {
        path: 'src/legacy.ts',
        previousPath: null,
        sha: 'd'.repeat(40),
        status: 'removed',
        additions: 0,
        deletions: 10,
        changes: 10,
        patch: { kind: 'unavailable' },
      },
    ],
  });
  client.loadRepositoryFile.mockResolvedValue({
    kind: 'loaded',
    blobSha: 'c'.repeat(40),
    path: 'src/payment.ts',
    ref: HEAD_SHA,
    sizeBytes: 29,
    text: 'export const idempotent = true;',
  });
}

describe('QuizGenerationContextService', () => {
  it('loads an exact-SHA repository context and applies shared defaults', async () => {
    const client = createClient();
    arrangeSuccessfulReads(client);
    const factory = createFactory(client);
    const service = new QuizGenerationContextService(
      factory,
      {
        maxDiffCharacters: 150_000,
        maxFiles: 30,
        maxTotalSourceCharacters: 300_000,
      },
      {
        apiKey: 'synthetic-openrouter-key',
        credentialSource: 'environment',
        encryptionMasterKey: 'a'.repeat(64),
        model: 'synthetic/default-model',
      },
    );

    const outcome = await service.prepare({ job });

    expect(outcome).toMatchObject({
      kind: 'prepared',
      context: {
        pullRequest: {
          title: CURRENT_TITLE,
          description: CURRENT_BODY,
          baseSha: BASE_SHA,
          headSha: HEAD_SHA,
        },
        configuration: {
          ai: { model: 'synthetic/default-model' },
          quiz: { questions: 5, passing_score: 80 },
        },
        selection: {
          originalFileCount: 2,
          selectedFileCount: 2,
        },
      },
    });
    expect(factory.forInstallation).toHaveBeenCalledWith(job.installationId);
    expect(client.getPullRequestDiff).toHaveBeenCalledWith({
      target: {
        repositoryId: job.repository.githubRepositoryId,
        owner: job.repository.owner,
        repository: job.repository.name,
        pullRequestId: job.pullRequest.githubPullRequestId,
        pullRequestNumber: job.pullRequest.number,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
      },
      maxBytes: 600_000,
    });
    expect(client.loadRepositoryFile).toHaveBeenCalledTimes(2);
    expect(client.loadRepositoryFile).toHaveBeenNthCalledWith(1, {
      target: {
        repositoryId: job.repository.githubRepositoryId,
        owner: job.repository.owner,
        repository: job.repository.name,
        pullRequestId: job.pullRequest.githubPullRequestId,
        pullRequestNumber: job.pullRequest.number,
        headSha: BASE_SHA,
      },
      path: 'src/legacy.ts',
      maxBytes: 1_200_000,
    });
    expect(client.loadRepositoryFile).toHaveBeenNthCalledWith(2, {
      target: {
        repositoryId: job.repository.githubRepositoryId,
        owner: job.repository.owner,
        repository: job.repository.name,
        pullRequestId: job.pullRequest.githubPullRequestId,
        pullRequestNumber: job.pullRequest.number,
        headSha: HEAD_SHA,
      },
      path: 'src/payment.ts',
      maxBytes: 1_200_000,
    });
  });

  it('returns superseded without fetching source when GitHub changed the PR', async () => {
    const client = createClient();
    arrangeSuccessfulReads(client);
    const stale: GitHubStalePullRequestTargetOutcome = {
      kind: 'stale_target',
      expected: {
        pullRequestId: job.pullRequest.githubPullRequestId,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
      },
      actual: {
        pullRequestId: job.pullRequest.githubPullRequestId,
        baseSha: BASE_SHA,
        headSha: 'e'.repeat(40),
      },
    };
    client.getPullRequestDiff.mockResolvedValue(stale);

    await expect(createService(client).prepare({ job })).resolves.toEqual({
      kind: 'superseded',
      reason: 'stale_target',
      expected: stale.expected,
      actual: stale.actual,
    });
    expect(client.loadRepositoryFile).not.toHaveBeenCalled();
  });

  it('supersedes a closed pull request before loading source files', async () => {
    const client = createClient();
    arrangeSuccessfulReads(client);
    client.getPullRequestDiff.mockResolvedValue({
      kind: 'inactive_target',
      state: 'closed',
      merged: true,
    });

    await expect(createService(client).prepare({ job })).resolves.toEqual({
      kind: 'superseded',
      reason: 'pull_request_closed',
      merged: true,
    });
    expect(client.listPullRequestFiles).not.toHaveBeenCalled();
    expect(client.loadRepositoryFile).not.toHaveBeenCalled();
  });

  it('rejects PRs that exceed the provider file boundary', async () => {
    const client = createClient();
    arrangeSuccessfulReads(client);
    client.listPullRequestFiles.mockResolvedValue({
      kind: 'too_many_files',
      maxFiles: 30,
      observedAtLeast: 31,
    });

    await expect(createService(client).prepare({ job })).rejects.toMatchObject({
      code: 'PR_TOO_LARGE',
      resource: 'files',
      actual: 31,
      limit: 30,
    });
    expect(client.loadRepositoryFile).not.toHaveBeenCalled();
  });

  it('rejects a non-text repository configuration', async () => {
    const client = createClient();
    arrangeSuccessfulReads(client);
    client.loadCognitiveReviewConfiguration.mockResolvedValue({
      kind: 'binary',
      path: '.cognitive-review.yml',
      ref: HEAD_SHA,
      sizeBytes: 12,
    });

    await expect(createService(client).prepare({ job })).rejects.toMatchObject({
      code: 'REPOSITORY_CONFIG_UNAVAILABLE',
    });
    expect(client.loadRepositoryFile).not.toHaveBeenCalled();
  });

  it('surfaces repository content provider failures as operational errors', async () => {
    const client = createClient();
    arrangeSuccessfulReads(client);
    client.loadRepositoryFile.mockRejectedValue(new Error('provider failed'));

    await expect(createService(client).prepare({ job })).rejects.toMatchObject({
      code: 'CONTENT_FETCH_FAILED',
    });
  });
});
