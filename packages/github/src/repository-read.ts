import type { z } from 'zod';

import {
  getPullRequestDiffInputSchema,
  listPullRequestFilesInputSchema,
  loadCognitiveReviewConfigurationInputSchema,
  loadRepositoryFileInputSchema,
  pullRequestFilesResponseSchema,
  pullRequestIdentityResponseSchema,
  repositoryContentResponseSchema,
  repositoryIdentityResponseSchema,
} from './outbound-schemas';
import {
  COGNITIVE_REVIEW_CONFIG_PATH,
  type GetGitHubPullRequestDiffInput,
  type GetGitHubPullRequestDiffOutcome,
  type GitHubChangedFile,
  type GitHubChangedFilePatch,
  type GitHubPullRequestGuardOutcome,
  type GitHubPullRequestMetadata,
  type GitHubRepositoryNonFileType,
  type GitHubRepositoryReadClient,
  type GitHubPullRequestAnalysisTarget,
  type GitHubRequestAdapter,
  type GitHubPullRequestTarget,
  type ListGitHubPullRequestFilesInput,
  type ListGitHubPullRequestFilesOutcome,
  type LoadCognitiveReviewConfigurationInput,
  type LoadGitHubRepositoryFileInput,
  type LoadGitHubRepositoryFileOutcome,
} from './outbound-types';
import {
  invalidProviderResponse,
  toGitHubProviderError,
  validationErrorFromZod,
  type GitHubProviderOperation,
  type GitHubProviderValidationIssue,
} from './provider-errors';

const FILES_PER_PAGE = 100;
const GITHUB_PULL_REQUEST_FILE_LIMIT = 3_000;
const GITHUB_OBJECT_CONTENT_MAX_BYTES = 1 * 1_024 * 1_024;

type ParsedRepositoryFileInput = z.infer<typeof loadRepositoryFileInputSchema>;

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

function invalidResponse(
  operation: GitHubProviderOperation,
  path: string,
  message: string,
): never {
  throw invalidProviderResponse(operation, [{ path, message }]);
}

function isUnknownRecord(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function providerStatus(error: unknown): number | null {
  if (!isUnknownRecord(error)) {
    return null;
  }
  const direct = error['status'];
  if (typeof direct === 'number' && Number.isSafeInteger(direct)) {
    return direct;
  }
  const response = error['response'];
  if (!isUnknownRecord(response)) {
    return null;
  }
  const nested = response['status'];
  return typeof nested === 'number' && Number.isSafeInteger(nested)
    ? nested
    : null;
}

function frozenPatch(
  patch: string | undefined,
  maxBytes: number,
): GitHubChangedFilePatch {
  if (patch === undefined) {
    return Object.freeze({ kind: 'unavailable' });
  }
  const sizeBytes = Buffer.byteLength(patch, 'utf8');
  return sizeBytes > maxBytes
    ? Object.freeze({ kind: 'too_large', maxBytes, sizeBytes })
    : Object.freeze({ kind: 'available', text: patch, sizeBytes });
}

function normalizedBase64(
  content: string,
  operation: GitHubProviderOperation,
): { readonly compact: string; readonly sizeBytes: number } {
  if (/[^A-Za-z0-9+/=\r\n]/.test(content)) {
    invalidResponse(operation, 'content', 'file content is not valid base64');
  }
  const compact = content.replaceAll('\r', '').replaceAll('\n', '');
  if (
    compact.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      compact,
    )
  ) {
    invalidResponse(operation, 'content', 'file content is not valid base64');
  }
  const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0;
  return {
    compact,
    sizeBytes: (compact.length / 4) * 3 - padding,
  };
}

function nonFileType(
  type: string,
  target: string | undefined,
  submoduleUrl: string | null | undefined,
): GitHubRepositoryNonFileType | null {
  if (submoduleUrl !== undefined && submoduleUrl !== null) {
    return 'submodule';
  }
  if (target !== undefined || type === 'symlink') {
    return 'symlink';
  }
  if (type === 'dir') {
    return 'directory';
  }
  return type === 'file' ? null : 'unknown';
}

function isBinary(bytes: Uint8Array): boolean {
  for (const byte of bytes) {
    if (byte === 0 || (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13)) {
      return true;
    }
  }
  return false;
}

export type GitHubRepositoryReadBoundary = GitHubRepositoryReadClient;

interface CurrentPullRequestTarget {
  readonly kind: 'current_target';
  readonly pullRequest: GitHubPullRequestMetadata;
}

type VerifyPullRequestTargetOutcome =
  CurrentPullRequestTarget | GitHubPullRequestGuardOutcome;

class GitHubRepositoryReadBoundaryImpl implements GitHubRepositoryReadBoundary {
  constructor(private readonly requestAdapter: GitHubRequestAdapter) {}

  async getPullRequestDiff(
    value: GetGitHubPullRequestDiffInput,
  ): Promise<GetGitHubPullRequestDiffOutcome> {
    const input = parseInput(
      getPullRequestDiffInputSchema,
      value,
      'get_pull_request_diff',
    );
    const data = await this.request(
      'get_pull_request_diff',
      'GET /repos/{owner}/{repo}/pulls/{pull_number}',
      {
        owner: input.target.owner,
        repo: input.target.repository,
        pull_number: input.target.pullRequestNumber,
        headers: { accept: 'application/vnd.github.diff' },
      },
    );
    if (typeof data !== 'string' || data.includes('\u0000')) {
      invalidResponse(
        'get_pull_request_diff',
        '<root>',
        'pull request diff must be text',
      );
    }
    const verification = await this.verifyPullRequestTarget(
      input.target,
      'get_pull_request_diff',
    );
    if (verification.kind !== 'current_target') {
      return verification;
    }
    const sizeBytes = Buffer.byteLength(data, 'utf8');
    return sizeBytes > input.maxBytes
      ? Object.freeze({
          kind: 'too_large',
          maxBytes: input.maxBytes,
          sizeBytes,
        })
      : Object.freeze({
          kind: 'loaded',
          diff: data,
          sizeBytes,
          pullRequest: verification.pullRequest,
        });
  }

  async listPullRequestFiles(
    value: ListGitHubPullRequestFilesInput,
  ): Promise<ListGitHubPullRequestFilesOutcome> {
    const input = parseInput(
      listPullRequestFilesInputSchema,
      value,
      'list_pull_request_files',
    );
    const files: GitHubChangedFile[] = [];

    for (let page = 1; page <= 30; page += 1) {
      const data = await this.request(
        'list_pull_request_files',
        'GET /repos/{owner}/{repo}/pulls/{pull_number}/files',
        {
          owner: input.target.owner,
          repo: input.target.repository,
          pull_number: input.target.pullRequestNumber,
          per_page: FILES_PER_PAGE,
          page,
          headers: { accept: 'application/vnd.github+json' },
        },
      );
      const parsed = pullRequestFilesResponseSchema.safeParse(data);
      if (!parsed.success) {
        throw invalidProviderResponse(
          'list_pull_request_files',
          issuesFromZod(parsed.error),
        );
      }

      if (files.length + parsed.data.length > input.maxFiles) {
        const verification = await this.verifyPullRequestTarget(
          input.target,
          'list_pull_request_files',
        );
        if (verification.kind !== 'current_target') {
          return verification;
        }
        return Object.freeze({
          kind: 'too_many_files',
          maxFiles: input.maxFiles,
          observedAtLeast: files.length + parsed.data.length,
        });
      }

      files.push(
        ...parsed.data.map((file) =>
          Object.freeze({
            additions: file.additions,
            changes: file.changes,
            deletions: file.deletions,
            path: file.filename,
            patch: frozenPatch(file.patch, input.maxPatchBytes),
            previousPath: file.previous_filename ?? null,
            sha: file.sha,
            status: file.status,
          }),
        ),
      );

      if (parsed.data.length < FILES_PER_PAGE) {
        const verification = await this.verifyPullRequestTarget(
          input.target,
          'list_pull_request_files',
        );
        if (verification.kind !== 'current_target') {
          return verification;
        }
        return Object.freeze({
          kind: 'complete',
          files: Object.freeze(files.slice()),
          pullRequest: verification.pullRequest,
        });
      }
    }

    const verification = await this.verifyPullRequestTarget(
      input.target,
      'list_pull_request_files',
    );
    if (verification.kind !== 'current_target') {
      return verification;
    }
    return Object.freeze({
      kind: 'provider_truncated',
      observedFiles: GITHUB_PULL_REQUEST_FILE_LIMIT,
    });
  }

  async loadCognitiveReviewConfiguration(
    value: LoadCognitiveReviewConfigurationInput,
  ): Promise<LoadGitHubRepositoryFileOutcome> {
    const input = parseInput(
      loadCognitiveReviewConfigurationInputSchema,
      value,
      'load_repository_configuration',
    );
    return this.loadFile(
      {
        target: input.target,
        path: COGNITIVE_REVIEW_CONFIG_PATH,
        maxBytes: input.maxBytes,
      },
      'load_repository_configuration',
    );
  }

  async loadRepositoryFile(
    value: LoadGitHubRepositoryFileInput,
  ): Promise<LoadGitHubRepositoryFileOutcome> {
    const input = parseInput(
      loadRepositoryFileInputSchema,
      value,
      'load_repository_file',
    );
    return this.loadFile(input, 'load_repository_file');
  }

  private async loadFile(
    input: ParsedRepositoryFileInput,
    operation: 'load_repository_configuration' | 'load_repository_file',
  ): Promise<LoadGitHubRepositoryFileOutcome> {
    const ref = input.target.headSha;
    if (input.status === 'removed') {
      return Object.freeze({ kind: 'removed', path: input.path, ref });
    }

    let data: unknown;
    try {
      const response = await this.requestAdapter.request(
        'GET /repos/{owner}/{repo}/contents/{path}',
        {
          owner: input.target.owner,
          repo: input.target.repository,
          path: input.path,
          ref,
          headers: { accept: 'application/vnd.github.object+json' },
        },
      );
      data = response.data;
    } catch (error: unknown) {
      if (providerStatus(error) === 404) {
        await this.assertRepositoryAccessible(input.target, operation);
        return Object.freeze({ kind: 'missing', path: input.path, ref });
      }
      throw toGitHubProviderError(error, operation);
    }

    if (Array.isArray(data)) {
      return Object.freeze({
        kind: 'non_file',
        fileType: 'directory',
        path: input.path,
        ref,
      });
    }
    const parsed = repositoryContentResponseSchema.safeParse(data);
    if (!parsed.success) {
      throw invalidProviderResponse(operation, issuesFromZod(parsed.error));
    }
    if (parsed.data.path !== input.path) {
      invalidResponse(
        operation,
        'path',
        'GitHub returned a different file path',
      );
    }
    const fileType = nonFileType(
      parsed.data.type,
      parsed.data.target,
      parsed.data.submodule_git_url,
    );
    if (fileType !== null) {
      return Object.freeze({
        kind: 'non_file',
        fileType,
        path: input.path,
        ref,
      });
    }
    if (
      parsed.data.size === undefined ||
      parsed.data.sha === undefined ||
      !/^[0-9a-f]{40}$/.test(parsed.data.sha)
    ) {
      invalidResponse(
        operation,
        '<root>',
        'file response must include a valid size and blob SHA',
      );
    }
    const effectiveMaxBytes = Math.min(
      input.maxBytes,
      GITHUB_OBJECT_CONTENT_MAX_BYTES,
    );
    if (parsed.data.size > effectiveMaxBytes) {
      return Object.freeze({
        kind: 'too_large',
        maxBytes: effectiveMaxBytes,
        path: input.path,
        ref,
        sizeBytes: parsed.data.size,
      });
    }
    if (parsed.data.encoding === 'none') {
      return Object.freeze({
        kind: 'too_large',
        maxBytes: effectiveMaxBytes,
        path: input.path,
        ref,
        sizeBytes: parsed.data.size,
      });
    }
    if (
      parsed.data.encoding !== 'base64' ||
      parsed.data.content === undefined ||
      parsed.data.content === null
    ) {
      invalidResponse(
        operation,
        'content',
        'file response must contain base64 content',
      );
    }
    const base64 = normalizedBase64(parsed.data.content, operation);
    if (base64.sizeBytes !== parsed.data.size) {
      invalidResponse(
        operation,
        'content',
        'decoded content size does not match file metadata',
      );
    }
    const bytes = Buffer.from(base64.compact, 'base64');
    if (bytes.toString('base64') !== base64.compact) {
      invalidResponse(
        operation,
        'content',
        'file content is not canonical base64',
      );
    }
    if (isBinary(bytes)) {
      return Object.freeze({
        kind: 'binary',
        path: input.path,
        ref,
        sizeBytes: bytes.length,
      });
    }
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return Object.freeze({
        kind: 'binary',
        path: input.path,
        ref,
        sizeBytes: bytes.length,
      });
    }
    return Object.freeze({
      kind: 'loaded',
      blobSha: parsed.data.sha,
      path: input.path,
      ref,
      sizeBytes: bytes.length,
      text,
    });
  }

  private async request(
    operation: GitHubProviderOperation,
    route:
      | 'GET /repos/{owner}/{repo}'
      | 'GET /repos/{owner}/{repo}/pulls/{pull_number}'
      | 'GET /repos/{owner}/{repo}/pulls/{pull_number}/files',
    parameters: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    try {
      const response = await this.requestAdapter.request(route, parameters);
      return response.data;
    } catch (error: unknown) {
      throw toGitHubProviderError(error, operation);
    }
  }

  private async verifyPullRequestTarget(
    target: GitHubPullRequestAnalysisTarget,
    operation: 'get_pull_request_diff' | 'list_pull_request_files',
  ): Promise<VerifyPullRequestTargetOutcome> {
    const data = await this.request(
      operation,
      'GET /repos/{owner}/{repo}/pulls/{pull_number}',
      {
        owner: target.owner,
        repo: target.repository,
        pull_number: target.pullRequestNumber,
        headers: { accept: 'application/vnd.github+json' },
      },
    );
    const parsed = pullRequestIdentityResponseSchema.safeParse(data);
    if (!parsed.success) {
      throw invalidProviderResponse(operation, issuesFromZod(parsed.error));
    }
    if (
      parsed.data.id === target.pullRequestId &&
      parsed.data.head.sha === target.headSha &&
      parsed.data.base.sha === target.baseSha
    ) {
      if (parsed.data.state === 'closed' || parsed.data.merged) {
        return Object.freeze({
          kind: 'inactive_target',
          state: 'closed',
          merged: parsed.data.merged,
        });
      }
      return Object.freeze({
        kind: 'current_target',
        pullRequest: Object.freeze({
          title: parsed.data.title,
          body: parsed.data.body,
        }),
      });
    }
    return Object.freeze({
      kind: 'stale_target',
      actual: Object.freeze({
        pullRequestId: parsed.data.id,
        headSha: parsed.data.head.sha,
        baseSha: parsed.data.base.sha,
      }),
      expected: Object.freeze({
        pullRequestId: target.pullRequestId,
        headSha: target.headSha,
        baseSha: target.baseSha,
      }),
    });
  }

  private async assertRepositoryAccessible(
    target: GitHubPullRequestTarget,
    operation: 'load_repository_configuration' | 'load_repository_file',
  ): Promise<void> {
    const data = await this.request(operation, 'GET /repos/{owner}/{repo}', {
      owner: target.owner,
      repo: target.repository,
      headers: { accept: 'application/vnd.github+json' },
    });
    const parsed = repositoryIdentityResponseSchema.safeParse(data);
    if (!parsed.success) {
      throw invalidProviderResponse(operation, issuesFromZod(parsed.error));
    }
    if (parsed.data.id !== target.repositoryId) {
      invalidResponse(
        operation,
        'id',
        'GitHub returned a different repository identity',
      );
    }
  }
}

export function createGitHubRepositoryReadBoundary(
  requestAdapter: GitHubRequestAdapter,
): GitHubRepositoryReadBoundary {
  return Object.freeze(new GitHubRepositoryReadBoundaryImpl(requestAdapter));
}
