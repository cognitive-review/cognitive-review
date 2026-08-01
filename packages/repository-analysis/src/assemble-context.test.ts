import {
  DEFAULT_COGNITIVE_REVIEW_CONFIG,
  DEFAULT_REPOSITORY_ANALYSIS_LIMITS,
} from '@cognitive-review/config';
import { describe, expect, it, vi } from 'vitest';

import {
  assembleRepositoryAnalysisContext,
  DEFAULT_ANALYSIS_OVERFLOW_STRATEGY,
} from './assemble-context';
import { PullRequestTooLargeError, RepositoryAnalysisError } from './errors';
import type {
  AssembleRepositoryAnalysisInput,
  ChangedFileDescriptor,
  RepositoryContentFetchPort,
  RepositoryFileContentOutcome,
} from './types';

const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);

function changedFile(
  path: string,
  overrides: Partial<ChangedFileDescriptor> = {},
): ChangedFileDescriptor {
  return {
    path,
    previousPath: null,
    changeType: 'modified',
    additions: 1,
    deletions: 1,
    changes: 2,
    isBinary: false,
    ...overrides,
  };
}

function input(
  overrides: Partial<AssembleRepositoryAnalysisInput> = {},
): AssembleRepositoryAnalysisInput {
  return {
    pullRequest: {
      owner: 'cognitive-review',
      repository: 'example',
      number: 42,
      title: 'Keep reviewer knowledge verifiable',
      description: null,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
    },
    rawDiff: 'diff --git a/src/a.ts b/src/a.ts',
    changedFiles: [],
    configFile: { kind: 'missing' },
    ...overrides,
  };
}

function contentPort(
  outcome: RepositoryFileContentOutcome = {
    kind: 'text',
    content: 'export const value = 1;',
  },
): RepositoryContentFetchPort {
  return {
    fetchFileContent: vi.fn().mockResolvedValue(outcome),
  };
}

describe('assembleRepositoryAnalysisContext', () => {
  it('assembles immutable context with defaults and complete PR metadata', async () => {
    const source = 'export const value = 1;';
    const port = contentPort({ kind: 'text', content: source });
    const result = await assembleRepositoryAnalysisContext(
      input({ changedFiles: [changedFile('src/a.ts')] }),
      port,
    );

    expect(DEFAULT_ANALYSIS_OVERFLOW_STRATEGY).toBe('error');
    expect(result.pullRequest).toEqual({
      owner: 'cognitive-review',
      repository: 'example',
      number: 42,
      title: 'Keep reviewer knowledge verifiable',
      description: null,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
    });
    expect(result.configuration).toEqual(DEFAULT_COGNITIVE_REVIEW_CONFIG);
    expect(result.limits).toEqual(DEFAULT_REPOSITORY_ANALYSIS_LIMITS);
    expect(result.files[0]?.source).toEqual({
      kind: 'text',
      ref: HEAD_SHA,
      content: source,
      originalCharacters: source.length,
      includedCharacters: source.length,
      truncated: false,
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.pullRequest)).toBe(true);
    expect(Object.isFrozen(result.configuration.quiz)).toBe(true);
    expect(Object.isFrozen(result.files)).toBe(true);
  });

  it('parses a repository configuration and supports a configured default model', async () => {
    const configured = await assembleRepositoryAnalysisContext(
      input({
        configFile: {
          kind: 'found',
          source: [
            'version: 1',
            'ai:',
            '  model: anthropic/claude-sonnet-4',
            'quiz:',
            '  questions: 4',
            '  passing_score: 90',
          ].join('\n'),
        },
      }),
      contentPort(),
    );
    const defaulted = await assembleRepositoryAnalysisContext(
      input(),
      contentPort(),
      { defaultModel: 'openai/gpt-5-mini' },
    );

    expect(configured.configuration).toEqual({
      version: 1,
      ai: { model: 'anthropic/claude-sonnet-4' },
      quiz: { questions: 4, passing_score: 90 },
    });
    expect(defaulted.configuration.ai.model).toBe('openai/gpt-5-mini');
  });

  it('maps malformed and unavailable repository configuration to typed errors', async () => {
    const malformedSource = 'do-not-leak: [invalid';

    await expect(
      assembleRepositoryAnalysisContext(
        input({ configFile: { kind: 'found', source: malformedSource } }),
        contentPort(),
      ),
    ).rejects.toMatchObject({
      code: 'INVALID_REPOSITORY_CONFIG',
    });

    try {
      await assembleRepositoryAnalysisContext(
        input({ configFile: { kind: 'found', source: malformedSource } }),
        contentPort(),
      );
      throw new Error('expected invalid configuration');
    } catch (error: unknown) {
      if (!(error instanceof RepositoryAnalysisError)) {
        throw error;
      }
      expect(error.message).not.toContain(malformedSource);
    }

    await expect(
      assembleRepositoryAnalysisContext(
        input({
          configFile: { kind: 'unavailable', reason: 'transient' },
        }),
        contentPort(),
      ),
    ).rejects.toMatchObject({
      code: 'REPOSITORY_CONFIG_UNAVAILABLE',
      issues: [{ path: 'configFile', message: 'transient' }],
    });
  });

  it('accepts exact limits and rejects each resource one unit over by default', async () => {
    const limits = {
      maxDiffCharacters: 3,
      maxFiles: 1,
      maxTotalSourceCharacters: 2,
    };
    const exact = await assembleRepositoryAnalysisContext(
      input({ rawDiff: 'abc', changedFiles: [changedFile('a.ts')] }),
      contentPort({ kind: 'text', content: 'xy' }),
      { limits },
    );
    expect(exact.diff.truncated).toBe(false);
    expect(exact.selection.sourceTruncated).toBe(false);

    await expect(
      assembleRepositoryAnalysisContext(
        input({ rawDiff: 'abcd' }),
        contentPort(),
        { limits },
      ),
    ).rejects.toMatchObject({
      resource: 'diff_characters',
      actual: 4,
      limit: 3,
    });
    await expect(
      assembleRepositoryAnalysisContext(
        input({
          rawDiff: 'abc',
          changedFiles: [changedFile('a.ts'), changedFile('b.ts')],
        }),
        contentPort(),
        { limits },
      ),
    ).rejects.toMatchObject({ resource: 'files', actual: 2, limit: 1 });
    await expect(
      assembleRepositoryAnalysisContext(
        input({ rawDiff: 'abc', changedFiles: [changedFile('a.ts')] }),
        contentPort({ kind: 'text', content: 'xyz' }),
        { limits },
      ),
    ).rejects.toBeInstanceOf(PullRequestTooLargeError);
  });

  it('selects and reports truncated files in deterministic path order', async () => {
    const fetchFileContent = vi.fn(
      async ({
        path,
      }: {
        readonly path: string;
      }): Promise<RepositoryFileContentOutcome> =>
        await Promise.resolve({ kind: 'text', content: path }),
    );
    const result = await assembleRepositoryAnalysisContext(
      input({
        changedFiles: [
          changedFile('z.ts'),
          changedFile('a.ts'),
          changedFile('m.ts'),
        ],
      }),
      { fetchFileContent },
      {
        overflowStrategy: 'truncate',
        limits: {
          maxDiffCharacters: 100,
          maxFiles: 2,
          maxTotalSourceCharacters: 100,
        },
      },
    );

    expect(result.files.map((file) => file.descriptor.path)).toEqual([
      'a.ts',
      'm.ts',
    ]);
    expect(result.omittedFiles).toEqual([
      { descriptor: changedFile('z.ts'), reason: 'file_limit' },
    ]);
    expect(result.selection).toMatchObject({
      originalFileCount: 3,
      selectedFileCount: 2,
      omittedFileCount: 1,
      filesTruncated: true,
    });
    expect(
      fetchFileContent.mock.calls.map(([request]) => request.path),
    ).toEqual(['a.ts', 'm.ts']);
  });

  it('loads removed text from the immutable base and represents unavailable content explicitly', async () => {
    const fetchFileContent = vi.fn(
      async ({
        path,
      }: {
        readonly path: string;
      }): Promise<RepositoryFileContentOutcome> => {
        let outcome: RepositoryFileContentOutcome;
        switch (path) {
          case 'b-fetched.bin':
            outcome = { kind: 'binary' };
            break;
          case 'c-unavailable.ts':
            outcome = { kind: 'unavailable', reason: 'forbidden' };
            break;
          default:
            outcome = { kind: 'text', content: 'unused' };
        }

        return await Promise.resolve(outcome);
      },
    );
    const result = await assembleRepositoryAnalysisContext(
      input({
        changedFiles: [
          changedFile('f-removed.ts', { changeType: 'removed' }),
          changedFile('a-described.bin', { isBinary: true }),
          changedFile('b-fetched.bin'),
          changedFile('c-unavailable.ts'),
        ],
      }),
      { fetchFileContent },
    );

    expect(result.files.map((file) => file.source)).toEqual([
      { kind: 'binary', ref: HEAD_SHA, detectedBy: 'descriptor' },
      { kind: 'binary', ref: HEAD_SHA, detectedBy: 'content_fetch' },
      { kind: 'unavailable', ref: HEAD_SHA, reason: 'forbidden' },
      {
        kind: 'text',
        ref: BASE_SHA,
        content: 'unused',
        originalCharacters: 6,
        includedCharacters: 6,
        truncated: false,
      },
    ]);
    expect(fetchFileContent).toHaveBeenCalledTimes(3);
    expect(fetchFileContent).toHaveBeenCalledWith({
      owner: 'cognitive-review',
      repository: 'example',
      path: 'f-removed.ts',
      ref: BASE_SHA,
    });
  });

  it('fails the assembly on thrown or contract-invalid provider responses', async () => {
    const rejectedPort: RepositoryContentFetchPort = {
      fetchFileContent: vi
        .fn()
        .mockRejectedValue(new Error('sensitive provider detail')),
    };
    const invalidResponse = {
      kind: 'text',
      content: 'source',
      extra: true,
    } as const;
    const invalidPort: RepositoryContentFetchPort = {
      fetchFileContent: vi.fn().mockResolvedValue(invalidResponse),
    };
    const analysisInput = input({ changedFiles: [changedFile('a.ts')] });

    await expect(
      assembleRepositoryAnalysisContext(analysisInput, rejectedPort),
    ).rejects.toMatchObject({
      code: 'CONTENT_FETCH_FAILED',
      message: 'Repository file content could not be retrieved',
    });
    try {
      await assembleRepositoryAnalysisContext(analysisInput, rejectedPort);
      throw new Error('expected content fetch to fail');
    } catch (error: unknown) {
      expect(JSON.stringify(error)).not.toContain('sensitive provider detail');
    }
    await expect(
      assembleRepositoryAnalysisContext(analysisInput, invalidPort),
    ).rejects.toMatchObject({ code: 'INVALID_CONTENT_RESPONSE' });
  });

  it('enforces the total source budget and surfaces deterministic truncation', async () => {
    const fetchFileContent = vi.fn(
      async ({
        path,
      }: {
        readonly path: string;
      }): Promise<RepositoryFileContentOutcome> =>
        await Promise.resolve({
          kind: 'text',
          content: path === 'a.ts' ? 'abc' : 'defg',
        }),
    );
    const analysisInput = input({
      changedFiles: [changedFile('b.ts'), changedFile('a.ts')],
    });
    const limits = {
      maxDiffCharacters: 100,
      maxFiles: 2,
      maxTotalSourceCharacters: 5,
    };

    const result = await assembleRepositoryAnalysisContext(
      analysisInput,
      { fetchFileContent },
      { limits, overflowStrategy: 'truncate' },
    );

    expect(result.files.map((file) => file.source)).toEqual([
      {
        kind: 'text',
        ref: HEAD_SHA,
        content: 'abc',
        originalCharacters: 3,
        includedCharacters: 3,
        truncated: false,
      },
      {
        kind: 'text',
        ref: HEAD_SHA,
        content: 'de',
        originalCharacters: 4,
        includedCharacters: 2,
        truncated: true,
      },
    ]);
    expect(result.selection).toMatchObject({
      originalSourceCharacters: 7,
      includedSourceCharacters: 5,
      sourceTruncated: true,
    });

    await expect(
      assembleRepositoryAnalysisContext(
        analysisInput,
        { fetchFileContent },
        { limits },
      ),
    ).rejects.toMatchObject({
      code: 'PR_TOO_LARGE',
      resource: 'source_characters',
      actual: 7,
      limit: 5,
    });
  });

  it('fetches source only from the immutable head or base SHA', async () => {
    const fetchFileContent = vi.fn().mockResolvedValue({
      kind: 'text',
      content: 'source',
    });
    await assembleRepositoryAnalysisContext(
      input({
        changedFiles: [
          changedFile('renamed.ts', {
            changeType: 'renamed',
            previousPath: 'old.ts',
          }),
          changedFile('removed.ts', { changeType: 'removed' }),
          changedFile('binary.bin', { isBinary: true }),
        ],
      }),
      { fetchFileContent },
    );

    expect(fetchFileContent.mock.calls).toEqual([
      [
        {
          owner: 'cognitive-review',
          repository: 'example',
          path: 'removed.ts',
          ref: BASE_SHA,
        },
      ],
      [
        {
          owner: 'cognitive-review',
          repository: 'example',
          path: 'renamed.ts',
          ref: HEAD_SHA,
        },
      ],
    ]);
  });

  it('rejects duplicate file paths and invalid limit options before fetching', async () => {
    const fetchFileContent = vi.fn().mockResolvedValue({
      kind: 'text',
      content: 'source',
    });
    const port: RepositoryContentFetchPort = { fetchFileContent };

    await expect(
      assembleRepositoryAnalysisContext(
        input({ changedFiles: [changedFile('a.ts'), changedFile('a.ts')] }),
        port,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      assembleRepositoryAnalysisContext(input(), port, {
        limits: { maxFiles: 0 },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_LIMITS' });
    expect(fetchFileContent).not.toHaveBeenCalled();
  });

  it.each(['../secret', '/absolute.ts', 'folder\\file.ts', 'folder//file.ts'])(
    'rejects unsafe repository path %s',
    async (path) => {
      await expect(
        assembleRepositoryAnalysisContext(
          input({ changedFiles: [changedFile(path)] }),
          contentPort(),
        ),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    },
  );
});
