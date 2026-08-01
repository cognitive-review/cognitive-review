import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type {
  GitHubChangedFile,
  GitHubInactivePullRequestTargetOutcome,
  GitHubPullRequestAnalysisTarget,
  GitHubPullRequestTarget,
  GitHubStalePullRequestTargetOutcome,
  LoadGitHubRepositoryFileOutcome,
} from '@cognitive-review/github';
import {
  assembleRepositoryAnalysisContext,
  PullRequestTooLargeError,
  type ChangedFileDescriptor,
  type RepositoryConfigFileOutcome,
  type RepositoryFileContentOutcome,
} from '@cognitive-review/repository-analysis';

import openRouterConfig from '../configuration/namespaces/open-router.config';
import repositoryAnalysisConfig from '../configuration/namespaces/repository-analysis.config';
import { GITHUB_INSTALLATION_CLIENT_FACTORY } from '../github-check-runs/github-check-run-dispatcher.ports';
import type {
  PrepareQuizGenerationContextInput,
  PrepareQuizGenerationContextOutcome,
  QuizGenerationGithubClientFactoryPort,
} from './quiz-generation-context.ports';

const CONFIGURATION_MAX_BYTES = 64 * 1_024;
const UTF8_WORST_CASE_BYTES_PER_CHARACTER = 4;
const GITHUB_CONTENTS_MAX_BYTES = 100 * 1_024 * 1_024;

function boundedTransportBytes(characterLimit: number): number {
  return Math.min(
    characterLimit * UTF8_WORST_CASE_BYTES_PER_CHARACTER,
    GITHUB_CONTENTS_MAX_BYTES,
  );
}

function toAnalysisTarget(
  input: PrepareQuizGenerationContextInput,
): GitHubPullRequestAnalysisTarget {
  return Object.freeze({
    repositoryId: input.job.repository.githubRepositoryId,
    owner: input.job.repository.owner,
    repository: input.job.repository.name,
    pullRequestId: input.job.pullRequest.githubPullRequestId,
    pullRequestNumber: input.job.pullRequest.number,
    baseSha: input.job.pullRequest.baseSha,
    headSha: input.job.pullRequest.headSha,
  });
}

function toFileTarget(
  target: GitHubPullRequestAnalysisTarget,
): GitHubPullRequestTarget {
  return Object.freeze({
    repositoryId: target.repositoryId,
    owner: target.owner,
    repository: target.repository,
    pullRequestId: target.pullRequestId,
    pullRequestNumber: target.pullRequestNumber,
    headSha: target.headSha,
  });
}

function toChangedFileDescriptor(
  file: GitHubChangedFile,
): ChangedFileDescriptor {
  return Object.freeze({
    path: file.path,
    previousPath: file.previousPath,
    changeType: file.status,
    additions: file.additions,
    deletions: file.deletions,
    changes: file.changes,
    // GitHub omits a patch for both binary and large text files. Contents API
    // performs the authoritative text/binary classification at the exact ref.
    isBinary: false,
  });
}

function toConfigurationOutcome(
  outcome: LoadGitHubRepositoryFileOutcome,
): RepositoryConfigFileOutcome {
  switch (outcome.kind) {
    case 'loaded':
      return { kind: 'found', source: outcome.text };
    case 'missing':
      return { kind: 'missing' };
    case 'too_large':
      return { kind: 'unavailable', reason: 'too_large' };
    case 'binary':
    case 'non_file':
    case 'removed':
      return { kind: 'unavailable', reason: 'unknown' };
  }
}

function toContentOutcome(
  outcome: LoadGitHubRepositoryFileOutcome,
): RepositoryFileContentOutcome {
  switch (outcome.kind) {
    case 'loaded':
      return { kind: 'text', content: outcome.text };
    case 'binary':
      return { kind: 'binary' };
    case 'too_large':
      return { kind: 'unavailable', reason: 'too_large' };
    case 'missing':
    case 'removed':
      return { kind: 'unavailable', reason: 'not_found' };
    case 'non_file':
      return { kind: 'unavailable', reason: 'unknown' };
  }
}

function supersededOutcome(
  stale: GitHubStalePullRequestTargetOutcome,
): PrepareQuizGenerationContextOutcome {
  return Object.freeze({
    kind: 'superseded',
    reason: 'stale_target',
    expected: Object.freeze({ ...stale.expected }),
    actual: Object.freeze({ ...stale.actual }),
  });
}

function inactiveOutcome(
  inactive: GitHubInactivePullRequestTargetOutcome,
): PrepareQuizGenerationContextOutcome {
  return Object.freeze({
    kind: 'superseded',
    reason: 'pull_request_closed',
    merged: inactive.merged,
  });
}

@Injectable()
export class QuizGenerationContextService {
  constructor(
    @Inject(GITHUB_INSTALLATION_CLIENT_FACTORY)
    private readonly githubFactory: QuizGenerationGithubClientFactoryPort,
    @Inject(repositoryAnalysisConfig.KEY)
    private readonly limits: ConfigType<typeof repositoryAnalysisConfig>,
    @Inject(openRouterConfig.KEY)
    private readonly openRouter: ConfigType<typeof openRouterConfig>,
  ) {}

  async prepare(
    input: PrepareQuizGenerationContextInput,
  ): Promise<PrepareQuizGenerationContextOutcome> {
    const target = toAnalysisTarget(input);
    const fileTarget = toFileTarget(target);
    const client = await this.githubFactory.forInstallation(
      input.job.installationId,
    );
    const diffMaxBytes = boundedTransportBytes(this.limits.maxDiffCharacters);
    const sourceMaxBytes = boundedTransportBytes(
      this.limits.maxTotalSourceCharacters,
    );

    const [configuration, diff] = await Promise.all([
      client.loadCognitiveReviewConfiguration({
        target: fileTarget,
        maxBytes: CONFIGURATION_MAX_BYTES,
      }),
      client.getPullRequestDiff({ target, maxBytes: diffMaxBytes }),
    ]);

    if (diff.kind === 'stale_target') {
      return supersededOutcome(diff);
    }
    if (diff.kind === 'inactive_target') {
      return inactiveOutcome(diff);
    }
    const changedFiles = await client.listPullRequestFiles({
      target,
      maxFiles: this.limits.maxFiles,
      maxPatchBytes: diffMaxBytes,
    });
    if (changedFiles.kind === 'stale_target') {
      return supersededOutcome(changedFiles);
    }
    if (changedFiles.kind === 'inactive_target') {
      return inactiveOutcome(changedFiles);
    }
    if (diff.kind === 'too_large') {
      throw new PullRequestTooLargeError(
        'diff_characters',
        Math.ceil(diff.sizeBytes / UTF8_WORST_CASE_BYTES_PER_CHARACTER),
        this.limits.maxDiffCharacters,
      );
    }
    if (changedFiles.kind === 'too_many_files') {
      throw new PullRequestTooLargeError(
        'files',
        changedFiles.observedAtLeast,
        changedFiles.maxFiles,
      );
    }
    if (changedFiles.kind === 'provider_truncated') {
      throw new PullRequestTooLargeError(
        'files',
        changedFiles.observedFiles,
        this.limits.maxFiles,
      );
    }

    const context = await assembleRepositoryAnalysisContext(
      {
        pullRequest: {
          owner: target.owner,
          repository: target.repository,
          number: target.pullRequestNumber,
          title: changedFiles.pullRequest.title,
          description: changedFiles.pullRequest.body,
          baseSha: target.baseSha,
          headSha: target.headSha,
        },
        rawDiff: diff.diff,
        changedFiles: changedFiles.files.map(toChangedFileDescriptor),
        configFile: toConfigurationOutcome(configuration),
      },
      {
        fetchFileContent: async ({
          path,
          ref,
        }): Promise<RepositoryFileContentOutcome> =>
          toContentOutcome(
            await client.loadRepositoryFile({
              target:
                ref === fileTarget.headSha
                  ? fileTarget
                  : Object.freeze({ ...fileTarget, headSha: ref }),
              path,
              maxBytes: sourceMaxBytes,
            }),
          ),
      },
      {
        defaultModel: this.openRouter.model,
        limits: this.limits,
        overflowStrategy: 'error',
      },
    );

    return Object.freeze({ kind: 'prepared', context });
  }
}
