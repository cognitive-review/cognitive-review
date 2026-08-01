import type {
  CognitiveReviewConfig,
  RepositoryAnalysisLimits,
} from '@cognitive-review/config';

export type PullRequestFileChangeType =
  | 'added'
  | 'modified'
  | 'removed'
  | 'renamed'
  | 'copied'
  | 'changed'
  | 'unchanged';

export interface ExactPullRequestMetadata {
  readonly owner: string;
  readonly repository: string;
  readonly number: number;
  readonly title: string;
  readonly description: string | null;
  readonly baseSha: string;
  readonly headSha: string;
}

export interface ChangedFileDescriptor {
  readonly path: string;
  readonly previousPath: string | null;
  readonly changeType: PullRequestFileChangeType;
  readonly additions: number;
  readonly deletions: number;
  readonly changes: number;
  readonly isBinary: boolean;
}

export type RepositoryConfigFileOutcome =
  | {
      readonly kind: 'found';
      readonly source: string;
    }
  | {
      readonly kind: 'missing';
    }
  | {
      readonly kind: 'unavailable';
      readonly reason:
        'forbidden' | 'not_found' | 'too_large' | 'transient' | 'unknown';
    };

export interface AssembleRepositoryAnalysisInput {
  readonly pullRequest: ExactPullRequestMetadata;
  readonly rawDiff: string;
  readonly changedFiles: readonly ChangedFileDescriptor[];
  readonly configFile: RepositoryConfigFileOutcome;
}

export interface RepositoryContentFetchRequest {
  readonly owner: string;
  readonly repository: string;
  readonly path: string;
  readonly ref: string;
}

export type RepositoryFileContentOutcome =
  | {
      readonly kind: 'text';
      readonly content: string;
    }
  | {
      readonly kind: 'binary';
    }
  | {
      readonly kind: 'unavailable';
      readonly reason:
        'forbidden' | 'not_found' | 'too_large' | 'transient' | 'unknown';
    };

export interface RepositoryContentFetchPort {
  fetchFileContent(
    request: RepositoryContentFetchRequest,
  ): Promise<RepositoryFileContentOutcome>;
}

export type AnalysisOverflowStrategy = 'error' | 'truncate';

export interface AssembleRepositoryAnalysisOptions {
  readonly defaultModel?: string;
  readonly limits?: Partial<RepositoryAnalysisLimits>;
  readonly overflowStrategy?: AnalysisOverflowStrategy;
}

export interface BoundedDiffContext {
  readonly text: string;
  readonly originalCharacters: number;
  readonly includedCharacters: number;
  readonly truncated: boolean;
}

export type RepositoryAnalysisFileSource =
  | {
      readonly kind: 'text';
      readonly ref: string;
      readonly content: string;
      readonly originalCharacters: number;
      readonly includedCharacters: number;
      readonly truncated: boolean;
    }
  | {
      readonly kind: 'binary';
      readonly ref: string;
      readonly detectedBy: 'descriptor' | 'content_fetch';
    }
  | {
      readonly kind: 'removed';
      readonly ref: string;
    }
  | {
      readonly kind: 'unavailable';
      readonly ref: string;
      readonly reason:
        'forbidden' | 'not_found' | 'too_large' | 'transient' | 'unknown';
    };

export interface RepositoryAnalysisFile {
  readonly descriptor: ChangedFileDescriptor;
  readonly source: RepositoryAnalysisFileSource;
}

export interface OmittedRepositoryAnalysisFile {
  readonly descriptor: ChangedFileDescriptor;
  readonly reason: 'file_limit';
}

export interface RepositoryAnalysisSelectionSummary {
  readonly originalFileCount: number;
  readonly selectedFileCount: number;
  readonly omittedFileCount: number;
  readonly filesTruncated: boolean;
  readonly originalSourceCharacters: number;
  readonly includedSourceCharacters: number;
  readonly sourceTruncated: boolean;
}

export interface RepositoryAnalysisContext {
  readonly version: 1;
  readonly pullRequest: ExactPullRequestMetadata;
  readonly configuration: CognitiveReviewConfig;
  readonly limits: RepositoryAnalysisLimits;
  readonly overflowStrategy: AnalysisOverflowStrategy;
  readonly diff: BoundedDiffContext;
  readonly files: readonly RepositoryAnalysisFile[];
  readonly omittedFiles: readonly OmittedRepositoryAnalysisFile[];
  readonly selection: RepositoryAnalysisSelectionSummary;
}
