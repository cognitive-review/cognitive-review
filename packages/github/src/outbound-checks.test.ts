import { describe, expect, it } from 'vitest';

import {
  createCognitiveReviewCheckRunIntent,
  createCognitiveReviewGitHubClient,
  type GitHubRequestAdapter,
  type GitHubRequestResponse,
  type UpdateCognitiveReviewCheckRunInput,
} from './index';
import { GitHubProviderError } from './provider-errors';
import type { GitHubOutboundRoute } from './outbound-types';

const HEAD_SHA = 'a'.repeat(40);
const DETAILS_URL = 'https://app.cognitivereview.dev/q/synthetic-quiz';
const APP_ID = 12_345;

const TARGET = {
  repositoryId: 10_001,
  owner: 'example-org',
  repository: 'synthetic-repository',
  pullRequestId: 20_001,
  pullRequestNumber: 42,
  headSha: HEAD_SHA,
} as const;

const EXTERNAL_ID = `cognitive-review:v1:${String(TARGET.repositoryId)}:${String(TARGET.pullRequestId)}:${HEAD_SHA}`;

interface RecordedRequest {
  readonly route: GitHubOutboundRoute;
  readonly parameters: Readonly<Record<string, unknown>>;
}

class RecordingAdapter implements GitHubRequestAdapter {
  readonly requests: RecordedRequest[] = [];
  private responseIndex = 0;

  constructor(private readonly responses: readonly unknown[]) {}

  async request(
    route: GitHubOutboundRoute,
    parameters: Readonly<Record<string, unknown>>,
  ): Promise<GitHubRequestResponse> {
    await Promise.resolve();
    this.requests.push({ route, parameters });
    const data = this.responses[this.responseIndex];
    this.responseIndex += 1;
    return { data };
  }
}

function checkRunResponse(
  id: number,
  status: 'in_progress' | 'completed',
  conclusion: 'action_required' | 'cancelled' | 'failure' | 'success' | null,
): Readonly<Record<string, unknown>> {
  return {
    id,
    app: { id: APP_ID },
    name: 'Cognitive Review',
    head_sha: HEAD_SHA,
    external_id: EXTERNAL_ID,
    details_url: DETAILS_URL,
    status,
    conclusion,
    ignored_provider_body: 'must-not-cross-the-boundary',
  };
}

function checkRunListResponse(
  checkRuns: readonly Readonly<Record<string, unknown>>[] = [],
): Readonly<Record<string, unknown>> {
  return {
    total_count: checkRuns.length,
    check_runs: checkRuns,
  };
}

function clientFor(adapter: GitHubRequestAdapter) {
  return createCognitiveReviewGitHubClient({
    appId: APP_ID,
    requestAdapter: adapter,
  });
}

function createBarrier() {
  let releaseBarrier: (() => void) | null = null;
  const wait = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });

  return {
    wait,
    release(): void {
      if (releaseBarrier === null) {
        throw new Error('Barrier was not initialized');
      }
      releaseBarrier();
    },
  } as const;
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

describe('Cognitive Review check runs', () => {
  it('creates the exact in-progress Cognitive Review check for the head SHA', async () => {
    const adapter = new RecordingAdapter([
      checkRunListResponse(),
      checkRunResponse(30_001, 'in_progress', null),
    ]);
    const client = clientFor(adapter);

    const result = await client.createCheckRun({
      target: TARGET,
      detailsUrl: DETAILS_URL,
    });

    expect(adapter.requests).toEqual([
      {
        route: 'GET /repos/{owner}/{repo}/commits/{ref}/check-runs',
        parameters: {
          owner: TARGET.owner,
          repo: TARGET.repository,
          ref: HEAD_SHA,
          check_name: 'Cognitive Review',
          app_id: APP_ID,
          filter: 'all',
          per_page: 100,
          page: 1,
        },
      },
      {
        route: 'POST /repos/{owner}/{repo}/check-runs',
        parameters: {
          owner: TARGET.owner,
          repo: TARGET.repository,
          name: 'Cognitive Review',
          head_sha: HEAD_SHA,
          external_id: EXTERNAL_ID,
          status: 'in_progress',
          details_url: DETAILS_URL,
          output: {
            title: 'Generating Cognitive Review quiz',
            summary: 'Quiz generation in progress',
          },
        },
      },
    ]);
    expect(result).toEqual({
      ...TARGET,
      checkRunId: 30_001,
      appId: APP_ID,
      name: 'Cognitive Review',
      externalId: EXTERNAL_ID,
      disposition: 'created',
      status: 'in_progress',
      conclusion: null,
      detailsUrl: DETAILS_URL,
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(JSON.stringify(result)).not.toContain('ignored_provider_body');
  });

  it('exposes a deterministic immutable intent for durable reconciliation', () => {
    const intent = createCognitiveReviewCheckRunIntent(TARGET);

    expect(intent).toEqual({
      ...TARGET,
      name: 'Cognitive Review',
      externalId: EXTERNAL_ID,
    });
    expect(Object.isFrozen(intent)).toBe(true);
    expect(
      createCognitiveReviewCheckRunIntent({
        ...TARGET,
        pullRequestId: TARGET.pullRequestId + 1,
      }).externalId,
    ).not.toBe(intent.externalId);
    expect(
      createCognitiveReviewCheckRunIntent({
        ...TARGET,
        headSha: 'b'.repeat(40),
      }).externalId,
    ).not.toBe(intent.externalId);
  });

  it('reconciles an existing external intent without creating a duplicate', async () => {
    const adapter = new RecordingAdapter([
      checkRunListResponse([checkRunResponse(30_001, 'in_progress', null)]),
    ]);

    const result = await clientFor(adapter).createCheckRun({
      target: TARGET,
      detailsUrl: DETAILS_URL,
    });

    expect(adapter.requests).toHaveLength(1);
    expect(adapter.requests[0]?.route).toBe(
      'GET /repos/{owner}/{repo}/commits/{ref}/check-runs',
    );
    expect(result).toMatchObject({
      checkRunId: 30_001,
      externalId: EXTERNAL_ID,
      disposition: 'reconciled',
      status: 'in_progress',
      conclusion: null,
    });
  });

  it('allows a loopback HTTP details URL for local development', async () => {
    const detailsUrl = 'http://localhost:3000/';
    const adapter = new RecordingAdapter([
      checkRunListResponse(),
      {
        ...checkRunResponse(30_001, 'in_progress', null),
        details_url: detailsUrl,
      },
    ]);
    const client = clientFor(adapter);

    await expect(
      client.createCheckRun({ target: TARGET, detailsUrl }),
    ).resolves.toMatchObject({ detailsUrl });
    expect(adapter.requests[1]?.parameters).toMatchObject({
      details_url: detailsUrl,
    });
  });

  it('accepts a GitHub repository name beginning with a dot', async () => {
    const dotRepositoryTarget = { ...TARGET, repository: '.github' };
    const adapter = new RecordingAdapter([
      checkRunListResponse(),
      checkRunResponse(30_001, 'in_progress', null),
    ]);
    const client = clientFor(adapter);

    await expect(
      client.createCheckRun({
        target: dotRepositoryTarget,
        detailsUrl: DETAILS_URL,
      }),
    ).resolves.toMatchObject({ repository: '.github' });
    expect(
      adapter.requests.some(
        (request) => request.parameters['repo'] === '.github',
      ),
    ).toBe(true);
  });

  it('reconciles a lost create response on retry without a second POST', async () => {
    const requests: RecordedRequest[] = [];
    let existingCheckRun: Readonly<Record<string, unknown>> | null = null;
    let createCount = 0;
    const adapter: GitHubRequestAdapter = {
      async request(route, parameters) {
        await Promise.resolve();
        requests.push({ route, parameters });
        if (route === 'GET /repos/{owner}/{repo}/commits/{ref}/check-runs') {
          return {
            data: checkRunListResponse(
              existingCheckRun === null ? [] : [existingCheckRun],
            ),
          };
        }

        if (route === 'POST /repos/{owner}/{repo}/check-runs') {
          createCount += 1;
          existingCheckRun = checkRunResponse(30_001, 'in_progress', null);
          const lostResponseError = new Error('synthetic lost response');
          Object.assign(lostResponseError, { status: 503 });
          throw lostResponseError;
        }

        throw new Error(`Unexpected route: ${route}`);
      },
    };

    const firstError = await captureProviderError(
      clientFor(adapter).createCheckRun({
        target: TARGET,
        detailsUrl: DETAILS_URL,
      }),
    );
    const recovered = await clientFor(adapter).createCheckRun({
      target: TARGET,
      detailsUrl: DETAILS_URL,
    });

    expect(firstError).toMatchObject({
      code: 'TRANSIENT_FAILURE',
      operation: 'create_check_run',
      retryable: true,
    });
    expect(createCount).toBe(1);
    expect(
      requests.filter(
        (request) => request.route === 'POST /repos/{owner}/{repo}/check-runs',
      ),
    ).toHaveLength(1);
    expect(recovered).toMatchObject({
      checkRunId: 30_001,
      disposition: 'reconciled',
      externalId: EXTERNAL_ID,
    });
  });

  it('serializes concurrent same-intent creation before reconciliation', async () => {
    const firstLookupEntered = createBarrier();
    const releaseFirstLookup = createBarrier();
    const requests: RecordedRequest[] = [];
    let existingCheckRun: Readonly<Record<string, unknown>> | null = null;
    let lookupCount = 0;
    let createCount = 0;
    const adapter: GitHubRequestAdapter = {
      async request(route, parameters) {
        requests.push({ route, parameters });
        if (route === 'GET /repos/{owner}/{repo}/commits/{ref}/check-runs') {
          lookupCount += 1;
          if (lookupCount === 1) {
            firstLookupEntered.release();
            await releaseFirstLookup.wait;
          }
          return {
            data: checkRunListResponse(
              existingCheckRun === null ? [] : [existingCheckRun],
            ),
          };
        }

        if (route === 'POST /repos/{owner}/{repo}/check-runs') {
          createCount += 1;
          existingCheckRun = checkRunResponse(30_001, 'in_progress', null);
          return { data: existingCheckRun };
        }

        throw new Error(`Unexpected route: ${route}`);
      },
    };
    const client = clientFor(adapter);

    const first = client.createCheckRun({
      target: TARGET,
      detailsUrl: DETAILS_URL,
    });
    await firstLookupEntered.wait;
    const second = client.createCheckRun({
      target: TARGET,
      detailsUrl: DETAILS_URL,
    });
    await Promise.resolve();

    expect(lookupCount).toBe(1);
    releaseFirstLookup.release();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(createCount).toBe(1);
    expect(
      requests.filter(
        (request) => request.route === 'POST /repos/{owner}/{repo}/check-runs',
      ),
    ).toHaveLength(1);
    expect(firstResult.disposition).toBe('created');
    expect(secondResult).toMatchObject({
      checkRunId: firstResult.checkRunId,
      disposition: 'reconciled',
      externalId: firstResult.externalId,
    });
  });

  it.each([
    {
      label: 'action required',
      input: {
        state: 'action_required',
        target: TARGET,
        checkRunId: 30_001,
        detailsUrl: DETAILS_URL,
        questionCount: 5,
        passingScore: 80,
        passedReviewers: [],
      },
      conclusion: 'action_required',
      title: 'Reviewer comprehension required',
      summary: [
        'Questions: 5',
        'Required score: 80%',
        `Current head SHA: \`${HEAD_SHA}\``,
        '',
        'Passed reviewers:',
        '- None',
        '',
        `[Open Cognitive Review quiz](<${DETAILS_URL}>)`,
      ].join('\n'),
    },
    {
      label: 'success',
      input: {
        state: 'success',
        target: TARGET,
        checkRunId: 30_001,
        detailsUrl: DETAILS_URL,
        questionCount: 5,
        passingScore: 80,
        passedReviewers: [
          {
            githubUserId: 40_001,
            login: 'synthetic-reviewer',
            bestScore: 90,
            attemptCount: 2,
          },
        ],
      },
      conclusion: 'success',
      title: 'Cognitive Review passed',
      summary: [
        'Questions: 5',
        'Required score: 80%',
        `Current head SHA: \`${HEAD_SHA}\``,
        '',
        'Passed reviewers:',
        '- @synthetic-reviewer — best score 90%, 2 attempts',
        '',
        `[Open Cognitive Review quiz](<${DETAILS_URL}>)`,
      ].join('\n'),
    },
    {
      label: 'configuration failure',
      input: {
        state: 'failure',
        failure: 'configuration',
        target: TARGET,
        checkRunId: 30_001,
        detailsUrl: DETAILS_URL,
      },
      conclusion: 'failure',
      title: 'Cognitive Review configuration error',
      summary:
        'Cognitive Review could not load a valid repository configuration.',
    },
    {
      label: 'quiz generation failure',
      input: {
        state: 'failure',
        failure: 'quiz_generation',
        target: TARGET,
        checkRunId: 30_001,
        detailsUrl: DETAILS_URL,
      },
      conclusion: 'failure',
      title: 'Quiz generation failed',
      summary:
        'Cognitive Review could not generate a valid quiz. Retry generation or review the configured model.',
    },
    {
      label: 'superseded',
      input: {
        state: 'superseded',
        target: TARGET,
        checkRunId: 30_001,
        detailsUrl: DETAILS_URL,
      },
      conclusion: 'cancelled',
      title: 'Cognitive Review superseded',
      summary:
        'Previous results were invalidated because the pull request changed.',
    },
    {
      label: 'cancelled',
      input: {
        state: 'cancelled',
        target: TARGET,
        checkRunId: 30_001,
        detailsUrl: DETAILS_URL,
      },
      conclusion: 'cancelled',
      title: 'Cognitive Review cancelled',
      summary:
        'Cognitive Review was cancelled because the pull request was closed.',
    },
  ] satisfies readonly {
    readonly label: string;
    readonly input: UpdateCognitiveReviewCheckRunInput;
    readonly conclusion:
      'action_required' | 'cancelled' | 'failure' | 'success';
    readonly title: string;
    readonly summary: string;
  }[])('maps $label to a legal completed check state', async (testCase) => {
    const adapter = new RecordingAdapter([
      checkRunResponse(30_001, 'completed', testCase.conclusion),
    ]);
    const client = clientFor(adapter);

    const result = await client.updateCheckRun(testCase.input);

    expect(adapter.requests).toEqual([
      {
        route: 'PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}',
        parameters: {
          owner: TARGET.owner,
          repo: TARGET.repository,
          check_run_id: 30_001,
          name: 'Cognitive Review',
          external_id: EXTERNAL_ID,
          details_url: DETAILS_URL,
          status: 'completed',
          conclusion: testCase.conclusion,
          output: {
            title: testCase.title,
            summary: testCase.summary,
          },
        },
      },
    ]);
    expect(result).toMatchObject({
      ...TARGET,
      checkRunId: 30_001,
      appId: APP_ID,
      name: 'Cognitive Review',
      externalId: EXTERNAL_ID,
      disposition: 'updated',
      status: 'completed',
      conclusion: testCase.conclusion,
      detailsUrl: DETAILS_URL,
    });
  });

  it.each([
    {
      label: 'repository ID',
      input: {
        target: { ...TARGET, repositoryId: 0 },
        detailsUrl: DETAILS_URL,
      },
      issuePath: 'target.repositoryId',
    },
    {
      label: 'pull request ID',
      input: {
        target: { ...TARGET, pullRequestId: -1 },
        detailsUrl: DETAILS_URL,
      },
      issuePath: 'target.pullRequestId',
    },
    {
      label: 'pull request number',
      input: {
        target: { ...TARGET, pullRequestNumber: 0 },
        detailsUrl: DETAILS_URL,
      },
      issuePath: 'target.pullRequestNumber',
    },
    {
      label: 'head SHA',
      input: {
        target: { ...TARGET, headSha: HEAD_SHA.slice(0, 39) },
        detailsUrl: DETAILS_URL,
      },
      issuePath: 'target.headSha',
    },
    {
      label: 'details URL protocol',
      input: {
        target: TARGET,
        detailsUrl: 'http://app.cognitivereview.dev/q/synthetic-quiz',
      },
      issuePath: 'detailsUrl',
    },
    {
      label: 'details URL credentials',
      input: {
        target: TARGET,
        detailsUrl:
          'https://token:private@app.cognitivereview.dev/q/synthetic-quiz',
      },
      issuePath: 'detailsUrl',
    },
  ])('rejects an invalid $label before requesting GitHub', async (testCase) => {
    const adapter = new RecordingAdapter([]);
    const client = clientFor(adapter);

    const error = await captureProviderError(
      client.createCheckRun(testCase.input),
    );

    expect(error).toMatchObject({
      code: 'VALIDATION_FAILED',
      kind: 'validation',
      operation: 'create_check_run',
    });
    expect(error.issues.map((issue) => issue.path)).toContain(
      testCase.issuePath,
    );
    expect(adapter.requests).toHaveLength(0);
  });

  it('rejects an invalid check run ID before requesting GitHub', async () => {
    const adapter = new RecordingAdapter([]);
    const client = clientFor(adapter);
    const error = await captureProviderError(
      client.updateCheckRun({
        state: 'cancelled',
        target: TARGET,
        checkRunId: Number.MAX_SAFE_INTEGER + 1,
        detailsUrl: DETAILS_URL,
      }),
    );

    expect(error.issues.map((issue) => issue.path)).toContain('checkRunId');
    expect(adapter.requests).toHaveLength(0);
  });

  it('requires successful reviewers to meet the configured score', async () => {
    const adapter = new RecordingAdapter([]);
    const client = clientFor(adapter);
    const error = await captureProviderError(
      client.updateCheckRun({
        state: 'success',
        target: TARGET,
        checkRunId: 30_001,
        detailsUrl: DETAILS_URL,
        questionCount: 5,
        passingScore: 80,
        passedReviewers: [
          {
            githubUserId: 40_001,
            login: 'synthetic-reviewer',
            bestScore: 79,
            attemptCount: 1,
          },
        ],
      }),
    );

    expect(error.issues).toContainEqual({
      path: 'passedReviewers.0.bestScore',
      message: 'a passing reviewer score must meet the passing score',
    });
  });

  it('rejects a malformed or identity-mismatched provider response', async () => {
    const adapter = new RecordingAdapter([
      checkRunListResponse(),
      {
        ...checkRunResponse(30_001, 'in_progress', null),
        name: 'Different Check',
        head_sha: 'b'.repeat(40),
      },
    ]);
    const client = clientFor(adapter);

    const error = await captureProviderError(
      client.createCheckRun({ target: TARGET, detailsUrl: DETAILS_URL }),
    );

    expect(error).toMatchObject({
      code: 'INVALID_PROVIDER_RESPONSE',
      kind: 'validation',
    });
    expect(error.issues.map((issue) => issue.path)).toEqual([
      'name',
      'head_sha',
    ]);
  });
});
