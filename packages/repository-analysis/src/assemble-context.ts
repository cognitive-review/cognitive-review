import {
  safeParseCognitiveReviewConfig,
  safeParseRepositoryAnalysisLimits,
  type CognitiveReviewConfig,
  type RepositoryAnalysisLimits,
} from '@cognitive-review/config';
import { z } from 'zod';

import {
  PullRequestTooLargeError,
  RepositoryAnalysisError,
  type RepositoryAnalysisIssue,
} from './errors';
import type {
  AnalysisOverflowStrategy,
  AssembleRepositoryAnalysisInput,
  AssembleRepositoryAnalysisOptions,
  BoundedDiffContext,
  ChangedFileDescriptor,
  ExactPullRequestMetadata,
  OmittedRepositoryAnalysisFile,
  RepositoryAnalysisContext,
  RepositoryAnalysisFile,
  RepositoryAnalysisFileSource,
  RepositoryAnalysisSelectionSummary,
  RepositoryContentFetchPort,
  RepositoryContentFetchRequest,
  RepositoryFileContentOutcome,
} from './types';

const shaSchema = z
  .string()
  .regex(/^[0-9a-f]{40}$/u, 'must be a full lowercase Git object SHA');

function containsControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit <= 31 || codeUnit === 127) {
      return true;
    }
  }

  return false;
}

const repositoryPathSchema = z
  .string()
  .min(1)
  .max(4_096)
  .refine((path) => {
    if (
      path.startsWith('/') ||
      path.endsWith('/') ||
      path.includes('\\') ||
      containsControlCharacter(path)
    ) {
      return false;
    }

    return path
      .split('/')
      .every(
        (component) =>
          component !== '' && component !== '.' && component !== '..',
      );
  }, 'must be a safe relative Git path');
const nonNegativeSafeInteger = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER);

const pullRequestSchema = z.strictObject({
  owner: z.string().trim().min(1).max(100),
  repository: z.string().trim().min(1).max(100),
  number: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  title: z.string().max(10_000),
  description: z.string().max(1_000_000).nullable(),
  baseSha: shaSchema,
  headSha: shaSchema,
});

const changedFileSchema = z.strictObject({
  path: repositoryPathSchema,
  previousPath: repositoryPathSchema.nullable(),
  changeType: z.enum([
    'added',
    'modified',
    'removed',
    'renamed',
    'copied',
    'changed',
    'unchanged',
  ]),
  additions: nonNegativeSafeInteger,
  deletions: nonNegativeSafeInteger,
  changes: nonNegativeSafeInteger,
  isBinary: z.boolean(),
});

const unavailableReasonSchema = z.enum([
  'forbidden',
  'not_found',
  'too_large',
  'transient',
  'unknown',
]);

const configFileSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('found'), source: z.string() }),
  z.strictObject({ kind: z.literal('missing') }),
  z.strictObject({
    kind: z.literal('unavailable'),
    reason: unavailableReasonSchema,
  }),
]);

const inputSchema = z
  .strictObject({
    pullRequest: pullRequestSchema,
    rawDiff: z.string(),
    changedFiles: z.array(changedFileSchema),
    configFile: configFileSchema,
  })
  .superRefine((input, context) => {
    const paths = new Set<string>();

    input.changedFiles.forEach((file, index) => {
      if (paths.has(file.path)) {
        context.addIssue({
          code: 'custom',
          path: ['changedFiles', index, 'path'],
          message: 'changed file paths must be unique',
        });
      }
      paths.add(file.path);
    });
  });

const optionsSchema = z.strictObject({
  defaultModel: z.string().optional(),
  limits: z.unknown().optional(),
  overflowStrategy: z.enum(['error', 'truncate']).optional(),
});

const contentOutcomeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), content: z.string() }),
  z.strictObject({ kind: z.literal('binary') }),
  z.strictObject({
    kind: z.literal('unavailable'),
    reason: unavailableReasonSchema,
  }),
]);

export const DEFAULT_ANALYSIS_OVERFLOW_STRATEGY = 'error' as const;

interface LoadedFile {
  readonly descriptor: ChangedFileDescriptor;
  readonly source:
    | RepositoryFileContentOutcome
    | { readonly kind: 'removed' }
    | { readonly kind: 'descriptor_binary' };
}

function issuesFromZodError(error: z.ZodError): RepositoryAnalysisIssue[] {
  return error.issues.map((issue) => ({
    path:
      issue.path.length === 0
        ? '<root>'
        : issue.path.map((part) => String(part)).join('.'),
    message: issue.message,
  }));
}

function invalidInput(error: z.ZodError): never {
  throw new RepositoryAnalysisError(
    'INVALID_INPUT',
    'Repository analysis input is invalid',
    issuesFromZodError(error),
  );
}

function comparePaths(
  left: ChangedFileDescriptor,
  right: ChangedFileDescriptor,
): number {
  if (left.path < right.path) return -1;
  if (left.path > right.path) return 1;
  return 0;
}

function freezePullRequest(
  pullRequest: ExactPullRequestMetadata,
): ExactPullRequestMetadata {
  return Object.freeze({ ...pullRequest });
}

function freezeDescriptor(
  descriptor: ChangedFileDescriptor,
): ChangedFileDescriptor {
  return Object.freeze({ ...descriptor });
}

function freezeConfiguration(
  configuration: CognitiveReviewConfig,
): CognitiveReviewConfig {
  return Object.freeze({
    version: configuration.version,
    ai: Object.freeze({ ...configuration.ai }),
    quiz: Object.freeze({ ...configuration.quiz }),
  });
}

function freezeLimits(
  limits: RepositoryAnalysisLimits,
): RepositoryAnalysisLimits {
  return Object.freeze({ ...limits });
}

function parseOptions(options: AssembleRepositoryAnalysisOptions): {
  readonly defaultModel: string | undefined;
  readonly limits: RepositoryAnalysisLimits;
  readonly overflowStrategy: AnalysisOverflowStrategy;
} {
  const parsed = optionsSchema.safeParse(options);
  if (!parsed.success) invalidInput(parsed.error);

  const parsedLimits = safeParseRepositoryAnalysisLimits(
    parsed.data.limits ?? {},
  );
  if (!parsedLimits.success) {
    throw new RepositoryAnalysisError(
      'INVALID_LIMITS',
      'Repository analysis limits are invalid',
      parsedLimits.error.issues.map((issue) => ({
        path: `limits.${issue.path}`,
        message: issue.message,
      })),
    );
  }

  return {
    defaultModel: parsed.data.defaultModel,
    limits: freezeLimits(parsedLimits.data),
    overflowStrategy:
      parsed.data.overflowStrategy ?? DEFAULT_ANALYSIS_OVERFLOW_STRATEGY,
  };
}

function parseConfiguration(
  configFile: AssembleRepositoryAnalysisInput['configFile'],
  defaultModel: string | undefined,
): CognitiveReviewConfig {
  if (configFile.kind === 'unavailable') {
    throw new RepositoryAnalysisError(
      'REPOSITORY_CONFIG_UNAVAILABLE',
      'Repository configuration could not be retrieved',
      [{ path: 'configFile', message: configFile.reason }],
    );
  }

  const parsed = safeParseCognitiveReviewConfig(
    configFile.kind === 'found' ? configFile.source : null,
    defaultModel === undefined ? {} : { defaultModel },
  );

  if (!parsed.success) {
    throw new RepositoryAnalysisError(
      'INVALID_REPOSITORY_CONFIG',
      'Repository configuration is invalid',
      parsed.error.issues,
    );
  }

  return freezeConfiguration(parsed.data);
}

function boundDiff(
  rawDiff: string,
  maxCharacters: number,
  strategy: AnalysisOverflowStrategy,
): BoundedDiffContext {
  if (rawDiff.length > maxCharacters && strategy === 'error') {
    throw new PullRequestTooLargeError(
      'diff_characters',
      rawDiff.length,
      maxCharacters,
    );
  }

  const text = rawDiff.slice(0, maxCharacters);
  return Object.freeze({
    text,
    originalCharacters: rawDiff.length,
    includedCharacters: text.length,
    truncated: text.length !== rawDiff.length,
  });
}

function selectFiles(
  files: readonly ChangedFileDescriptor[],
  maxFiles: number,
  strategy: AnalysisOverflowStrategy,
): {
  readonly selected: readonly ChangedFileDescriptor[];
  readonly omitted: readonly OmittedRepositoryAnalysisFile[];
} {
  const sorted = files.map(freezeDescriptor).sort(comparePaths);
  if (sorted.length > maxFiles && strategy === 'error') {
    throw new PullRequestTooLargeError('files', sorted.length, maxFiles);
  }

  const selected = Object.freeze(sorted.slice(0, maxFiles));
  const omitted = Object.freeze(
    sorted.slice(maxFiles).map((descriptor) =>
      Object.freeze({
        descriptor,
        reason: 'file_limit' as const,
      }),
    ),
  );

  return { selected, omitted };
}

async function loadFile(
  descriptor: ChangedFileDescriptor,
  pullRequest: ExactPullRequestMetadata,
  contentFetchPort: RepositoryContentFetchPort,
): Promise<LoadedFile> {
  if (descriptor.isBinary) {
    return { descriptor, source: { kind: 'descriptor_binary' } };
  }

  const ref =
    descriptor.changeType === 'removed'
      ? pullRequest.baseSha
      : pullRequest.headSha;

  const request: RepositoryContentFetchRequest = Object.freeze({
    owner: pullRequest.owner,
    repository: pullRequest.repository,
    path: descriptor.path,
    ref,
  });

  let outcome: unknown;
  try {
    outcome = await contentFetchPort.fetchFileContent(request);
  } catch {
    throw new RepositoryAnalysisError(
      'CONTENT_FETCH_FAILED',
      'Repository file content could not be retrieved',
      [{ path: descriptor.path, message: 'content fetch failed' }],
    );
  }

  const parsed = contentOutcomeSchema.safeParse(outcome);
  if (!parsed.success) {
    throw new RepositoryAnalysisError(
      'INVALID_CONTENT_RESPONSE',
      'Repository content provider returned an invalid response',
      [{ path: descriptor.path, message: 'invalid content response' }],
    );
  }

  return { descriptor, source: parsed.data };
}

function sourceCharacterCount(files: readonly LoadedFile[]): number {
  return files.reduce(
    (total, file) =>
      file.source.kind === 'text' ? total + file.source.content.length : total,
    0,
  );
}

function makeFileSource(
  loaded: LoadedFile,
  headSha: string,
  baseSha: string,
  includedContent: string | undefined,
): RepositoryAnalysisFileSource {
  const ref = loaded.descriptor.changeType === 'removed' ? baseSha : headSha;

  switch (loaded.source.kind) {
    case 'text': {
      const content = includedContent ?? loaded.source.content;
      return Object.freeze({
        kind: 'text',
        ref,
        content,
        originalCharacters: loaded.source.content.length,
        includedCharacters: content.length,
        truncated: content.length !== loaded.source.content.length,
      });
    }
    case 'binary':
      return Object.freeze({
        kind: 'binary',
        ref,
        detectedBy: 'content_fetch',
      });
    case 'descriptor_binary':
      return Object.freeze({
        kind: 'binary',
        ref,
        detectedBy: 'descriptor',
      });
    case 'removed':
      return Object.freeze({ kind: 'removed', ref: baseSha });
    case 'unavailable':
      return Object.freeze({
        kind: 'unavailable',
        ref,
        reason: loaded.source.reason,
      });
  }
}

function applySourceLimit(
  loadedFiles: readonly LoadedFile[],
  pullRequest: ExactPullRequestMetadata,
  maxCharacters: number,
  strategy: AnalysisOverflowStrategy,
): {
  readonly files: readonly RepositoryAnalysisFile[];
  readonly originalCharacters: number;
  readonly includedCharacters: number;
} {
  const originalCharacters = sourceCharacterCount(loadedFiles);
  if (originalCharacters > maxCharacters && strategy === 'error') {
    throw new PullRequestTooLargeError(
      'source_characters',
      originalCharacters,
      maxCharacters,
    );
  }

  let remainingCharacters = maxCharacters;
  const files = loadedFiles.map((loaded) => {
    let includedContent: string | undefined;
    if (loaded.source.kind === 'text') {
      includedContent = loaded.source.content.slice(0, remainingCharacters);
      remainingCharacters -= includedContent.length;
    }

    return Object.freeze({
      descriptor: loaded.descriptor,
      source: makeFileSource(
        loaded,
        pullRequest.headSha,
        pullRequest.baseSha,
        includedContent,
      ),
    });
  });
  const includedCharacters = Math.min(originalCharacters, maxCharacters);

  return {
    files: Object.freeze(files),
    originalCharacters,
    includedCharacters,
  };
}

export async function assembleRepositoryAnalysisContext(
  input: unknown,
  contentFetchPort: RepositoryContentFetchPort,
  options: AssembleRepositoryAnalysisOptions = {},
): Promise<RepositoryAnalysisContext> {
  const parsedInput = inputSchema.safeParse(input);
  if (!parsedInput.success) invalidInput(parsedInput.error);

  const parsedOptions = parseOptions(options);
  const pullRequest = freezePullRequest(parsedInput.data.pullRequest);
  const configuration = parseConfiguration(
    parsedInput.data.configFile,
    parsedOptions.defaultModel,
  );
  const diff = boundDiff(
    parsedInput.data.rawDiff,
    parsedOptions.limits.maxDiffCharacters,
    parsedOptions.overflowStrategy,
  );
  const selection = selectFiles(
    parsedInput.data.changedFiles,
    parsedOptions.limits.maxFiles,
    parsedOptions.overflowStrategy,
  );

  const loadedFiles: LoadedFile[] = [];
  for (const descriptor of selection.selected) {
    loadedFiles.push(await loadFile(descriptor, pullRequest, contentFetchPort));
  }

  const boundedSources = applySourceLimit(
    loadedFiles,
    pullRequest,
    parsedOptions.limits.maxTotalSourceCharacters,
    parsedOptions.overflowStrategy,
  );
  const selectionSummary: RepositoryAnalysisSelectionSummary = Object.freeze({
    originalFileCount: parsedInput.data.changedFiles.length,
    selectedFileCount: selection.selected.length,
    omittedFileCount: selection.omitted.length,
    filesTruncated: selection.omitted.length > 0,
    originalSourceCharacters: boundedSources.originalCharacters,
    includedSourceCharacters: boundedSources.includedCharacters,
    sourceTruncated:
      boundedSources.includedCharacters !== boundedSources.originalCharacters,
  });

  return Object.freeze({
    version: 1,
    pullRequest,
    configuration,
    limits: parsedOptions.limits,
    overflowStrategy: parsedOptions.overflowStrategy,
    diff,
    files: boundedSources.files,
    omittedFiles: selection.omitted,
    selection: selectionSummary,
  });
}
