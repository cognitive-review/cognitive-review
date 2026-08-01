import type { GenerateQuizJobContext } from '@cognitive-review/database';
import type { GitHubRepositoryReadClient } from '@cognitive-review/github';
import type { RepositoryAnalysisContext } from '@cognitive-review/repository-analysis';

export interface QuizGenerationGithubClientFactoryPort {
  forInstallation(installationId: number): Promise<GitHubRepositoryReadClient>;
}

export interface PrepareQuizGenerationContextInput {
  readonly job: GenerateQuizJobContext;
}

export type PrepareQuizGenerationContextOutcome =
  | {
      readonly kind: 'prepared';
      readonly context: RepositoryAnalysisContext;
    }
  | {
      readonly kind: 'superseded';
      readonly reason: 'stale_target';
      readonly expected: {
        readonly pullRequestId: number;
        readonly baseSha: string;
        readonly headSha: string;
      };
      readonly actual: {
        readonly pullRequestId: number;
        readonly baseSha: string;
        readonly headSha: string;
      };
    }
  | {
      readonly kind: 'superseded';
      readonly reason: 'pull_request_closed';
      readonly merged: boolean;
    };
